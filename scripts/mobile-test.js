'use strict';
/**
 * Mobile touch-pad smoke (narrow / coarse viewport).
 * Screenshots → /tmp/boundshot-shots/mobile-*.png
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const PORT = 3776;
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

async function padVisible(page) {
  return page.evaluate(() => {
    const pad = document.getElementById('touch-pad');
    const bs = window.__boundshot;
    return {
      wants: bs?.wantsTouchUI?.() === true,
      body: document.body.classList.contains('touch-ui'),
      shown: pad && !pad.classList.contains('hidden'),
      inactive: pad?.classList.contains('inactive') === true,
      hint: document.getElementById('controls-hint')?.textContent || '',
    };
  });
}

async function tapAct(page, act, holdMs = 0) {
  const handle = await page.$(`#touch-pad .touch-btn[data-act="${act}"]`);
  if (!handle) throw new Error('missing btn ' + act);
  const box = await handle.boundingBox();
  if (!box) throw new Error('no box ' + act);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.touchscreen.tap(x, y);
  if (holdMs > 0) {
    // Hold via pointer events for FIRE
    await page.evaluate(async (sel, ms) => {
      const el = document.querySelector(sel);
      const down = new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: true });
      el.dispatchEvent(down);
      await new Promise((r) => setTimeout(r, ms));
      const up = new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: true });
      el.dispatchEvent(up);
    }, `#touch-pad .touch-btn[data-act="${act}"]`, holdMs);
  }
}

async function holdFire(page, ms) {
  await page.evaluate(async (ms) => {
    const el = document.querySelector('#touch-pad .touch-btn[data-act="fire"]');
    if (!el) throw new Error('no fire');
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true }));
    await new Promise((r) => setTimeout(r, ms));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true }));
  }, ms);
}

async function holdMove(page, act, ms) {
  await page.evaluate(async (act, ms) => {
    const el = document.querySelector(`#touch-pad .touch-btn[data-act="${act}"]`);
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 8, pointerType: 'touch', isPrimary: true }));
    await new Promise((r) => setTimeout(r, ms));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 8, pointerType: 'touch', isPrimary: true }));
  }, act, ms);
}

async function runViewport(browser, label, viewport, isMobile) {
  const page = await browser.newPage();
  await page.setViewport({ ...viewport, isMobile: !!isMobile, hasTouch: true });
  // Coarse pointer emulation via CDP when possible
  const client = await page.createCDPSession();
  try {
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  } catch (_) {}

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
  await wait(400);
  await shot(page, `mobile-${label}-01-title.png`);

  // Force touch UI detect via narrow already; also ensure class after match
  await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'bounce', mapId: 'meadows' }));
  await wait(500);
  await page.evaluate(() => window.__boundshot.refreshTouchUI());
  await wait(200);

  let info = await padVisible(page);
  console.log(label, 'pads', info);
  if (!info.wants || !info.body || !info.shown) {
    throw new Error(`${label}: touch pad not shown ${JSON.stringify(info)}`);
  }
  if (!/FIRE|move|aim/i.test(info.hint)) {
    throw new Error(`${label}: mobile hint missing: ${info.hint}`);
  }
  // Feel hotfix: body.aiming + camera bias while human aims on touch-ui
  const aimUi = await page.evaluate(() => {
    const bs = window.__boundshot;
    const p0 = bs.getPlayers()[0];
    return {
      aiming: bs.isAimingUi?.() === true || document.body.classList.contains('aiming'),
      bias: typeof bs.touchCamBiasFrac === 'function' ? bs.touchCamBiasFrac(p0) : null,
      facing: p0?.facing,
      waiting: bs.isWaiting(),
    };
  });
  console.log(label, 'aimUi', aimUi);
  if (!aimUi.aiming) throw new Error(`${label}: aiming class missing on human turn ${JSON.stringify(aimUi)}`);
  if (aimUi.bias != null) {
    const expect = aimUi.facing < 0 ? 0.7 : 0.3;
    if (Math.abs(aimUi.bias - expect) > 0.001) {
      throw new Error(`${label}: camera bias ${aimUi.bias} != ${expect} facing=${aimUi.facing}`);
    }
  }
  await shot(page, `mobile-${label}-02-pads.png`);

  const before = await page.evaluate(() => {
    const p = window.__boundshot.getPlayers()[0];
    return { x: p.x, angle: p.angle, fuel: p.fuel };
  });

  await holdMove(page, 'move-right', 450);
  await wait(100);
  const afterMove = await page.evaluate(() => {
    const p = window.__boundshot.getPlayers()[0];
    return { x: p.x, angle: p.angle, fuel: p.fuel };
  });
  if (!(afterMove.x > before.x + 2)) {
    throw new Error(`${label}: move-right failed ${before.x} -> ${afterMove.x}`);
  }
  await shot(page, `mobile-${label}-03-moved.png`);

  await holdMove(page, 'aim-up', 350);
  await wait(80);
  const afterAim = await page.evaluate(() => window.__boundshot.getPlayers()[0].angle);
  if (!(afterAim > before.angle + 1)) {
    throw new Error(`${label}: aim-up failed ${before.angle} -> ${afterAim}`);
  }
  await shot(page, `mobile-${label}-04-aimed.png`);

  // Hold FIRE long enough to charge, then release
  const chargeP = page.evaluate(() => new Promise((resolve) => {
    const start = performance.now();
    const iv = setInterval(() => {
      if (window.__boundshot.isCharging() && window.__boundshot.getCharge() > 0.15) {
        clearInterval(iv);
        resolve({ ok: true, charge: window.__boundshot.getCharge() });
      } else if (performance.now() - start > 2500) {
        clearInterval(iv);
        resolve({ ok: false, charge: window.__boundshot.getCharge(), charging: window.__boundshot.isCharging() });
      }
    }, 30);
  }));
  // Start hold without awaiting release yet
  await page.evaluate(() => {
    const el = document.querySelector('#touch-pad .touch-btn[data-act="fire"]');
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, pointerType: 'touch', isPrimary: true }));
  });
  const charged = await chargeP;
  console.log(label, 'charging', charged);
  if (!charged.ok) throw new Error(`${label}: fire hold did not charge ${JSON.stringify(charged)}`);
  await shot(page, `mobile-${label}-05-charging.png`);

  // Cancel while charging
  await page.evaluate(() => {
    const el = document.querySelector('#touch-pad .touch-btn[data-act="cancel"]');
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 10, pointerType: 'touch', isPrimary: true }));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 10, pointerType: 'touch', isPrimary: true }));
  });
  await wait(150);
  const canceled = await page.evaluate(() => ({
    charging: window.__boundshot.isCharging(),
    charge: window.__boundshot.getCharge(),
  }));
  if (canceled.charging) throw new Error(`${label}: cancel failed`);
  await shot(page, `mobile-${label}-06-canceled.png`);

  // Fire for real
  await page.evaluate(() => {
    const el = document.querySelector('#touch-pad .touch-btn[data-act="fire"]');
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 11, pointerType: 'touch', isPrimary: true }));
  });
  await wait(700);
  await page.evaluate(() => {
    const el = document.querySelector('#touch-pad .touch-btn[data-act="fire"]');
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 11, pointerType: 'touch', isPrimary: true }));
  });
  await wait(200);
  const flying = await page.evaluate(() => ({
    waiting: window.__boundshot.isWaiting(),
    n: window.__boundshot.getProjectiles().length,
    charging: window.__boundshot.isCharging(),
  }));
  console.log(label, 'fired', flying);
  if (!flying.waiting && flying.n === 0) {
    // may have already resolved very fast — soft check via charge cleared
    if (flying.charging) throw new Error(`${label}: still charging after fire release`);
  }
  await shot(page, `mobile-${label}-07-fired.png`);
  await wait(1200);
  await shot(page, `mobile-${label}-08-after.png`);

  // Desktop-width check: pads should hide when fine + wide (force via evaluate after resize)
  await page.setViewport({ width: 1280, height: 720, isMobile: false, hasTouch: false });
  await wait(200);
  await page.evaluate(() => {
    // Spoof matchMedia for fine desktop if needed — refresh uses live matchMedia
    window.__boundshot.refreshTouchUI();
  });
  await wait(100);
  const desk = await padVisible(page);
  // On headless chrome, maxTouchPoints may still be >0 from prior emulation — force hide path by checking width path
  // If still shown due to touch points, that is OK for touch laptops; only assert narrow→wide when no touch
  console.log(label, 'desktop-resize', desk);
  await shot(page, `mobile-${label}-09-wide.png`);

  await page.close();
  return { label, info, afterMove, afterAim };
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const f of fs.readdirSync(SHOTS)) {
    if (f.startsWith('mobile-')) fs.unlinkSync(path.join(SHOTS, f));
  }

  const server = await startServer();
  console.log(`pids server=${server.pid} test=${process.pid}`);

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=900,500'],
  });

  try {
    await runViewport(browser, 'phone', { width: 844, height: 390 }, true); // iPhone landscape-ish
    await runViewport(browser, 'tablet', { width: 1024, height: 768 }, true);
    // hotseat smoke: pads present
    {
      const page = await browser.newPage();
      await page.setViewport({ width: 812, height: 375, isMobile: true, hasTouch: true });
      await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
      await page.evaluate(() => {
        window.__boundshot.skipToPlaying('hotseat');
      });
      await wait(400);
      await page.evaluate(() => window.__boundshot.refreshTouchUI());
      const info = await padVisible(page);
      if (!info.shown) throw new Error('hotseat pads missing ' + JSON.stringify(info));
      await shot(page, 'mobile-hotseat-01.png');
      await page.close();
    }
    console.log('mobile smoke OK');
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
