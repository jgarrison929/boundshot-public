'use strict';
/**
 * Pit escape / Buried! fall-death polish.
 * Screenshots → /tmp/boundshot-shots/pit-*.png
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');
const phys = require('../shared/physics');

const PORT = 3773;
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

function unitPhysics() {
  const { findBestLedge, settlePlayer, carveCircle } = phys;
  function flat(y = 400) {
    const t = new Float32Array(1400);
    t.fill(y);
    return t;
  }
  // Legacy ±40 would miss this jagged pit (depth0); new rescue must slide out.
  {
    const t = flat(420);
    for (let x = 660; x <= 740; x++) t[x] = 520;
    for (let x = 640; x < 660; x++) t[x] = 420 + (x - 640) * (100 / 20);
    for (let x = 741; x <= 760; x++) t[x] = 520 - (x - 741) * (100 / 19);
    if (findBestLedge(t, 700, 40).depth !== 0) throw new Error('expected flat floor in ±40');
    const p = { x: 700, y: 0, hp: 100, alive: true, tilt: 0 };
    const fate = settlePlayer(p, t);
    if (!fate.rescued || !p.alive) throw new Error('unit jagged rescue failed ' + JSON.stringify(fate));
  }
  {
    const t = flat(400);
    for (let x = 500; x <= 900; x++) t[x] = 490;
    const p = { x: 700, y: 0, hp: 100, alive: true, tilt: 0 };
    const fate = settlePlayer(p, t);
    if (!fate.buried || p.alive) throw new Error('unit wide buried failed');
  }
  {
    const t = flat(400);
    for (let x = 580; x <= 820; x++) {
      const d = Math.abs(x - 700) / 120;
      t[x] = 400 + Math.max(0, 1 - d) * 55;
    }
    const p = { x: 700, y: 0, hp: 100, alive: true, tilt: 0 };
    const fate = settlePlayer(p, t);
    if (fate.rescued || fate.buried || p.x !== 700) throw new Error('unit valley should stay');
  }
  console.log('unit physics OK');
}

async function main() {
  unitPhysics();
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const f of fs.readdirSync(SHOTS)) {
    if (f.startsWith('pit-')) fs.unlinkSync(path.join(SHOTS, f));
  }

  const server = await startServer();
  const myPid = process.pid;
  const serverPid = server.pid;
  console.log(`pids server=${serverPid} test=${myPid}`);

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });

  try {
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
    await wait(300);
    await page.screenshot({ path: path.join(SHOTS, 'pit-01-title.png') });

    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bulwark', mapId: 'meadows' }));
    await wait(500);
    await page.screenshot({ path: path.join(SHOTS, 'pit-02-start.png') });

    // --- Before-fix simulation: carve jagged pit, measure old-style ±40 vs new settle ---
    const repro = await page.evaluate(() => {
      const b = window.__boundshot;
      const terrain = b.getTerrain();
      const p = b.getPlayers()[0];
      // Use mid-map so both rims exist inside world bounds
      const cx = 700;
      p.x = cx;
      const rimY = Math.min(terrain[cx - 80], terrain[cx + 80], 480);
      const floorY = Math.min(712, rimY + 100);
      // Flat floor ±40 — legacy rescue sees depth 0
      for (let x = cx - 40; x <= cx + 40; x++) terrain[x] = floorY;
      // Cliff walls: jump > MAX_CLIMB in one step so walk-out fails
      for (let x = cx - 70; x < cx - 40; x++) terrain[x] = rimY;
      for (let x = cx + 41; x <= cx + 70; x++) terrain[x] = rimY;
      p.y = floorY - 12;
      const ledge40 = b.findBestLedge(cx, 40);
      const ledge160 = b.findBestLedge(cx, 160);
      const trappedBefore = b.isTrappedInPit(cx);
      return {
        cx,
        floor: terrain[cx],
        rimY,
        ledge40,
        ledge160,
        trappedBefore,
        xBefore: p.x,
        aliveBefore: p.alive,
        hpBefore: p.hp,
      };
    });
    console.log('repro before settle', JSON.stringify(repro));
    await page.screenshot({ path: path.join(SHOTS, 'pit-03-stuck-before.png') });

    if (!(repro.ledge40.depth < 20)) {
      console.warn('note: ±40 depth unexpectedly large', repro.ledge40.depth);
    }

    const afterRescue = await page.evaluate(() => {
      const b = window.__boundshot;
      const fate = b.settlePlayerSlot(0);
      const p = b.getPlayers()[0];
      return {
        fate,
        x: p.x,
        y: p.y,
        alive: p.alive,
        hp: p.hp,
        banner: b.getMessageBanner(),
        depthNow: b.findBestLedge(p.x, 160).depth,
      };
    });
    console.log('after rescue settle', JSON.stringify(afterRescue));
    await wait(200);
    // Center camera on P1
    await page.evaluate(() => {
      const p = window.__boundshot.getPlayers()[0];
      // nudge follow via force tiny settle again
      window.__boundshot.settlePlayerSlot(0);
    });
    await page.screenshot({ path: path.join(SHOTS, 'pit-04-rescued.png') });

    if (!afterRescue.fate.rescued || !afterRescue.alive) {
      throw new Error('expected crater rescue to ledge, got ' + JSON.stringify(afterRescue));
    }
    if (Math.abs(afterRescue.x - repro.cx) < 20) {
      throw new Error('expected slide away from pit center');
    }

    // --- Wide unclimbable pit → Buried! ---
    await page.evaluate(() => {
      window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bulwark', mapId: 'flatlands' });
    });
    await wait(500);

    const buried = await page.evaluate(() => {
      const b = window.__boundshot;
      const terrain = b.getTerrain();
      const p = b.getPlayers()[0];
      const cx = Math.round(terrain.length / 2);
      p.x = cx;
      p.lastHitBy = 1;
      const rimY = 400;
      const floorY = 500;
      const half = 210; // wider than RESCUE_RADIUS so slide cannot reach rim
      for (let x = 0; x < terrain.length; x++) terrain[x] = rimY;
      for (let x = cx - half; x <= cx + half; x++) terrain[x] = floorY;
      p.y = floorY - 12;
      const trapped = b.isTrappedInPit(cx);
      const fate = b.settlePlayerSlot(0);
      const p2 = b.getPlayers()[0];
      return {
        cx,
        trapped,
        fate,
        alive: p2.alive,
        hp: p2.hp,
        banner: b.getMessageBanner(),
      };
    });
    console.log('buried case', JSON.stringify(buried));
    await wait(250);
    await page.screenshot({ path: path.join(SHOTS, 'pit-05-buried.png') });

    if (!buried.fate.buried || buried.alive || buried.hp > 0) {
      throw new Error('expected Buried! fall-death ' + JSON.stringify(buried));
    }
    if (!String(buried.banner || '').toLowerCase().includes('buried')) {
      throw new Error('expected Buried banner, got ' + buried.banner);
    }

    // --- Valley driving sanity: gentle dip must not bury/rescue on settle ---
    await page.evaluate(() => {
      window.__boundshot.startAiMatch({ p1: 'scout', p2: 'bulwark', mapId: 'meadows' });
    });
    await wait(400);
    const valley = await page.evaluate(() => {
      const b = window.__boundshot;
      const terrain = b.getTerrain();
      const p = b.getPlayers()[0];
      const cx = Math.round(p.x);
      for (let x = cx - 140; x <= cx + 140; x++) {
        if (x < 0 || x >= terrain.length) continue;
        const d = Math.abs(x - cx) / 140;
        terrain[x] = terrain[x] + Math.max(0, 1 - d) * 48;
      }
      p.y = terrain[cx] - 12;
      const x0 = p.x;
      const fate = b.settlePlayerSlot(0);
      return { x0, x: b.getPlayers()[0].x, fate, alive: b.getPlayers()[0].alive };
    });
    console.log('valley', JSON.stringify(valley));
    await page.screenshot({ path: path.join(SHOTS, 'pit-06-valley-ok.png') });
    if (valley.fate.rescued || valley.fate.buried || !valley.alive) {
      throw new Error('valley should remain driveable ' + JSON.stringify(valley));
    }

    await page.screenshot({ path: path.join(SHOTS, 'pit-99-final.png') });
    console.log(JSON.stringify({ ok: true, repro, afterRescue, buried, valley }));
  } finally {
    await browser.close().catch(() => {});
    try { process.kill(serverPid, 'SIGTERM'); } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
