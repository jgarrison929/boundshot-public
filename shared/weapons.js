'use strict';
/**
 * Boundshot weapon loadouts + Haymaker Meter helpers (shared client/server).
 *
 * Wire (Boundshot-Online protocol lock):
 *   select_weapon { type:'select_weapon', slot: 1|2|'haymaker' }
 *   fire          { ..., weapon: 1|2|'haymaker' }  // must match last select
 *   snapshots     players[].haymakerMeter, players[].delay, turnOrder, delayPreview
 *
 * Meter: start 0, charge on damage dealt (and small per-turn trickle),
 * Haymaker costs HAYMAKER_COST (100) — spend-all when fired. Basics never spend.
 *
 * Delay turn order (P0.2): fire costs delayCost on weapon defs
 * (slot1=1000, slot2=1300, haymaker=1600); PASS / turn-timer expiry = PASS_DELAY 200;
 * item use (Items lite) = ITEM_DELAY 400 (Encore = ENCORE_DELAY 550),
 * added on use, before the shot.
 * On fire/pass/timeout: actor.delay += cost; pick alive min delay (tie → lowest
 * slot); normalize subtract min from all alive.
 *
 * Original weapon names.
 */

const HAYMAKER_COST = 100;
const haymakerMeterMax = 100;
/** Small floor at match start (0). Documented so Online can raise if desired. */
const HAYMAKER_METER_START = 0;
/** Meter gained at the start of each turn (optional trickle). */
const HAYMAKER_TURN_TRICKLE = 4;
/** Roughly: ~800 damage-to-foe fills the meter from empty. */
const HAYMAKER_CHARGE_PER_DMG = 0.125;

/** P0.2 delay-based turn order costs (Feel-locked). */
const DELAY_COST_1 = 1000;
const DELAY_COST_2 = 1300;
const DELAY_COST_HAYMAKER = 1600;
/** PASS / turn-timer expiry delay (slice 3). Select / aim / charge = 0. */
const PASS_DELAY = 200;
/** Alias: timer expiry counts as PASS (same cost). */
const DELAY_COST_TIMEOUT = PASS_DELAY;
/**
 * Items lite (slice 1): using an item (Encore / Patch Kit / Overcharge)
 * adds this to the actor's delay immediately, on top of the turn's shot or
 * PASS cost. Cheaper than every shot; PASS (200) is cheaper than items.
 */
const ITEM_DELAY = 400;
/**
 * Items lite follow-up (v1.9.0): Encore costs more than the other items
 * (it is two shells' worth of pressure). Patch Kit / Overcharge stay ITEM_DELAY.
 */
const ENCORE_DELAY = 550;

/**
 * Per-tank loadout: slot 1 = classic primary, slot 2 = distinct basic,
 * haymaker = meter special (stronger / flashier).
 *
 * Fields:
 *   id, name, weapon (behavior), damage, blast, delayCost
 *   delayFrames (double/triple spacing), burst (shot count for multi)
 *   bounceVy (rebound factor for bounce weapons; default 0.72)
 */
