'use strict';
/**
 * Damage-target regression (v1.7.1).
 *
 * Bug (live v1.7.0, vs AI): CPU fired, shell hit Joshua, yet the CPU lost HP
 * from across the map. Guards:
 *   1. Shared blast resolver (planBlastDamage) — used by BOTH local game.js
 *      explodeAt and server Match._explodeAt — damages tanks inside the blast
 *      only; a far-away shooter never takes damage; Haymaker Meter charges the
 *      real shooter only. Public ESM mirror must match shared CJS.
 *   2. Server sim: slot 1 / slot 2 (Stagger) / Haymaker (Cascade) volleys from B
 *      land next to A → A hurt, B untouched, B's meter charged — including
 *      delayed spawns that resolve AFTER the turn index moved to A.
 *   3. Local sim (real public/js/game.js in headless Chrome): same matrix for
 *      the vs-AI CPU, plus the root cause — the CPU must solve its shot from
 *      the spot + chassis tilt it fires from (it used to aim before driving,
 *      so the shell went straight up/backward and blew up on the CPU).
 *
 *   node scripts/damage-target-test.js          # node + browser (if Chrome)
 *   DAMAGE_SKIP_BROWSER=1 node scripts/...      # node-only
 */
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

const weapons = require('../shared/weapons');
const phys = require('../shared/physics');
const { Match } = require('../server/match');
const { TANK_IDS } = require('../shared/tanks');

const { planBlastDamage, chargeHaymaker, getWeaponDef, BLAST_PAD } = weapons;
const ROOT = path.join(__dirname, '..');
const PORT = 3791;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  passed++;
}
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------------------------------------------------------------------------
// 1. Shared blast resolver
// ---------------------------------------------------------------------------
function tank(slot, x, team, extra = {}) {
  return { slot, x, y: 500, team, alive: true, hp: 1000, haymakerMeter: 0, ...extra };
}

function sharedResolverChecks(resolver, label) {
  for (const tankId of TANK_IDS) {
    for (const slot of [1, 2, 'haymaker']) {
      const def = getWeaponDef(tankId, slot);
      const A = tank(0, 200, 'A');
      const B = tank(1, 1200, 'B');
      // Shot fired by B explodes right next to A
      const hits = resolver([A, B], 210, 505, def.blast, def.damage, 1);
      const hA = hits.find((h) => h.slot === 0);
      const hB = hits.find((h) => h.slot === 1);
      assert(hA && hA.dmg > 0 && !hA.isSelf, `${label} ${tankId}/${slot}: A inside blast is damaged`);
      assert(!hB, `${label} ${tankId}/${slot}: far shooter B never damaged`);
      assert(hA.chargesOwner === true, `${label} ${tankId}/${slot}: foe hit charges shooter meter`);
      // Owner order must not matter (players array order / slot != index)
      const hits2 = resolver([B, A], 210, 505, def.blast, def.damage, 1);
      assert(hits2.length === 1 && hits2[0].slot === 0 && hits2[0].dmg === hA.dmg,
        `${label} ${tankId}/${slot}: array order independent`);
      // Shooter only hurt when itself inside radius, and at reduced rate
      const selfHits = resolver([A, B], 1195, 505, def.blast, def.damage, 1);
      const sB = selfHits.find((h) => h.slot === 1);
      assert(sB && sB.isSelf && !sB.chargesOwner, `${label} ${tankId}/${slot}: self blast flagged self`);
      assert(!selfHits.find((h) => h.slot === 0), `${label} ${tankId}/${slot}: far A untouched by B's self blast`);
      const foeEquivalent = resolver([A, B], 1195, 505, def.blast, def.damage, 0).find((h) => h.slot === 1);
      assert(sB.dmg < foeEquivalent.dmg, `${label} ${tankId}/${slot}: self dmg reduced`);
      // Just outside radius → nothing
      const r = def.blast + BLAST_PAD;
      assert(resolver([A, B], 200 + r + 1, 500, def.blast, def.damage, 1).length === 0,
        `${label} ${tankId}/${slot}: outside radius = no damage`);
    }
  }
  // Friendly multiplier (server passes FRIENDLY_FIRE_MULT=0)
  const A1 = tank(0, 200, 'A');
  const A2 = tank(2, 230, 'A');
  const B = tank(1, 1200, 'B');
  const ff = resolver([A1, A2, B], 215, 500, 50, 300, 2, { friendlyMult: 0 });
  const f1 = ff.find((h) => h.slot === 0);
  assert(f1 && f1.isFriendly && f1.dmg === 0 && !f1.chargesOwner, `${label}: friendly fire zeroed, no meter`);
}

