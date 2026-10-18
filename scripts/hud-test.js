'use strict';
/**
 * Version endpoint + mobile HUD proof shots (FIRE fully on-screen).
 * Screenshots → /tmp/boundshot-shots/hud-*.png
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const PORT = 3781;
const SHOTS = '/tmp/boundshot-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = path.join(__dirname, '..');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getJson(urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: urlPath }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body) }); }
        catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), RAILWAY_GIT_COMMIT_SHA: 'abcdef1234567890deadbeef' },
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

async function fireBounds(page) {
  return page.evaluate(() => {
    const el = document.querySelector('#touch-pad .touch-btn[data-act="fire"]');
    const cancel = document.querySelector('#touch-pad .touch-btn[data-act="cancel"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const c = cancel?.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 1; // allow 1px subpixel
    return {
      fire: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height },
      cancel: c ? { left: c.left, top: c.top, right: c.right, bottom: c.bottom } : null,
      vw, vh,
      fireFullyVisible:
        r.left >= -pad && r.top >= -pad &&
        r.right <= vw + pad && r.bottom <= vh + pad &&
        r.width > 40 && r.height > 40,
      cancelFullyVisible: c
        ? (c.left >= -pad && c.top >= -pad && c.right <= vw + pad && c.bottom <= vh + pad)
        : false,
      versionTitle: document.getElementById('title-version')?.textContent || '',
      versionBadge: document.getElementById('build-badge')?.textContent || '',
      hintHidden: document.getElementById('controls-hint')?.classList.contains('hidden') === true,
      hintText: document.getElementById('controls-hint-text')?.textContent || '',
      updateShown: !document.getElementById('update-banner')?.classList.contains('hidden'),
      build: window.__boundshot?.getLoadedBuild?.() || null,
    };
  });
}

async function runPhone(browser) {
  const page = await browser.newPage();
  // iPhone 14 landscape-ish short height (FIRE clip case)
  await page.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const client = await page.createCDPSession();
  try {
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  } catch (_) {}

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
  await wait(500);
  await shot(page, 'hud-01-title-version.png');

  const titleVer = await page.evaluate(() => document.getElementById('title-version')?.textContent || '');
  if (!/v1\.12\.3|abcdef1/i.test(titleVer)) {
    throw new Error('title version missing: ' + titleVer);
  }

  await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'bounce', mapId: 'meadows' }));
  await wait(400);
  await page.evaluate(() => window.__boundshot.refreshTouchUI());
  await wait(150);

  let info = await fireBounds(page);
  console.log('phone pads', info);
  if (!info?.fireFullyVisible) throw new Error('FIRE clipped on phone: ' + JSON.stringify(info));
  if (!info.cancelFullyVisible) throw new Error('CANCEL clipped on phone: ' + JSON.stringify(info));
  if (!/v1\.12\.3 · abcdef1/.test(info.versionBadge)) {
    throw new Error('in-game badge missing: ' + info.versionBadge);
  }
  await shot(page, 'hud-02-phone-pads.png');

  // Charge to show FIRE + CANCEL + power bar
  await page.evaluate(() => {
    const el = document.querySelector('#touch-pad .touch-btn[data-act="fire"]');
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 21, pointerType: 'touch', isPrimary: true }));
  });
  await wait(600);
  info = await fireBounds(page);
  if (!info?.fireFullyVisible) throw new Error('FIRE clipped while charging: ' + JSON.stringify(info));
  await shot(page, 'hud-03-phone-charging.png');
  await page.evaluate(() => {
    const el = document.querySelector('#touch-pad .touch-btn[data-act="fire"]');
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 21, pointerType: 'touch', isPrimary: true }));
  });
  await wait(200);

  // Hint should dismiss after first fire
  info = await fireBounds(page);
  if (!info.hintHidden) {
    // allow brief race — force dismiss check via auto or first fire
    await wait(100);
    info = await fireBounds(page);
  }
  if (!info.hintHidden) throw new Error('hint still visible after fire');

  // Simulate new version during match → banner (no hard reload)
  const prompted = await page.evaluate(() => window.__boundshot.simulateRemoteBuild({
    version: '1.12.4',
    commit: 'feedface',
    builtAt: new Date().toISOString(),
  }));
  await wait(200);
  info = await fireBounds(page);
  console.log('update prompt', { prompted, updateShown: info.updateShown });
  if (!info.updateShown) throw new Error('update banner not shown mid-match');
  await shot(page, 'hud-04-update-banner.png');

  // Dismiss banner
  await page.click('#btn-refresh-later');
  await wait(100);
  info = await fireBounds(page);
  if (info.updateShown) throw new Error('banner still shown after dismiss');

  await page.close();
}

async function runShortLandscape(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 736, height: 340, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const client = await page.createCDPSession();
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  } catch (_) {}
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
  await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'bounce', mapId: 'meadows' }));
  await wait(400);
  await page.evaluate(() => window.__boundshot.refreshTouchUI());
  await wait(100);
  const info = await fireBounds(page);
  console.log('short landscape', info);
  if (!info?.fireFullyVisible) throw new Error('FIRE clipped short landscape: ' + JSON.stringify(info));
  if (!info.cancelFullyVisible) throw new Error('CANCEL clipped short landscape');
  await shot(page, 'hud-05-short-landscape.png');
  await page.close();
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const f of fs.readdirSync(SHOTS)) {
    if (f.startsWith('hud-')) fs.unlinkSync(path.join(SHOTS, f));
  }

  const server = await startServer();
  console.log(`pids server=${server.pid} test=${process.pid}`);

  const ver = await getJson('/api/version');
  console.log('api/version', ver);
  if (ver.status !== 200) throw new Error('version status');
  if (ver.json.version !== '1.12.3') throw new Error('bad version ' + ver.json.version);
  if (ver.json.commit !== 'abcdef1') throw new Error('bad commit ' + ver.json.commit);
  if (!ver.json.builtAt) throw new Error('missing builtAt');

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=900,500'],
  });

  try {
    await runPhone(browser);
    await runShortLandscape(browser);
    console.log('hud smoke OK');
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