const LOADOUTS = {
  bulwark: {
    1: {
      id: 'iron_slug',
      name: 'Iron Slug',
      weapon: 'shell',
      damage: 320,
      blast: 52,
      delayCost: DELAY_COST_1,
    },
    2: {
      id: 'spike_bolt',
      name: 'Spike Bolt',
      weapon: 'shell',
      damage: 360,
      blast: 34, // tighter blast
      delayCost: DELAY_COST_2,
    },
    haymaker: {
      id: 'bastion_break',
      name: 'Bastion Break',
      weapon: 'shell',
      damage: 510,
      blast: 82,
      haymakerFx: true,
      delayCost: DELAY_COST_HAYMAKER,
    },
  },
  scout: {
    1: {
      id: 'twin_pop',
      name: 'Twin Pop',
      weapon: 'double',
      damage: 190,
      blast: 44,
      burst: 2,
      delayFrames: 8,
      delayCost: DELAY_COST_1,
    },
    2: {
      id: 'stagger_pop',
      name: 'Stagger Pop',
      weapon: 'double',
      damage: 185,
      blast: 40,
      burst: 2,
      delayFrames: 18, // delayed twin
      delayCost: DELAY_COST_2,
    },
    haymaker: {
      id: 'cascade_burst',
      name: 'Cascade Burst',
      weapon: 'triple',
      damage: 170,
      blast: 50,
      burst: 3,
      delayFrames: 10,
      haymakerFx: true,
      delayCost: DELAY_COST_HAYMAKER,
    },
  },
  heavy: {
    1: {
      id: 'bunker_buster',
      name: 'Bunker Buster',
      weapon: 'heavy',
      damage: 380,
      blast: 70,
      delayCost: DELAY_COST_1,
    },
    2: {
      id: 'pit_drill',
      name: 'Pit Drill',
      weapon: 'heavy',
      damage: 370,
      blast: 42, // smaller crater
      delayCost: DELAY_COST_2,
    },
    haymaker: {
      id: 'ground_zero',
      name: 'Ground Zero',
      weapon: 'heavy',
      damage: 510,
      blast: 100,
      haymakerFx: true,
      delayCost: DELAY_COST_HAYMAKER,
    },
  },
  bounce: {
    1: {
      id: 'skip_shot',
      name: 'Skip Shot',
      weapon: 'bounce',
      damage: 340,
      blast: 50,
      bounceVy: 0.72,
      delayCost: DELAY_COST_1,
    },
    2: {
      id: 'flat_skip',
      name: 'Flat Skip',
      weapon: 'bounce',
      damage: 310,
      blast: 46,
      bounceVy: 0.42, // shallower bounce
      delayCost: DELAY_COST_2,
    },
    haymaker: {
      id: 'haymaker_skip',
      name: 'Skip Storm',
      weapon: 'bounce',
      damage: 510,
      blast: 68,
      bounceVy: 0.88,
      haymakerFx: true,
      delayCost: DELAY_COST_HAYMAKER,
    },
  },
  walker: {
    1: {
      id: 'clod_lob',
      name: 'Clod Lob',
      weapon: 'mound', // terrain-builder: raises a dirt dome instead of a crater
      damage: 330,
      blast: 46,
      mound: 40,
      delayCost: DELAY_COST_1,
    },
    2: {
      id: 'rampart',
      name: 'Rampart',
      weapon: 'mound',
      damage: 220,
      blast: 30,
      mound: 58, // tall cover wall, light damage
      delayCost: DELAY_COST_2,
    },
    haymaker: {
      id: 'landslide',
      name: 'Landslide',
      weapon: 'mound',
      damage: 500,
      blast: 64,
      mound: 64,
      haymakerFx: true,
      delayCost: DELAY_COST_HAYMAKER,
    },
  },
  hover: {
    1: {
      id: 'fan_shot',
      name: 'Fan Shot',
      weapon: 'spread', // short-range fan: pellets leave together, spread out with range
      damage: 125, // per pellet (3 = 375 if all connect)
      blast: 30,
      burst: 3,
      spreadDeg: 7,
      delayCost: DELAY_COST_1,
    },
    2: {
      id: 'needle_fan',
      name: 'Needle Fan',
      weapon: 'spread',
      damage: 75, // 5 x 75 = 375
      blast: 22,
      burst: 5,
      spreadDeg: 12,
      delayCost: DELAY_COST_2,
    },
    haymaker: {
      id: 'scatter_bloom',
      name: 'Scatter Bloom',
      weapon: 'spread',
      damage: 102, // 5 x 102 = 510
      blast: 34,
      burst: 5,
      spreadDeg: 9,
      haymakerFx: true,
      delayCost: DELAY_COST_HAYMAKER,
    },
  },
};

/**
 * Normalize wire / UI slot to canonical 1 | 2 | 'haymaker', or null if illegal.
 * Accepts 1|2|'haymaker' and string '1'|'2'|'haymaker' (case-insensitive for haymaker).
 */
function normalizeSlot(slot) {
  if (slot === 1 || slot === '1') return 1;
  if (slot === 2 || slot === '2') return 2;
  if (slot === 'haymaker' || slot === 'Haymaker' || slot === 'HAYMAKER' || slot === 3 || slot === '3') {
    return 'haymaker';
  }
  return null;
}

function clampMeter(n) {
  const v = Math.round(Number(n) || 0);
  if (v < 0) return 0;
  if (v > haymakerMeterMax) return haymakerMeterMax;
  return v;
}

