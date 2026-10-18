'use strict';
/**
 * Shared ballistics / movement constants + pure helpers.
 * Used by Node server (require) and mirrored in public/js/physics.js for the browser.
 * Keep both files in sync — parity tests compare them.
 */

const maps = require('./maps');

const GRAVITY = 0.245;
const WIND_SCALE = 0.014;
/**
 * v1.12.3 wind fix. Wind is rolled per turn as an integer in [-WIND_MAX, WIND_MAX]
 * (never 0; map windBias added then clamped) and pushes a shell sideways by
 * wind * WIND_SCALE px/frame² — unchanged, so wind reads and bends the same early
 * in flight. What's new: the TOTAL sideways speed wind can add to one shell is
 * capped at WIND_MAX_DRIFT px/frame. Before, a long lob into a gale (±10 for
 * ~150 frames = 21 px/frame of push) could never reach a far enemy; the cap keeps
 * every map / spawn / weapon hittable (scripts/wind-test.js) while short and
 * medium shots still feel the full wind.
 */
const WIND_MAX = 10;
const WIND_MAX_DRIFT = 7;
const MAX_POWER = 22;
const MAX_HORIZ_VX = 15;
const HORIZ_VX_KEEP = 0.25;
const TURN_SECONDS = 40;
const WORLD = { w: 1400, h: 720 };
const VIEW_H = 720;
const FIXED_DT = 1000 / 60;
const CHARGE_HALF_MS = 1100;
const ANGLE_SPEED = 1.0;
const ANGLE_SPEED_FAST = 3.0;
const MOVE_ACCEL = 0.18;
const MOVE_FRICTION = 0.55;
const MUZZLE_LEN = 22;
const TANK_FOOT = 12;
const MAX_CLIMB = 18;
const MAX_DROP = 36;
const FUEL_PER_PX = 0.22;

const TANK_HALF_W = 18; // sample chassis left/right for slope
const TILT_SMOOTH = 0.22; // lerp factor per settle / tick
const MAX_TILT_DEG = 55;

/** Local ground slope in degrees (canvas: + = clockwise / downhill to the right). */
function groundSlopeDeg(terrain, x, halfW = TANK_HALF_W) {
  if (!terrain) return 0;
  const w = terrain.length;
  const xL = Math.max(0, Math.min(w - 1, x - halfW));
  const xR = Math.max(0, Math.min(w - 1, x + halfW));
  const yL = groundY(terrain, xL);
  const yR = groundY(terrain, xR);
  const dx = xR - xL;
  if (Math.abs(dx) < 0.001) return 0;
  let deg = (Math.atan2(yR - yL, dx) * 180) / Math.PI;
  if (deg > MAX_TILT_DEG) deg = MAX_TILT_DEG;
  if (deg < -MAX_TILT_DEG) deg = -MAX_TILT_DEG;
  return deg;
}

/** Smooth body tilt toward terrain slope. snap=true jumps immediately (spawn/crater). */
function updateBodyTilt(p, terrain, snap = false) {
  const target = groundSlopeDeg(terrain, p.x);
  if (p.tilt == null || snap) {
    p.tilt = target;
  } else {
    p.tilt += (target - p.tilt) * TILT_SMOOTH;
    if (Math.abs(target - p.tilt) < 0.05) p.tilt = target;
  }
  return p.tilt;
}

/**
 * Body-relative aim → world elevation (deg).
 * Canvas +tilt is clockwise / downhill-right; facing folds the sign so
 * downhill shots lean with the slope for both facings.
 */
function worldAimDeg(p) {
  return (p.angle || 0) - (p.facing || 1) * (p.tilt || 0);
}

/**
 * Muzzle in world space. Aim is body-relative; world direction follows chassis tilt
 * so hill/crevice shots arc with the surface (preview + fire share this).
 */
function muzzlePoint(p) {
  const tilt = ((p.tilt || 0) * Math.PI) / 180;
  const rad = (worldAimDeg(p) * Math.PI) / 180;
  const tx = p.x + 10 * Math.sin(tilt);
  const ty = p.y - 10 * Math.cos(tilt);
  return {
    x: tx + p.facing * Math.cos(rad) * MUZZLE_LEN,
    y: ty - Math.sin(rad) * MUZZLE_LEN,
  };
}

