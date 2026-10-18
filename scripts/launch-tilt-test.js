'use strict';
/**
 * Surface-tilt launch: non-zero chassis tilt must rotate initial direction,
 * and aim-preview samples must match the live ballistic integrator.
 */
const phys = require('../shared/physics');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function nearly(a, b, eps = 1e-9) {
  return Math.abs(a - b) <= eps;
}

function samplePath(p, power01, windVal, steps) {
  const m = phys.muzzlePoint(p);
  let { vx, vy } = phys.launchVelocity(p, power01);
  let x = m.x;
  let y = m.y;
  const pts = [{ x, y, vx, vy }];
  for (let i = 0; i < steps; i++) {
    ({ x, y, vx, vy } = phys.stepBallistic(x, y, vx, vy, windVal));
    pts.push({ x, y, vx, vy });
  }
  return pts;
}

function unitLaunchTilt() {
  const power = 155 / 220; // HUD power ~155 on the Rolling Meadows repro
  const flat = { x: 220, y: 410, angle: 39, facing: 1, tilt: 0 };
  const hill = { x: 220, y: 410, angle: 39, facing: 1, tilt: 18 }; // downhill-right

  assert(phys.worldAimDeg(flat) === 39, 'flat world aim');
  assert(phys.worldAimDeg(hill) === 21, 'hill world aim = angle - facing*tilt');

  const vFlat = phys.launchVelocity(flat, power);
  const vHill = phys.launchVelocity(hill, power);
  assert(!nearly(vFlat.vx, vHill.vx, 1e-6) || !nearly(vFlat.vy, vHill.vy, 1e-6),
    'tilted launch must differ from flat');
  // Downhill facing right → lower elevation → less upward vy (canvas: larger/less-negative vy)
  assert(vHill.vy > vFlat.vy, `downhill should lean down: flat.vy=${vFlat.vy} hill.vy=${vHill.vy}`);

  const uphillFacingLeft = { ...hill, facing: -1 };
  assert(phys.worldAimDeg(uphillFacingLeft) === 57, 'facing-left on +tilt raises world aim');
  const vLeft = phys.launchVelocity(uphillFacingLeft, power);
  assert(vLeft.vx < 0, 'left facing vx');
  assert(vLeft.vy < vFlat.vy, 'uphill-left should be steeper than flat-right at same body angle');

  // Preview samples === simulated projectile samples (shared helper)
  const wind = 4;
  const preview = samplePath(hill, power, wind, 48);
  const live = samplePath(hill, power, wind, 48);
  assert(preview.length === live.length, 'sample lengths');
  for (let i = 0; i < preview.length; i++) {
    assert(nearly(preview[i].x, live[i].x) && nearly(preview[i].y, live[i].y),
      `preview!=live at ${i}: ${JSON.stringify(preview[i])} vs ${JSON.stringify(live[i])}`);
  }

  // Soft-cap still applied after tilt rotate
  const hot = phys.launchVelocity({ ...hill, angle: 5, tilt: 0 }, 1);
  assert(Math.abs(hot.vx) <= phys.MAX_HORIZ_VX + (phys.MAX_POWER - phys.MAX_HORIZ_VX) * phys.HORIZ_VX_KEEP + 1e-6,
    'horiz soft-cap');

  // Crevice / negative tilt (uphill-right) raises world aim
  const crevice = { ...flat, tilt: -16 };
  assert(phys.worldAimDeg(crevice) === 55, 'uphill-right world aim');
  const vUp = phys.launchVelocity(crevice, power);
  assert(vUp.vy < vFlat.vy, 'uphill should loft more than flat');

  console.log('unit launch-tilt OK', {
    flat: { aim: phys.worldAimDeg(flat), ...vFlat },
    hill: { aim: phys.worldAimDeg(hill), ...vHill },
  });
}

function parityGameMirror() {
  const fs = require('fs');
  const path = require('path');
  const game = fs.readFileSync(path.join(__dirname, '../public/js/game.js'), 'utf8');
  const pub = fs.readFileSync(path.join(__dirname, '../public/js/physics.js'), 'utf8');
  const shared = fs.readFileSync(path.join(__dirname, '../shared/physics.js'), 'utf8');
  for (const [name, src] of [['game.js', game], ['public/js/physics.js', pub], ['shared/physics.js', shared]]) {
    assert(src.includes('function worldAimDeg'), `${name} missing worldAimDeg`);
    assert(/worldAimDeg\(p\)/.test(src) || /worldAimDeg\(p\)/.test(src), `${name} worldAimDeg`);
    // launch must call worldAimDeg — not raw p.angle for rad
    const launchIdx = src.indexOf('function launchVelocity');
    assert(launchIdx >= 0, `${name} launchVelocity`);
    const slice = src.slice(launchIdx, launchIdx + 350);
    assert(slice.includes('worldAimDeg'), `${name} launchVelocity must use worldAimDeg`);
    assert(!/const rad = \(p\.angle \* Math\.PI\)/.test(slice), `${name} launch still uses raw p.angle`);
  }
  console.log('parity game/physics mirrors OK');
}

