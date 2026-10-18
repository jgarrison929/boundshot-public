'use strict';
/**
 * Slice 5: pick screens (local + online) fit all tanks at phone landscape
 * sizes — no card clipped by the viewport / panel, no overlapping cards.
 * Screenshots → /workspace/boundshot-pick-shots/pick-*.png
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');
const WebSocket = require('ws');
const { TANKS } = require('../shared/tanks');

const PORT = 3793;
const SHOTS = process.env.SHOTS || '/workspace/boundshot-pick-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = path.join(__dirname, '..');
const SIZES = [[844, 390], [667, 375]];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const on = (b) => { if (b.toString().includes('listening')) resolve(child); };
    child.stdout.on('data', on); child.stderr.on('data', on);
    setTimeout(() => reject(new Error('server start timeout')), 8000);
  });
}

/** Cards fully inside viewport after scrolling the panel; pairwise no overlap; text not clipped. */
async function checkGrid(page, gridId) {
  return page.evaluate((gid) => {
    const grid = document.getElementById(gid);
    const cards = [...grid.querySelectorAll('.tank-card')];
    const issues = [];
    const vw = window.innerWidth;
    // Scroll each card into view; it must fit in the viewport at once (no clipping)
    const rects = cards.map((c) => c.getBoundingClientRect());
    const gridRect = grid.getBoundingClientRect();
    rects.forEach((r, i) => {
      if (r.left < -0.5 || r.right > vw + 0.5) issues.push(`card ${i} off-screen x (${r.left}-${r.right})`);
      if (r.height > window.innerHeight) issues.push(`card ${i} taller than viewport`);
      for (let j = i + 1; j < rects.length; j++) {
        const q = rects[j];
        if (r.left < q.right - 0.5 && q.left < r.right - 0.5 && r.top < q.bottom - 0.5 && q.top < r.bottom - 0.5) issues.push(`cards ${i}/${j} overlap`);
      }
      const card = cards[i];
      for (const el of card.children) {
        if (el.scrollWidth > el.clientWidth + 1) issues.push(`card ${i} ${el.className} text clipped`);
        const er = el.getBoundingClientRect();
        if (er.right > r.right + 0.5 || er.bottom > r.bottom + 0.5) issues.push(`card ${i} ${el.className || el.tagName} overflows card`);
      }
    });
    // whole grid must be visible without page scroll (all tanks shown)
    if (gridRect.bottom > window.innerHeight + 0.5 || gridRect.top < -0.5) issues.push(`grid not fully visible (${Math.round(gridRect.top)}-${Math.round(gridRect.bottom)} vs ${window.innerHeight})`);
    // the whole pick panel (title, status, map row, buttons) must fit on screen
    const panel = grid.closest('.pick-panel').getBoundingClientRect();
    if (panel.top < -0.5 || panel.bottom > window.innerHeight + 0.5) issues.push(`panel clipped (${Math.round(panel.top)}-${Math.round(panel.bottom)} vs ${window.innerHeight})`);
    return { count: cards.length, issues };
  }, gridId);
}

/** Raw ws guest: hello + join_room (retried — a join before the room exists is dropped). */
function wsGuest(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    ws.once('open', () => { ws.send(JSON.stringify({ type: 'hello', name })); resolve(ws); });
    ws.once('error', reject);
  });
}

/** Host creates a `mode` room in the browser; n-1 ws guests fill it → online pick. */
async function onlinePick(page, mode, n) {
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0' });
  await page.click('#btn-online');
  await wait(300);
  await page.$eval(`.mode-btn[data-mode="${mode}"]`, (b) => b.click());
  await page.$eval('#btn-create-room', (b) => b.click());
  await page.waitForFunction(() => /^[A-Z0-9]{3,}$/.test((document.getElementById('room-code-display')?.textContent || '').trim()), { timeout: 8000 });
  const code = await page.$eval('#room-code-display', (el) => el.textContent.trim());
  const guests = [];
  for (let i = 1; i < n; i++) {
    const g = await wsGuest(`Guest${i}`);
    g.send(JSON.stringify({ type: 'join_room', code }));
    guests.push(g);
    await wait(150);
  }
  const close = () => guests.forEach((g) => { try { g.close(); } catch (_) {} });
  try {
    await page.waitForFunction((want) => document.querySelectorAll('#online-tank-grid .tank-card').length > 0
      && !document.getElementById('screen-online-pick').classList.contains('hidden')
      && document.querySelectorAll('#online-peers .peer').length === want, { timeout: 10000 }, n);
  } catch (e) {
    await page.screenshot({ path: path.join(SHOTS, `debug-${mode}.png`) });
    close();
    throw new Error(`online ${mode} pick never opened (room ${code})`);
  }
  await wait(300);
  const r = await checkGrid(page, 'online-tank-grid');
  r.peers = await page.$$eval('#online-peers .peer', (els) => els.length);
  r.close = close;
  return r;
}

