'use strict';
/**
 * Slice 4 — team score panel (v1.11.0).
 *
 *   A. shared/score.js rules (+ public ESM mirror parity): normal KO → shooter's team,
 *      burial / fall / self KO → opposing team, forfeit → no point, idempotent tally,
 *      series record + perspective view text.
 *   B. Server Match: real _explodeAt normal KO, self KO, burial (dug shaft) and fall
 *      are credited to the opposing team; score rides in every snapshot + match_over.
 *   C. WS: 1v1 room — score in snapshots, series 1-0 → rematch → 2-0 (room + match_start
 *      + over snapshot carry it), both clients identical; join/leave resets series;
 *      mid-match leave resets series and the match is not recorded.
 *   D. WS 2v2: all 4 clients see an identical score / series.
 *   E. Layout (Puppeteer): panel overlaps none of .hud-center, banner rect, items, PASS,
 *      FIRE, CANCEL, pads, MOVE gauge, power bar, weapon row, delay rail, team cards,
 *      readout, hint — at 1280x720, 1366x768, 844x390, 667x375 (touch-ui), 1920x1080;
 *      vs-AI (compact) and online 3v3 (prominent, series line, page on Crimson);
 *      match-over shows final score + series.
 *
 * Env: CHROME. Screenshots → /tmp/boundshot-shots/score-*.png
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const WebSocket = require('ws');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const PORT = 3811;
const SHOTS = '/tmp/boundshot-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const URL = `http://127.0.0.1:${PORT}/`;
const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const score = require('../shared/score');
const { Match } = require('../server/match');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
function assert(c, m) { if (!c) throw new Error(m || 'assert failed'); }
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- A
async function phaseShared() {
  for (const [label, S] of [['shared', score], ['public', await import(pathToFileURL(path.join(ROOT, 'public/js/score.js')).href)]]) {
    const pl = [
      { slot: 0, team: 'A', alive: true, hp: 100 },
      { slot: 1, team: 'A', alive: true, hp: 100 },
      { slot: 2, team: 'B', alive: true, hp: 100 },
      { slot: 3, team: 'B', alive: true, hp: 100 },
    ];
    const sc = S.createScore();
    const cr = new Set();
    assert(S.tallyKOs(sc, pl, cr).length === 0, `${label}: no deaths → no points`);
    pl[2].alive = false; pl[2].hp = 0; // B KO'd by A (shot)
    assert(eq(S.tallyKOs(sc, pl, cr), [{ slot: 2, team: 'B', scoredBy: 'A' }]), `${label}: normal KO`);
    assert(S.tallyKOs(sc, pl, cr).length === 0 && sc.A === 1, `${label}: idempotent`);
    pl[0].alive = false; pl[0].hp = 0; // A buried / fell / self → B
    S.tallyKOs(sc, pl, cr);
    assert(sc.A === 1 && sc.B === 1, `${label}: burial/self credited to opponent ${JSON.stringify(sc)}`);
    pl[3].forfeited = true; pl[3].alive = false; pl[3].hp = 0;
    S.tallyKOs(sc, pl, cr);
    assert(sc.A === 1 && sc.B === 1, `${label}: forfeit gives no point`);
    const ser = S.createSeries();
    S.recordSeries(ser, 'A'); S.recordSeries(ser, 'B'); S.recordSeries(ser, 'A');
    const vA = S.scoreView({ A: 3, B: 1 }, ser, 'A');
    const vB = S.scoreView({ A: 3, B: 1 }, ser, 'B');
    assert(vA.text === 'My Team 3 : 1 Enemy' && vA.seriesText === 'Series 2-1', `${label}: view A ${JSON.stringify(vA)}`);
    assert(vB.text === 'My Team 1 : 3 Enemy' && vB.seriesText === 'Series 1-2' && vB.myName === 'Crimson', `${label}: view B ${JSON.stringify(vB)}`);
    assert(S.scoreView({ A: 0, B: 0 }, S.createSeries(), 'A').seriesText === '', `${label}: no series before first game`);
    assert(S.TEAM_NAMES.A === 'Azure' && S.TEAM_NAMES.B === 'Crimson', `${label}: team names`);
    console.log(`ok A ${label} rules`);
  }
}

// ---------------------------------------------------------------- B
function mkMatch(n = 2) {
  const mode = n === 2 ? '1v1' : '2v2';
  const room = { code: 'TEST', mode, mapId: 'flatlands', players: Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}`, tankId: 'bulwark' })), series: score.createSeries() };
  const sent = [];
  const m = new Match(room, (msg) => sent.push(msg));
  return { m, room, sent };
}
function flatten(m, y = 500) { for (let x = 0; x < m.terrain.length; x++) m.terrain[x] = y; for (const p of m.players) { p.y = y - 10; } }

function phaseServer() {
  // Normal KO: A (slot 0) shell kills B (slot 1)
  {
    const { m } = mkMatch();
    flatten(m);
    const v = m.players[1];
    v.hp = 1;
    m._explodeAt(v.x, 500, 40, 300, 0);
    const snap = m.snapshot();
    assert(!v.alive && eq(snap.score, { A: 1, B: 0 }), `normal KO score ${JSON.stringify(snap.score)}`);
    assert(snap.events.some((e) => e.kind === 'score' && e.scoredBy === 'A'), 'score event');
    console.log('ok B normal KO → A', JSON.stringify(snap.score));
  }
  // Self KO: A kills itself → B scores
  {
    const { m } = mkMatch();
    flatten(m);
    const me = m.players[0];
    me.hp = 1;
    m._explodeAt(me.x, 500, 40, 300, 0);
    m._checkWin('ko');
    const snap = m.snapshot();
    assert(!me.alive && eq(snap.score, { A: 0, B: 1 }), `self KO score ${JSON.stringify(snap.score)}`);
    assert(snap.over && snap.winnerTeam === 'B', 'self KO ends match for B');
    console.log('ok B self KO → B', JSON.stringify(snap.score));
  }
  // Burial: wide pit under B (slot 1); a harmless 0-dmg blast elsewhere settles → buried → A scores
  {
    const { m } = mkMatch();
    flatten(m, 400);
    const v = m.players[1];
    const X = Math.round(v.x);
    for (let x = X - 200; x <= X + 200; x++) m.terrain[x] = 490; // wide unclimbable pit (pit-test shape)
    m._explodeAt(m.players[0].x, 400, 10, 0, 1);
    const snap = m.snapshot();
    assert(!v.alive, 'victim buried');
    assert(snap.events.some((e) => e.kind === 'buried' && e.slot === 1), 'buried event');
    assert(eq(snap.score, { A: 1, B: 0 }), `burial credited to opponent ${JSON.stringify(snap.score)}`);
    console.log('ok B burial (B buried) → A', JSON.stringify(snap.score));
  }
  // Fall: A (slot 0) off the map edge → B scores
  {
    const { m } = mkMatch();
    flatten(m);
    const p = m.players[0];
    p.x = 5;
    require('../shared/physics').stickToGround(p, m.terrain);
    m._checkWin('ko');
    const snap = m.snapshot();
    assert(!p.alive && eq(snap.score, { A: 0, B: 1 }), `fall credited to opponent ${JSON.stringify(snap.score)}`);
    console.log('ok B fall (A) → B', JSON.stringify(snap.score));
  }
  // Friendly fire still off: teammate blast deals 0, no score
  {
    const { m } = mkMatch(4);
    flatten(m);
    const mate = m.players[1]; // 2v2: slots 0,1 = A
    assert(mate.team === 'A', 'slot1 team A');
    mate.hp = 1;
    m._explodeAt(mate.x, 500, 40, 300, 0);
    const snap = m.snapshot();
    assert(mate.alive && mate.hp === 1 && eq(snap.score, { A: 0, B: 0 }), `FF off ${mate.hp} ${JSON.stringify(snap.score)}`);
    console.log('ok B friendly fire off (no damage, no score)');
  }
  // Forfeit: no point; over snapshot carries score + series not recorded
  {
    const { m, room, sent } = mkMatch();
    m.forfeit('p1', 'disconnect');
    const last = sent[sent.length - 1];
    assert(last.over && eq(last.score, { A: 0, B: 0 }) && room.series.games === 0, `forfeit: ${JSON.stringify(last.score)} ${JSON.stringify(room.series)}`);
    console.log('ok B forfeit → no point, no series record');
  }
}

// ---------------------------------------------------------------- C/D
function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), ALLOW_TEST_HOOKS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let ready = false;
    const onData = (b) => { if (!ready && b.toString().includes('listening')) { ready = true; resolve(child); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (c) => { if (!ready) reject(new Error(`server exited ${c}`)); });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}

async function client(name) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  ws.log = [];
  ws.on('message', (d) => ws.log.push(JSON.parse(d.toString())));
  ws.sendj = (o) => ws.send(JSON.stringify(o));
  ws.sendj({ type: 'hello', name });
  return ws;
}
/** Wait until a message matching pred arrives at index >= from. */
async function until(ws, pred, label, ms = 10000, from = 0) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    for (let i = from; i < ws.log.length; i++) if (pred(ws.log[i])) return ws.log[i];
    await wait(20);
  }
  throw new Error(`timeout ${label}`);
}
const mark = (ws) => ws.log.length;