function canFireHaymaker(meter) {
  return clampMeter(meter) >= HAYMAKER_COST;
}

/** Spend Haymaker cost (full spend-all). Returns new meter (0 when cost is 100). */
function spendHaymaker(meter) {
  if (!canFireHaymaker(meter)) return clampMeter(meter);
  return clampMeter(clampMeter(meter) - HAYMAKER_COST);
}

/**
 * Charge meter from damage dealt to foes (not self/friendly).
 * @param {number} meter
 * @param {number} dmgDealt positive damage applied to an enemy
 * @returns {number} new meter 0..100
 */
function chargeHaymaker(meter, dmgDealt) {
  const dmg = Math.max(0, Number(dmgDealt) || 0);
  if (dmg <= 0) return clampMeter(meter);
  const gain = Math.max(1, Math.round(dmg * HAYMAKER_CHARGE_PER_DMG));
  return clampMeter(clampMeter(meter) + gain);
}

/** Optional per-turn trickle. */
function trickleHaymaker(meter) {
  return clampMeter(clampMeter(meter) + HAYMAKER_TURN_TRICKLE);
}

/**
 * @param {string} tankId
 * @param {1|2|'haymaker'|string|number} slot
 * @returns {{ id:string, name:string, weapon:string, damage:number, blast:number, delayCost:number, slot:1|2|'haymaker', burst?:number, delayFrames?:number, bounceVy?:number, haymakerFx?:boolean }|null}
 */
function getWeaponDef(tankId, slot) {
  const s = normalizeSlot(slot);
  if (s == null) return null;
  const load = LOADOUTS[tankId] || LOADOUTS.bulwark;
  const def = load[s];
  if (!def) return null;
  return { ...def, slot: s };
}

/** Slot labels for HUD: [1, 2, 'haymaker'] */
function listSlots() {
  return [1, 2, 'haymaker'];
}

/**
 * Build delayed shot plan from weapon def + launch velocity.
 * Shared by local fire + server match so preview/fire stay aligned on params.
 * @returns {Array<{ vx:number, vy:number, delay:number }>}
 */
function buildShotPlan(weaponDef, vx, vy) {
  const w = weaponDef || { weapon: 'shell' };
  const behavior = w.weapon;
  const burst = w.burst || (behavior === 'triple' ? 3 : behavior === 'double' ? 2 : 1);
  const delay = w.delayFrames != null ? w.delayFrames : (behavior === 'double' || behavior === 'triple' ? 8 : 0);
  const shots = [];
  if (behavior === 'spread') {
    // Slice 5 (Wisp): every pellet leaves on the same frame, fanned evenly
    // across ±spreadDeg around the aim, so the cone widens with range.
    const n = Math.max(1, burst);
    const sp = ((w.spreadDeg != null ? w.spreadDeg : 8) * Math.PI) / 180;
    for (let i = 0; i < n; i++) {
      const a = n === 1 ? 0 : -sp + (2 * sp * i) / (n - 1);
      const c = Math.cos(a);
      const s = Math.sin(a);
      shots.push({ vx: vx * c - vy * s, vy: vx * s + vy * c, delay: 0 });
    }
    return shots;
  }
  for (let i = 0; i < burst; i++) {
    const t = i === 0 ? 1 : 1 - i * 0.04;
    const uplift = i === 0 ? 1 : 1 + i * 0.04;
    shots.push({
      vx: vx * t,
      vy: vy * uplift,
      delay: i * delay,
    });
  }
  if (shots.length === 0) shots.push({ vx, vy, delay: 0 });
  return shots;
}

/**
 * Server-auth helper: validate fire weapon vs selection + meter.
 * @returns {{ ok:true, slot:1|2|'haymaker', def:object, meterAfter:number }|{ ok:false, reason:string }}
 */
function validateFireWeapon(tankId, selectedSlot, fireSlot, meter) {
  const sel = normalizeSlot(selectedSlot);
  const fired = normalizeSlot(fireSlot != null ? fireSlot : selectedSlot);
  if (fired == null) return { ok: false, reason: 'illegal_slot' };
  if (sel != null && fired !== sel) return { ok: false, reason: 'slot_mismatch' };
  const def = getWeaponDef(tankId, fired);
  if (!def) return { ok: false, reason: 'unknown_weapon' };
  let meterAfter = clampMeter(meter);
  if (fired === 'haymaker') {
    if (!canFireHaymaker(meterAfter)) return { ok: false, reason: 'haymaker_meter' };
    meterAfter = spendHaymaker(meterAfter);
  }
  return { ok: true, slot: fired, def, meterAfter };
}