function launchVelocity(p, power01) {
  const rad = (worldAimDeg(p) * Math.PI) / 180;
  const speed = power01 * MAX_POWER;
  let vx = p.facing * Math.cos(rad) * speed;
  const vy = -Math.sin(rad) * speed;
  const ax = Math.abs(vx);
  if (ax > MAX_HORIZ_VX) {
    vx = Math.sign(vx) * (MAX_HORIZ_VX + (ax - MAX_HORIZ_VX) * HORIZ_VX_KEEP);
  }
  return { vx, vy };
}

/**
 * One ballistic tick (server, local game, aim preview and CPU sims all use this).
 * wdv = sideways speed wind has added to this shell so far (carry it per shell;
 * omit/0 at launch). Wind accel is applied until |wdv| reaches WIND_MAX_DRIFT.
 */
function stepBallistic(x, y, vx, vy, windVal, wdv = 0) {
  vy += GRAVITY;
  const drift = Math.max(-WIND_MAX_DRIFT, Math.min(WIND_MAX_DRIFT, (wdv || 0) + (windVal || 0) * WIND_SCALE));
  vx += drift - (wdv || 0);
  x += vx;
  y += vy;
  return { x, y, vx, vy, wdv: drift };
}

/**
 * Roll a turn's wind in the shared range: integer in [-WIND_MAX, WIND_MAX], never 0,
 * plus the map's windBias, clamped. Server match + local game both call this.
 */
function rollWind(windBias = 0, rand = Math.random) {
  let w = Math.round((rand() * 2 - 1) * WIND_MAX);
  if (Math.abs(w) < 1) w = rand() > 0.5 ? 1 : -1;
  if (windBias) w = Math.max(-WIND_MAX, Math.min(WIND_MAX, w + windBias));
  if (w === 0) w = Math.sign(windBias) || 1; // bias can cancel the roll; keep wind non-zero
  return w;
}

function groundY(terrain, x, fallbackH = VIEW_H) {
  if (!terrain) return fallbackH * 0.7;
  const w = terrain.length;
  const clamped = Math.max(0, Math.min(w - 1, x));
  const x0 = Math.floor(clamped);
  const x1 = Math.min(w - 1, x0 + 1);
  const t = clamped - x0;
  return terrain[x0] * (1 - t) + terrain[x1] * t;
}

function flatten(h, start, width, soft) {
  const w = h.length;
  const s = Math.max(0, Math.min(w - 1, start | 0));
  const ww = Math.min(width, w - s);
  if (ww <= 0) return;
  let sum = 0;
  for (let i = 0; i < ww; i++) sum += h[s + i];
  const avg = sum / ww;
  for (let i = 0; i < ww; i++) {
    const edge = Math.min(i, ww - 1 - i);
    const t = Math.min(1, edge / Math.max(1, soft));
    h[s + i] = h[s + i] * (1 - t) + avg * t;
  }
}

/** Legacy single-map generator — delegates to Rolling Meadows. */
function generateTerrain(seed = Date.now(), mapId = 'meadows') {
  const { terrain } = maps.generateMapTerrain(mapId, seed);
  return terrain;
}

function carveCircle(terrain, cx, cy, r) {
  const w = terrain.length;
  const x0 = Math.max(0, Math.floor(cx - r - 1));
  const x1 = Math.min(w - 1, Math.ceil(cx + r + 1));
  for (let x = x0; x <= x1; x++) {
    const dx = x - cx;
    const under = r * r - dx * dx;
    if (under < 0) continue;
    const half = Math.sqrt(under);
    const cTop = cy - half;
    const cBot = cy + half;
    const surf = terrain[x];
    if (cTop <= surf + 2 && cBot > surf) {
      terrain[x] = Math.min(VIEW_H - 8, Math.max(surf, cBot));
    }
  }
}

/** Columns within this many px of a live tank never receive dirt (no self/foe burial). */
const MOUND_KEEP_OUT = 22;
/** Beyond the keep-out, dirt may rise at most this many px per px of distance from a tank (walkable ramp, never a well). */
const MOUND_RAMP = 0.5;
/** Dome height as a fraction of its radius. */
const MOUND_HEIGHT = 0.6;
/** Dirt never rises above this world Y (keeps the sky lane open). */
const MOUND_MIN_Y = 60;

/**
 * Slice 5 terrain-builder: raise a dirt dome of radius r centered on the
 * impact x, peaking MOUND_HEIGHT*r above the impact y. Columns next to any
 * live tank in `keepOut` are skipped, and past that the dirt is capped to a
 * gentle ramp up from the tank's ground, so a mound can never bury a tank
 * or sink it in a walled well.
 * @param {Array<{x:number, alive?:boolean}>} [keepOut]
 * @returns {number} columns raised
 */