async function startRoomMatch(cs, mode) {
  cs[0].sendj({ type: 'create_room', mode, mapId: 'flatlands' });
  const room = await until(cs[0], (m) => m.type === 'room', 'room');
  for (const c of cs.slice(1)) {
    c.sendj({ type: 'join_room', code: room.code });
    await until(c, (m) => m.type === 'room' && m.code === room.code, 'join');
  }
  await readyAll(cs);
  return room.code;
}
async function readyAll(cs) {
  const ms = cs.map(mark);
  for (const c of cs) c.sendj({ type: 'pick_tank', tankId: 'bulwark' });
  await wait(60);
  for (const c of cs) c.sendj({ type: 'ready', ready: true });
  return Promise.all(cs.map((c, i) => until(c, (m) => m.type === 'match_start', 'match_start', 10000, ms[i])));
}
async function endMatch(cs) {
  const ms = cs.map(mark);
  cs[0].sendj({ type: 'test_end_match' });
  const overs = await Promise.all(cs.map((c, i) => until(c, (m) => m.type === 'state' && m.over, 'over', 8000, ms[i])));
  const rooms = await Promise.all(cs.map((c, i) => until(c, (m) => m.type === 'room' && m.phase === 'over', 'room over', 8000, ms[i])));
  return { overs, rooms };
}
async function rematch(cs) {
  const ms = cs.map(mark);
  for (const c of cs) c.sendj({ type: 'rematch', ready: true });
  await Promise.all(cs.map((c, i) => until(c, (m) => m.type === 'room' && m.phase === 'pick', 'pick', 8000, ms[i])));
  return readyAll(cs);
}

