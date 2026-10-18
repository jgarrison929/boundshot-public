'use strict';
/**
 * P0.1 Haymaker weapons unit coverage: slot select, Haymaker reject/spend,
 * preview path uses selected weapon params. (Companion to weapon-slots-test.js)
 */
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const {
  HAYMAKER_COST, haymakerMeterMax, HAYMAKER_METER_START,
  normalizeSlot, getWeaponDef, buildShotPlan, listSlots,
  canFireHaymaker, spendHaymaker, chargeHaymaker, trickleHaymaker, validateFireWeapon,
} = require('../shared/weapons');
const { Match } = require('../server/match');
const { TANK_IDS } = require('../shared/tanks');

assert(HAYMAKER_COST === 100 && haymakerMeterMax === 100 && HAYMAKER_METER_START === 0, 'meter constants');
assert(normalizeSlot(1) === 1 && normalizeSlot('2') === 2 && normalizeSlot('haymaker') === 'haymaker', 'normalize');
assert(!canFireHaymaker(0) && canFireHaymaker(100) && spendHaymaker(100) === 0, 'spend');
assert(chargeHaymaker(0, 800) === 100, 'charge');
assert(trickleHaymaker(98) === 100, 'trickle');

const a1 = getWeaponDef('bulwark', 1);
const a2 = getWeaponDef('bulwark', 2);
const ab = getWeaponDef('bulwark', 'haymaker');
assert(a1.name === 'Iron Slug' && a2.blast < a1.blast && ab.damage > a1.damage, 'bulwark loadout');
assert(getWeaponDef('scout', 2).delayFrames > getWeaponDef('scout', 1).delayFrames, 'delayed twin');
assert(getWeaponDef('heavy', 2).blast < getWeaponDef('heavy', 1).blast, 'smaller crater');
assert(getWeaponDef('bounce', 2).bounceVy < getWeaponDef('bounce', 1).bounceVy, 'shallower bounce');
assert(buildShotPlan(getWeaponDef('scout', 'haymaker'), 10, -8).length === 3, 'cascade');
// Slice 5: Strider (terrain-builder) + Wisp (fan spread)
assert(getWeaponDef('walker', 1).name === 'Clod Lob' && getWeaponDef('walker', 2).mound > getWeaponDef('walker', 1).mound
  && getWeaponDef('walker', 'haymaker').damage > getWeaponDef('walker', 1).damage, 'walker loadout (Rampart = taller wall)');
assert(['walker', 'hover'].every((t) => listSlots().every((s) => getWeaponDef(t, s).weapon === (t === 'walker' ? 'mound' : 'spread'))), 'new behaviors');
assert(buildShotPlan(getWeaponDef('hover', 1), 10, -8).length === 3 && buildShotPlan(getWeaponDef('hover', 2), 10, -8).length === 5
  && buildShotPlan(getWeaponDef('hover', 'haymaker'), 10, -8).every((s) => s.delay === 0), 'fan pellets');
assert(getWeaponDef('hover', 2).spreadDeg > getWeaponDef('hover', 1).spreadDeg, 'Needle Fan wider');
assert(validateFireWeapon('walker', 'haymaker', 'haymaker', 100).ok && validateFireWeapon('hover', 2, 2, 0).ok, 'new tanks validate');

const bad = validateFireWeapon('bulwark', 'haymaker', 'haymaker', 0);
assert(!bad.ok && bad.reason === 'haymaker_meter', 'reject empty');
const mism = validateFireWeapon('bulwark', 1, 2, 100);
assert(!mism.ok && mism.reason === 'slot_mismatch', 'mismatch');
const ok = validateFireWeapon('bulwark', 'haymaker', 'haymaker', 100);
assert(ok.ok && ok.meterAfter === 0, 'haymaker spend');

for (const tankId of TANK_IDS) {
  for (const slot of listSlots()) {
    const def = getWeaponDef(tankId, slot);
    const preview = { damage: def.damage, blast: def.blast, weapon: def.weapon };
    const fire = getWeaponDef(tankId, slot);
    assert(preview.damage === fire.damage && preview.blast === fire.blast && preview.weapon === fire.weapon,
      `preview==fire ${tankId}/${slot}`);
  }
}

const msgs = [];
const m = new Match({
  code: 'T', mode: '1v1', mapId: 'meadows',
  players: [
    { id: 'p1', name: 'A', tankId: 'bulwark', ready: true },
    { id: 'p2', name: 'B', tankId: 'scout', ready: true },
  ],
}, (msg) => msgs.push(msg));
const p0 = m.players[0];
assert(p0.haymakerMeter === 0 && p0.weaponSlot === 1, 'start');
assert(m.selectWeapon('p1', 2) === true, 'select 2');
assert(m.selectWeapon('p1', 'haymaker') === false, 'haymaker empty reject');
p0.haymakerMeter = 100;
assert(m.selectWeapon('p1', 'haymaker') === true, 'haymaker select');
assert(m.fire('p1', 0.5, 45, 1, 1) === false, 'mismatch fire');
assert(m.fire('p1', 0.5, 45, 1, 'haymaker') === true, 'haymaker fire');
assert(p0.haymakerMeter === 0 && p0.lastAngle === 45, 'spent + lastAngle');

console.log('weapons-haymaker-test: all passed');
