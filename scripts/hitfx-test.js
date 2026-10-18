'use strict';
/**
 * Hit FX punch-up smoke: wind gauge, impact floats, shake, mute.
 * Screenshots → /tmp/boundshot-shots/hitfx-*.png
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const PORT = 3788;
const SHOTS = '/tmp/boundshot-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = path.join(__dirname, '..');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ready = false;
    const onData = (buf) => {
      if (!ready && buf.toString().includes('listening')) {
        ready = true;
        resolve(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { if (!ready) reject(new Error(`server exited ${code}`)); });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}

async function shot(page, name) {
  const dest = path.join(SHOTS, name);
  await page.screenshot({ path: dest, fullPage: false });
  console.log('shot', name);
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const server = await startServer();
  let exitCode = 0;
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800'],
    defaultViewport: { width: 1280, height: 720 },
  });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
    await wait(300);
    await shot(page, 'hitfx-01-title.png');

    // Start AI match with Crater (heavy) for big blasts
    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bulwark', mapId: 'meadows' }));
    await wait(500);
    await shot(page, 'hitfx-02-start.png');

    // Strong wind → gale class
    await page.evaluate(() => window.__boundshot.setWind(9));
    await wait(150);
    let windClass = await page.evaluate(() => document.getElementById('wind-gauge')?.className);
    console.log('windClass', windClass);
    await shot(page, 'hitfx-03-wind-gale.png');
    if (!String(windClass).includes('wind-gale')) {
      console.error('FAIL expected wind-gale, got', windClass);
      exitCode = 1;
    } else console.log('OK wind-gale');

    // Deterministic big hit FX on enemy
    await page.evaluate(() => window.__boundshot.forceHitFx(1, 360));
    await wait(80);
    const fx = await page.evaluate(() => ({
      shake: window.__boundshot.getShake(),
      floats: window.__boundshot.getFloating(),
      hurt: window.__boundshot.getPlayers()?.[1]?.hurtFlash,
    }));
    console.log('fx', JSON.stringify(fx));
    await shot(page, 'hitfx-04-hit-flash.png');
    if (!(fx.shake > 8)) { console.error('FAIL weak shake', fx.shake); exitCode = 1; }
    else console.log('OK shake', fx.shake);
    if (!fx.floats?.some((f) => String(f.text).startsWith('-'))) {
      console.error('FAIL no damage float', fx.floats);
      exitCode = 1;
    } else console.log('OK damage float');

    await wait(400);
    await shot(page, 'hitfx-05-float-rise.png');

    // Live smart fire for explosion + whoosh chance
    await page.evaluate(() => window.__boundshot.smartFire());
    await wait(200);
    await shot(page, 'hitfx-06-inflight.png');
    for (let i = 0; i < 25; i++) await wait(100);
    await shot(page, 'hitfx-07-explosion.png');

    // Mute toggle
    const before = await page.evaluate(() => document.getElementById('btn-mute')?.textContent);
    await page.click('#btn-mute');
    await wait(80);
    const mid = await page.evaluate(() => document.getElementById('btn-mute')?.textContent);
    await page.click('#btn-mute');
    await wait(80);
    const after = await page.evaluate(() => document.getElementById('btn-mute')?.textContent);
    console.log('mute', before, mid, after);
    if (mid === before || after !== before) {
      // Accept if icons toggled either way
      if (mid === after) { console.error('FAIL mute did not toggle'); exitCode = 1; }
      else console.log('OK mute toggled');
    } else console.log('OK mute restore');

    // Ensure still in a match for mobile FX shot
    await page.evaluate(() => {
      if (window.__boundshot.getState() !== 'playing') {
        window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bulwark', mapId: 'meadows' });
      }
    });
    await wait(300);
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.evaluate(() => {
      window.__boundshot.refreshTouchUI?.();
      window.__boundshot.setWind(6);
      window.__boundshot.forceHitFx(1, 220);
    });
    await wait(200);
    await shot(page, 'hitfx-08-mobile.png');

    await page.setViewport({ width: 1280, height: 720 });
    await wait(100);
    windClass = await page.evaluate(() => {
      window.__boundshot.setWind(3);
      return {
        cls: document.getElementById('wind-gauge')?.className,
        wind: window.__boundshot.getWind(),
        state: window.__boundshot.getState(),
      };
    });
    console.log('breezy?', JSON.stringify(windClass));
    await shot(page, 'hitfx-09-final.png');
    if (!String(windClass.cls).includes('wind-breezy') && !String(windClass.cls).includes('wind-strong') && !String(windClass.cls).includes('wind-calm')) {
      console.error('FAIL wind class missing', windClass);
      exitCode = 1;
    } else if (!String(windClass.cls).includes('wind-breezy')) {
      console.error('FAIL expected wind-breezy for wind=3', windClass);
      exitCode = 1;
    } else console.log('OK wind-breezy');

    // Quick audio module sanity in page
    const audioOk = await page.evaluate(async () => {
      const mod = await import('/js/audio.js');
      const keys = Object.keys(mod.sfx || {});
      const need = ['fire', 'explode', 'hit', 'whoosh', 'windTick', 'chargeTick', 'buried', 'ko', 'win', 'lose'];
      return { keys, missing: need.filter((k) => typeof mod.sfx[k] !== 'function'), muted: mod.isMuted() };
    });
    console.log('audio', JSON.stringify(audioOk));
    if (audioOk.missing?.length) {
      console.error('FAIL missing sfx', audioOk.missing);
      exitCode = 1;
    } else console.log('OK all sfx present');
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
  console.log(exitCode ? 'FAILED' : 'PASSED');
  process.exit(exitCode);
}

main().catch((e) => { console.error(e); process.exit(1); });
