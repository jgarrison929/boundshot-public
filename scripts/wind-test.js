'use strict';
/**
 * v1.12.3 wind fix — "wind makes a shot harder, never impossible".
 *
 * Real shared physics via the authoritative server Match (launchVelocity,
 * stepBallistic + wind, Skip Shot bounce, spread fans, burst spawns, direct-hit
 * checks). For every map x terrain seed x every spawn pair the modes generate
 * (1v1/2v2/3v3 spawn lists, both sides shooting) x every wind in the shared
 * range (min..max, both directions, extremes included), asserts at least one
 * angle (5..85) / power (<= 1.0, the charge cap) pair puts a blast on the
 * enemy (planBlastDamage > 0), for each weapon class. Then all 18 weapons at
 * the wind extremes. Terrain is never modified by the probes.
 *
 *   node scripts/wind-test.js            (ROOT=<checkout> to run another tree)
 *   WIND_SEEDS=n  WIND_FAST=1 (weapon classes, all 18 only at the extremes)
 */
const path = require('path');
const ROOT = process.env.ROOT || path.join(__dirname, '..');
const { Match } = require(path.join(ROOT, 'server/match'));
const maps = require(path.join(ROOT, 'shared/maps'));
const phys = require(path.join(ROOT, 'shared/physics'));
const W = require(path.join(ROOT, 'shared/weapons'));
const { TANKS } = require(path.join(ROOT, 'shared/tanks'));

const WIND_MAX = phys.WIND_MAX != null ? phys.WIND_MAX : 10; // pre-1.12.3 main hardcoded ±10
const SEEDS = Array.from({ length: Number(process.env.WIND_SEEDS || 4) }, (_, i) => 1000 + i * 7919);
const FULL = !process.env.WIND_FAST; // default: every weapon at every wind (WIND_FAST=1: classes + extremes)
let passed = 0;
const failures = [];

// Weapon classes: one representative per flight behaviour, the smallest blast in the class.
const ALL = [];
for (const t of TANKS) for (const slot of [1, 2, 'haymaker']) ALL.push({ tankId: t.id, slot, def: W.getWeaponDef(t.id, slot) });
const CLASSES = {};
for (const w of ALL) {
  const k = w.def.weapon === 'double' || w.def.weapon === 'triple' ? 'burst' : w.def.weapon;
  if (!CLASSES[k] || w.def.blast < CLASSES[k].def.blast) CLASSES[k] = w;
}

function makeMatch(mapId, seed) {
  const players = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, tankId: 'bulwark', ready: true }));
  const m = new Match({ code: 'WIND', mode: '3v3', mapId, players }, () => {});
  const gen = maps.generateMapTerrain(mapId, seed);
  m.terrain = gen.terrain; m.worldW = m.terrain.length;
  m.players.forEach((p) => { p.x = maps.spawnXForSlot(m.map, p.slot, 3); phys.settlePlayer(p, m.terrain); });
  m._pushEvent = () => {};
  m._broadcastState = () => {};
  return m;
}

/** Does any shell of this shot damage `target`? Terrain untouched. */
function shotHits(m, shooter, target, w, angle, power) {
  let hit = false;
  m._explodeAt = (x, y, blast, damage) => {
    if (hit) return;
    const res = W.planBlastDamage([{ ...target }], x, y, blast, damage, shooter.slot, {});
    if (res.some((h) => h.slot === target.slot && h.dmg > 0)) hit = true;
  };
  m.projectiles = []; m.pendingSpawns = []; m.waitingShot = false; m.over = false;
  m.current = shooter.slot;
  shooter.tankId = w.tankId; shooter.haymakerMeter = 100; shooter.ammo2 = 5; shooter.itemThisTurn = null;
  shooter.weaponSlot = w.slot;
  m.players.forEach((p) => { p.alive = (p === shooter || p === target); });
  const facing = target.x > shooter.x ? 1 : -1;
  if (!m.fire(shooter.id || `p${shooter.slot}`, power, angle, facing, w.slot)) throw new Error(`fire rejected ${w.tankId}/${w.slot}`);
  for (let f = 0; f < 900 && !hit && (m.projectiles.length || m.pendingSpawns.length); f++) m._fixedTick();
  return hit;
}

function canHit(m, shooter, target, w) {
  for (const [da, dp] of [[4, 0.05], [1, 0.01]]) {
    for (let power = 1; power >= 0.05 - 1e-9; power -= dp) {
      for (let angle = 5; angle <= 85; angle += da) {
        if (shotHits(m, shooter, target, w, angle, power)) return { angle, power: Math.round(power * 100) / 100 };
      }
    }
  }
  return null;
}