function raiseMound(terrain, cx, cy, r, keepOut) {
  if (!terrain || !(r > 0)) return 0;
  const w = terrain.length;
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(w - 1, Math.ceil(cx + r));
  const guards = (keepOut || [])
    .filter((p) => p && p.alive !== false && Number.isFinite(p.x))
    .map((p) => ({ x: p.x, gy: terrain[Math.max(0, Math.min(w - 1, Math.round(p.x)))] }));
  let n = 0;
  for (let x = x0; x <= x1; x++) {
    const dx = x - cx;
    const under = r * r - dx * dx;
    if (under <= 0) continue;
    let top = Math.max(MOUND_MIN_Y, cy - Math.sqrt(under) * MOUND_HEIGHT);
    for (const g of guards) {
      const d = Math.abs(g.x - x) - MOUND_KEEP_OUT;
      top = Math.max(top, d < 0 ? Infinity : g.gy - d * MOUND_RAMP);
    }
    if (top < terrain[x]) { terrain[x] = top; n++; }
  }
  return n;
}

function stickToGround(p, terrain) {
  const w = terrain ? terrain.length : WORLD.w;
  p.y = groundY(terrain, p.x) - TANK_FOOT;
  updateBodyTilt(p, terrain, false);
  if (p.y > VIEW_H - 5 || p.x < 10 || p.x > w - 10) {
    p.hp = 0;
    p.alive = false;
  }
}

/** Pit rescue / fall-death tuning (explosion holes, not gentle valleys). */
const RESCUE_RADIUS = 160;
const RESCUE_STEP = 4;
const RESCUE_MIN_DEPTH = 36;
const PIT_HORIZON = 280;
const PIT_BURIED_DEPTH = 64;
const PIT_ESCAPE_RANGE = 300;
const PIT_ESCAPE_STEP = 4;

/** Highest ledge (lowest Y) near x; prefers closest column among near-ties. */
function findBestLedge(terrain, x, radius = RESCUE_RADIUS) {
  const w = terrain.length;
  let bestY = groundY(terrain, x);
  for (let d = -radius; d <= radius; d += RESCUE_STEP) {
    const nx = Math.max(30, Math.min(w - 30, x + d));
    const gy = groundY(terrain, nx);
    if (gy < bestY) bestY = gy;
  }
  let bestX = x;
  let bestDist = Infinity;
  for (let d = -radius; d <= radius; d += RESCUE_STEP) {
    const nx = Math.max(30, Math.min(w - 30, x + d));
    const gy = groundY(terrain, nx);
    if (gy <= bestY + 3) {
      const dist = Math.abs(nx - x);
      if (dist < bestDist) {
        bestDist = dist;
        bestX = nx;
      }
    }
  }
  return { bestX, bestY, depth: groundY(terrain, x) - bestY };
}

/** Walk with climb/drop limits toward a target surface height (smaller Y = higher). */
function canWalkToHeight(terrain, startX, targetY, maxDist = PIT_ESCAPE_RANGE) {
  const w = terrain.length;
  for (const dir of [-1, 1]) {
    let x = startX;
    let y = groundY(terrain, startX);
    let dist = 0;
    while (dist < maxDist) {
      if (y <= targetY) return true;
      const nx = x + dir * PIT_ESCAPE_STEP;
      if (nx < 30 || nx > w - 30) break;
      const gy = groundY(terrain, nx);
      if (y - gy > MAX_CLIMB) break;
      if (gy - y > MAX_DROP) break;
      x = nx;
      y = gy;
      dist += PIT_ESCAPE_STEP;
    }
    if (y <= targetY) return true;
  }
  return false;
}

/**
 * Deep unclimbable pit vs local horizon.
 * Driveable valleys return false (can walk out). Steep crater walls return true.
 */
function isTrappedInPit(terrain, x) {
  if (!terrain) return false;
  const rim = findBestLedge(terrain, x, PIT_HORIZON);
  if (rim.depth < PIT_BURIED_DEPTH) return false;
  if (canWalkToHeight(terrain, x, rim.bestY + 24, PIT_ESCAPE_RANGE)) return false;
  return true;
}

/**
 * After craters: slide to a standable rim if deep + unclimbable.
 * Skips gentle valleys the tank could still drive out of.
 * @returns {{ rescued: boolean, depth: number }}
 */
