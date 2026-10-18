'use strict';
/**
 * Slice 5 — new tanks (Strider walker, Wisp hover pod).
 *   1. Definitions: stats inside the existing ranges, shared ↔ public mirror parity.
 *   2. Mechanics: Wisp fan spread (buildShotPlan), Strider terrain-builder
 *      (blastTerrainShape + raiseMound never buries / wells a tank).
 *   3. Server sim: Strider shells raise dirt (no crater) and nobody is buried;
 *      Wisp pellets all spawn on frame 0.
 *   4. Balance: max one-turn damage (Overcharge / Encore, every pellet
 *      direct) from every tank <= 620 (< every tank's HP); Haymaker+Overcharge
 *      is the hardest hit (v1.12.2; full sweep in scripts/balance-test.js).
 */
const path = require('path');
const { pathToFileURL } = require('url');
const { TANKS, getTank } = require('../shared/tanks');
const W = require('../shared/weapons');
const phys = require('../shared/physics');
const items = require('../shared/items');
const { Match } = require('../server/match');

let passed = 0;
function assert(c, m) { if (!c) throw new Error(`FAIL: ${m}`); passed++; }

const NEW = ['walker', 'hover'];
const OLD = TANKS.map((t) => t.id).filter((id) => !NEW.includes(id)); // the pre-slice-5 tanks
const SLOTS = [1, 2, 'haymaker'];

/** Direct (dist 0) damage of every shell in one turn via the real resolver. */
function directVolley(tankId, slot, item) {
  const def = W.getWeaponDef(tankId, slot);
  const plan = items.applyItemToShotPlan(W.buildShotPlan(def, 6, -6), item);
  let total = 0;
  for (const s of plan) {
    const victim = { slot: 0, x: 500, y: 500, alive: true, team: 'A' };
    const owner = { slot: 1, x: 2000, y: 500, alive: true, team: 'B' };
    const hits = W.planBlastDamage([victim, owner], 500, 500, def.blast, def.damage, 1,
      { damageMult: items.shotDamageMult(item, s) });
    total += hits.find((h) => h.slot === 0).dmg;
  }
  return total;
}
function maxTurn(tankId) {
  let best = { dmg: 0 };
  for (const slot of SLOTS) {
    for (const item of [null, 'overcharge', 'encore']) {
      if (slot === 'haymaker' && item === 'encore') continue; // never combines
      const dmg = directVolley(tankId, slot, item);
      if (dmg > best.dmg) best = { dmg, slot, item };
    }
  }
  return best;
}