function computeDamageParity() {
  // planBlastDamage must equal legacy physics.computeDamage for every case
  for (let i = 0; i < 400; i++) {
    const blast = 30 + (i % 70);
    const damage = 200 + (i * 7) % 500;
    const dist = (i * 3.7) % (blast + 40);
    const A = tank(0, 500 + dist, 'A');
    const B = tank(1, 1300, 'B');
    const owner = i % 3 === 0 ? 0 : 1;
    const h = planBlastDamage([A, B], 500, 500, blast, damage, owner).find((x) => x.slot === 0);
    const legacy = phys.computeDamage(dist, blast, damage, owner === 0, false);
    assert((h ? h.dmg : 0) === legacy, `parity with computeDamage #${i}`);
  }
}

// ---------------------------------------------------------------------------
// 2. Server sim
// ---------------------------------------------------------------------------
function flatMatch(tankB) {
  const m = new Match({
    code: 'DMG', mode: '1v1', mapId: 'meadows',
    players: [
      { id: 'pA', name: 'Joshua', tankId: 'bulwark', ready: true },
      { id: 'pB', name: 'Bot', tankId: tankB, ready: true },
    ],
  }, () => {});
  m.terrain.fill(560);
  m.wind = 0;
  const [A, B] = m.players;
  A.x = 260; B.x = 1150;
  for (const p of m.players) { phys.stickToGround(p, m.terrain); p.tilt = 0; }
  A.facing = 1; B.facing = -1;
  return m;
}

/** Solve angle/power (server ballistics) so the first shell lands near targetX. */
function solveServerShot(shooter, targetX, terrain) {
  let best = null;
  for (let angle = 20; angle <= 75; angle += 1) {
    for (let pow = 0.3; pow <= 1.0; pow += 0.005) {
      const p = { ...shooter, angle, tilt: 0 };
      const m0 = phys.muzzlePoint(p);
      let { vx, vy } = phys.launchVelocity(p, pow);
      let x = m0.x; let y = m0.y;
      for (let s = 0; s < 600; s++) {
        ({ x, y, vx, vy } = phys.stepBallistic(x, y, vx, vy, 0));
        if (y >= phys.groundY(terrain, x)) break;
      }
      const err = Math.abs(x - (targetX + 12));
      if (!best || err < best.err) best = { angle, pow, err };
    }
  }
  return best;
}

function serverVolley(tankB, slot, { turnFlip }) {
  const m = flatMatch(tankB);
  const [A, B] = m.players;
  m.current = 1;
  B.weaponSlot = slot;
  if (slot === 'haymaker') B.haymakerMeter = 100;
  B.ammo2 = 5;
  const hpA0 = A.hp; const hpB0 = B.hp;
  const meterA0 = A.haymakerMeter;
  const sol = solveServerShot(B, A.x, m.terrain);
  m.events = [];
  assert(m.fire('pB', sol.pow, sol.angle, -1, slot) === true, `server ${tankB}/${slot}: fire accepted`);
  const meterAfterSpend = B.haymakerMeter;
  const def = getWeaponDef(tankB, slot);
  // Slice 5: Wisp's fan pellets all leave on frame 0 (no delayed spawns)
  const multi = (def.burst || 1) > 1 && def.weapon !== 'spread';
  if (multi) assert(m.pendingSpawns.length > 0, `server ${tankB}/${slot}: delayed spawns queued`);
  if (turnFlip) {
    // P0.2: turn index already points at the next actor while spawns are pending
    m.current = 0;
  }
  let guard = 0;
  while ((m.projectiles.length || m.pendingSpawns.length) && guard++ < 2000) m._fixedTick();
  assert(guard < 2000, `server ${tankB}/${slot}: volley resolved`);
  const explodes = m.events.filter((e) => e.kind === 'explode');
  const dmgEv = m.events.filter((e) => e.kind === 'damage');
  assert(explodes.length === (def.burst || 1), `server ${tankB}/${slot}: ${def.burst || 1} explosions (got ${explodes.length})`);
  assert(explodes.every((e) => e.ownerSlot === 1), `server ${tankB}/${slot}${turnFlip ? ' +turnFlip' : ''}: every blast owned by shooter B (got ${explodes.map((e) => e.ownerSlot)})`);
  assert(A.hp < hpA0, `server ${tankB}/${slot}${turnFlip ? ' +turnFlip' : ''}: A (in blast) lost HP ${hpA0}->${A.hp}`);
  assert(B.hp === hpB0, `server ${tankB}/${slot}${turnFlip ? ' +turnFlip' : ''}: far shooter B HP unchanged ${hpB0}->${B.hp}`);
  assert(dmgEv.every((e) => e.slot === 0), `server ${tankB}/${slot}: damage events only for A`);
  let expectMeter = meterAfterSpend;
  for (const e of dmgEv) expectMeter = chargeHaymaker(expectMeter, e.dmg);
  assert(B.haymakerMeter === expectMeter && B.haymakerMeter > meterAfterSpend,
    `server ${tankB}/${slot}${turnFlip ? ' +turnFlip' : ''}: Haymaker Meter charged shooter B (${meterAfterSpend}->${B.haymakerMeter}, want ${expectMeter})`);
  assert(A.haymakerMeter === meterA0, `server ${tankB}/${slot}${turnFlip ? ' +turnFlip' : ''}: victim A meter not charged`);
}

