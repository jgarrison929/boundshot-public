'use strict';
/**
 * Verify CPU turn never hangs (power=1 charge, meadows/Skip Shot, timer, watchdog).
 * Screenshots → /tmp/boundshot-shots/cpu-fix-*.png
 *
 *   CPU_MATCHES=12 node scripts/cpu-hang-test.js
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const PORT = 3771;
const SHOTS = '/tmp/boundshot-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = path.join(__dirname, '..');
const MATCHES = Number(process.env.CPU_MATCHES || 12);
const MATCH_TIMEOUT_MS = 90000;
const CPU_IDLE_FAIL_MS = 16000;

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

async function snapshot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, name) });
}

async function getDebug(page) {
  return page.evaluate(() => {
    const b = window.__boundshot;
    return {
      state: b.getState(),
      current: b.getCurrent(),
      waiting: b.isWaiting(),
      charging: b.isCharging(),
      charge: b.getCharge(),
      chargeDir: b.getChargeDir(),
      aiThinking: b.getAiThinking(),
      aiPlan: b.getAiPlan(),
      turnTime: b.getTurnTime(),
      pending: b.getPendingSpawns(),
      mapId: b.getMapId(),
      players: b.getPlayers().map((p) => ({
        slot: p.slot, isAI: p.isAI, alive: p.alive, hp: p.hp,
        angle: p.angle, fuel: p.fuel, weapon: p.weapon, x: Math.round(p.x),
      })),
      projectiles: b.getProjectiles().length,
    };
  });
}

async function waitFor(page, pred, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const d = await getDebug(page);
    if (pred(d)) return d;
    await wait(40);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function startBounceMeadows(page) {
  await page.evaluate(() => {
    window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bounce', mapId: 'meadows' });
  });
  await wait(250);
}

/** A: patch AI power to 1.0 — must still fire (was infinite hang on HEAD). */
async function reproPowerOne(page) {
  console.log('A) power=1 charge hang repro');
  await startBounceMeadows(page);
  await snapshot(page, 'cpu-fix-02-start.png');

  await page.evaluate(() => window.__boundshot.forceFire(38, 0.5));
  await waitFor(page, (d) => {
    const cur = d.players[d.current];
    return cur && cur.isAI && !d.waiting && d.state === 'playing';
  }, 25000, 'CPU turn');

  await waitFor(page, (d) => !!d.aiPlan, 5000, 'aiPlan');
  const patched = await page.evaluate(() => window.__boundshot._patchAiPower(1));
  const plan = await page.evaluate(() => window.__boundshot.getAiPlan());
  console.log('  patched:', patched, 'power:', plan?.power, 'phase:', plan?.phase);
  await snapshot(page, 'cpu-fix-03-cpu-power1.png');

  const t0 = Date.now();
  while (Date.now() - t0 < 12000) {
    const d = await getDebug(page);
    if (d.waiting || d.projectiles > 0 || !d.players[d.current]?.isAI || d.state === 'over') {
      console.log(`  OK fired/advanced in ${Date.now() - t0}ms`);
      await snapshot(page, 'cpu-fix-04-power1-fired.png');
      return { ok: true, ms: Date.now() - t0 };
    }
    await wait(60);
  }
  await snapshot(page, 'cpu-fix-04-power1-HANG.png');
  return { ok: false, reason: 'power=1 hang', debug: await getDebug(page) };
}

/** B: low turn timer on CPU — must force action, not stall past 0. */
async function reproTurnTimer(page) {
  console.log('B) turn-timer force AI');
  await startBounceMeadows(page);
  await page.evaluate(() => window.__boundshot.forceFire(30, 0.4));
  await waitFor(page, (d) => d.players[d.current]?.isAI && !d.waiting, 25000, 'CPU');
  await page.evaluate(() => window.__boundshot.setTurnTime(2));
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    const d = await getDebug(page);
    if (d.waiting || d.projectiles > 0 || !d.players[d.current]?.isAI || d.state === 'over') {
      console.log(`  OK CPU acted after timer in ${Date.now() - t0}ms (turnTime=${d.turnTime})`);
      await snapshot(page, 'cpu-fix-05-timer.png');
      return { ok: true, ms: Date.now() - t0 };
    }
    await wait(80);
  }
  await snapshot(page, 'cpu-fix-05-timer-HANG.png');
  return { ok: false, reason: 'timer did not force AI' };
}