(async () => {
  // 1. definitions -----------------------------------------------------------
  const pub = await import(pathToFileURL(path.join(__dirname, '../public/js/tanks.js')).href);
  const pubW = await import(pathToFileURL(path.join(__dirname, '../public/js/weapons.js')).href);
  const pubP = await import(pathToFileURL(path.join(__dirname, '../public/js/physics.js')).href);
  assert(TANKS.length === 6, `6 tanks (got ${TANKS.length})`);
  const old = TANKS.filter((t) => OLD.includes(t.id));
  const rng = (k) => [Math.min(...old.map((t) => t[k])), Math.max(...old.map((t) => t[k]))];
  for (const id of NEW) {
    const t = getTank(id);
    assert(t.id === id && t.shape, `${id} defined with a silhouette shape`);
    for (const k of ['hp', 'fuel', 'moveSpeed']) {
      const [lo, hi] = rng(k);
      assert(t[k] >= lo && t[k] <= hi, `${id}.${k}=${t[k]} inside existing range ${lo}-${hi}`);
    }
    for (const slot of SLOTS) {
      const d = W.getWeaponDef(id, slot);
      assert(d && d.damage > 0 && d.blast > 0, `${id}/${slot} defined`);
      assert(d.delayCost === W.delayCost(slot), `${id}/${slot} delay cost ${d.delayCost}`);
      assert(d.blast >= 20 && d.blast <= 100 && d.damage <= 700, `${id}/${slot} damage/blast in range`);
    }
    assert(t.damage === W.getWeaponDef(id, 1).damage * (W.getWeaponDef(id, 1).weapon === 'spread' ? W.getWeaponDef(id, 1).burst : 1),
      `${id} card damage = slot 1 volley`);
  }
  assert(JSON.stringify(pub.TANKS) === JSON.stringify(TANKS), 'public/js/tanks.js mirrors shared TANKS');
  assert(JSON.stringify(pubW.LOADOUTS) === JSON.stringify(W.LOADOUTS), 'public/js/weapons.js mirrors shared LOADOUTS');
  const names = TANKS.map((t) => t.name.toLowerCase());
  assert(new Set(names).size === names.length, 'unique tank names');
  console.log('  definitions OK');

  // 2. mechanics -------------------------------------------------------------
  for (const slot of SLOTS) {
    const d = W.getWeaponDef('hover', slot);
    const plan = W.buildShotPlan(d, 8, -6);
    const pubPlan = pubW.buildShotPlan(d, 8, -6);
    assert(JSON.stringify(plan) === JSON.stringify(pubPlan), `hover/${slot} plan mirror parity`);
    assert(plan.length === d.burst && plan.every((s) => s.delay === 0), `hover/${slot}: ${d.burst} pellets on frame 0`);
    const angs = plan.map((s) => Math.atan2(s.vy, s.vx));
    const mid = Math.atan2(-6, 8);
    const spread = (d.spreadDeg * Math.PI) / 180;
    assert(Math.abs(Math.min(...angs) - (mid - spread)) < 1e-9 && Math.abs(Math.max(...angs) - (mid + spread)) < 1e-9, `hover/${slot}: fan ±${d.spreadDeg}°`);
    assert(plan.every((s) => Math.abs(Math.hypot(s.vx, s.vy) - 10) < 1e-9), `hover/${slot}: pellets keep launch speed`);
    assert(W.blastTerrainShape(d, d.blast).carve === d.blast, `hover/${slot} carves a crater`);
  }
  for (const id of OLD) for (const slot of SLOTS) {
    const d = W.getWeaponDef(id, slot);
    assert(JSON.stringify(W.buildShotPlan(d, 7, -5)) === JSON.stringify(pubW.buildShotPlan(d, 7, -5)), `${id}/${slot} plan unchanged`);
    assert(W.blastTerrainShape(d, d.blast).mound === 0, `${id}/${slot} no mound`);
  }
  for (const slot of SLOTS) {
    const d = W.getWeaponDef('walker', slot);
    const sh = W.blastTerrainShape(d, d.blast);
    assert(sh.carve === 0 && sh.mound === d.mound, `walker/${slot} builds dirt (mound ${d.mound}), no crater`);
    assert(JSON.stringify(sh) === JSON.stringify(pubW.blastTerrainShape(d, d.blast)), `walker/${slot} shape mirror parity`);
  }
  // raiseMound on flat ground with a tank right at the impact
  for (const impl of [phys, pubP]) {
    const t = new Float32Array(400).fill(500);
    const tank = { x: 200, alive: true };
    const n = impl.raiseMound(t, 230, 500, 64, [tank]);
    assert(n > 0, 'mound raised some columns');
    for (let x = 178; x <= 222; x++) assert(t[x] === 500, `column ${x} beside tank untouched`);
    // ramp: never steeper than MOUND_RAMP away from the tank, so it can drive out
    for (let x = 222; x < 300; x++) assert(500 - t[x] <= (x - 200 - 22) * 0.5 + 1e-6, `ramp ok at ${x}`);
    const free = new Float32Array(400).fill(500);
    impl.raiseMound(free, 200, 500, 60, []);
    assert(Math.abs(free[200] - (500 - 36)) < 1e-6 && free[139] === 500 && free[261] === 500, 'dome height 0.6r, width 2r');
  }
  console.log('  mechanics OK (fan spread, terrain-builder mound + keep-out ramp)');

  // 3. server sim ------------------------------------------------------------
  for (const slot of SLOTS) {
    const m = new Match({ code: 'MOB', mode: '1v1', mapId: 'meadows', players: [
      { id: 'a', name: 'A', tankId: 'walker', ready: true }, { id: 'b', name: 'B', tankId: 'hover', ready: true },
    ] }, () => {});
    m.terrain.fill(560); m.wind = 0;
    const [A, B] = m.players;
    A.x = 300; B.x = 900;
    for (const p of m.players) { phys.stickToGround(p, m.terrain); p.tilt = 0; }
    const before = Float32Array.from(m.terrain);
    m._explodeAt(600, 560, W.getWeaponDef('walker', slot).blast, W.getWeaponDef('walker', slot).damage, 0, 1, { weaponSlot: slot });
    const d = W.getWeaponDef('walker', slot);
    assert(m.terrain[600] < before[600] - d.mound * 0.5, `server walker/${slot}: dirt raised at impact`);
    assert(m.terrain.every((h, i) => h <= before[i]), `server walker/${slot}: no crater dug`);
    // direct hit on B: B stays on top of ground, not buried, can still move
    const yB = B.y;
    m._explodeAt(B.x, B.y, d.blast, d.damage, 0, 1, { weaponSlot: slot, directSlot: 1 });
    const fate = phys.settlePlayer(B, m.terrain);
    assert(B.alive && phys.groundY(m.terrain, B.x) >= B.y + phys.TANK_FOOT - 2, `server walker/${slot}: direct-hit foe not buried (${JSON.stringify(fate)})`);
    assert(!phys.isTrappedInPit(m.terrain, B.x), `server walker/${slot}: foe not walled in`);
    void yB;
  }
  {
    const m = new Match({ code: 'MOB2', mode: '1v1', mapId: 'meadows', players: [
      { id: 'a', name: 'A', tankId: 'hover', ready: true }, { id: 'b', name: 'B', tankId: 'bulwark', ready: true },
    ] }, () => {});
    m.current = 0;
    assert(m.fire('a', 0.6, 45, 1, 1) === true, 'server hover fire accepted');
    assert(m.projectiles.length === 3 && m.pendingSpawns.length === 0, `hover Fan Shot: 3 pellets at once (got ${m.projectiles.length})`);
    const vs = m.projectiles.map((p) => Math.atan2(p.vy, p.vx));
    assert(new Set(vs.map((v) => v.toFixed(4))).size === 3, 'pellets fanned');
  }
  console.log('  server sim OK');

  // 4. balance ---------------------------------------------------------------
  const minHp = Math.min(...TANKS.map((t) => t.hp));
  for (const t of TANKS) {
    const id = t.id;
    const best = maxTurn(id);
    const haymakerOc = directVolley(id, 'haymaker', 'overcharge');
    assert(best.dmg <= 620, `${id}: max one-turn damage ${best.dmg} (${best.slot}+${best.item}) <= 620`);
    assert(best.dmg < minHp, `${id}: max one-turn ${best.dmg} < weakest HP ${minHp}`);
    assert(haymakerOc === best.dmg, `${id}: Haymaker+Overcharge ${haymakerOc} is the hardest hit (${best.slot}+${best.item})`);
    for (const slot of [1, 2]) {
      const dt = directVolley(id, slot, 'encore');
      assert(dt <= 620, `${id}/${slot}: direct Encore ${dt} <= 620`);
    }
    if (OLD.includes(id)) assert(haymakerOc >= 540, `${id}: Haymaker+Overcharge ${haymakerOc} >= 540`);
    console.log(`    ${t.name} max one-turn ${best.dmg} (${best.slot}+${best.item}), Haymaker+OC ${haymakerOc}`);
  }
  console.log(`tanks-test: PASS (${passed} assertions)`);
})().catch((e) => { console.error(e.message || e); console.error(`tanks-test: FAIL after ${passed}`); process.exit(1); });