async function phaseWs1v1() {
  const cs = [await client('Ace'), await client('Bee')];
  await startRoomMatch(cs, '1v1');
  // snapshots carry score
  const st = await Promise.all(cs.map((c) => until(c, (m) => m.type === 'state' && m.score, 'state score')));
  assert(st.every((s) => eq(s.score, { A: 0, B: 0 })), 'initial score 0:0');
  let { overs, rooms } = await endMatch(cs);
  assert(overs.every((o) => eq(o.score, overs[0].score) && eq(o.series, overs[0].series)), 'identical over state');
  assert(eq(overs[0].score, { A: 1, B: 0 }), `KO score ${JSON.stringify(overs[0].score)}`);
  assert(overs[0].series.A === 1 && overs[0].series.games === 1, `series 1-0 in over snapshot ${JSON.stringify(overs[0].series)}`);
  assert(rooms.every((r) => r.series && r.series.A === 1), 'room msg carries series');
  console.log('ok C match1 score', JSON.stringify(overs[0].score), 'series', JSON.stringify(overs[0].series));
  const starts = await rematch(cs);
  assert(starts.every((s) => s.series && s.series.A === 1 && eq(s.score, { A: 0, B: 0 })), `rematch start carries series + fresh score ${JSON.stringify(starts[0].series)} ${JSON.stringify(starts[0].score)}`);
  ({ overs } = await endMatch(cs));
  assert(overs.every((o) => o.series.A === 2 && o.series.B === 0 && o.series.games === 2), `series 2-0 ${JSON.stringify(overs[0].series)}`);
  console.log('ok C rematch series 2-0, identical on both clients');
  // Roster change: third client joins? (1v1 full) → instead leave + rejoin
  let m0 = mark(cs[0]);
  cs[1].sendj({ type: 'leave' });
  const afterLeave = await until(cs[0], (m) => m.type === 'room', 'room after leave', 5000, m0);
  assert(afterLeave.series && afterLeave.series.games === 0 && afterLeave.series.A === 0, `leave resets series ${JSON.stringify(afterLeave.series)}`);
  console.log('ok C leave resets series');
  const code = afterLeave.code;
  const c3 = await client('Cee');
  m0 = mark(cs[0]);
  c3.sendj({ type: 'join_room', code });
  const afterJoin = await until(cs[0], (m) => m.type === 'room' && m.players.length === 2, 'room after join', 5000, m0);
  assert(afterJoin.series.games === 0, 'join keeps reset series');
  const cs2 = [cs[0], c3];
  await readyAll(cs2);
  ({ overs } = await endMatch(cs2));
  assert(overs[0].series.A === 1 && overs[0].series.games === 1, `new roster series starts fresh ${JSON.stringify(overs[0].series)}`);
  // Mid-match leave → series reset, not recorded
  await rematch(cs2);
  m0 = mark(cs[0]);
  c3.sendj({ type: 'leave' });
  const o2 = await until(cs[0], (m) => m.type === 'state' && m.over, 'over by leave', 8000, m0);
  const r2 = await until(cs[0], (m) => m.type === 'room', 'room after mid-leave', 8000, m0);
  assert(o2.series.games === 0 && r2.series.games === 0, `mid-match leave resets series ${JSON.stringify(o2.series)} ${JSON.stringify(r2.series)}`);
  assert(eq(o2.score, { A: 0, B: 0 }), `forfeit gives no point ${JSON.stringify(o2.score)}`);
  console.log('ok C mid-match leave resets series (no record, no point)');
  for (const c of [...cs, c3]) c.close();
}

