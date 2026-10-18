'use strict';
/**
 * v1.12.2 Haymaker/Overcharge rebalance — one-turn damage cap for EVERY tank.
 *
 * From the shared definitions only (shared/tanks + shared/weapons + shared/items),
 * enumerates every tank x every loadout slot x every item (or none) the rules
 * allow together (itemBlocksWeapon — Encore never pairs with Haymaker), and sums
 * the direct (distance 0) damage of every shell that turn would fire through the
 * real resolver: multi-shell bursts, every spread pellet, the Encore repeat
 * at 60%, Overcharge +20%. New tanks are covered automatically.
 *
 *   - worst one-turn total <= ONE_TURN_CAP (620) for every tank, so nothing
 *     kills Zipper (650 HP, the lowest) from full in one turn;
 *   - Haymaker + Overcharge is each tank's hardest hit (>= every other combo);
 *   - Haymaker + Overcharge >= 540 for the original four.
 */
const W = require('../shared/weapons');
const items = require('../shared/items');
const { TANKS } = require('../shared/tanks');

const ONE_TURN_CAP = 620;
const HAYMAKER_OC_FLOOR = 540;
const ORIGINAL = ['bulwark', 'scout', 'heavy', 'bounce'];
let passed = 0;
function assert(c, m) { if (!c) throw new Error(`FAIL: ${m}`); passed++; }

function directTurn(tankId, slot, item) {
  const def = W.getWeaponDef(tankId, slot);
  const plan = items.applyItemToShotPlan(W.buildShotPlan(def, 6, -6), item);
  let total = 0;
  for (const s of plan) {
    const victim = { slot: 0, x: 500, y: 500, alive: true, team: 'A' };
    const owner = { slot: 1, x: 2000, y: 500, alive: true, team: 'B' };
    const hits = W.planBlastDamage([victim, owner], 500, 500, def.blast, def.damage, 1,
      { damageMult: items.shotDamageMult(item, s) });
    total += (hits.find((h) => h.slot === 0) || { dmg: 0 }).dmg;
  }
  return total;
}

const minHp = Math.min(...TANKS.map((t) => t.hp));
assert(minHp >= 650, `weakest tank HP ${minHp} >= 650`);
assert(items.OVERCHARGE_MULT === 1.2, 'Overcharge stays +20%');
const rows = [];
for (const t of TANKS) {
  const slots = Object.keys(W.LOADOUTS[t.id]).map((k) => (k === 'haymaker' ? 'haymaker' : Number(k)));
  assert(slots.includes('haymaker'), `${t.id} has a Haymaker`);
  assert(!items.itemBlocksWeapon('overcharge', 'haymaker'), 'Overcharge + Haymaker allowed');
  const combos = [];
  for (const slot of slots) {
    for (const item of [null, ...items.ITEM_IDS]) {
      if (item && items.itemBlocksWeapon(item, slot)) continue;
      combos.push({ slot, item, dmg: directTurn(t.id, slot, item) });
    }
  }
  const worst = combos.reduce((a, b) => (b.dmg > a.dmg ? b : a));
  const haymakerOc = combos.find((c) => c.slot === 'haymaker' && c.item === 'overcharge').dmg;
  assert(worst.dmg <= ONE_TURN_CAP, `${t.id}: worst one-turn ${worst.dmg} (${worst.slot}+${worst.item}) <= ${ONE_TURN_CAP}`);
  assert(worst.dmg < minHp, `${t.id}: can't one-turn the weakest tank (${worst.dmg} < ${minHp})`);
  for (const c of combos) assert(haymakerOc >= c.dmg, `${t.id}: Haymaker+Overcharge ${haymakerOc} >= ${c.slot}+${c.item} ${c.dmg}`);
  if (ORIGINAL.includes(t.id)) assert(haymakerOc >= HAYMAKER_OC_FLOOR, `${t.id}: Haymaker+Overcharge ${haymakerOc} >= ${HAYMAKER_OC_FLOOR}`);
  rows.push(`  ${t.name.padEnd(9)} Haymaker ${directTurn(t.id, 'haymaker', null)}  Haymaker+OC ${haymakerOc}  worst ${worst.dmg} (${worst.slot}+${worst.item || 'none'})`);
}
console.log(rows.join('\n'));
console.log(`balance-test: PASS (${passed} assertions, ${TANKS.length} tanks, cap ${ONE_TURN_CAP})`);
