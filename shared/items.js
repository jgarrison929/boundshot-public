'use strict';
const { ITEM_DELAY, ENCORE_DELAY, normalizeSlot } = require('./weapons');

/**
 * Items lite (slice 1) — shared rules for local sim, CPU, and server Match.
 *
 * Every player starts each match with the same three items. Each is usable
 * once per match, at most one item per turn, and only before firing.
 *
 *   encore  — selected weapon fires twice this turn (second volley right
 *                after the first, same angle + power). The second volley
 *                deals ENCORE_SECOND_MULT (60%) damage. Never combines
 *                with the Haymaker shot (HUD blocks it, server rejects it).
 *   patchKit   — heal 25% of max HP immediately (capped at max).
 *   overcharge — this turn's shot deals +20% damage.
 *
 * Using an item adds its delay to the actor's turn-order delay right away
 * (see weapons.js — sits next to the shot/timeout delay costs):
 *   Encore = ENCORE_DELAY (550), Patch Kit / Overcharge = ITEM_DELAY (400).
 *
 * Wire (server-authoritative online):
 *   client → { type:'use_item', item:'encore'|'patchKit'|'overcharge' }
 *   snapshots  players[].itemsUsed { encore, patchKit, overcharge } (true = spent)
 *              players[].itemThisTurn  item id used this turn | null
 *   events     { kind:'item', slot, item, healed?, hp? }
 *              { kind:'item_reject', slot, item, reason }
 *   reasons    ... | 'haymaker_encore' (Encore while Haymaker selected, or
 *              Haymaker select / fire while Encore is active)
 */

/** Canonical order = HUD slot order (F1/F2/F3, Q/E/R). */
const ITEM_IDS = ['encore', 'patchKit', 'overcharge'];

/** Patch Kit heal as a fraction of max HP. */
const PATCH_KIT_HEAL_FRAC = 0.25;
/** Overcharge damage multiplier for this turn's shot. */
const OVERCHARGE_MULT = 1.2;
/** Fixed ticks between the end of the first volley's spawns and the Encore repeat. */
const ENCORE_GAP_FRAMES = 14;
/** Encore's second volley deals this fraction of normal damage (first volley = full). */
const ENCORE_SECOND_MULT = 0.6;
/** CPU uses Patch Kit below this HP fraction. */
const CPU_PATCH_BELOW = 0.4;

const ITEMS = {
  encore: {
    id: 'encore',
    index: 1,
    name: 'Encore',
    short: '2×',
    icon: '»',
    desc: `Fires twice this turn (2nd shell ${Math.round(ENCORE_SECOND_MULT * 100)}% dmg · not with Haymaker)`,
    delayCost: ENCORE_DELAY,
  },
  patchKit: {
    id: 'patchKit',
    index: 2,
    name: 'Patch Kit',
    short: '+HP',
    icon: '✚',
    desc: `Restore ${Math.round(PATCH_KIT_HEAL_FRAC * 100)}% max HP`,
    delayCost: ITEM_DELAY,
  },
  overcharge: {
    id: 'overcharge',
    index: 3,
    name: 'Overcharge',
    short: '+20%',
    icon: '⚡',
    desc: `+${Math.round((OVERCHARGE_MULT - 1) * 100)}% damage this turn`,
    delayCost: ITEM_DELAY,
  },
};

/**
 * Accept canonical ids plus snake/kebab case and 1|2|3 (HUD slot index).
 * @returns {'encore'|'patchKit'|'overcharge'|null}
 */
function normalizeItemId(id) {
  if (id === 1 || id === '1') return 'encore';
  if (id === 2 || id === '2') return 'patchKit';
  if (id === 3 || id === '3') return 'overcharge';
  if (typeof id !== 'string') return null;
  const k = id.replace(/[-_\s]/g, '').toLowerCase();
  if (k === 'encore') return 'encore';
  if (k === 'patchkit') return 'patchKit';
  if (k === 'overcharge') return 'overcharge';
  return null;
}

/** Fresh per-match used flags (false = still available). */
function freshItemsUsed() {
  return { encore: false, patchKit: false, overcharge: false };
}

function getItemDef(id) {
  const n = normalizeItemId(id);
  return n ? { ...ITEMS[n] } : null;
}

/** Item delay cost: Encore = ENCORE_DELAY (550); Patch Kit / Overcharge = ITEM_DELAY (400). */
function itemDelayCost(id) {
  const n = normalizeItemId(id);
  return n ? (ITEMS[n].delayCost | 0) : ITEM_DELAY;
}

function isItemAvailable(player, id) {
  const n = normalizeItemId(id);
  if (!n || !player) return false;
  return !(player.itemsUsed && player.itemsUsed[n]);
}

/** Player's selected weapon slot (1 | 2 | 'haymaker'), default 1. */
function selectedSlotOf(player) {
  if (!player) return 1;
  return normalizeSlot(player.weaponSlot != null ? player.weaponSlot : player.selectedWeapon) || 1;
}

/**
 * True when the active item forbids this weapon slot.
 * Encore + Haymaker never combine (blocked in HUD, rejected on server).
 */
function itemBlocksWeapon(itemThisTurn, slot) {
  return normalizeItemId(itemThisTurn) === 'encore' && normalizeSlot(slot) === 'haymaker';
}

/**
 * Validate an item use. Shared by local sim, CPU, and server.
 * @param {object} player   { alive, hp, maxHp, itemsUsed, itemThisTurn, weaponSlot }
 * @param {string|number} id
 * @param {{ isTurn?:boolean, waitingShot?:boolean, charging?:boolean, over?:boolean }} [ctx]
 * @returns {{ ok:true, item:string }|{ ok:false, reason:string, item:string|null }}
 */