// ---------------------------------------------------------------------------
// 3. Local sim (browser)
// ---------------------------------------------------------------------------
function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ready = false;
    const onData = (buf) => {
      if (!ready && buf.toString().includes('listening')) { ready = true; resolve(child); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { if (!ready) reject(new Error(`server exited ${code}`)); });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}

async function localVolley(page, tankB, slot, { turnFlip }) {
  const tag = `local ${tankB}/${slot}${turnFlip ? ' +turnFlip' : ''}`;
  await page.evaluate((t) => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: t, mapId: 'meadows' }), tankB);
  const setup = await page.evaluate((slotArg) => {
    const b = window.__boundshot;
    const terrain = b.getTerrain();
    terrain.fill(560);
    const pl = b.getPlayers();
    pl[0].x = 260; pl[1].x = 1150;
    b.settlePlayerSlot(0); b.settlePlayerSlot(1);
    pl[0].tilt = 0; pl[1].tilt = 0;
    pl[0].facing = 1; pl[1].facing = -1;
    b.setWind(0);
    b.clearBlastLog();
    // CPU's turn (test hook), pick weapon like runAI does
    b._forceCurrent(1);
    const cpu = pl[1];
    if (slotArg === 'haymaker') cpu.haymakerMeter = 100;
    cpu.ammo2 = 5;
    cpu.weaponSlot = slotArg; cpu.selectedWeapon = slotArg;
    // Solve angle/power with the game's own preview integrator
    let best = null;
    for (let angle = 20; angle <= 75; angle += 1) {
      cpu.angle = angle;
      for (let pow = 0.3; pow <= 1.0; pow += 0.005) {
        const path = b.previewPath(pow);
        const last = path[path.length - 1];
        const err = Math.abs(last.x - (pl[0].x + 12));
        if (!best || err < best.err) best = { angle, pow, err };
      }
    }
    return { best, hp: pl.map((p) => p.hp), meter: pl.map((p) => p.haymakerMeter) };
  }, slot);
  const fired = await page.evaluate((s, flip) => {
    const b = window.__boundshot;
    const ok = b.forceFire(s.angle, s.pow);
    const pending = b.getPendingSpawns();
    const meterAfterSpend = b.getPlayers()[1].haymakerMeter;
    if (flip) b._forceCurrent(0); // turn index moved on while spawns are pending
    return { ok, pending, meterAfterSpend };
  }, setup.best, turnFlip);
  assert(fired.ok, `${tag}: CPU fired`);
  const def = getWeaponDef(tankB, slot);
  if ((def.burst || 1) > 1 && def.weapon !== 'spread') assert(fired.pending > 0, `${tag}: delayed spawns pending`);
  // Wait for the volley to fully resolve (before the 550ms end-turn handoff)
  const t0 = Date.now();
  let snap;
  while (Date.now() - t0 < 15000) {
    snap = await page.evaluate(() => {
      const b = window.__boundshot;
      return {
        proj: b.getProjectiles().length, pend: b.getPendingSpawns(),
        hp: b.getPlayers().map((p) => p.hp), meter: b.getPlayers().map((p) => p.haymakerMeter),
        log: b.getBlastLog(),
      };
    });
    if (snap.proj === 0 && snap.pend === 0 && snap.log.length >= (def.burst || 1)) break;
    await wait(15);
  }
  assert(snap.log.length === (def.burst || 1), `${tag}: ${def.burst || 1} explosions (got ${snap.log.length})`);
  assert(snap.log.every((e) => e.owner === 1), `${tag}: every blast owned by CPU (got ${snap.log.map((e) => e.owner)})`);
  assert(snap.hp[0] < setup.hp[0], `${tag}: Joshua (in blast) lost HP ${setup.hp[0]}->${snap.hp[0]}`);
  assert(snap.hp[1] === setup.hp[1], `${tag}: far CPU HP unchanged ${setup.hp[1]}->${snap.hp[1]}`);
  const allHits = snap.log.flatMap((e) => e.hits);
  assert(allHits.every((h) => h.slot === 0), `${tag}: only Joshua in hit lists`);
  let expect = fired.meterAfterSpend;
  for (const h of allHits) if (h.dmg > 0) expect = chargeHaymaker(expect, h.dmg);
  assert(snap.meter[1] === expect && snap.meter[1] > fired.meterAfterSpend,
    `${tag}: Haymaker Meter charged CPU shooter (${fired.meterAfterSpend}->${snap.meter[1]}, want ${expect})`);
  assert(snap.meter[0] === setup.meter[0], `${tag}: victim meter not charged (${setup.meter[0]}->${snap.meter[0]})`);
}