async function phaseWs2v2() {
  const cs = [];
  for (const n of ['W1', 'W2', 'W3', 'W4']) cs.push(await client(n));
  await startRoomMatch(cs, '2v2');
  await wait(300);
  const { overs } = await endMatch(cs);
  assert(overs.every((o) => eq(o.score, overs[0].score) && eq(o.series, overs[0].series)), `4 clients identical: ${overs.map((o) => JSON.stringify(o.score)).join(' ')}`);
  // test hook KOs everyone but slot 0 → teammate (A) + both B → A gets 2 (B foes), B gets 1 (A mate)
  assert(eq(overs[0].score, { A: 2, B: 1 }), `2v2 score ${JSON.stringify(overs[0].score)}`);
  // every state each client received carries the same score sequence (by matchId order)
  const seqs = cs.map((c) => c.log.filter((m) => m.type === 'state' && m.score).map((m) => `${m.score.A}:${m.score.B}`).filter((v, i, a) => i === 0 || a[i - 1] !== v).join(','));
  assert(seqs.every((s) => s === seqs[0]), `score sequences differ ${seqs.join(' | ')}`);
  console.log('ok D 2v2 identical score on 4 clients', JSON.stringify(overs[0].score), 'seq', seqs[0]);
  for (const c of cs) c.close();
}

// ---------------------------------------------------------------- E
const VPS = [
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
  { width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: true },
  { width: 667, height: 375, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: true },
  { width: 1920, height: 1080 },
];
const pageErrors = [];
async function newPage(browser, label, vp) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`[${label}] ${e.message || e}`));
  if (vp.isMobile) await page.emulate({ viewport: vp, userAgent: PHONE_UA });
  else await page.setViewport(vp);
  await page.goto(URL, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => !!window.__boundshot);
  page.__ctx = ctx;
  return page;
}
async function shot(page, name) {
  try { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `score-${name}.png`) }); } catch (_) { /* ignore */ }
}

const OBSTACLES = ['.hud-center', '#hud-delay-rail', '#hud-team-a', '#hud-team-b', '#weapon-row .weapon-chip, #weapon-row button',
  '#item-row button', '#touch-items button', '#touch-pad .touch-btn', '#move-gauge-wrap', '#power-bar-wrap', '.hud-bottom .aim-readout, .hud-bottom > div:first-child',
  '#controls-hint', '#btn-mute', '#build-badge', '#combat-popups'];