function rescueFromCrater(p, terrain) {
  const rim = findBestLedge(terrain, p.x, RESCUE_RADIUS);
  let rescued = false;
  // Slide to rim only for deep + unclimbable pits (jagged explosion holes).
  // Climbable bowls / natural valleys are left alone so driving still works.
  if (rim.depth > RESCUE_MIN_DEPTH
      && !canWalkToHeight(terrain, p.x, rim.bestY + 24, RESCUE_RADIUS + 40)) {
    p.x = rim.bestX;
    rescued = true;
  }
  stickToGround(p, terrain);
  return { rescued, depth: findBestLedge(terrain, p.x, RESCUE_RADIUS).depth };
}

/**
 * Snap to ground, crater-rescue, then fall-death if still buried with no escape.
 * @returns {{ rescued: boolean, buried: boolean }}
 */
function settlePlayer(p, terrain) {
  const { rescued } = rescueFromCrater(p, terrain);
  updateBodyTilt(p, terrain, true);
  let buried = false;
  if (p.alive && p.hp > 0 && isTrappedInPit(terrain, p.x)) {
    p.hp = 0;
    p.alive = false;
    buried = true;
  }
  return { rescued, buried };
}

function tryMove(p, dir, amount, terrain) {
  if (!p.alive || amount <= 0) return false;
  if (p.fuel <= 0) return false;
  const w = terrain.length;
  const nx = p.x + dir * amount;
  if (nx < 30 || nx > w - 30) return false;
  const gy0 = groundY(terrain, p.x);
  const gy1 = groundY(terrain, nx);
  if (gy0 - gy1 > MAX_CLIMB) return false;
  if (gy1 - gy0 > MAX_DROP) return false;
  const dist = Math.abs(nx - p.x);
  const cost = dist * FUEL_PER_PX;
  if (p.fuel < cost * 0.25) return false;
  p.x = nx;
  p.facing = dir < 0 ? -1 : 1;
  p.fuel = Math.max(0, p.fuel - cost);
  stickToGround(p, terrain);
  return true;
}

function stepChargeOscillator(chargePower, chargeDir) {
  const edge = Math.min(chargePower, 1 - chargePower);
  const t = Math.min(1, edge / 0.16);
  const ease = 0.58 + 0.42 * (t * t * (3 - 2 * t));
  let power = chargePower + chargeDir * (FIXED_DT / CHARGE_HALF_MS) * ease;
  let dir = chargeDir;
  if (power >= 1) { power = 1; dir = -1; }
  else if (power <= 0) { power = 0; dir = 1; }
  return { chargePower: power, chargeDir: dir };
}

/**
 * @param {number} dist
 * @param {number} blast
 * @param {number} damage
 * @param {boolean} isSelf
 * @param {boolean} [isFriendly] teammate (not self)
 */
function computeDamage(dist, blast, damage, isSelf, isFriendly = false) {
  const radius = blast + 28;
  if (dist >= radius) return 0;
  const falloff = Math.max(0, 1 - dist / radius);
  let dmg = Math.round(damage * (0.35 + 0.65 * falloff));
  if (isSelf) dmg = Math.round(dmg * 0.35);
  else if (isFriendly) dmg = Math.round(dmg * maps.FRIENDLY_FIRE_MULT);
  return dmg;
}

module.exports = {
  GRAVITY,
  WIND_SCALE,
  WIND_MAX,
  WIND_MAX_DRIFT,
  rollWind,
  MAX_POWER,
  MAX_HORIZ_VX,
  HORIZ_VX_KEEP,
  TURN_SECONDS,
  WORLD,
  VIEW_H,
  FIXED_DT,
  CHARGE_HALF_MS,
  ANGLE_SPEED,
  ANGLE_SPEED_FAST,
  MOVE_ACCEL,
  MOVE_FRICTION,
  MUZZLE_LEN,
  TANK_FOOT,
  MAX_CLIMB,
  MAX_DROP,
  FUEL_PER_PX,
  TANK_HALF_W,
  TILT_SMOOTH,
  MAX_TILT_DEG,
  groundSlopeDeg,
  updateBodyTilt,
  worldAimDeg,
  muzzlePoint,
  launchVelocity,
  stepBallistic,
  groundY,
  flatten,
  generateTerrain,
  carveCircle,
  raiseMound,
  MOUND_KEEP_OUT,
  stickToGround,
  RESCUE_RADIUS,
  RESCUE_MIN_DEPTH,
  PIT_HORIZON,
  PIT_BURIED_DEPTH,
  findBestLedge,
  canWalkToHeight,
  isTrappedInPit,
  rescueFromCrater,
  settlePlayer,
  tryMove,
  stepChargeOscillator,
  computeDamage,
};