/** Root cause: CPU must aim from where (and how tilted) it fires. */
async function localAiAimsFromFirePosition(page, mapId, cpuTank, cpuTurns) {
  // Stale-test fix (v1.12.0): P1's old filler shot forceFire(80, 0.08) dug a crater
  // under P1 and often buried it (match over after ~2 CPU shots). P1 now PASSes,
  // the ground under P1 is re-settled each turn, and a finished match (the CPU may
  // legitimately KO P1) restarts instead of ending the check early.
  const start = () => page.evaluate((m, t) => {
    const b = window.__boundshot;
    b.startAiMatch({ p1: 'bulwark', p2: t, mapId: m });
    b.clearAiShotLog(); b.clearBlastLog();
  }, mapId, cpuTank);
  await start();
  const shots = [];
  const blasts = [];
  let restarts = 0; let cpuTurnsSeen = 0; let cpuPasses = 0; let last = -1; let shotsAtTurn = 0;
  const harvest = async () => {
    const r = await page.evaluate(() => ({ s: window.__boundshot.getAiShotLog(), b: window.__boundshot.getBlastLog() }));
    shots.push(...r.s); blasts.push(...r.b);
  };
  const deadline = Date.now() + cpuTurns * 30000; // ~6s per CPU turn; generous for loaded CI boxes
  while (Date.now() < deadline) {
    const d = await page.evaluate(() => {
      const b = window.__boundshot;
      const pl = b.getPlayers();
      // Keep both alive so the CPU keeps taking turns
      pl[0].hp = Math.max(pl[0].hp, 600); pl[1].hp = Math.max(pl[1].hp, 600);
      if (pl[1].haymakerMeter < 100 && Math.random() < 0.3) pl[1].haymakerMeter = 100; // exercise Haymaker too
      return { st: b.getState(), cur: b.getCurrent(), w: b.isWaiting(), n: b.getAiShotLog().length, lastPass: b.getLastPassSlot() };
    });
    if (d.st !== 'playing') {
      await harvest();
      if (shots.length >= cpuTurns || restarts >= 5) break;
      restarts++; last = -1;
      await start();
      continue;
    }
    if (d.cur !== last) {
      if (last === 1) { cpuTurnsSeen++; if (d.n === shotsAtTurn && d.lastPass === 1) cpuPasses++; }
      if (d.cur === 1) shotsAtTurn = d.n;
      last = d.cur;
    }
    if (d.cur === 0 && !d.w) {
      await page.evaluate(() => { const b = window.__boundshot; b.settlePlayerSlot(0); b.passTurn(); });
    }
    if (shots.length + d.n >= cpuTurns && !d.w) { await harvest(); break; }
    await wait(40);
  }
  if (Date.now() >= deadline) await harvest();
  assert(shots.length >= Math.min(3, cpuTurns),
    `ai ${mapId}/${cpuTank}: CPU took ${shots.length} shots (cpu turns ${cpuTurnsSeen}, passes ${cpuPasses}, restarts ${restarts})`);
  for (const s of shots) {
    assert(s.planX != null && Math.abs(s.planX - s.fireX) < 0.6,
      `ai ${mapId}/${cpuTank}: solved at fire x (plan ${s.planX} vs fire ${s.fireX})`);
    assert(s.planTilt != null && Math.abs(s.planTilt - s.fireTilt) < 0.6,
      `ai ${mapId}/${cpuTank}: solved with fire tilt (plan ${s.planTilt} vs fire ${s.fireTilt})`);
  }
  const cpuSelf = blasts.filter((b) => b.owner === 1 && b.hits.some((h) => h.slot === 1));
  assert(cpuSelf.length === 0, `ai ${mapId}/${cpuTank}: CPU never shelled itself (${JSON.stringify(cpuSelf)})`);
  return shots.length;
}