/** v1.12.1: the pick screen's Back link must sit fully inside the viewport (it clipped at 844x390). */
async function checkBack(page) {
  return page.evaluate(() => {
    const b = document.getElementById('btn-pick-back');
    if (!b) return ['Back link missing'];
    const r = b.getBoundingClientRect();
    const out = [];
    if (r.width < 1 || r.height < 1) out.push('Back link not rendered');
    if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) {
      out.push(`Back link clipped (${Math.round(r.left)},${Math.round(r.top)})-(${Math.round(r.right)},${Math.round(r.bottom)}) vs ${innerWidth}x${innerHeight}`);
    }
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    if (!hit || !(hit === b || b.contains(hit))) out.push('Back link covered by another element');
    return out;
  });
}

/** Emulated phones (DPR 2/3, mobile UA, landscape) — the Playtest run that clipped Back. */
async function emulatedBack(browser, w, h, dpr) {
  const page = await browser.newPage();
  await page.emulate({ viewport: { width: w, height: h, isMobile: true, hasTouch: true, deviceScaleFactor: dpr, isLandscape: true },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0' });
  await page.$eval('#btn-vs-ai', (b) => b.click());
  await wait(300);
  const issues = (await checkGrid(page, 'tank-grid')).issues.concat(await checkBack(page));
  await page.screenshot({ path: path.join(SHOTS, `pick-local-emulated-${w}x${h}@${dpr}x.png`) });
  await page.close();
  return issues;
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const server = await startServer();
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
  let fail = 0;
  try {
    for (const [w, h] of SIZES) {
      const page = await browser.newPage();
      await page.setViewport({ width: w, height: h, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
      await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0' });
      await page.click('#btn-vs-ai');
      await wait(300);
      const local = await checkGrid(page, 'tank-grid');
      local.issues.push(...await checkBack(page));
      await page.screenshot({ path: path.join(SHOTS, `pick-local-${w}x${h}.png`) });
      console.log(`${w}x${h} local: ${local.count} cards`, local.issues.length ? local.issues : 'OK');
      if (local.count !== TANKS.length || local.issues.length) fail++;
      // hotseat: Player 2's pick step (longer title) keeps Back on-screen too
      await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0' });
      await page.$eval('#btn-vs-friend', (b) => b.click());
      await wait(300);
      await page.$eval('#tank-grid .tank-card', (b) => b.click());
      await wait(300);
      const p2 = (await checkGrid(page, 'tank-grid')).issues.concat(await checkBack(page));
      await page.screenshot({ path: path.join(SHOTS, `pick-hotseat-p2-${w}x${h}.png`) });
      console.log(`${w}x${h} hotseat P2 pick + Back:`, p2.length ? p2 : 'OK');
      if (p2.length) fail++;

      // v1.12.0 in-match HUD: mute button clear of the Crimson card, ORDER rail clear of the Azure card
      for (const touch of [true, false]) {
        const hp = await browser.newPage();
        await hp.setViewport({ width: w, height: h, isMobile: touch, hasTouch: touch, deviceScaleFactor: 1 });
        await hp.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0' });
        await hp.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'walker', mapId: 'meadows' }));
        await wait(700);
        const hud = await hp.evaluate(() => {
          const R = (sel) => { const e = document.querySelector(sel); if (!e || getComputedStyle(e).display === 'none') return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
          return { mute: R('#btn-mute'), a: R('#hud-team-a'), b: R('#hud-team-b'), titleB: R('#hud-team-b .hud-team-title'), rail: R('#hud-delay-rail'), center: R('.hud-center'), score: R('#hud-score') };
        });
        const ov = (x, y) => x && y && x.l < y.r - 0.5 && y.l < x.r - 0.5 && x.t < y.b - 0.5 && y.t < x.b - 0.5;
        const issues = [];
        for (const [n1, n2] of [['mute', 'b'], ['mute', 'titleB'], ['mute', 'score'], ['rail', 'a'], ['rail', 'center'], ['a', 'center'], ['b', 'center']]) {
          if (ov(hud[n1], hud[n2])) issues.push(`${n1} overlaps ${n2}`);
        }
        if (!hud.rail || !hud.a || !hud.b || !hud.mute) issues.push('HUD element missing');
        await hp.screenshot({ path: path.join(SHOTS, `hud-${w}x${h}${touch ? '-touch' : ''}.png`) });
        console.log(`${w}x${h} HUD${touch ? ' touch' : ''}:`, issues.length ? issues : 'OK');
        if (issues.length) fail++;
        await hp.close();
      }
      for (const [mode, n] of [['1v1', 2], ['3v3', 6]]) {
        const online = await onlinePick(page, mode, n);
        await page.screenshot({ path: path.join(SHOTS, mode === '1v1' ? `pick-online-${w}x${h}.png` : `pick-online-${mode}-${w}x${h}.png`) });
        console.log(`${w}x${h} online ${mode}: ${online.count} cards, ${online.peers} peers`, online.issues.length ? online.issues : 'OK');
        if (online.count !== TANKS.length || online.peers !== n || online.issues.length) fail++;
        online.close();
      }
      await page.close();
    }
    for (const [w, h] of SIZES) {
      for (const dpr of [2, 3]) {
        const issues = await emulatedBack(browser, w, h, dpr);
        console.log(`${w}x${h}@${dpr}x emulated local pick + Back:`, issues.length ? issues : 'OK');
        if (issues.length) fail++;
      }
    }
  } finally {
    await browser.close();
    server.kill();
  }
  if (fail) { console.error(`pick-layout-test: ${fail} FAILED`); process.exit(1); }
  console.log('pick-layout-test: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