/** C: carve crater near P1, hand to Skip Shot CPU, ensure N CPU turns complete. */
async function reproCraterSkipShot(page) {
  console.log('C) meadows crater + Skip Shot CPU turns');
  await startBounceMeadows(page);
  // Dig near P1 with heavy bunker shots into ground
  for (let i = 0; i < 3; i++) {
    const d = await getDebug(page);
    if (d.state !== 'playing') break;
    if (!d.players[d.current]?.isAI && !d.waiting) {
      await page.evaluate(() => {
        const b = window.__boundshot;
        const p = b.getPlayers()[b.getCurrent()];
        if (!p) return;
        // Fire steep into nearby ground to carve pit
        b.forceFire(70, 0.55);
      });
      await waitFor(page, (x) => !x.waiting || x.state === 'over', 20000, 'shot settle').catch(() => {});
      await wait(400);
    } else {
      // Let CPU finish its turn
      await waitFor(page, (x) => !x.players[x.current]?.isAI || x.state === 'over' || x.waiting, 20000, 'cpu').catch(() => {});
      await waitFor(page, (x) => !x.waiting || x.state === 'over', 20000, 'wait').catch(() => {});
    }
  }
  await snapshot(page, 'cpu-fix-06-crater.png');

  let cpuTurnsDone = 0;
  const t0 = Date.now();
  let lastCurrent = -1;
  let cpuStart = Date.now();
  while (cpuTurnsDone < 4 && Date.now() - t0 < 90000) {
    const d = await getDebug(page);
    if (d.state === 'over') break;
    const cur = d.players[d.current];
    if (!cur) { await wait(50); continue; }

    if (d.current !== lastCurrent) {
      if (lastCurrent >= 0 && d.players[lastCurrent]?.isAI) cpuTurnsDone++;
      lastCurrent = d.current;
      if (cur.isAI) cpuStart = Date.now();
    }

    if (cur.isAI && !d.waiting && d.projectiles === 0 && d.pending === 0) {
      if (Date.now() - cpuStart > CPU_IDLE_FAIL_MS) {
        await snapshot(page, 'cpu-fix-06-crater-HANG.png');
        return { ok: false, reason: 'CPU idle on crater map', debug: d, cpuTurnsDone };
      }
    }

    if (!cur.isAI && !d.waiting && !d.charging) {
      await page.evaluate(() => window.__boundshot.smartFire() || window.__boundshot.forceFire(40, 0.5));
    }
    await wait(50);
  }
  console.log(`  OK cpuTurnsDone=${cpuTurnsDone} weapon=${(await getDebug(page)).players[1]?.weapon}`);
  await snapshot(page, 'cpu-fix-07-crater-ok.png');
  return { ok: true, cpuTurnsDone };
}

/**
 * D (slice 5): CPU on the new tanks. Strider's terrain-builder shots must
 * never bury or wall in the CPU (aiShotBuriesSelf rejects mound landings next
 * to it); Wisp's fan must keep clear of its own blast. Live turns never hang,
 * never self-damage, and the CPU never ends a turn trapped in a pit.
 */
