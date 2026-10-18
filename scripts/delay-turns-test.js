'use strict';
/**
 * P0.2 delay-based turn order: shared helpers + Match integration.
 */
const { Match } = require('../server/match');
const {
  DELAY_COST_1, DELAY_COST_2, DELAY_COST_HAYMAKER, DELAY_COST_TIMEOUT, PASS_DELAY,
  delayCost, applyActionDelay, pickNextTurn, buildTurnOrder, delayPreview,
  getWeaponDef,
} = require('../shared/weapons');

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assert failed');
}

function makePlayers(n, delays) {
  return Array.from({ length: n }, (_, slot) => ({
    slot,
    delay: delays ? delays[slot] : 0,
    alive: true,
    hp: 100,
    weaponSlot: 1,
  }));
}

function makeMatch(mode = '1v1', tanks) {
  const events = [];
  const teamSize = mode === '3v3' ? 3 : mode === '2v2' ? 2 : 1;
  const count = teamSize * 2;
  const defaultTanks = ['bulwark', 'heavy', 'scout', 'bounce', 'bulwark', 'heavy'];
  const room = {
    code: 'DLY01',
    mode,
    mapId: 'meadows',
    players: Array.from({ length: count }, (_, i) => ({
      id: String.fromCharCode(97 + i),
      name: `P${i}`,
      tankId: (tanks && tanks[i]) || defaultTanks[i] || 'bulwark',
      ready: true,
    })),
  };
  const m = new Match(room, (msg) => { events.push(msg); });
  return { m, events };
}

function testCosts() {
  assert(DELAY_COST_1 === 1000, 'slot1 cost');
  assert(DELAY_COST_2 === 1300, 'slot2 cost');
  assert(DELAY_COST_HAYMAKER === 1600, 'haymaker cost');
  assert(PASS_DELAY === 200 && DELAY_COST_TIMEOUT === PASS_DELAY, 'PASS/timeout cost 200');
  assert(delayCost(1) === 1000, 'delayCost(1)');
  assert(delayCost(2) === 1300, 'delayCost(2)');
  assert(delayCost('haymaker') === 1600, 'delayCost(haymaker)');
  assert(delayCost(getWeaponDef('bulwark', 1)) === 1000, 'def slot1');
  assert(delayCost(getWeaponDef('scout', 2)) === 1300, 'def slot2');
  assert(delayCost(getWeaponDef('bounce', 'haymaker')) === 1600, 'def haymaker');
  assert(getWeaponDef('bulwark', 1).delayCost === 1000, 'loadout field');
  assert(getWeaponDef('heavy', 2).delayCost === 1300, 'loadout field 2');
  assert(getWeaponDef('scout', 'haymaker').delayCost === 1600, 'loadout field haymaker');
  console.log('ok costs');
}

