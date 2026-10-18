'use strict';
/**
 * v1.10.2 hotfix regression (Puppeteer, local server): CPU must never bury itself.
 *
 * Wide-rim pit: shaft floor 700 where |x-cpuX|<=4, rim 600 out to ±184 (Playtest repro,
 * screenshots hotfix-auto-01-pit-pit2/pitu4). Any crater then settles the CPU onto a rim
 * it can't climb out of → "CPU · Bulwark — Buried!" with 0 blast damage. Bulwark CPU,
 * seeds 2/22/33/44 (+1 unseeded flatlands run). P1 PASSes; the CPU must PASS or fire a
 * shot that leaves it alive (not buried), turn returns to P1, 0 page errors.
 *
 * Env: ROOT (repo to serve, default ..), CHROME. Screenshots → /tmp/boundshot-shots/hotfix1102-*.png
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const PORT = 3804;
const SHOTS = process.env.HOTFIX_SHOTS || '/tmp/boundshot-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = process.env.ROOT || path.join(__dirname, '..');
const URL = `http://127.0.0.1:${PORT}/`;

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

const MULBERRY = (seed) => `(() => { let a = ${seed} >>> 0; Math.random = function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })()`;

const S = (page) => page.evaluate(() => {
  const B = window.__boundshot;
  return {
    state: B.getState(), cur: B.getCurrent(), waiting: B.isWaiting(), banner: B.getMessageBanner(),
    lastPass: B.getLastPassSlot(), aiShots: B.getAiShotLog().length,
    players: B.getPlayers().map((p) => ({ hp: p.hp, alive: p.alive, x: p.x, delay: p.delay | 0 })),
    blasts: B.getBlastLog().map((b) => ({ owner: b.owner, x: b.x, hits: b.hits.map((h) => ({ slot: h.slot, dmg: h.dmg })) })),
  };
});

async function trial(browser, t, errors) {
  const label = `seed${t.seed ?? 'none'}-${t.map}${t.tag ? '-' + t.tag : ''}`;
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`[${label}] ${e.message || e}`));
  await page.setViewport({ width: 1280, height: 720 });
  await page.goto(URL, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => !!window.__boundshot);
  if (t.seed != null) await page.evaluate(MULBERRY(t.seed));
  await page.evaluate((m) => window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bulwark', mapId: m }), t.map);
  await page.waitForFunction(() => window.__boundshot.getState() === 'playing');
  const t0w = Date.now();
  while (Date.now() - t0w < 30000) {
    const s = await S(page);
    if (s.cur === 0 && !s.waiting) break;
    await wait(80);
  }
  const geo = await page.evaluate((fixX) => {
    const B = window.__boundshot; const T = B.getTerrain(); const ps = B.getPlayers(); const c = ps[1]; const me = ps[0];
    const cx = Math.round(Math.max(200, Math.min(T.length - (fixX != null ? 186 : 200), fixX != null ? fixX : c.x)));
    for (let x = Math.max(0, cx - 184); x <= Math.min(T.length - 1, cx + 184); x++) T[x] = Math.abs(x - cx) <= 4 ? 700 : 600;
    B.placeTank(1, cx);
    if (Math.abs(me.x - cx) < 300) B.placeTank(0, cx < T.length / 2 ? cx + 550 : cx - 550);
    B.clearBlastLog(); B.clearAiShotLog();
    ps[1].delay = ps[0].delay | 0;
    return { cx, hp: ps[1].hp };
  }, t.cx != null ? t.cx : null);
  // v1.12.0: two P1 PASS cycles — Playtest's repro passes on CPU turn 1 and fires
  // (burying itself) on turn 2, so one cycle is not enough.
  const cycles = t.cycles || 2;
  for (let cyc = 0; cyc < cycles; cyc++) {
    if (cyc > 0) {
      const ok = await page.evaluate(() => {
        const B = window.__boundshot; const ps = B.getPlayers();
        if (B.getState() !== 'playing' || B.getCurrent() !== 0) return false;
        B.clearBlastLog(); B.clearAiShotLog(); ps[1].delay = ps[0].delay | 0; return true;
      });
      if (!ok) break;
    }
    await page.keyboard.press('KeyP');
    const t0 = Date.now();
    let sawCpu = false; let back = null; let buriedBanner = false; let last = null; let sawPass = false;
    while (Date.now() - t0 < 25000) {
      const s = await S(page); last = s;
      if (/buried/i.test(s.banner || '')) buriedBanner = true;
      if (s.lastPass === 1 || /CPU passes/.test(s.banner || '')) sawPass = true;
      if (s.state !== 'playing') break;
      if (s.cur === 1) sawCpu = true;
      if (sawCpu && s.cur === 0 && !s.waiting) { back = s; break; }
      await wait(50);
    }
    await wait(300);
    const end = await S(page);
    try { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `hotfix1102-${label}#${cyc + 1}.png`) }); } catch (_) { /* ignore */ }
    const cpu = end.players[1];
    const cpuBlasts = end.blasts.filter((b) => b.owner === 1);
    const outcome = cpuBlasts.length ? `fired (land x=${cpuBlasts.map((b) => b.x)})` : (end.aiShots ? 'fired (off-map, no crater)' : (sawPass ? 'PASS' : 'none'));
    const info = `${label}#${cyc + 1} cx=${geo.cx} sawCpu=${sawCpu} back=${!!back} state=${end.state} outcome=${outcome} cpu hp ${geo.hp}→${cpu.hp} alive=${cpu.alive} buriedBanner=${buriedBanner} banner=${JSON.stringify(end.banner)}`;
    if (!buriedBanner && cpu.alive && sawCpu && back && outcome !== 'none') console.log(`ok ${info}`);
    else await ctx.close();
    assert(!buriedBanner && cpu.alive && cpu.hp > 0, `CPU buried itself: ${info}`);
    assert(sawCpu && back, `turn never came back to P1: ${info}`);
    assert(outcome !== 'none', `CPU neither passed nor fired: ${info}`);
  }
  await ctx.close().catch(() => {});
}

(async () => {
  const server = await startServer();
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'] });
  const errors = [];
  let fail = 0;
  const trials = [
    { seed: 2, map: 'meadows' }, { seed: 22, map: 'meadows' }, { seed: 33, map: 'canyon' },
    { seed: 44, map: 'meadows' }, { seed: null, map: 'flatlands' },
  ];
  // v1.12.0: unseeded loop (Playtest saw ~1 in 16 wide-rim burials) — Bulwark CPU,
  // meadows/flatlands, half pinned at Playtest's x=1213.
  const N = Number(process.env.HOTFIX_UNSEEDED || 32);
  for (let i = 0; i < N; i++) trials.push({ seed: null, map: i % 2 ? 'flatlands' : 'meadows', cx: i % 4 < 2 ? 1213 : null, tag: `u${i + 1}` });
  try {
    for (const t of trials) {
      try { await trial(browser, t, errors); } catch (e) { fail++; console.error(`FAIL ${e.message}`); }
    }
    if (errors.length) { fail++; console.error('page errors', errors); }
  } finally {
    await browser.close().catch(() => {});
    server.kill();
  }
  if (fail) { console.error(`hotfix-1102: ${fail} failure(s)`); process.exit(1); }
  console.log('hotfix-1102: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