/**
 * Turn-start weapon snap (v1.9.0): a selection the player can no longer fire
 * (Haymaker with an empty meter — e.g. right after firing Haymaker — or slot 2 with
 * no ammo) falls back to slot 1 so the next turn never opens on a dead chip.
 * @param {{ weaponSlot?:any, selectedWeapon?:any, haymakerMeter?:number, ammo2?:number }} player
 * @returns {1|2|'haymaker'}
 */
function settleWeaponSlot(player) {
  if (!player) return 1;
  const s = normalizeSlot(player.weaponSlot != null ? player.weaponSlot : player.selectedWeapon) || 1;
  if (s === 'haymaker' && !canFireHaymaker(player.haymakerMeter)) return 1;
  if (s === 2 && player.ammo2 != null && (player.ammo2 | 0) <= 0) return 1;
  return s;
}


/**
 * Delay cost for a wire slot or weapon def. Select/aim/charge = 0 (not charged here).
 * @param {1|2|'haymaker'|string|number|{ delayCost?:number, slot?:1|2|'haymaker' }} slotOrDef
 * @returns {number}
 */
function delayCost(slotOrDef) {
  if (slotOrDef != null && typeof slotOrDef === 'object') {
    if (slotOrDef.delayCost != null) return slotOrDef.delayCost | 0;
    return delayCost(slotOrDef.slot);
  }
  const s = normalizeSlot(slotOrDef);
  if (s === 1) return DELAY_COST_1;
  if (s === 2) return DELAY_COST_2;
  if (s === 'haymaker') return DELAY_COST_HAYMAKER;
  return DELAY_COST_1;
}

/**
 * Alive players sorted by delay ascending, tie → lowest slot.
 * @param {Array<{ slot:number, delay?:number, alive?:boolean, hp?:number }>} players
 * @returns {Array<{ slot:number, delay:number }>}
 */
function buildTurnOrder(players) {
  return (players || [])
    .filter((p) => p && p.alive && (p.hp == null || p.hp > 0))
    .map((p) => ({ slot: p.slot, delay: p.delay | 0 }))
    .sort((a, b) => (a.delay - b.delay) || (a.slot - b.slot));
}

/**
 * Add action delay to actor. Mutates players[].delay.
 * @returns {Array<{ slot:number, delay:number }>} sorted turnOrder (pre-normalize)
 */
function applyActionDelay(players, actorSlot, cost) {
  const list = players || [];
  let actor = list.find((p) => p && p.slot === actorSlot);
  if (!actor && list[actorSlot]) actor = list[actorSlot];
  if (actor) actor.delay = (actor.delay | 0) + (Number(cost) || 0);
  return buildTurnOrder(list);
}

/**
 * Normalize delays (subtract min from all alive) then pick next actor.
 * Mutates players[].delay. Tie → lowest slot.
 * @returns {{ slot:number|null, turnOrder:Array<{ slot:number, delay:number }> }}
 */
function pickNextTurn(players) {
  const list = players || [];
  const alive = list.filter((p) => p && p.alive && (p.hp == null || p.hp > 0));
  if (alive.length === 0) return { slot: null, turnOrder: [] };
  let minD = Infinity;
  for (const p of alive) {
    const d = p.delay | 0;
    if (d < minD) minD = d;
  }
  for (const p of alive) {
    p.delay = (p.delay | 0) - minD;
  }
  const turnOrder = buildTurnOrder(list);
  return { slot: turnOrder[0].slot, turnOrder };
}

/** Preview: actor.delay + cost of currently selected weapon (0 if unknown). */
function delayPreview(player) {
  if (!player) return 0;
  const slot = player.weaponSlot != null ? player.weaponSlot : player.selectedWeapon;
  return (player.delay | 0) + delayCost(slot);
}

/**
 * Slice 5: terrain shape an impact leaves. Terrain-builder weapons ('mound',
 * Strider) raise a dirt dome of radius def.mound instead of carving a crater.
 * @returns {{ carve:number, mound:number }}
 */