function testApplyAndPick() {
  const players = makePlayers(3);
  let order = applyActionDelay(players, 0, DELAY_COST_1);
  assert(players[0].delay === 1000, 'actor +1000');
  assert(order[0].slot === 1 && order[0].delay === 0, 'min is slot1');
  assert(order.map((o) => o.slot).join(',') === '1,2,0', 'order after fire0');

  let picked = pickNextTurn(players);
  assert(picked.slot === 1, 'next is 1 (tie 1/2 → lowest)');
  assert(players[0].delay === 1000 && players[1].delay === 0, 'normalize min was 0');

  applyActionDelay(players, 1, DELAY_COST_1);
  picked = pickNextTurn(players);
  assert(picked.slot === 2, 'next is 2');
  assert(players[2].delay === 0, 'slot2 at 0 after normalize');

  // Haymaker costs more → shooter goes later
  const p2 = makePlayers(2);
  applyActionDelay(p2, 0, DELAY_COST_HAYMAKER);
  picked = pickNextTurn(p2);
  assert(picked.slot === 1, 'after haymaker, other goes');
  applyActionDelay(p2, 1, DELAY_COST_1);
  picked = pickNextTurn(p2);
  assert(picked.slot === 1, '1000 vs 1600 → slot1 still sooner after norm');
  // delays: was [1600,1000] → norm -1000 → [600,0] → slot 1
  assert(p2[0].delay === 600 && p2[1].delay === 0, 'relative delays');

  // PASS cheaper than slot1 → same actor can go again sooner vs haymaker
  const p3 = makePlayers(2, [0, 0]);
  applyActionDelay(p3, 0, PASS_DELAY);
  picked = pickNextTurn(p3);
  assert(picked.slot === 1, 'after pass, other');
  applyActionDelay(p3, 1, DELAY_COST_1);
  picked = pickNextTurn(p3);
  // [200,1000] → -200 → [0,800] → slot 0
  assert(picked.slot === 0, 'pass actor returns before slot1 foe');

  // Dead players excluded; tie → lowest slot
  const p4 = makePlayers(4, [100, 100, 100, 50]);
  p4[3].alive = false;
  p4[3].hp = 0;
  picked = pickNextTurn(p4);
  assert(picked.slot === 0, 'tie at 0 among alive → lowest slot');
  assert(picked.turnOrder.every((t) => t.slot !== 3), 'dead omitted');
  assert(picked.turnOrder[0].delay === 0, 'normalized');

  console.log('ok apply_pick');
}

function testDelayPreview() {
  const p = { delay: 200, weaponSlot: 2 };
  assert(delayPreview(p) === 200 + 1300, 'preview slot2');
  p.weaponSlot = 'haymaker';
  assert(delayPreview(p) === 200 + 1600, 'preview haymaker');
  p.weaponSlot = 1;
  assert(delayPreview(p) === 1200, 'preview slot1');
  console.log('ok delay_preview');
}

function testMatchSnapshotAndFire() {
  const { m } = makeMatch('1v1');
  assert(m.players.every((p) => p.delay === 0), 'start delay 0');
  const snap0 = m.snapshot();
  assert(Array.isArray(snap0.turnOrder), 'turnOrder present');
  assert(snap0.turnOrder.length === 2, 'both alive');
  assert(snap0.turnOrder[0].slot === 0, 'slot0 first at start');
  assert(typeof snap0.delayPreview === 'number', 'delayPreview');
  assert(snap0.delayPreview === DELAY_COST_1, 'preview = 0+1000');
  assert(snap0.players[0].delay === 0, 'player delay field');

  assert(m.current === 0, 'current 0');
  assert(m.fire('a', 0.5, 45, 1, 1) === true, 'fire slot1');
  assert(m.players[0].delay === DELAY_COST_1, 'delay applied on fire');
  assert(m.delayAppliedThisTurn === true, 'flag set');
  const snap1 = m.snapshot();
  assert(snap1.players[0].delay === 1000, 'snap delay');
  assert(snap1.turnOrder[0].slot === 1, 'turnOrder prefers unreadied');

  // Resolve shot → next turn
  m.projectiles = [];
  m.pendingSpawns = [];
  m.waitingShot = false;
  m.endTurnQueued = false;
  m._afterShotResolve();
  assert(m.current === 1, 'advanced to slot1');
  assert(m.players[0].delay === 1000, 'still 1000 (min was 0)');
  assert(m.players[1].delay === 0, 'slot1 at 0');
  assert(m.delayAppliedThisTurn === false, 'flag cleared on beginTurn');

  // Slot1 fires haymaker
  m.players[1].haymakerMeter = 100;
  assert(m.selectWeapon('b', 'haymaker') === true, 'select haymaker');
  assert(m.snapshot().delayPreview === DELAY_COST_HAYMAKER, 'preview haymaker');
  assert(m.fire('b', 0.6, 40, -1, 'haymaker') === true, 'fire haymaker');
  assert(m.players[1].delay === DELAY_COST_HAYMAKER, 'haymaker delay');
  m.projectiles = [];
  m.pendingSpawns = [];
  m.waitingShot = false;
  m._afterShotResolve();
  // [1000,1600] → -1000 → [0,600] → current 0
  assert(m.current === 0, 'back to slot0');
  assert(m.players[0].delay === 0 && m.players[1].delay === 600, 'normalized');

  console.log('ok match_fire');
}

