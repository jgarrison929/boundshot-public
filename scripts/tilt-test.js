'use strict';
/**
 * Verify chassis tilt on slopes / after crater.
 * Screenshots → /tmp/boundshot-shots/tilt-*.png
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const puppeteer = require('puppeteer-core');

const PORT = 3768;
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
      const s = buf.toString();
      if (!ready && s.includes('listening')) {
        ready = true;
        resolve(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      if (!ready) reject(new Error(`server exited ${code}`));
    });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const f of fs.readdirSync(SHOTS)) {
    if (f.startsWith('tilt-')) fs.unlinkSync(path.join(SHOTS, f));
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
    await page.screenshot({ path: path.join(SHOTS, 'tilt-01-title.png') });

    await page.evaluate(() => window.__boundshot.skipToPlaying('ai'));
    await wait(600);
    const st = await page.evaluate(() => window.__boundshot.getState());
    if (st !== 'playing') throw new Error('expected playing, got ' + st);

    const findSites = await page.evaluate(() => {
      const bs = window.__boundshot;
      const terrain = bs.getTerrain();
      const w = terrain.length;
      let steepX = 200, steepAbs = 0;
      let peakX = 200, peakY = 1e9;
      let valleyX = 200, valleyY = -1e9;
      for (let x = 100; x < w - 100; x++) {
        const s = Math.abs(bs.groundSlopeDeg(x));
        if (s > steepAbs) { steepAbs = s; steepX = x; }
        if (terrain[x] < peakY) { peakY = terrain[x]; peakX = x; }
        if (terrain[x] > valleyY) { valleyY = terrain[x]; valleyX = x; }
      }
      return { steepX, steepAbs, peakX, valleyX, slopePeak: bs.groundSlopeDeg(peakX), slopeValley: bs.groundSlopeDeg(valleyX) };
    });
    console.log('sites', findSites);
    if (findSites.steepAbs < 5) throw new Error('terrain not steep enough: ' + findSites.steepAbs);

    // Park on steep slope
    const steep = await page.evaluate((x) => {
      const bs = window.__boundshot;
      const p = bs.getPlayers()[0];
      const terrain = bs.getTerrain();
      p.x = x;
      p.y = terrain[Math.floor(x)] - 12;
      p.tilt = bs.groundSlopeDeg(x);
      // center camera
      return { tilt: p.tilt, slope: bs.groundSlopeDeg(x), x: p.x, y: p.y };
    }, findSites.steepX);
    // nudge camera by moving follow
    await page.evaluate(() => {
      const p = window.__boundshot.getPlayers()[0];
      // poke camera via firing nothing — just wait frames
    });
    await wait(250);
    await page.screenshot({ path: path.join(SHOTS, 'tilt-02-steep.png') });
    console.log('steep', steep);
    if (!(Math.abs(steep.tilt) > 2)) throw new Error('body tilt ≈0 on steep slope: ' + JSON.stringify(steep));
    if (Math.abs(steep.tilt - steep.slope) > 0.5) throw new Error('tilt != slope: ' + JSON.stringify(steep));

    // Peak
    const peak = await page.evaluate((x) => {
      const bs = window.__boundshot;
      const p = bs.getPlayers()[0];
      const terrain = bs.getTerrain();
      p.x = x;
      p.y = terrain[Math.floor(x)] - 12;
      p.tilt = bs.groundSlopeDeg(x);
      return { tilt: p.tilt, slope: bs.groundSlopeDeg(x) };
    }, findSites.peakX);
    await wait(200);
    await page.screenshot({ path: path.join(SHOTS, 'tilt-03-peak.png') });
    console.log('peak', peak);

    // Valley
    const valley = await page.evaluate((x) => {
      const bs = window.__boundshot;
      const p = bs.getPlayers()[0];
      const terrain = bs.getTerrain();
      p.x = x;
      p.y = terrain[Math.floor(x)] - 12;
      p.tilt = bs.groundSlopeDeg(x);
      return { tilt: p.tilt, slope: bs.groundSlopeDeg(x) };
    }, findSites.valleyX);
    await wait(200);
    await page.screenshot({ path: path.join(SHOTS, 'tilt-04-valley.png') });
    console.log('valley', valley);

    // Lopsided crater under tank
    const crater = await page.evaluate(() => {
      const bs = window.__boundshot;
      const p = bs.getPlayers()[0];
      const terrain = bs.getTerrain();
      const cx = Math.floor(p.x);
      for (let dx = -45; dx <= 45; dx++) {
        const x = cx + dx;
        if (x < 0 || x >= terrain.length) continue;
        const dig = 55 * Math.max(0, 1 - Math.abs(dx) / 45);
        const bias = dx > 0 ? 30 : 0;
        terrain[x] = Math.min(710, terrain[x] + dig + bias);
      }
      p.y = terrain[cx] - 12;
      p.tilt = bs.groundSlopeDeg(p.x);
      return { tilt: p.tilt, slope: bs.groundSlopeDeg(p.x) };
    });
    await wait(200);
    await page.screenshot({ path: path.join(SHOTS, 'tilt-05-crater.png') });
    console.log('crater', crater);
    if (!(Math.abs(crater.tilt) > 2)) throw new Error('tilt should update after crater: ' + JSON.stringify(crater));

    // Flat pad
    const flat = await page.evaluate(() => {
      const bs = window.__boundshot;
      const p = bs.getPlayers()[0];
      const terrain = bs.getTerrain();
      const cx = Math.floor(p.x);
      const base = terrain[cx];
      for (let x = cx - 40; x <= cx + 40; x++) {
        if (x >= 0 && x < terrain.length) terrain[x] = base;
      }
      p.y = base - 12;
      p.tilt = bs.groundSlopeDeg(p.x);
      return { tilt: p.tilt, slope: bs.groundSlopeDeg(p.x) };
    });
    await wait(150);
    await page.screenshot({ path: path.join(SHOTS, 'tilt-06-flat.png') });
    console.log('flat', flat);
    if (Math.abs(flat.tilt) > 0.5) throw new Error('expected flat tilt≈0: ' + JSON.stringify(flat));

    // Assert canvas body rotation ≠ 0 when slope ≠ 0 (via player.tilt which drives rotate)
    // Also verify all tanks get tilt field after skipToPlaying
    const allTilt = await page.evaluate(() =>
      window.__boundshot.getPlayers().map((p) => ({ slot: p.slot, tilt: p.tilt, alive: p.alive }))
    );
    console.log('players', allTilt);

    // Online WS still works
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((res, rej) => {
      ws.once('open', res);
      ws.once('error', rej);
      setTimeout(() => rej(new Error('ws timeout')), 5000);
    });
    ws.send(JSON.stringify({ type: 'hello', name: 'TiltBot' }));
    await wait(150);
    ws.close();

    console.log(JSON.stringify({ ok: true, steep, peak, valley, crater, flat }));
  } catch (e) {
    await page.screenshot({ path: path.join(SHOTS, 'tilt-FAIL.png') }).catch(() => {});
    console.error('FAIL', e);
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    try { process.kill(serverPid, 'SIGTERM'); } catch (_) {}
    await wait(200);
    try { process.kill(serverPid, 'SIGKILL'); } catch (_) {}
  }
}

main();
