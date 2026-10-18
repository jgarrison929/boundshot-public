'use strict';
/**
 * Combat popups (slice 2) — shared hit-event rules for the local sim
 * (vs AI / hotseat, public/js/game.js explodeAt) and the server
 * (Match._explodeAt). Both call the same helpers so every client renders the
 * same popups from the same event shape.
 *
 * Per turn the shooter gets a tally (createTurnTally at fire time). Every
 * blast that damages an ENEMY tank (not self, not a teammate) produces one
 * hit event via recordBlastHits:
 *
 *   {
 *     kind: 'hit',
 *     ownerSlot,        // shooter (pinned on the projectile at fire time)
 *     slot,             // enemy victim
 *     dmg,              // this blast's damage to the victim
 *     x, y,             // victim position at impact (pre-knockback)
 *     direct,           // shell touched the victim's body → CRITICAL!! (label only)
 *     hitCount,         // nth damaging blast on this victim this turn (≥2 → "N HIT!!")
 *     total,            // tallied damage on this victim this turn
 *     trickShot,         // true on the FIRST qualifying hit this turn → TRICK SHOT! banner
 *     trickReason,       // 'far' (> TRICK_SHOT_DIST_FRAC of world width) | 'bounce' | null
 *     bounces,          // Skip Shot ground bounces this shell made before the blast
 *     tap,              // Encore volley (1 | 2)
 *     dist,             // |victim.x - shooter fire x| (px)
 *   }
 *
 * popupsForHitEvent(ev) turns one event into render specs (key/type/text/
 * value). Keys are stable per shooter+victim so a later hit updates the same
 * popup in place instead of stacking a duplicate. No damage or economy here —
 * popups are labels only.
 */

/** TRICK SHOT! when the victim is more than this fraction of world width away. */
const TRICK_SHOT_DIST_FRAC = 0.5;
/** Shell within this many px of a tank centre = touched the body (projectile collision radius). */
const DIRECT_HIT_RADIUS = 18;
/** Render order top → bottom in the popup stack. */
const POPUP_ORDER = ['good', 'critical', 'multi'];
/** ms a popup stays up after its last refresh (clients). */
const POPUP_LIFE_MS = 1900;
/** Max popups visible at once (oldest drops first). */
const POPUP_MAX = 4;

/**
 * Fresh per-turn tally, created when the shooter fires.
 * @param {number} ownerSlot shooter slot
 * @param {number} originX shooter x at fire time
 * @param {number} worldW world width (terrain length)
 */
function createTurnTally(ownerSlot, originX, worldW) {
  return {
    ownerSlot,
    originX: Number(originX) || 0,
    worldW: Math.max(1, Number(worldW) || 1),
    byVictim: {},
    trickShotShown: false,
    hits: 0,
  };
}

/**
 * TRICK SHOT! rule: more than TRICK_SHOT_DIST_FRAC (50%) of world width between
 * the shooter's fire x and the victim, OR the shell bounced at least once.
 * @returns {'far'|'bounce'|null}
 */
function trickShotReason(originX, victimX, worldW, bounces = 0) {
  const w = Math.max(1, Number(worldW) || 1);
  const dist = Math.abs((Number(victimX) || 0) - (Number(originX) || 0));
  if (dist > w * TRICK_SHOT_DIST_FRAC) return 'far';
  if ((bounces | 0) >= 1) return 'bounce';
  return null;
}

function isTrickShot(originX, victimX, worldW, bounces = 0) {
  return trickShotReason(originX, victimX, worldW, bounces) != null;
}

/** Direct hit = projectile point inside the tank body radius. */
function isDirectHit(tank, px, py) {
  if (!tank) return false;
  return Math.hypot((tank.x || 0) - px, (tank.y || 0) - py) < DIRECT_HIT_RADIUS;
}

/**
 * Record one blast into the turn tally and return its hit events (one per
 * damaged enemy). Mutates tally. Call with planBlastDamage() hits BEFORE
 * knockback moves the victims.
 *
 * @param {object|null} tally from createTurnTally (null → no events)
 * @param {Array<{ slot:number, dmg:number, isSelf:boolean, isFriendly:boolean }>} hits
 * @param {Array<{ slot:number, x:number, y:number }>} players
 * @param {{ ownerSlot:number, directSlot?:number|null, bounces?:number, tap?:number }} meta
 * @returns {Array<object>} hit events (kind:'hit')
 */
function recordBlastHits(tally, hits, players, meta = {}) {
  if (!tally) return [];
  const ownerSlot = meta.ownerSlot != null ? meta.ownerSlot : tally.ownerSlot;
  // Delayed spawns pin their owner; a blast from someone else never joins this tally.
  if (ownerSlot !== tally.ownerSlot) return [];
  const bounces = Math.max(0, meta.bounces | 0);
  const tap = meta.tap === 2 ? 2 : 1;
  const directSlot = meta.directSlot != null ? meta.directSlot : null;
  const list = players || [];
  const out = [];
  for (const h of hits || []) {
    if (!h || h.isSelf || h.isFriendly || !(h.dmg > 0)) continue;
    const victim = list.find((p) => p && p.slot === h.slot);
    if (!victim) continue;
    const rec = tally.byVictim[h.slot] || (tally.byVictim[h.slot] = { count: 0, total: 0 });
    rec.count += 1;
    rec.total += h.dmg | 0;
    tally.hits += 1;
    const reason = trickShotReason(tally.originX, victim.x, tally.worldW, bounces);
    const trickShot = !!reason && !tally.trickShotShown;
    if (trickShot) tally.trickShotShown = true;
    out.push({
      kind: 'hit',
      ownerSlot,
      slot: h.slot,
      dmg: h.dmg | 0,
      x: Math.round(victim.x),
      y: Math.round(victim.y),
      direct: directSlot === h.slot,
      hitCount: rec.count,
      total: rec.total,
      trickShot,
      trickReason: trickShot ? reason : null,
      bounces,
      tap,
      dist: Math.round(Math.abs(victim.x - tally.originX)),
    });
  }
  return out;
}

/**
 * Render specs for one hit event (identical on every client).
 * @returns {Array<{ key:string, type:'good'|'critical'|'multi', text:string, value:string, order:number }>}
 */
function popupsForHitEvent(ev) {
  if (!ev || ev.kind !== 'hit') return [];
  const out = [];
  const pair = `${ev.ownerSlot}:${ev.slot}`;
  if (ev.trickShot) {
    out.push({
      key: `good:${ev.ownerSlot}`,
      type: 'good',
      text: 'TRICK SHOT!',
      value: ev.trickReason === 'bounce' ? 'skip bounce' : 'long range',
    });
  }
  if (ev.direct) {
    out.push({ key: `critical:${pair}`, type: 'critical', text: 'CRITICAL!!', value: `-${ev.dmg | 0}` });
  }
  if ((ev.hitCount | 0) >= 2) {
    out.push({ key: `multi:${pair}`, type: 'multi', text: `${ev.hitCount | 0} HIT!!`, value: `${ev.total | 0} dmg` });
  }
  return out.map((p) => ({ ...p, order: POPUP_ORDER.indexOf(p.type) }));
}

module.exports = {
  TRICK_SHOT_DIST_FRAC,
  DIRECT_HIT_RADIUS,
  POPUP_ORDER,
  POPUP_LIFE_MS,
  POPUP_MAX,
  createTurnTally,
  trickShotReason,
  isTrickShot,
  isDirectHit,
  recordBlastHits,
  popupsForHitEvent,
};