function testMatchTimeout() {
  const { m } = makeMatch('1v1');
  assert(m.current === 0, 'start 0');
  // Simulate server timeout (no fire) branch
  m.charging = false;
  m.waitingShot = false;
  const passRes = m._pass(m.current, { timeout: true });
  assert(passRes.ok && passRes.timeout, 'timeout pass ok');
  assert(m.players[0].delay === PASS_DELAY, 'timeout=PASS cost applied');
  // [200,0] → pick slot 1; normalize min=0 leaves [200,0]
  assert(m.current === 1, 'timeout advances to other');
  assert(m.players[0].delay === PASS_DELAY, 'timeout cost kept');
  assert(m.players[1].delay === 0, 'other at 0');

  // Also exercise update() timer expiry path on a fresh match
  const broadcast = [];
  const room = {
    code: 'DLY02', mode: '1v1', mapId: 'meadows',
    players: [
      { id: 'a', name: 'P0', tankId: 'bulwark', ready: true },
      { id: 'b', name: 'P1', tankId: 'heavy', ready: true },
    ],
  };
  const m2 = new Match(room, (msg) => broadcast.push(msg));
  m2.charging = false;
  m2.waitingShot = false;
  m2.turnTime = 0;
  m2.turnAcc = 0;
  m2.update(1000); // one second tick → timeout
  assert(m2.current === 1, 'update() timeout advances');
  assert(m2.players[0].delay === PASS_DELAY, 'update timeout=PASS cost');
  const events = broadcast.flatMap((msg) => (msg.events || []));
  const passEv = events.find((e) => e.kind === 'pass' && e.timeout);
  assert(passEv && passEv.slot === 0, 'pass event with timeout:true');

  console.log('ok match_timeout');
}

function testMatch2v2Order() {
  const { m } = makeMatch('2v2');
  assert(m.players.length === 4, '4 players');
  assert(m.snapshot().turnOrder.length === 4, '4 in order');
  // Fire slot0 slot1 twice
  assert(m.fire('a', 0.4, 45, 1, 1) === true, 'fire a');
  m.projectiles = []; m.pendingSpawns = []; m.waitingShot = false;
  m._afterShotResolve();
  assert(m.current === 1, '→1');
  assert(m.fire('b', 0.4, 45, 1, 1) === true, 'fire b');
  m.projectiles = []; m.pendingSpawns = []; m.waitingShot = false;
  m._afterShotResolve();
  assert(m.current === 2, '→2');
  assert(m.fire('c', 0.4, 45, -1, 1) === true, 'fire c');
  m.projectiles = []; m.pendingSpawns = []; m.waitingShot = false;
  m._afterShotResolve();
  assert(m.current === 3, '→3');
  console.log('ok match_2v2');
}

function testEndTurnDelayCosmetic() {
  const { m } = makeMatch('1v1');
  assert(m.endTurnDelay === 0, 'start 0');
  m.fire('a', 0.5, 45, 1, 1);
  // Simulate projectile clear + idle frames
  m.projectiles = [];
  m.pendingSpawns = [];
  m.waitingShot = true;
  m.shotIdleFrames = 36;
  m._updateProjectiles();
  assert(m.endTurnQueued === true, 'queued');
  assert(m.endTurnDelay === 550, 'cosmetic 550ms');
  console.log('ok endTurnDelay_cosmetic');
}

function main() {
  testCosts();
  testApplyAndPick();
  testDelayPreview();
  testMatchSnapshotAndFire();
  testMatchTimeout();
  testMatch2v2Order();
  testEndTurnDelayCosmetic();
  console.log('ALL delay-turns tests passed');
}

main();