/** Steep-slope sweep: the AI's chosen shot never lands inside its own blast. */
async function localAiSteepSlopeSweep(page, cpuTank = 'heavy') {
  const res = await page.evaluate((cpuTank) => {
    const b = window.__boundshot;
    b.startAiMatch({ p1: 'bulwark', p2: cpuTank, mapId: 'spires' });
    const terrain = b.getTerrain();
    const pl = b.getPlayers();
    const cpu = pl[1];
    const out = [];
    for (let x = 700; x < terrain.length - 40; x += 23) {
      cpu.x = x; b.settlePlayerSlot(1);
      if (!cpu.alive) { cpu.alive = true; cpu.hp = cpu.maxHp; continue; }
      for (const slot of [1, 2, 'haymaker']) {
        cpu.weaponSlot = slot;
        for (const w of [-8, 0, 8]) {
          b.setWind(w);
          const plan = b.planAIShot(1);
          if (!plan) continue; // PASS (no safe shot) is a valid answer
          const def = b.activeWeaponDef(1);
          out.push({ x: Math.round(cpu.x), slot, w, tilt: Math.round(plan.fireTilt), selfDist: Math.round(plan.selfDist), r: def.blast + 28 });
        }
      }
    }
    return out.filter(Boolean);
  }, cpuTank);
  const steep = res.filter((r) => Math.abs(r.tilt) >= 20).length;
  const bad = res.filter((r) => !(r.selfDist > r.r));
  assert(res.length > 30, `sweep sampled ${res.length} plans (${steep} on >=20deg slopes)`);
  assert(bad.length === 0, `sweep: AI plan never lands in own blast (${JSON.stringify(bad.slice(0, 5))})`);
  return { n: res.length, steep };
}

async function browserPhase() {
  let puppeteer;
  try { puppeteer = require('puppeteer-core'); } catch (_) { puppeteer = null; }
  if (!puppeteer || !fs.existsSync(CHROME)) {
    if (process.env.DAMAGE_REQUIRE_BROWSER) throw new Error('browser phase required but puppeteer-core/Chrome missing');
    console.warn('WARN: puppeteer-core or Chrome missing — local (browser) phase SKIPPED');
    return;
  }
  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error('[pageerror]', e.message));
    await page.setViewport({ width: 1280, height: 720 });
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
    for (const tankB of TANK_IDS) {
      for (const slot of [1, 2, 'haymaker']) {
        await localVolley(page, tankB, slot, { turnFlip: false });
      }
    }
    // Multi-hit / delayed spawns resolving after the turn index moved
    for (const slot of [1, 2, 'haymaker']) await localVolley(page, 'scout', slot, { turnFlip: true });
    console.log('  local volleys OK (slot 1 / 2 / Haymaker, incl. scout delayed spawns after turn flip)');
    for (const t of ['heavy', 'walker', 'hover']) {
      const sweep = await localAiSteepSlopeSweep(page, t);
      console.log(`  AI steep-slope sweep OK ${t} (${sweep.n} plans, ${sweep.steep} on >=20deg slopes)`);
    }
    const turns = Number(process.env.DAMAGE_AI_TURNS || 4);
    let n = 0;
    for (const [mapId, t] of [['spires', 'heavy'], ['meadows', 'scout'], ['spires', 'walker'], ['meadows', 'hover']]) {
      n += await localAiAimsFromFirePosition(page, mapId, t, turns);
    }
    console.log(`  live CPU turns OK (${n} shots solved at fire position/tilt, no self-shelling)`);
  } finally {
    await browser.close();
    server.kill();
  }
}

(async () => {
  sharedResolverChecks(planBlastDamage, 'shared');
  const mirror = await import(pathToFileURL(path.join(ROOT, 'public/js/weapons.js')).href);
  assert(typeof mirror.planBlastDamage === 'function', 'public mirror exports planBlastDamage');
  sharedResolverChecks(mirror.planBlastDamage, 'public');
  computeDamageParity();
  console.log('  shared + public blast resolver OK');

  for (const tankB of TANK_IDS) {
    for (const slot of [1, 2, 'haymaker']) {
      serverVolley(tankB, slot, { turnFlip: false });
      serverVolley(tankB, slot, { turnFlip: true });
    }
  }
  console.log('  server volleys OK (slot 1 / 2 / Haymaker, incl. delayed spawns after turn flip)');

  if (!process.env.DAMAGE_SKIP_BROWSER) await browserPhase();
  console.log(`damage-target-test: PASS (${passed} assertions)`);
  process.exit(0);
})().catch((e) => {
  console.error(e.message || e);
  console.error(`damage-target-test: FAIL after ${passed} passing assertions`);
  process.exit(1);
});