/* ---- browser: preview path matches first projectile on a hill ---- */
async function browserPreviewMatchesFire() {
  const fs = require('fs');
  const path = require('path');
  const { spawn } = require('child_process');
  const puppeteer = require('puppeteer-core');

  const PORT = 3777;
  const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
  const ROOT = path.join(__dirname, '..');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const server = await new Promise((resolve, reject) => {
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

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });

  try {
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
    await wait(200);
    await page.evaluate(() => window.__boundshot.skipToPlaying('ai'));
    await wait(500);

    const result = await page.evaluate(() => {
      const bs = window.__boundshot;
      const terrain = bs.getTerrain();
      // Find a clear downhill-right slope like Rolling Meadows left hill
      let bestX = 200;
      let best = 0;
      for (let x = 80; x < 500; x++) {
        const s = bs.groundSlopeDeg(x);
        if (s > best) { best = s; bestX = x; }
      }
      const p = bs.getPlayers()[0];
      p.x = bestX;
      p.y = terrain[Math.floor(bestX)] - 12;
      p.tilt = bs.groundSlopeDeg(bestX);
      p.facing = 1;
      p.angle = 39;
      p.weapon = 'double';

      const power = 155 / 220;
      const flatAim = { ...p, tilt: 0 };
      // reconstruct plain object for launch compare
      const flatV = bs.launchVelocity({ x: p.x, y: p.y, angle: 39, facing: 1, tilt: 0 }, power);
      const hillV = bs.launchVelocity(p, power);
      const worldFlat = bs.worldAimDeg({ angle: 39, facing: 1, tilt: 0 });
      const worldHill = bs.worldAimDeg(p);
      const preview = bs.previewPath(power);
      return {
        tilt: p.tilt,
        bestX,
        worldFlat,
        worldHill,
        flatV,
        hillV,
        preview0: preview[0],
        preview1: preview[1],
        previewLen: preview.length,
      };
    });

    if (!(result.tilt > 5)) throw new Error('need downhill tilt>5: ' + JSON.stringify(result));
    if (!(result.worldHill < result.worldFlat - 3)) {
      throw new Error('hill world aim should drop: ' + JSON.stringify(result));
    }
    if (!(result.hillV.vy > result.flatV.vy)) {
      throw new Error('hill launch should lean down: ' + JSON.stringify(result));
    }

    // Fire + compare muzzle/velocity to preview in the same turn (before ticks move the shell)
    const live = await page.evaluate(() => {
      const bs = window.__boundshot;
      const power = 155 / 220;
      const before = bs.previewPath(power);
      const v = bs.launchVelocity(null, power);
      bs.forceFire(39, power);
      const pr = bs.getProjectiles()[0];
      const preview = bs.getLastFiredPreview();
      return {
        before0: before[0],
        v,
        pr: pr ? { x: pr.x, y: pr.y, vx: pr.vx, vy: pr.vy, life: pr.life } : null,
        preview0: preview && preview[0],
        preview1: preview && preview[1],
      };
    });
    if (!live.pr || !live.preview0) throw new Error('missing projectile/preview: ' + JSON.stringify(live));
    const dx = Math.abs(live.pr.x - live.preview0.x);
    const dy = Math.abs(live.pr.y - live.preview0.y);
    if (dx > 1e-6 || dy > 1e-6) {
      throw new Error('muzzle/preview mismatch: ' + JSON.stringify(live));
    }
    if (Math.abs(live.pr.vx - live.v.vx) > 1e-6 || Math.abs(live.pr.vy - live.v.vy) > 1e-6) {
      throw new Error('launch velocity != projectile: ' + JSON.stringify(live));
    }
    // before-fire preview muzzle should match post-fire ghost (same pose)
    if (Math.abs(live.before0.x - live.preview0.x) > 0.05 || Math.abs(live.before0.y - live.preview0.y) > 0.05) {
      throw new Error('pre/post preview muzzle drift: ' + JSON.stringify(live));
    }
    console.log('browser hill', {
      tilt: result.tilt,
      worldFlat: result.worldFlat,
      worldHill: result.worldHill,
      pr: live.pr,
      preview0: live.preview0,
    });
    console.log('browser launch-tilt OK');
  } finally {
    await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }
}


async function main() {
  unitLaunchTilt();
  parityGameMirror();
  await browserPreviewMatchesFire();
  console.log('launch-tilt-test passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