const geom = (page) => page.evaluate((OBS) => {
  window.__boundshot.relayoutHud();
  const R = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
  const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' && el.getBoundingClientRect().width > 0;
  const panel = document.getElementById('hud-score');
  const obs = [];
  for (const sel of OBS) for (const el of document.querySelectorAll(sel)) if (vis(el) && el !== panel && !el.contains(panel)) obs.push([sel, R(el)]);
  const b = window.__boundshot.getBannerRect();
  obs.push(['banner', { l: b.left, t: b.top, r: b.right, b: b.bottom }]);
  return { panel: vis(panel) ? R(panel) : null, cls: panel.className, text: panel.getAttribute('aria-label'), obs, vp: [innerWidth, innerHeight], touch: document.body.classList.contains('touch-ui') || !document.getElementById('touch-pad').classList.contains('hidden') };
}, OBSTACLES);
const ov = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;
function checkLayout(g, label) {
  assert(g.panel, `${label}: score panel not visible`);
  const hits = g.obs.filter(([, r]) => ov(g.panel, r)).map(([s, r]) => `${s}@${Math.round(r.l)},${Math.round(r.t)}-${Math.round(r.r)},${Math.round(r.b)}`);
  assert(hits.length === 0, `${label}: panel ${JSON.stringify(g.panel)} overlaps ${hits.join(' ')}`);
  assert(g.panel.l >= 0 && g.panel.t >= 0 && g.panel.r <= g.vp[0] && g.panel.b <= g.vp[1], `${label}: panel off-screen`);
  console.log(`ok E ${label}: panel [${Math.round(g.panel.l)},${Math.round(g.panel.t)}-${Math.round(g.panel.r)},${Math.round(g.panel.b)}] ${g.cls.includes('prominent') ? 'prominent' : 'compact'} "${g.text}" vs ${g.obs.length} obstacles — 0 overlaps${g.touch ? ' (touch-ui)' : ''}`);
}

async function phaseLayoutAi(browser) {
  for (const vp of VPS) {
    const label = `vsAI ${vp.width}x${vp.height}`;
    const page = await newPage(browser, label, vp);
    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bulwark', mapId: 'flatlands' }));
    await page.waitForFunction(() => window.__boundshot.getState() === 'playing');
    await page.waitForFunction(() => /your turn/i.test(window.__boundshot.getMessageBanner()), { timeout: 15000 });
    await wait(150);
    const g = await geom(page);
    assert(g.cls.includes('compact') && g.text.startsWith('My Team 0 : 0 Enemy'), `${label}: compact 0:0 (${g.cls} / ${g.text})`);
    checkLayout(g, label);
    await shot(page, `ai-${vp.width}x${vp.height}`);
    // Local sim scores with the shared rule: KO the CPU (A scores), then self KO path on a 2nd match
    if (vp.width === 1280) {
      await page.evaluate(() => { const B = window.__boundshot; B.setHp(1, 0); const p = B.getPlayers()[1]; p.alive = false; });
      await page.waitForFunction(() => window.__boundshot.getScore().score.A === 1, { timeout: 5000 });
      await page.evaluate(() => window.__boundshot.passTurn());
      await page.waitForFunction(() => window.__boundshot.getState() === 'over', { timeout: 8000 });
      await page.waitForFunction(() => !document.getElementById('screen-over').classList.contains('hidden'), { timeout: 5000 });
      const over = await page.$eval('#over-score', (el) => el.textContent);
      assert(/My Team 1\s*:\s*0 Enemy/.test(over), `vs-AI over score "${over}"`);
      console.log(`ok E vsAI local KO → My Team 1 : 0, over screen "${over.trim()}"`);
      await shot(page, 'ai-over');
      // self KO / burial credited to opponent in the local sim
      await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bulwark', mapId: 'flatlands' }));
      await page.waitForFunction(() => window.__boundshot.getState() === 'playing');
      await page.evaluate(() => { const p = window.__boundshot.getPlayers()[0]; p.hp = 0; p.alive = false; });
      await page.waitForFunction(() => { const s = window.__boundshot.getScore(); return s.score.B === 1 && s.score.A === 0; }, { timeout: 5000 });
      console.log('ok E vsAI local self/burial-style KO of P1 → Enemy 1');
    }
    await page.__ctx.close();
  }
}