async function unitChecks() {
  if (phys.WIND_MAX == null) return; // pre-1.12.3 tree: only the sweep applies
  const fs = require('fs');
  const { pathToFileURL } = require('url');
  const pub = await import(pathToFileURL(path.join(ROOT, 'public/js/physics.js')).href);
  const ok = (c, msg) => { if (!c) { console.error(`FAIL: ${msg}`); process.exit(1); } passed++; };
  for (const k of ['WIND_MAX', 'WIND_MAX_DRIFT', 'WIND_SCALE', 'GRAVITY']) ok(pub[k] === phys[k], `public/js/physics ${k} mirrors shared (${pub[k]} vs ${phys[k]})`);
  // identical integrator: a gale lob traced by both copies
  let a = { x: 0, y: 0, vx: 4, vy: -15, wdv: 0 }; let b = { ...a };
  for (let i = 0; i < 300; i++) {
    a = phys.stepBallistic(a.x, a.y, a.vx, a.vy, 10, a.wdv);
    b = pub.stepBallistic(b.x, b.y, b.vx, b.vy, 10, b.wdv);
  }
  ok(a.x === b.x && a.y === b.y && a.wdv === b.wdv, 'stepBallistic shared == public');
  ok(Math.abs(a.wdv) <= phys.WIND_MAX_DRIFT + 1e-9 && Math.abs(a.vx - 4 - a.wdv) < 1e-9, `wind drift capped at ${phys.WIND_MAX_DRIFT} (got ${a.wdv})`);
  // early flight still feels the full wind
  const one = phys.stepBallistic(0, 0, 0, 0, 10, 0);
  ok(Math.abs(one.vx - 10 * phys.WIND_SCALE) < 1e-12, 'wind accel per frame unchanged under the cap');
  // rolled range
  const seen = new Set();
  for (let i = 0; i < 20000; i++) {
    const w = phys.rollWind(0);
    ok(Number.isInteger(w) && w !== 0 && Math.abs(w) <= phys.WIND_MAX, `rollWind in range (${w})`);
    seen.add(w);
  }
  ok(seen.has(phys.WIND_MAX) && seen.has(-phys.WIND_MAX), 'rollWind reaches both extremes');
  for (let i = 0; i < 2000; i++) { const w = phys.rollWind(2); ok(Math.abs(w) <= phys.WIND_MAX && w !== 0, 'biased roll clamped'); }
  // both rollers use the shared helper
  const match = fs.readFileSync(path.join(ROOT, 'server/match.js'), 'utf8');
  const game = fs.readFileSync(path.join(ROOT, 'public/js/game.js'), 'utf8');
  ok(/rollWind\(/.test(match) && !/Math\.random\(\) \* 2 - 1\) \* 10/.test(match), 'server rolls wind via shared rollWind');
  ok(/rollWind\(/.test(game) && !/Math\.random\(\) \* 2 - 1\) \* 10/.test(game), 'local game rolls wind via shared rollWind');
  ok(!/function stepBallistic/.test(game) && /stepBallistic \} from '\.\/physics\.js'|stepBallistic,[^\n]*from '\.\/physics\.js'/.test(game), 'local game uses the shared stepBallistic');
  console.log(`unit OK: drift cap ${phys.WIND_MAX_DRIFT}, roll ±${phys.WIND_MAX}, public mirror identical`);
}

const t0 = Date.now();
const winds = [];
for (let wv = -WIND_MAX; wv <= WIND_MAX; wv++) winds.push(wv);
if (process.env.WIND_ONLY) { winds.length = 0; winds.push(...process.env.WIND_ONLY.split(',').map(Number)); } // tuning aid
let cases = 0;
(async () => {
await unitChecks();
for (const map of maps.MAPS) {
  for (const seed of SEEDS) {
    const m = makeMatch(map.id, seed);
    m.players.forEach((p, i) => { p.id = `p${i}`; });
    m.slotOf = (id) => Number(String(id).slice(1));
    const A = m.players.filter((p) => p.team === 'A');
    const B = m.players.filter((p) => p.team === 'B');
    const pairs = [];
    for (const a of A) for (const b of B) { pairs.push([a, b]); pairs.push([b, a]); }
    for (const [s, t] of pairs) {
      const sx = s.x; const tx = t.x;
      const checks = [];
      for (const wv of winds) {
        const ws = FULL || Math.abs(wv) === WIND_MAX ? ALL : Object.values(CLASSES);
        for (const w of ws) checks.push([wv, w]);
      }
      for (const [wv, w] of checks) {
        m.wind = wv;
        s.x = sx; t.x = tx; phys.settlePlayer(s, m.terrain); phys.settlePlayer(t, m.terrain);
        cases++;
        const sol = canHit(m, s, t, w);
        if (sol) passed++;
        else failures.push(`${map.id} seed=${seed} side=${s.team} shooter x=${Math.round(sx)} -> target x=${Math.round(tx)} (dist ${Math.round(Math.abs(tx - sx))}) wind=${wv > 0 ? '+' : ''}${wv} weapon=${w.tankId}/${w.slot} (${w.def.weapon})`);
      }
    }
  }
}
const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`wind range ±${WIND_MAX}, classes ${Object.entries(CLASSES).map(([k, w]) => `${k}=${w.tankId}/${w.slot}`).join(' ')}`);
if (failures.length) {
  console.log(`IMPOSSIBLE SHOTS (${failures.length} of ${cases}):`);
  for (const f of failures) console.log('  ' + f);
  console.log(`wind-test: FAIL (${failures.length} impossible of ${cases} cases, ${secs}s)`);
  process.exit(1);
}
console.log(`wind-test: PASS (${cases} cases hittable, ${passed} checks, ${maps.MAPS.length} maps x ${SEEDS.length} seeds x all spawn pairs x winds ${winds[0]}..${winds[winds.length - 1]}, ${secs}s)`);
})();