async function reproNewMobilesCpu(page) {
  console.log('D) new tanks CPU (Strider builder / Wisp fan)');
  const unit = await page.evaluate(() => {
    const b = window.__boundshot;
    b.startAiMatch({ p1: 'bulwark', p2: 'walker', mapId: 'meadows' });
    const t = b.getTerrain();
    t.fill(560);
    const pl = b.getPlayers();
    pl[0].x = 300; pl[1].x = 900;
    b.settlePlayerSlot(0); b.settlePlayerSlot(1);
    const out = [];
    for (const slot of [1, 2, 'haymaker']) {
      pl[1].weaponSlot = slot; pl[1].haymakerMeter = 100; pl[1].ammo2 = 5;
      const sh = b.blastShapeFor(1, slot);
      const near = b.aiShotBuriesSelf(1, { x: pl[1].x - (sh.mound + 60), y: 560, selfDist: sh.mound + 60 });
      const far = b.aiShotBuriesSelf(1, { x: 300, y: 560, selfDist: 600 });
      const plan = b.planAIShot(1);
      out.push({ slot, mound: sh.mound, carve: sh.carve, near, far, landX: plan && plan.landX, cpuX: pl[1].x, terrainSame: t.every((h) => h === 560) });
    }
    return out;
  });
  for (const u of unit) {
    if (!(u.mound > 0 && u.carve === 0 && u.near === true && u.far === false && u.terrainSame)) {
      return { ok: false, reason: 'walker wall filter', unit };
    }
    if (u.landX != null && Math.abs(u.landX - u.cpuX) < u.mound + 90) return { ok: false, reason: 'walker plan lands next to CPU', unit };
  }
  // Steep-map sweep: no chosen plan may wall in / bury the CPU
  const sweep = await page.evaluate(() => {
    const b = window.__boundshot;
    const bad = [];
    let n = 0;
    for (const [tank, mapId] of [['walker', 'spires'], ['walker', 'canyon'], ['hover', 'spires']]) {
      b.startAiMatch({ p1: 'bulwark', p2: tank, mapId });
      const t = b.getTerrain();
      const cpu = b.getPlayers()[1];
      for (let x = 600; x < t.length - 40; x += 37) {
        cpu.x = x; b.settlePlayerSlot(1);
        if (!cpu.alive) { cpu.alive = true; cpu.hp = cpu.maxHp; continue; }
        for (const slot of [1, 2, 'haymaker']) {
          cpu.weaponSlot = slot; cpu.haymakerMeter = 100; cpu.ammo2 = 5;
          const plan = b.planAIShot(1);
          if (!plan) continue;
          n++;
          // planAIShot reports an off-map landing (selfDist Infinity) as 1e9 for JSON;
          // map it back so aiShotBuriesSelf skips it like the live AI does (no shell
          // lands, so no mound) instead of raising a wall at a y far above the map.
          const sim = { x: plan.landX, y: plan.landY, selfDist: plan.selfDist >= 1e9 ? Infinity : plan.selfDist };
          if (b.aiShotBuriesSelf(1, sim)) bad.push({ tank, mapId, x, slot, landX: plan.landX });
          const def = b.activeWeaponDef(1);
          if (plan.selfDist <= def.blast + 28) bad.push({ tank, mapId, x, slot, selfDist: plan.selfDist });
        }
      }
    }
    return { n, bad };
  });
  if (sweep.bad.length) return { ok: false, reason: 'sweep', bad: sweep.bad.slice(0, 5) };
  console.log(`  sweep OK (${sweep.n} plans)`);
  // Live CPU turns
  for (const [tank, mapId] of [['walker', 'meadows'], ['walker', 'spires'], ['hover', 'meadows'], ['hover', 'canyon']]) {
    await page.evaluate((t, m) => {
      const b = window.__boundshot;
      b.startAiMatch({ p1: 'bulwark', p2: t, mapId: m });
      b.clearAiShotLog(); b.clearBlastLog();
    }, tank, mapId);
    let cpuStart = Date.now();
    let last = -1;
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      const d = await page.evaluate(() => {
        const b = window.__boundshot;
        const pl = b.getPlayers();
        pl[0].maxHp = Math.max(pl[0].maxHp, 5000); pl[0].hp = pl[0].maxHp; pl[1].hp = Math.max(pl[1].hp, 500); // CPU may KO a 500-HP human in one Haymaker+Overcharge
        if (pl[1].haymakerMeter < 100 && Math.random() < 0.3) pl[1].haymakerMeter = 100;
        return {
          st: b.getState(), cur: b.getCurrent(), w: b.isWaiting(), proj: b.getProjectiles().length,
          pend: b.getPendingSpawns(), shots: b.getAiShotLog().length,
          trapped: b.isTrappedInPit(pl[1].x), alive: pl[1].alive,
        };
      });
      if (d.st !== 'playing') break;
      if (d.cur !== last) { last = d.cur; if (d.cur === 1) cpuStart = Date.now(); }
      if (d.cur === 1 && !d.w && d.proj === 0 && d.pend === 0 && Date.now() - cpuStart > CPU_IDLE_FAIL_MS) {
        await snapshot(page, `cpu-fix-new-HANG-${tank}-${mapId}.png`);
        return { ok: false, reason: `CPU idle ${tank}/${mapId}` };
      }
      if (d.cur === 0 && !d.w) {
        if (d.trapped) return { ok: false, reason: `CPU ${tank} trapped on ${mapId}` };
        if (d.shots >= 5) break;
        await page.evaluate(() => { const b = window.__boundshot; b.settlePlayerSlot(0); b.passTurn(); }); // P1 passes (no self-crater)
      }
      await wait(40);
    }
    const res = await page.evaluate(() => {
      const b = window.__boundshot;
      return { shots: b.getAiShotLog().length, self: b.getBlastLog().filter((x) => x.owner === 1 && x.hits.some((h) => h.slot === 1 && h.dmg > 0)).length };
    });
    if (res.shots < 3) return { ok: false, reason: `CPU ${tank}/${mapId} only ${res.shots} shots` };
    if (res.self) return { ok: false, reason: `CPU ${tank}/${mapId} self-damage x${res.self}` };
    await snapshot(page, `cpu-fix-new-${tank}-${mapId}.png`);
    console.log(`  live ${tank}/${mapId}: ${res.shots} CPU shots, no self-damage, never trapped`);
  }
  return { ok: true };
}

