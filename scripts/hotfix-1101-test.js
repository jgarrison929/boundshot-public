'use strict';
/**
 * v1.10.1 hotfix regression (Puppeteer, local server).
 *
 *   A. vs-AI pit freeze: CPU in a dug shaft (terrain 700 where |x-cpuX|<=4, 600 out
 *      to ±44) has no safe shot → solveAIPlan PASSes. Seeds 22/33/44 (Playtest repro).
 *      CPU must PASS (+200, no blast), turn returns, timer keeps ticking, 0 page errors.
 *   B. "Your turn!" banner sits below the measured wind/turn panel at 1280x720,
 *      1366x768, 844x390 (phone), incl. after a live resize.
 *   C. MOVE gauge overlaps no weapon chip / item button / readout / hint / touch control
 *      at 1280x720 and 844x390; stays under the power bar while charging.
 *   D. Held P (keydown repeat:true) never passes a second time.
 *   E. vs-AI: PASS and 'Time up! (PASS)' banners hold ~800 ms before 'CPU is aiming…'.
 *   F. PASS tag on the ORDER rail clears when the passer next fires.
 *   G. Phone 844x390: weapon row sits in a fixed one-line slot — no chip overlaps the
 *      aim/move pad, PASS / CANCEL / FIRE or the touch items, for every tank, with the
 *      hint shown + dismissed (old one-line / wrapped states), and while charging.
 *   H. Long-press: contextmenu on touch controls is preventDefault'ed; callout/select off.
 *
 * Env: ROOT (repo to serve, default ..), CHROME. Screenshots → /tmp/boundshot-shots/hotfix-*.png
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const PORT = 3803;
const SHOTS = '/tmp/boundshot-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = process.env.ROOT || path.join(__dirname, '..');
const URL = `http://127.0.0.1:${PORT}/`;
const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assert failed'); }

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let ready = false;
    const onData = (buf) => { if (!ready && buf.toString().includes('listening')) { ready = true; resolve(child); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { if (!ready) reject(new Error(`server exited ${code}`)); });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}

const pageErrors = [];
async function newPage(browser, label, vp = { width: 1280, height: 720 }) {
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
async function closePage(page) { await page.__ctx.close(); }
async function shot(page, name) {
  try { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `hotfix-${name}.png`) }); } catch (_) { /* ignore */ }
}

const S = (page) => page.evaluate(() => {
  const B = window.__boundshot;
  return {
    state: B.getState(), cur: B.getCurrent(), waiting: B.isWaiting(), banner: B.getMessageBanner(),
    lastPass: B.getLastPassSlot(), turnTime: B.getTurnTime(),
    players: B.getPlayers().map((p) => ({ hp: p.hp, delay: p.delay | 0, alive: p.alive, x: p.x })),
    blasts: B.getBlastLog().map((b) => ({ owner: b.owner, hits: b.hits.map((h) => ({ slot: h.slot, dmg: h.dmg })) })),
    railPass: [...document.querySelectorAll('#hud-delay-rows .delay-rail-row')].filter((r) => r.querySelector('.delay-pass')).map((r) => +r.dataset.slot),
  };
});

// These phases check banners, PASS and layout, not damage. While we wait for the turn to come back the
// CPU keeps firing at P1; with real damage a few lucky CPU hits used to KO P1, end the match and fail the
// run with "match left playing: over" (flaky). Keep both tanks at full HP while waiting so the match can
// only end if the game itself is broken.
const keepAlive = (page) => page.evaluate(() => {
  const B = window.__boundshot;
  B.getPlayers().forEach((p, i) => { if (p.alive && p.hp < p.maxHp) B.setHp(p.maxHp, i); });
});

async function untilMyTurn(page, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await keepAlive(page);
    const s = await S(page);
    if (s.state !== 'playing') {
      throw new Error(`match left playing: ${s.state} (players ${JSON.stringify(s.players)}, banner ${JSON.stringify(s.banner)})`);
    }
    if (s.cur === 0 && !s.waiting) return s;
    await wait(80);
  }
  throw new Error('timeout waiting for P1 turn');
}

async function startAi(page, p2 = 'bulwark', mapId = 'flatlands') {
  await page.evaluate((b, m) => window.__boundshot.startAiMatch({ p1: 'heavy', p2: b, mapId: m }), p2, mapId);
  await page.waitForFunction(() => window.__boundshot.getState() === 'playing');
  await wait(200);
  return untilMyTurn(page);
}