function canUseItem(player, id, ctx = {}) {
  const item = normalizeItemId(id);
  if (!item) return { ok: false, reason: 'unknown_item', item: null };
  if (ctx.over) return { ok: false, reason: 'match_over', item };
  if (!player || !player.alive || !(player.hp > 0)) return { ok: false, reason: 'dead', item };
  if (ctx.isTurn === false) return { ok: false, reason: 'not_your_turn', item };
  if (ctx.waitingShot) return { ok: false, reason: 'after_fire', item };
  if (ctx.charging) return { ok: false, reason: 'charging', item };
  if (player.itemsUsed && player.itemsUsed[item]) return { ok: false, reason: 'already_used', item };
  if (player.itemThisTurn) return { ok: false, reason: 'item_this_turn', item };
  if (item === 'encore' && selectedSlotOf(player) === 'haymaker') {
    return { ok: false, reason: 'haymaker_encore', item };
  }
  if (item === 'patchKit' && player.maxHp > 0 && player.hp >= player.maxHp) {
    return { ok: false, reason: 'hp_full', item };
  }
  return { ok: true, item };
}

/** Patch Kit math: +25% max HP (rounded), capped at max. */
function patchKitHeal(hp, maxHp) {
  const max = Math.max(0, Number(maxHp) || 0);
  const cur = Math.max(0, Number(hp) || 0);
  const next = Math.min(max, cur + Math.round(max * PATCH_KIT_HEAL_FRAC));
  return { hp: next, healed: next - cur };
}

/**
 * Apply a validated item to the player (mutates). Does NOT touch delay —
 * callers add itemDelayCost() via applyActionDelay so turn order stays shared.
 * @returns {{ ok:true, item:string, healed:number }|{ ok:false, reason:string, item:string|null }}
 */
function applyItemUse(player, id, ctx = {}) {
  const check = canUseItem(player, id, ctx);
  if (!check.ok) return check;
  const item = check.item;
  if (!player.itemsUsed) player.itemsUsed = freshItemsUsed();
  player.itemsUsed[item] = true;
  player.itemThisTurn = item;
  let healed = 0;
  if (item === 'patchKit') {
    const r = patchKitHeal(player.hp, player.maxHp);
    player.hp = r.hp;
    healed = r.healed;
  }
  return { ok: true, item, healed };
}

/** Damage multiplier for this turn's shot given the active item. */
function itemDamageMult(itemThisTurn) {
  return normalizeItemId(itemThisTurn) === 'overcharge' ? OVERCHARGE_MULT : 1;
}

/**
 * Wrap a weapon shot plan with the active item. Encore repeats the full
 * volley (same vx/vy = same angle + power) right after the first one's last
 * spawn; the repeat carries dmgScale = ENCORE_SECOND_MULT (0.6). Other
 * items leave the plan unchanged (dmgScale 1).
 * @param {Array<{ vx:number, vy:number, delay:number }>} basePlan from buildShotPlan
 * @returns {Array<{ vx:number, vy:number, delay:number, tap:number, dmgScale:number }>}
 */
function applyItemToShotPlan(basePlan, itemThisTurn) {
  const plan = (basePlan || []).map((s) => ({ ...s, tap: 1, dmgScale: 1 }));
  if (normalizeItemId(itemThisTurn) !== 'encore' || plan.length === 0) return plan;
  const lastDelay = plan.reduce((m, s) => Math.max(m, s.delay | 0), 0);
  const offset = lastDelay + ENCORE_GAP_FRAMES;
  const repeat = plan.map((s) => ({
    ...s, delay: (s.delay | 0) + offset, tap: 2, dmgScale: ENCORE_SECOND_MULT,
  }));
  return plan.concat(repeat);
}

/**
 * Per-shell damage multiplier: item mult (Overcharge 1.2) x the shell's
 * dmgScale (Encore second volley 0.6). Used by local sim + server spawns.
 */
function shotDamageMult(itemThisTurn, shot) {
  const scale = shot && Number(shot.dmgScale) > 0 ? Number(shot.dmgScale) : 1;
  return itemDamageMult(itemThisTurn) * scale;
}

/**
 * Simple CPU item brain.
 *   - Patch Kit when below CPU_PATCH_BELOW (40%) HP.
 *   - On a likely hit: Overcharge, else Encore (never with Haymaker selected).
 * @param {object} player
 * @param {{ likelyHit?:boolean }} [opts]
 * @returns {string|null} item id to use, or null
 */
function chooseCpuItem(player, opts = {}) {
  if (!player || player.itemThisTurn) return null;
  const used = player.itemsUsed || {};
  const hpFrac = player.maxHp > 0 ? player.hp / player.maxHp : 1;
  if (!used.patchKit && hpFrac < CPU_PATCH_BELOW) return 'patchKit';
  if (opts.likelyHit) {
    if (!used.overcharge) return 'overcharge';
    if (!used.encore && selectedSlotOf(player) !== 'haymaker') return 'encore';
  }
  return null;
}

module.exports = {
  ITEM_DELAY,
  ENCORE_DELAY,
  ITEM_IDS,
  ITEMS,
  PATCH_KIT_HEAL_FRAC,
  OVERCHARGE_MULT,
  ENCORE_GAP_FRAMES,
  ENCORE_SECOND_MULT,
  CPU_PATCH_BELOW,
  normalizeItemId,
  freshItemsUsed,
  getItemDef,
  itemDelayCost,
  isItemAvailable,
  canUseItem,
  patchKitHeal,
  applyItemUse,
  itemDamageMult,
  applyItemToShotPlan,
  shotDamageMult,
  itemBlocksWeapon,
  chooseCpuItem,
};