async function playMatch(page, matchIdx) {
  await startBounceMeadows(page);
  let humanShots = 0;
  let lastCurrent = -1;
  let cpuStart = Date.now();
  const t0 = Date.now();
  let turnsSeen = 0;

  while (Date.now() - t0 < MATCH_TIMEOUT_MS) {
    const d = await getDebug(page);
    if (d.state === 'over') return { ok: true, ms: Date.now() - t0, humanShots, kind: 'over' };
    if (d.state !== 'playing') { await wait(60); continue; }
    const cur = d.players[d.current];
    if (!cur) { await wait(40); continue; }

    if (d.current !== lastCurrent) {
      lastCurrent = d.current;
      turnsSeen++;
      if (cur.isAI) cpuStart = Date.now();
    }

    if (cur.isAI && !d.waiting && d.projectiles === 0 && d.pending === 0) {
      if (Date.now() - cpuStart > CPU_IDLE_FAIL_MS) {
        await snapshot(page, `cpu-fix-HANG-m${matchIdx}.png`);
        return { ok: false, reason: 'CPU idle', debug: d, ms: Date.now() - t0 };
      }
    }

    // Stalemate escape: many turns without KO — not a hang
    if (turnsSeen > 40) {
      return { ok: true, ms: Date.now() - t0, humanShots, kind: 'stalemate-ok' };
    }

    if (!cur.isAI && !d.waiting && !d.charging) {
      const fired = await page.evaluate(() => {
        const b = window.__boundshot;
        if (b.isWaiting() || b.getState() !== 'playing') return false;
        return b.smartFire() || b.forceFire(25 + Math.random() * 45, 0.4 + Math.random() * 0.45);
      });
      if (fired) humanShots++;
    }
    await wait(45);
  }
  // Timeout with still-advancing turns = stalemate, not hang
  const d = await getDebug(page);
  const idleHang = d.players[d.current]?.isAI && !d.waiting && d.projectiles === 0;
  if (idleHang && (Date.now() - cpuStart > CPU_IDLE_FAIL_MS)) {
    await snapshot(page, `cpu-fix-TIMEOUT-m${matchIdx}.png`);
    return { ok: false, reason: 'timeout-idle-cpu', debug: d, ms: Date.now() - t0 };
  }
  return { ok: true, ms: Date.now() - t0, humanShots, kind: 'timeout-stalemate' };
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const f of fs.readdirSync(SHOTS)) {
    if (f.startsWith('cpu-fix-')) fs.unlinkSync(path.join(SHOTS, f));
  }

  const server = await startServer();
  const serverPid = server.pid;
  console.log(`pids server=${serverPid} test=${process.pid}`);

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });
  page.on('console', (msg) => {
    const t = msg.text();
    if (/forceAIAction|boundshot/i.test(t)) console.log('[page]', t);
  });

  let fails = 0;
  try {
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
    await wait(250);
    await snapshot(page, 'cpu-fix-01-title.png');

    for (const fn of [reproPowerOne, reproTurnTimer, reproCraterSkipShot, reproNewMobilesCpu]) {
      const r = await fn(page);
      console.log(' ', r);
      if (!r.ok) fails++;
    }

    console.log(`\nSTRESS: ${MATCHES} meadows/Skip Shot matches`);
    for (let i = 0; i < MATCHES; i++) {
      const r = await playMatch(page, i);
      const tag = r.ok
        ? `OK ${(r.ms / 1000).toFixed(1)}s ${r.kind || ''} h=${r.humanShots}`
        : `FAIL ${r.reason}`;
      console.log(`  match ${i + 1}/${MATCHES}: ${tag}`);
      if (!r.ok) {
        fails++;
        if (fails >= 3) break;
      }
    }

    await snapshot(page, 'cpu-fix-99-final.png');
    console.log(fails === 0 ? '\nALL PASSED' : `\nFAILED (${fails})`);
    if (fails > 0) process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    try { server.kill('SIGTERM'); } catch (_) {}
    await wait(400);
    try { process.kill(serverPid, 'SIGKILL'); } catch (_) {}
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