const MULBERRY = (seed) => `(() => { let a = ${seed} >>> 0; Math.random = function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })()`;

// ---------------------------------------------------------------- A
async function phasePit(browser) {
  const trials = [
    { seed: 22, map: 'meadows', cpu: 'heavy' },
    { seed: 33, map: 'canyon', cpu: 'scout' },
    { seed: 44, map: 'meadows', cpu: 'bounce' },
  ];
  for (const t of trials) {
    const label = `pit${t.seed}`;
    const page = await newPage(browser, label);
    await page.evaluate(MULBERRY(t.seed));
    await startAi(page, t.cpu, t.map);
    // Playtest repro: shaft floor 700 where |x-cpuX|<=hw, rim (700-D) out to ±(hw+40);
    // first geometry is hw 4 / D 100 (=600, ±44); escalate like the Playtest script
    // until no safe CPU candidate exists (seed 44 needs hw 2 / D 92).
    let geo = null;
    for (const [hw, D] of [[4, 100], [3, 96], [2, 92], [3, 88], [2, 84], [4, 110]]) {
      geo = await page.evaluate((hw2, D2) => {
        const B = window.__boundshot; const T = B.getTerrain(); const c = B.getPlayers()[1]; const me = B.getPlayers()[0];
        const cx = Math.round(c.x); const F = 700; const rim = F - D2;
        for (let x = Math.max(0, cx - hw2 - 40); x <= Math.min(T.length - 1, cx + hw2 + 40); x++) T[x] = Math.abs(x - cx) <= hw2 ? F : rim;
        B.placeTank(1, cx);
        if (Math.abs(me.x - cx) < 250) B.placeTank(0, cx < T.length / 2 ? cx + 500 : cx - 500);
        // v1.12.0: the CPU may pick slot 2 (or Haymaker) live, so "no safe shot" must
        // hold for every weapon it could fire, not just slot 1.
        const slot0 = c.weaponSlot;
        const slots = [1].concat((c.ammo2 | 0) > 0 ? [2] : [], c.haymakerMeter >= 100 ? ['haymaker'] : []);
        let nullPlans = 4;
        for (const ws of slots) {
          c.weaponSlot = ws;
          nullPlans = Math.min(nullPlans, [0, 1, 2, 3].map(() => B.planAIShot(1)).filter((p) => p == null).length);
        }
        c.weaponSlot = slot0;
        return { cx, hw: hw2, D: D2, nullPlans };
      }, hw, D);
      if (geo.nullPlans === 4) break;
    }
    await page.evaluate(() => {
      const B = window.__boundshot;
      B.clearBlastLog();
      const ps = B.getPlayers(); ps[1].delay = ps[0].delay | 0; // match delays → P1's PASS hands the turn to the CPU
    });
    const s0 = await S(page);
    await page.keyboard.press('KeyP');
    const t0 = Date.now();
    let sawCpu = false; let back = null; let gapCpuTurn = null; const banners = new Set();
    while (Date.now() - t0 < 20000) {
      const s = await S(page);
      banners.add(s.banner);
      if (s.cur === 1 && !sawCpu) { sawCpu = true; gapCpuTurn = s.players[1].delay - s.players[0].delay; }
      if (sawCpu && s.cur === 0 && !s.waiting) { back = s; break; }
      await wait(50);
    }
    if (back) await shot(page, `A-pit-seed${t.seed}`);
    const tt1 = await page.evaluate(() => window.__boundshot.getTurnTime());
    await wait(2300);
    const s2 = await S(page);
    const errs = pageErrors.filter((e) => e.startsWith(`[${label}]`));
    const cpuBlasts = (back || s2).blasts.filter((b) => b.owner === 1);
    const info = `seed ${t.seed} ${t.map}/${t.cpu} shaft ±${geo.hw}×${geo.D} nullPlans=${geo.nullPlans}/4 sawCpu=${sawCpu} back=${!!back} lastPass=${back?.lastPass} gap(cpu-me) on CPU turn ${gapCpuTurn} → back ${back ? back.players[1].delay - back.players[0].delay : null} timer ${tt1}→${s2.turnTime} banners=${JSON.stringify([...banners])} errs=${JSON.stringify(errs)}`;
    assert(geo.nullPlans === 4, `CPU should have no safe shot in the shaft: ${info}`);
    assert(sawCpu && back, `turn never came back to P1 (loop frozen?): ${info}`);
    assert(errs.length === 0, `page errors: ${info}`);
    assert(cpuBlasts.length === 0 && back.lastPass === 1, `CPU should PASS: ${info}`);
    const gapBack = back.players[1].delay - back.players[0].delay;
    assert(gapCpuTurn === -200 && gapBack - gapCpuTurn >= 200 && (gapBack - gapCpuTurn) % 200 === 0, `CPU PASS_DELAY applied (gap ${gapCpuTurn}→${gapBack}): ${info}`);
    assert(banners.has('CPU passes…'), `CPU pass banner: ${info}`);
    assert(s2.turnTime < tt1, `game loop alive (timer advances): ${info}`);
    console.log(`ok A pit ${info}`);
    await closePage(page);
  }
}