async function phaseLayoutOnline(browser) {
  for (const vp of VPS) {
    const label = `3v3 ${vp.width}x${vp.height}`;
    const bots = [];
    for (let i = 0; i < 5; i++) bots.push(await client(`Bot${i}`));
    bots[0].sendj({ type: 'create_room', mode: '3v3', mapId: 'flatlands' });
    const room = await until(bots[0], (m) => m.type === 'room', 'room');
    for (const c of bots.slice(1)) { c.sendj({ type: 'join_room', code: room.code }); await until(c, (m) => m.type === 'room' && m.code === room.code, 'join'); }
    const page = await newPage(browser, label, vp);
    await page.evaluate(() => document.getElementById('btn-online').click());
    await page.waitForFunction(() => !document.getElementById('screen-lobby').classList.contains('hidden'));
    await wait(400);
    await page.evaluate((code) => { document.getElementById('join-code').value = code; document.getElementById('btn-join-room').click(); }, room.code);
    const readyPage = async () => {
      await page.waitForFunction(() => document.querySelectorAll('#online-tank-grid .tank-card').length > 0 && !document.getElementById('screen-online-pick').classList.contains('hidden'), { timeout: 10000 });
      await page.evaluate(() => document.querySelector('#online-tank-grid .tank-card').click());
      await page.waitForFunction(() => !document.getElementById('btn-online-ready').disabled);
      await page.evaluate(() => document.getElementById('btn-online-ready').click());
    };
    const ms = bots.map(mark);
    for (const c of bots) c.sendj({ type: 'pick_tank', tankId: 'bulwark' });
    await wait(60);
    for (const c of bots) c.sendj({ type: 'ready', ready: true });
    await readyPage();
    await Promise.all(bots.map((c, i) => until(c, (m) => m.type === 'match_start', 'start', 10000, ms[i])));
    await page.waitForFunction(() => window.__boundshot.getState() === 'playing', { timeout: 10000 });
    // Match 1 over (bot slot 0 = Azure wins; page is slot 5 = Crimson)
    bots[0].sendj({ type: 'test_end_match' });
    await page.waitForFunction(() => !document.getElementById('screen-over').classList.contains('hidden'), { timeout: 10000 });
    const over = await page.$eval('#over-score', (el) => el.textContent.replace(/\s+/g, ' ').trim());
    // test hook KOs slots 1..5: Azure lost 2 (Crimson +2), Crimson lost 3 (Azure +3). Page is Crimson.
    assert(/My Team 2 : 3 Enemy/.test(over) && /Series 0-1/.test(over), `${label}: over screen "${over}"`);
    if (vp.width === 1280) { await shot(page, `3v3-over-${vp.width}x${vp.height}`); console.log(`ok E ${label} match-over "${over}"`); }
    // Rematch → series line visible in prominent panel
    const ms2 = bots.map(mark);
    for (const c of bots) c.sendj({ type: 'rematch', ready: true });
    await page.evaluate(() => document.getElementById('btn-rematch').click());
    await Promise.all(bots.map((c, i) => until(c, (m) => m.type === 'room' && m.phase === 'pick', 'pick', 10000, ms2[i])));
    const ms3 = bots.map(mark);
    for (const c of bots) c.sendj({ type: 'ready', ready: true });
    await readyPage();
    await Promise.all(bots.map((c, i) => until(c, (m) => m.type === 'match_start', 'start2', 10000, ms3[i])));
    await page.waitForFunction(() => window.__boundshot.getState() === 'playing', { timeout: 10000 });
    await wait(400);
    const g = await geom(page);
    assert(g.cls.includes('prominent') && /My Team 0 : 0 Enemy · Series 0-1/.test(g.text), `${label}: prominent + series (${g.cls} / ${g.text})`);
    checkLayout(g, label);
    // banner check while the turn banner is actually showing
    await shot(page, `3v3-${vp.width}x${vp.height}`);
    await page.__ctx.close();
    for (const c of bots) c.close();
  }
}

(async () => {
  let server = null;
  let browser = null;
  let ok = false;
  try {
    await phaseShared();
    phaseServer();
    server = await startServer();
    await phaseWs1v1();
    await phaseWs2v2();
    browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
    await phaseLayoutAi(browser);
    await phaseLayoutOnline(browser);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    console.log('TEAM SCORE TEST PASS');
    ok = true;
  } catch (e) {
    console.error('TEAM SCORE TEST FAIL:', e && e.stack || e);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) server.kill();
    process.exit(ok ? 0 : 1);
  }
})();