function blastTerrainShape(weaponOrDef, blast) {
  const w = weaponOrDef && typeof weaponOrDef === 'object' ? weaponOrDef : { weapon: weaponOrDef };
  if (w.weapon === 'mound') {
    const m = w.mound != null ? Number(w.mound) : Math.round((Number(blast) || 40) * 1.2);
    return { carve: 0, mound: m };
  }
  return { carve: Number(blast) || 0, mound: 0 };
}

/** Blast radius pad beyond weapon blast (px) — matches computeDamage. */
const BLAST_PAD = 28;
/** Shooter caught in own blast takes this fraction. */
const SELF_DAMAGE_MULT = 0.35;

/**
 * Pure blast resolution shared by the local sim (game.js explodeAt) and the
 * server (Match._explodeAt). Each victim's damage comes from ITS OWN distance
 * to the impact point; the shooter (ownerSlot) is only hurt when the shooter
 * itself is inside the radius (reduced by SELF_DAMAGE_MULT). Nothing here reads
 * the turn index, so a blast resolves the same whoever "current" is.
 *
 * @param {Array<{ slot:number, x:number, y:number, alive?:boolean, team?:string }>} players
 * @param {number} x impact x
 * @param {number} y impact y
 * @param {number} blast weapon blast radius
 * @param {number} damage weapon base damage
 * @param {number} ownerSlot slot of the tank that fired the projectile
 * @param {{ friendlyMult?:number, damageMult?:number }} [opts] teammate multiplier (server passes
 *   FRIENDLY_FIRE_MULT); damageMult scales base damage (Overcharge item = 1.2)
 * @returns {Array<{ slot:number, dmg:number, dist:number, falloff:number, isSelf:boolean, isFriendly:boolean, chargesOwner:boolean }>}
 */
function planBlastDamage(players, x, y, blast, damage, ownerSlot, opts = {}) {
  const list = players || [];
  const friendlyMult = opts.friendlyMult != null ? Number(opts.friendlyMult) : 1;
  const damageMult = opts.damageMult != null && Number(opts.damageMult) > 0 ? Number(opts.damageMult) : 1;
  const owner = list.find((p) => p && p.slot === ownerSlot) || null;
  const ownerTeam = owner ? owner.team : null;
  const radius = (Number(blast) || 0) + BLAST_PAD;
  const hits = [];
  for (const p of list) {
    if (!p || !p.alive) continue;
    const dist = Math.hypot(p.x - x, p.y - y);
    if (!(dist < radius)) continue;
    const falloff = Math.max(0, 1 - dist / radius);
    let dmg = Math.round((Number(damage) || 0) * damageMult * (0.35 + 0.65 * falloff));
    const isSelf = p.slot === ownerSlot;
    const isFriendly = !isSelf && ownerTeam != null && p.team === ownerTeam;
    if (isSelf) dmg = Math.round(dmg * SELF_DAMAGE_MULT);
    else if (isFriendly) dmg = Math.round(dmg * friendlyMult);
    hits.push({
      slot: p.slot, dmg, dist, falloff, isSelf, isFriendly,
      // Haymaker Meter charges the projectile owner only for foe damage
      chargesOwner: !isSelf && !isFriendly && dmg > 0 && !!owner,
    });
  }
  return hits;
}

module.exports = {
  HAYMAKER_COST,
  haymakerMeterMax,
  HAYMAKER_METER_START,
  HAYMAKER_TURN_TRICKLE,
  HAYMAKER_CHARGE_PER_DMG,
  DELAY_COST_1,
  DELAY_COST_2,
  DELAY_COST_HAYMAKER,
  PASS_DELAY,
  DELAY_COST_TIMEOUT,
  ITEM_DELAY,
  ENCORE_DELAY,
  LOADOUTS,
  normalizeSlot,
  clampMeter,
  canFireHaymaker,
  spendHaymaker,
  chargeHaymaker,
  trickleHaymaker,
  getWeaponDef,
  listSlots,
  buildShotPlan,
  validateFireWeapon,
  settleWeaponSlot,
  delayCost,
  buildTurnOrder,
  applyActionDelay,
  pickNextTurn,
  delayPreview,
  blastTerrainShape,
  BLAST_PAD,
  SELF_DAMAGE_MULT,
  planBlastDamage,
};