// ---------------------------------------------------------------- B
const bannerGeom = (page) => page.evaluate(() => {
  const B = window.__boundshot; // no forced relayout: resize / ResizeObserver must keep it current
  const R = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width || r.height ? { l: r.left, t: r.top, r: r.right, b: r.bottom } : null; };
  const b = B.getBannerRect();
  const parts = ['.hud-center', '#wind-gauge', '#turn-info', '#turn-timer', '#hud-mode', '#hud-map-name'].map((s) => [s, R(document.querySelector(s))]).filter((x) => x[1]);
  return { banner: { l: b.left, t: b.top, r: b.right, b: b.bottom }, parts, vp: [innerWidth, innerHeight] };
});
const ov = (a, b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5;
function checkBanner(g, label) {
  const hits = g.parts.filter(([, r]) => ov(g.banner, r)).map(([s]) => s);
  const panelB = Math.max(...g.parts.map(([, r]) => r.b));
  const gap = g.banner.t - panelB;
  assert(hits.length === 0 && gap >= 0, `${label}: banner ${JSON.stringify(g.banner)} overlaps ${hits} (gap ${gap})`);
  assert(g.banner.b <= g.vp[1], `${label}: banner off-screen`);
  console.log(`ok B ${label} banner top ${g.banner.t.toFixed(1)} panel bottom ${panelB.toFixed(1)} gap ${gap.toFixed(1)}px`);
}

async function phaseBanner(browser) {
  for (const vp of [{ width: 1280, height: 720 }, { width: 1366, height: 768 }, { width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: true }]) {
    const label = `${vp.width}x${vp.height}`;
    const page = await newPage(browser, `banner${label}`, vp);
    await startAi(page);
    await page.waitForFunction(() => /your turn/.test(window.__boundshot.getMessageBanner()));
    checkBanner(await bannerGeom(page), label);
    await shot(page, `B-banner-${label}`);
    await closePage(page);
  }
  // Live resize: banner recomputes from the panel
  const page = await newPage(browser, 'bannerResize', { width: 1280, height: 720 });
  await startAi(page);
  for (const vp of [{ width: 1366, height: 768 }, { width: 900, height: 420 }, { width: 1280, height: 720 }]) {
    await page.setViewport(vp);
    await wait(250);
    checkBanner(await bannerGeom(page), `resize→${vp.width}x${vp.height}`);
  }
  await closePage(page);
}

// ---------------------------------------------------------------- C
const gaugeGeom = (page) => page.evaluate(() => {
  const R = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
  const vis = (el) => el && el.offsetParent !== null && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' && el.getBoundingClientRect().width > 0;
  const g = document.getElementById('move-gauge-wrap');
  const pw = document.getElementById('power-bar-wrap');
  const els = [...document.querySelectorAll('#weapon-row .weapon-btn, #item-row .item-btn, .aim-readout, #controls-hint, .touch-btn, .touch-item')].filter(vis);
  return {
    gaugeVis: vis(g), gauge: R(g), power: vis(pw) ? R(pw) : null, vh: innerHeight,
    others: els.map((el) => ({ name: (el.id || el.className.split(' ')[0]) + ' ' + el.textContent.trim().slice(0, 16), r: R(el) })),
  };
});
function checkGauge(g, label) {
  assert(g.gaugeVis, `${label}: gauge visible`);
  const hits = g.others.filter((o) => ov(g.gauge, o.r)).map((o) => o.name);
  assert(hits.length === 0, `${label}: gauge ${JSON.stringify(g.gauge)} overlaps ${JSON.stringify(hits)}`);
  assert(g.gauge.b <= g.vh, `${label}: gauge on-screen`);
  if (g.power) {
    assert(!ov(g.gauge, g.power) && g.gauge.t >= g.power.b - 0.5, `${label}: gauge under power bar ${JSON.stringify({ gauge: g.gauge, power: g.power })}`);
  }
  console.log(`ok C ${label} gauge [${Math.round(g.gauge.l)},${Math.round(g.gauge.t)}→${Math.round(g.gauge.b)}] clear of ${g.others.length} controls${g.power ? ` (power bottom ${Math.round(g.power.b)})` : ''}`);
}
async function phaseGauge(browser) {
  for (const vp of [{ width: 1280, height: 720 }, { width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: true }]) {
    const label = `${vp.width}x${vp.height}`;
    const page = await newPage(browser, `gauge${label}`, vp);
    await startAi(page);
    checkGauge(await gaugeGeom(page), label);
    await shot(page, `C-gauge-${label}`);
    // While charging (power bar visible)
    if (vp.isMobile) {
      const fire = await page.$('#touch-pad .touch-btn[data-act="fire"]');
      const box = await fire.boundingBox();
      await page.touchscreen.touchStart(box.x + box.width / 2, box.y + box.height / 2);
      await wait(250);
      checkGauge(await gaugeGeom(page), `${label} charging`);
      await shot(page, `C-gauge-${label}-charging`);
      await page.touchscreen.touchEnd();
    } else {
      await page.keyboard.down('Space');
      await wait(250);
      checkGauge(await gaugeGeom(page), `${label} charging`);
      await shot(page, `C-gauge-${label}-charging`);
      await page.keyboard.up('Space');
    }
    await closePage(page);
  }
}

// ---------------------------------------------------------------- D/E/F
async function phaseKeysBannersTag(browser) {
  const page = await newPage(browser, 'def');
  await startAi(page);
  const B = (fn, ...a) => page.evaluate(fn, ...a);

  // D: held P — the turn comes straight back (CPU far behind); a repeat keydown must not pass again
  await B(() => { const ps = window.__boundshot.getPlayers(); ps[1].delay = (ps[0].delay | 0) + 900; });
  const rel = (st) => st.players[0].delay - st.players[1].delay; // delays are normalized; compare the gap
  const d0 = rel(await S(page));
  await page.keyboard.down('KeyP');
  await wait(150);
  const d1 = rel(await S(page));
  assert(d1 - d0 === 200 && (await S(page)).cur === 0, `first P passes, turn returns to P1 (${d0}→${d1})`);
  await page.keyboard.down('KeyP'); // puppeteer: repeat:true while held
  await B(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', repeat: true })));
  await wait(200);
  await page.keyboard.up('KeyP');
  const d2 = rel(await S(page));
  assert(d2 === d1, `held P must not chain a 2nd PASS (gap ${d0}→${d1}→${d2})`);
  console.log(`ok D held P → exactly one PASS (gap me-cpu ${d0}→${d1}→${d2})`);

  // F (part 1): P1 passed → PASS tag on slot 0
  let s = await S(page);
  assert(s.lastPass === 0 && s.railPass.includes(0), `PASS tag on passer ${JSON.stringify(s.railPass)}`);

  // E: PASS banner held ~800ms before 'CPU is aiming…'
  async function watchBanner(trigger, first) {
    await trigger();
    const t0 = Date.now(); let tAim = null; let sawFirst = false;
    while (Date.now() - t0 < 2500) {
      const b = await B(() => window.__boundshot.getMessageBanner());
      if (b === first) sawFirst = true;
      if (b === 'CPU is aiming…') { tAim = Date.now() - t0; break; }
      await wait(20);
    }
    return { tAim, sawFirst };
  }
  await B(() => { const ps = window.__boundshot.getPlayers(); ps[1].delay = ps[0].delay | 0; });
  const e1 = await watchBanner(() => page.keyboard.press('KeyP'), 'PASS');
  assert(e1.sawFirst && e1.tAim != null && e1.tAim >= 650, `PASS banner held before CPU banner ${JSON.stringify(e1)}`);
  console.log(`ok E PASS banner held ${e1.tAim}ms before 'CPU is aiming…'`);
  await untilMyTurn(page);
  await B(() => { const ps = window.__boundshot.getPlayers(); ps[1].delay = ps[0].delay | 0; window.__boundshot.setTurnTime(1); });
  const e2 = await watchBanner(async () => {}, 'Time up! (PASS)');
  assert(e2.sawFirst && e2.tAim != null, `Time up banner then CPU ${JSON.stringify(e2)}`);
  // measure hold from the moment 'Time up' appeared
  console.log(`ok E 'Time up! (PASS)' shown, then 'CPU is aiming…' (t=${e2.tAim}ms incl. ≤1s timer)`);
  await untilMyTurn(page);
  // Precise time-up hold: trigger the timeout pass directly
  await B(() => { const ps = window.__boundshot.getPlayers(); ps[1].delay = ps[0].delay | 0; });
  const e3 = await watchBanner(() => B(() => window.__boundshot.passTurn({ timeout: true })), 'Time up! (PASS)');
  assert(e3.sawFirst && e3.tAim != null && e3.tAim >= 650, `Time up banner held ${JSON.stringify(e3)}`);
  console.log(`ok E 'Time up! (PASS)' held ${e3.tAim}ms`);

  // F: P1 is the last passer; on their next action (fire) the tag clears
  s = await untilMyTurn(page);
  assert(s.lastPass === 0 || s.lastPass === 1, 'someone passed');
  if (s.lastPass !== 0) {
    // CPU fired/passed in between; make P1 the last passer again
    await B(() => { const ps = window.__boundshot.getPlayers(); ps[1].delay = (ps[0].delay | 0) + 900; });
    await page.keyboard.press('KeyP');
    await wait(150);
    s = await S(page);
  }
  assert(s.cur === 0 && s.lastPass === 0 && s.railPass.includes(0), `P1 last passer, own turn ${JSON.stringify({ cur: s.cur, lp: s.lastPass, rail: s.railPass })}`);
  await B(() => window.__boundshot.forceFire(50, 0.4));
  await wait(120);
  s = await S(page);
  assert(s.lastPass === null && !s.railPass.includes(0), `PASS tag cleared after passer fires ${JSON.stringify({ lp: s.lastPass, rail: s.railPass })}`);
  await shot(page, 'F-pass-tag-cleared');
  console.log('ok F PASS tag clears on passer\'s next fire');
  await closePage(page);
}

// ---------------------------------------------------------------- G/H
const touchGeom = (page) => page.evaluate(() => {
  const R = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
  const vis = (el) => el && el.offsetParent !== null && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
  const chips = [...document.querySelectorAll('#weapon-row .weapon-btn')].filter(vis).map((el) => ({ name: el.textContent.trim().slice(0, 24), r: R(el) }));
  const controls = [...document.querySelectorAll('#touch-pad .touch-btn, #touch-pad .touch-item')].filter(vis)
    .map((el) => ({ name: el.dataset.act || el.dataset.item || el.className, r: R(el) }));
  const others = [...document.querySelectorAll('.aim-readout, #move-gauge-wrap')].filter(vis).map((el) => ({ name: el.id || el.className, r: R(el) }));
  return { touch: document.body.classList.contains('touch-ui'), row: R(document.getElementById('weapon-row')), chips, controls, others, vw: innerWidth, vh: innerHeight };
});
function checkTouch(g, label, refRow) {
  assert(g.touch, `${label}: touch-ui`);
  assert(g.chips.length >= 3, `${label}: 3 weapon chips`);
  const hits = [];
  for (const c of g.chips) {
    for (const o of [...g.controls, ...g.others]) if (ov(c.r, o.r)) hits.push(`${c.name} × ${o.name}`);
    assert(c.r.l >= 0 && c.r.r <= g.vw && c.r.b <= g.vh, `${label}: chip on-screen ${c.name}`);
  }
  assert(hits.length === 0, `${label}: weapon chips overlap ${JSON.stringify(hits)}`);
  const tops = new Set(g.chips.map((c) => Math.round(c.r.t)));
  assert(tops.size === 1, `${label}: weapon row must stay one line (tops ${[...tops]})`);
  if (refRow) assert(Math.abs(refRow.t - g.row.t) < 0.5 && Math.abs(refRow.l - g.row.l) < 0.5 && Math.abs(refRow.r - g.row.r) < 0.5, `${label}: weapon row slot moved ${JSON.stringify({ refRow, row: g.row })}`);
  const aimU = g.controls.find((o) => o.name === 'aim-up'); const pass = g.controls.find((o) => o.name === 'pass');
  console.log(`ok G ${label}: row [${Math.round(g.row.l)}-${Math.round(g.row.r)}, y${Math.round(g.chips[0].r.t)}-${Math.round(g.chips[0].r.b)}] chips ${g.chips.map((c) => `${Math.round(c.r.l)}-${Math.round(c.r.r)}`).join(' ')} | aim-up r=${Math.round(aimU.r.r)} PASS l=${Math.round(pass.r.l)} — 0 overlaps`);
  return g.row;
}
async function phaseTouchRow(browser) {
  const vp = { width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: true };
  let ref = null;
  for (const tank of ['bulwark', 'heavy', 'scout', 'bounce']) {
    const page = await newPage(browser, `touchrow-${tank}`, vp);
    await page.evaluate((t) => window.__boundshot.startAiMatch({ p1: t, p2: 'bulwark', mapId: 'flatlands' }), tank);
    await page.waitForFunction(() => window.__boundshot.getState() === 'playing');
    await untilMyTurn(page);
    await wait(150);
    const hintShown = await page.evaluate(() => { const h = document.getElementById('controls-hint'); return !!h && !h.classList.contains('hidden'); });
    ref = checkTouch(await touchGeom(page), `${tank} hint ${hintShown ? 'shown' : 'hidden'}`, ref);
    if (tank === 'bulwark') await shot(page, 'G-touch-row-844x390');
    // Wide readout state (was the wrapped layout): LAST angle set, Haymaker meter full, hint dismissed
    await page.evaluate(() => {
      const B = window.__boundshot; B.setHaymakerMeter(100, 0); B.getPlayers()[0].lastAngle = 88; B.dismissMobileHint(); B.refreshTouchUI();
    });
    await wait(250);
    ref = checkTouch(await touchGeom(page), `${tank} wide readout + hint dismissed`, ref);
    // Charging (FIRE held)
    const fire = await page.$('#touch-pad .touch-btn[data-act="fire"]');
    const box = await fire.boundingBox();
    await page.touchscreen.touchStart(box.x + box.width / 2, box.y + box.height / 2);
    await wait(200);
    ref = checkTouch(await touchGeom(page), `${tank} charging`, ref);
    if (tank === 'bounce') await shot(page, 'G-touch-row-844x390-charging');
    await page.touchscreen.touchEnd();
    if (tank === 'bulwark') {
      // H: long-press menus blocked on every touch control
      const h = await page.evaluate(() => {
        const els = [...document.querySelectorAll('#touch-pad .touch-btn, #touch-pad .touch-item, #weapon-row .weapon-btn')];
        const notPrevented = els.filter((el) => {
          const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
          return el.dispatchEvent(ev); // true → not prevented
        }).map((el) => el.dataset.act || el.dataset.item || el.textContent.trim().slice(0, 12));
        const fire = document.querySelector('#touch-pad .touch-btn[data-act="fire"]');
        const cs = getComputedStyle(fire);
        return { n: els.length, notPrevented, userSelect: cs.userSelect || cs.webkitUserSelect, callout: cs.webkitTouchCallout ?? cs.getPropertyValue('-webkit-touch-callout') };
      });
      assert(h.n >= 10 && h.notPrevented.length === 0, `contextmenu must be prevented on touch controls ${JSON.stringify(h)}`);
      assert(h.userSelect === 'none', `user-select none ${JSON.stringify(h)}`);
      console.log(`ok H contextmenu prevented on ${h.n} touch controls; user-select=${h.userSelect} touch-callout=${h.callout || 'n/a in headless'}`);
    }
    await closePage(page);
  }
}

(async () => {
  const server = await startServer();
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'] });
  let code = 0;
  try {
    const only = process.env.ONLY;
    if (!only || only.includes('A')) await phasePit(browser);
    if (!only || only.includes('B')) await phaseBanner(browser);
    if (!only || only.includes('C')) await phaseGauge(browser);
    if (!only || only.includes('D')) await phaseKeysBannersTag(browser);
    if (!only || only.includes('G')) await phaseTouchRow(browser);
    assert(pageErrors.length === 0, `page errors: ${JSON.stringify(pageErrors)}`);
    console.log('HOTFIX 1.10.1 TEST PASS');
  } catch (e) {
    console.error('FAIL', e.message);
    code = 1;
  } finally {
    await browser.close().catch(() => {});
    server.kill();
  }
  process.exit(code);
})();
