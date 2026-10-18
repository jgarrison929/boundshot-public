'use strict';
/**
 * Combat popups (slice 2) + Items slice-1 follow-ups (v1.9.0).
 *
 *   A. Shared rules: shared/combat.js (direct hit, N HIT count/tally, TRICK SHOT
 *      distance/bounce, once-per-turn banner, self/friendly excluded, owner
 *      pinning) + Encore rules (60% second shell, Haymaker block, 550 delay,
 *      turn-start Haymaker snap) + ESM mirror parity
 *   B. Server Match: real fire → hit events (CRITICAL!!, N HIT!!, TRICK SHOT!
 *      far + bounce), no events for self/teammate, Encore + Haymaker rejects,
 *      delay 550 vs 400, Haymaker → slot 1 snap
 *   C. WebSocket (in-process lobby): both clients receive identical hit events
 *   D. Browser: popup stack (no overlap, readable at 844x390), net path renders
 *      the same popups, mute silences new cues, HUD blocks Encore + Haymaker,
 *      local Haymaker snap, touch items >= 44x44 clear of FIRE
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const WebSocket = require('ws');
const { WebSocketServer } = require('ws');

const combat = require('../shared/combat');
const items = require('../shared/items');
const weapons = require('../shared/weapons');
const { Match } = require('../server/match');
const { Lobby } = require('../server/lobby');

const ROOT = path.join(__dirname, '..');
const PORT = 3801;
const WS_PORT = 3802;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const SHOTS = process.env.POPUPS_SHOTS || '/workspace/boundshot-popups-shots';

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assert failed'); }
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------------------------------------------------------------- A
async function phaseShared() {
  const {
    TRICK_SHOT_DIST_FRAC, DIRECT_HIT_RADIUS, createTurnTally, trickShotReason, isTrickShot,
    isDirectHit, recordBlastHits, popupsForHitEvent,
  } = combat;
  assert(TRICK_SHOT_DIST_FRAC === 0.5 && DIRECT_HIT_RADIUS === 18, 'combat constants');

  // TRICK SHOT distance / bounce
  assert(trickShotReason(100, 100 + 701, 1400, 0) === 'far', '> 50% world width = far');
  assert(trickShotReason(100, 100 + 700, 1400, 0) === null, 'exactly 50% is not > 50%');
  assert(trickShotReason(100, 400, 1400, 1) === 'bounce', 'one bounce = trick shot');
  assert(trickShotReason(100, 400, 1400, 0) === null && !isTrickShot(100, 400, 1400), 'close + no bounce = none');
  assert(trickShotReason(900, 100, 1400, 0) === 'far', 'distance works both directions');
  // Direct hit = touches body radius
  assert(isDirectHit({ x: 0, y: 0 }, 10, 10) && !isDirectHit({ x: 0, y: 0 }, 18, 0), 'direct radius');

  const players = [
    { slot: 0, x: 100, y: 500, team: 'A' },
    { slot: 1, x: 400, y: 500, team: 'B' },
    { slot: 2, x: 1100, y: 500, team: 'B' },
    { slot: 3, x: 140, y: 500, team: 'A' },
  ];
  const hit = (slot, dmg, extra = {}) => ({ slot, dmg, isSelf: false, isFriendly: false, ...extra });

  // Direct + multi-hit tally on one victim (Encore style)
  const t = createTurnTally(0, 100, 1400);
  let ev = recordBlastHits(t, [hit(1, 480)], players, { ownerSlot: 0, directSlot: 1, tap: 1 });
  assert(ev.length === 1 && ev[0].kind === 'hit' && ev[0].direct && ev[0].hitCount === 1 && ev[0].total === 480, 'first direct hit');
  assert(!ev[0].trickShot && ev[0].trickReason === null && ev[0].dist === 300, 'close hit not good');
  ev = recordBlastHits(t, [hit(1, 288)], players, { ownerSlot: 0, directSlot: null, tap: 2 });
  assert(ev[0].hitCount === 2 && ev[0].total === 768 && !ev[0].direct && ev[0].tap === 2, '2 HIT tally');
  ev = recordBlastHits(t, [hit(1, 100)], players, { ownerSlot: 0 });
  assert(ev[0].hitCount === 3 && ev[0].total === 868, '3 HIT tally');
  // Splash on two enemies: separate counts; directSlot only marks the touched tank
  ev = recordBlastHits(t, [hit(1, 50), hit(2, 60)], players, { ownerSlot: 0, directSlot: 2 });
  assert(ev.length === 2 && ev[0].hitCount === 4 && !ev[0].direct && ev[1].hitCount === 1 && ev[1].direct, 'per-victim counts');
  // Victim 2 is 1000px away (> 700) → TRICK SHOT once per turn
  assert(ev[1].trickShot && ev[1].trickReason === 'far' && t.trickShotShown, 'far → TRICK SHOT');
  ev = recordBlastHits(t, [hit(2, 60)], players, { ownerSlot: 0 });
  assert(!ev[0].trickShot && ev[0].trickReason === null, 'TRICK SHOT banner only once per turn');

  // Self / friendly / zero damage never produce popups
  const t2 = createTurnTally(0, 100, 1400);
  ev = recordBlastHits(t2, [
    hit(0, 50, { isSelf: true }), hit(3, 0, { isFriendly: true }), hit(3, 20, { isFriendly: true }), hit(1, 0),
  ], players, { ownerSlot: 0, directSlot: 0 });
  assert(ev.length === 0, 'self/friendly/zero excluded');
  // Bounce → TRICK SHOT
  ev = recordBlastHits(t2, [hit(1, 200)], players, { ownerSlot: 0, bounces: 1 });
  assert(ev[0].trickShot && ev[0].trickReason === 'bounce' && ev[0].bounces === 1, 'skip bounce TRICK SHOT');
  // Blast owned by someone else never joins this turn's tally; null tally = no events
  assert(recordBlastHits(t2, [hit(0, 99)], players, { ownerSlot: 1 }).length === 0, 'owner mismatch ignored');
  assert(recordBlastHits(null, [hit(1, 99)], players, { ownerSlot: 0 }).length === 0, 'no tally → no events');

  // Render specs
  const specs = popupsForHitEvent({ kind: 'hit', ownerSlot: 0, slot: 1, dmg: 288, direct: true, hitCount: 2, total: 768, trickShot: true, trickReason: 'far' });
  assert(specs.map((s) => s.type).join(',') === 'good,critical,multi', 'spec order');
  assert(specs[0].text === 'TRICK SHOT!' && specs[1].text === 'CRITICAL!!' && specs[1].value === '-288', 'good + critical text');
  assert(specs[2].text === '2 HIT!!' && specs[2].value === '768 dmg' && specs[2].key === 'multi:0:1', 'multi text + stable key');
  assert(popupsForHitEvent({ kind: 'hit', ownerSlot: 0, slot: 1, dmg: 50, direct: false, hitCount: 1, total: 50, trickShot: false }).length === 0, 'plain hit → no popup');
  assert(popupsForHitEvent({ kind: 'damage' }).length === 0, 'non-hit ignored');

  // ---- Encore follow-ups
  const { ENCORE_DELAY, ITEM_DELAY } = weapons;
  assert(ENCORE_DELAY === 550 && ITEM_DELAY === 400, 'ENCORE_DELAY 550 / ITEM_DELAY 400');
  assert(items.itemDelayCost('encore') === 550 && items.itemDelayCost('patchKit') === 400 && items.itemDelayCost('overcharge') === 400, 'per-item delay');
  assert(items.ENCORE_SECOND_MULT === 0.6, '60% second shell');
  const plan = items.applyItemToShotPlan(weapons.buildShotPlan(weapons.getWeaponDef('heavy', 1), 9, -7), 'encore');
  assert(plan.length === 2 && plan[0].dmgScale === 1 && plan[1].dmgScale === 0.6 && plan[1].tap === 2, 'plan dmgScale');
  assert(items.shotDamageMult('encore', plan[0]) === 1 && items.shotDamageMult('encore', plan[1]) === 0.6, 'shot mult');
  assert(items.shotDamageMult('overcharge', { dmgScale: 1 }) === 1.2 && items.shotDamageMult(null, {}) === 1, 'overcharge / none');
  const twin = items.applyItemToShotPlan(weapons.buildShotPlan(weapons.getWeaponDef('scout', 1), 9, -7), 'encore');
  assert(twin.map((s) => s.dmgScale).join(',') === '1,1,0.6,0.6', 'Twin Pop: whole second volley 60%');
  // 960 regression: Bunker Buster direct + Encore now 480 + 288 = 768 (was 960)
  const vic = [{ slot: 0, x: 0, y: 0, alive: true, team: 'A' }, { slot: 1, x: 500, y: 0, alive: true, team: 'B' }];
  const d1 = weapons.planBlastDamage(vic, 500, 0, 70, 480, 0, { damageMult: items.shotDamageMult('encore', plan[0]) }).find((h) => h.slot === 1).dmg;
  const d2 = weapons.planBlastDamage(vic, 500, 0, 70, 480, 0, { damageMult: items.shotDamageMult('encore', plan[1]) }).find((h) => h.slot === 1).dmg;
  assert(d1 === 480 && d2 === 288 && d1 + d2 === 768, `direct Encore 960 → ${d1 + d2}`);
  // Haymaker block
  const pl = { alive: true, hp: 500, maxHp: 900, itemsUsed: items.freshItemsUsed(), itemThisTurn: null, weaponSlot: 'haymaker' };
  assert(items.canUseItem(pl, 'encore', { isTurn: true }).reason === 'haymaker_encore', 'Encore rejected with Haymaker selected');
  assert(items.canUseItem(pl, 'overcharge', { isTurn: true }).ok, 'other items fine with Haymaker');
  assert(items.canUseItem({ ...pl, weaponSlot: 1 }, 'encore', { isTurn: true }).ok, 'Encore fine with slot 1');
  assert(items.itemBlocksWeapon('encore', 'haymaker') && items.itemBlocksWeapon('encore', 3), 'Encore blocks Haymaker');
  assert(!items.itemBlocksWeapon('encore', 1) && !items.itemBlocksWeapon('overcharge', 'haymaker') && !items.itemBlocksWeapon(null, 'haymaker'), 'no other blocks');
  const cpu = { alive: true, hp: 700, maxHp: 750, itemsUsed: { ...items.freshItemsUsed(), overcharge: true }, itemThisTurn: null };
  assert(items.chooseCpuItem({ ...cpu, weaponSlot: 'haymaker' }, { likelyHit: true }) === null, 'CPU never Encores a Haymaker');
  assert(items.chooseCpuItem({ ...cpu, weaponSlot: 1 }, { likelyHit: true }) === 'encore', 'CPU still Encores slot 1');
  // Turn-start snap
  assert(weapons.settleWeaponSlot({ weaponSlot: 'haymaker', haymakerMeter: 4 }) === 1, 'empty-meter Haymaker → 1');
  assert(weapons.settleWeaponSlot({ weaponSlot: 'haymaker', haymakerMeter: 100 }) === 'haymaker', 'full meter keeps Haymaker');
  assert(weapons.settleWeaponSlot({ weaponSlot: 2, ammo2: 0 }) === 1 && weapons.settleWeaponSlot({ weaponSlot: 2, ammo2: 1 }) === 2, 'slot 2 ammo');

  // ESM mirror parity
  const mc = await import(pathToFileURL(path.join(ROOT, 'public/js/combat.js')).href);
  const mi = await import(pathToFileURL(path.join(ROOT, 'public/js/items.js')).href);
  const mw = await import(pathToFileURL(path.join(ROOT, 'public/js/weapons.js')).href);
  for (const k of Object.keys(combat)) assert(k in mc, `combat mirror export ${k}`);
  for (const k of Object.keys(items)) assert(k in mi, `items mirror export ${k}`);
  for (const k of Object.keys(weapons)) assert(k in mw, `weapons mirror export ${k}`);
  const run = (mod) => {
    const tt = mod.createTurnTally(0, 100, 1400);
    return [
      ...mod.recordBlastHits(tt, [hit(1, 480)], players, { ownerSlot: 0, directSlot: 1 }),
      ...mod.recordBlastHits(tt, [hit(1, 288), hit(2, 10)], players, { ownerSlot: 0, bounces: 1, tap: 2 }),
    ].map((e) => [e, mod.popupsForHitEvent(e)]);
  };
  assert(JSON.stringify(run(mc)) === JSON.stringify(run(combat)), 'combat mirror identical events + popups');
  assert(JSON.stringify(mi.ITEMS) === JSON.stringify(items.ITEMS) && mi.ENCORE_SECOND_MULT === 0.6, 'items mirror');
  assert(JSON.stringify(mi.applyItemToShotPlan([{ vx: 1, vy: 2, delay: 0 }], 'encore'))
    === JSON.stringify(items.applyItemToShotPlan([{ vx: 1, vy: 2, delay: 0 }], 'encore')), 'mirror plan');
  assert(mw.ENCORE_DELAY === 550 && mw.settleWeaponSlot({ weaponSlot: 'haymaker', haymakerMeter: 0 }) === 1, 'weapons mirror');
  assert(mi.canUseItem(pl, 'encore', { isTurn: true }).reason === 'haymaker_encore', 'mirror haymaker block');
  console.log('ok A shared popup rules + Encore rules + mirror parity');
}

// ---------------------------------------------------------------- B
function makeMatch(tanks = ['bulwark', 'heavy'], mode = '1v1', mapId = 'flatlands') {
  const msgs = [];
  const m = new Match({
    code: 'POP01', mode, mapId,
    players: tanks.map((tk, i) => ({ id: `p${i}`, name: `P${i}`, tankId: tk, ready: true })),
  }, (msg) => msgs.push(msg));
  return { m, msgs };
}
function allEvents(msgs) {
  const out = [];
  for (const s of msgs) for (const e of (s.events || [])) out.push(e);
  return out;
}
function stepUntil(m, pred, maxMs = 30000) {
  for (let t = 0; t < maxMs; t += 1000 / 60) {
    m.update(1000 / 60);
    if (pred()) return true;
  }
  return false;
}
/** Steer every fresh shell so it drops onto a target (x offset) — real fire path, real collision. */
function steerShells(m, targetFn) {
  const seen = new WeakSet();
  const orig = m._updateProjectiles.bind(m);
  m._updateProjectiles = () => {
    for (const pr of m.projectiles) {
      if (seen.has(pr)) continue;
      seen.add(pr);
      const tgt = targetFn(pr);
      if (!tgt) continue;
      pr.x = tgt.x; pr.y = tgt.y; pr.vx = tgt.vx || 0; pr.vy = tgt.vy != null ? tgt.vy : 3;
    }
    orig();
  };
}
function placeServerTank(m, slot, x) {
  const p = m.players[slot];
  p.x = Math.max(40, Math.min(m.worldW - 40, x));
  const phys = require('../shared/physics');
  p.y = phys.groundY(m.terrain, p.x) - phys.TANK_FOOT;
  phys.settlePlayer(p, m.terrain);
}

function phaseMatch() {
  // B1: Encore direct hits → CRITICAL!! x2, 2 HIT!! tally, 60% second shell, delay 550
  {
    const { m, msgs } = makeMatch(['bulwark', 'heavy']);
    const p0 = m.players[0];
    const foe = m.players[1];
    placeServerTank(m, 1, p0.x + 320); // close: no TRICK SHOT
    assert(m.useItem('p0', 'encore').ok, 'encore use');
    assert(p0.delay === 550, `server Encore delay 550 (${p0.delay})`);
    steerShells(m, () => ({ x: foe.x, y: foe.y - 22, vy: 3 }));
    assert(m.fire('p0', 0.5, 45, 1, 1), 'fire');
    m.wind = 0;
    assert(m.projectiles[0].damageMult === 1 && m.pendingSpawns[0].damageMult === 0.6, 'first shell 1.0, second 0.6');
    assert(p0.delay === 550 + weapons.DELAY_COST_1, 'Encore + shot delay');
    assert(stepUntil(m, () => m.current !== 0 || m.over), 'turn resolves');
    const hits = allEvents(msgs).filter((e) => e.kind === 'hit');
    assert(hits.length === 2, `two hit events (${JSON.stringify(hits)})`);
    const [h1, h2] = hits;
    assert(h1.ownerSlot === 0 && h1.slot === 1 && h1.direct && h1.hitCount === 1 && h1.tap === 1, 'hit 1 CRITICAL');
    assert(h2.direct && h2.hitCount === 2 && h2.tap === 2 && h2.total === h1.dmg + h2.dmg, 'hit 2 CRITICAL + 2 HIT tally');
    assert(Math.abs(h2.dmg / h1.dmg - 0.6) < 0.03, `second shell ~60% (${h1.dmg} → ${h2.dmg})`);
    assert(!h1.trickShot && !h2.trickShot, 'close range: no TRICK SHOT');
    const dmg = allEvents(msgs).filter((e) => e.kind === 'damage' && e.slot === 1).map((e) => e.dmg);
    assert(dmg.join(',') === `${h1.dmg},${h2.dmg}`, 'hit dmg matches damage events (label only, no extra dmg)');
    assert(foe.hp === foe.maxHp - h1.dmg - h2.dmg, 'HP lost = plain blast damage');
    assert(m.turnTally === null, 'tally resets on next turn');
    console.log(`ok B1 Encore direct: CRITICAL x2 + 2 HIT!! ${h1.dmg}+${h2.dmg}=${h2.total}`);
  }

  // B1b (slice 5): Wisp Fan Shot — all 3 pellets on the body → CRITICAL!! + 3 HIT!!;
  //  Strider Clod Lob direct → CRITICAL!! and the foe stays on top of the new dirt
  {
    const { m, msgs } = makeMatch(['hover', 'heavy']);
    const p0 = m.players[0];
    const foe = m.players[1];
    placeServerTank(m, 1, p0.x + 320);
    steerShells(m, () => ({ x: foe.x, y: foe.y - 22, vy: 3 }));
    assert(m.fire('p0', 0.5, 45, 1, 1), 'fan fire');
    m.wind = 0;
    assert(stepUntil(m, () => m.current !== 0 || m.over), 'fan resolves');
    const hits = allEvents(msgs).filter((e) => e.kind === 'hit' && e.slot === 1);
    assert(hits.length === 3 && hits.every((h) => h.direct) && hits[2].hitCount === 3, `fan 3 HIT ${JSON.stringify(hits)}`);
    assert(hits[2].total === hits.reduce((a, h) => a + h.dmg, 0) && foe.hp === foe.maxHp - hits[2].total, 'fan tally = HP lost');
    assert(hits[2].total <= 390, `fan direct total ${hits[2].total} <= 390`);
    console.log(`ok B1b Wisp fan: CRITICAL + 3 HIT!! total ${hits[2].total}`);
  }
  {
    const { m, msgs } = makeMatch(['walker', 'heavy']);
    const p0 = m.players[0];
    const foe = m.players[1];
    placeServerTank(m, 1, p0.x + 320);
    steerShells(m, () => ({ x: foe.x, y: foe.y - 22, vy: 3 }));
    assert(m.fire('p0', 0.5, 45, 1, 1), 'clod fire');
    m.wind = 0;
    assert(stepUntil(m, () => m.current !== 0 || m.over), 'clod resolves');
    const hits = allEvents(msgs).filter((e) => e.kind === 'hit' && e.slot === 1);
    assert(hits.length === 1 && hits[0].direct && hits[0].hitCount === 1, `clod CRITICAL ${JSON.stringify(hits)}`);
    const phys = require('../shared/physics');
    assert(foe.alive && !phys.isTrappedInPit(m.terrain, foe.x), 'foe not buried / walled by mound');
    console.log(`ok B1c Strider direct: CRITICAL ${hits[0].dmg}, foe not buried`);
  }

  // B2: TRICK SHOT! from > 50% world width (and not from a close shot)
  {
    const { m, msgs } = makeMatch(['bulwark', 'heavy']);
    const p0 = m.players[0];
    const foe = m.players[1];
    placeServerTank(m, 0, 80);
    placeServerTank(m, 1, 80 + m.worldW * 0.6);
    steerShells(m, () => ({ x: foe.x + 30, y: foe.y - 40, vy: 3 })); // splash, not body
    assert(m.fire('p0', 0.5, 45, 1, 1), 'fire far');
    m.wind = 0;
    assert(stepUntil(m, () => m.current !== 0 || m.over), 'resolves');
    const h = allEvents(msgs).filter((e) => e.kind === 'hit');
    assert(h.length === 1 && h[0].trickShot && h[0].trickReason === 'far' && !h[0].direct && h[0].dist > m.worldW * 0.5, `far TRICK SHOT ${JSON.stringify(h)}`);
    assert(p0.x === 80 || Math.abs(p0.x - 80) < 30, 'shooter stayed put');
    console.log(`ok B2 TRICK SHOT far (dist ${h[0].dist} / worldW ${m.worldW})`);
  }

  // B3: TRICK SHOT! after a real Skip Shot ground bounce (close range)
  {
    const { m, msgs } = makeMatch(['bounce', 'heavy']);
    const p0 = m.players[0];
    const foe = m.players[1];
    placeServerTank(m, 1, p0.x + 300);
    const phys = require('../shared/physics');
    steerShells(m, () => {
      const x = foe.x - 26;
      return { x, y: phys.groundY(m.terrain, x) - 6, vy: 2.5 };
    });
    assert(m.fire('p0', 0.5, 45, 1, 1), 'skip fire');
    m.wind = 0;
    let bounced = false;
    assert(stepUntil(m, () => { if (m.projectiles.some((pr) => pr.bounced)) bounced = true; return m.current !== 0 || m.over; }), 'resolves');
    const h = allEvents(msgs).filter((e) => e.kind === 'hit');
    assert(bounced, 'shell really bounced');
    assert(h.length === 1 && h[0].bounces === 1 && h[0].trickShot && h[0].trickReason === 'bounce', `bounce TRICK SHOT ${JSON.stringify(h)}`);
    console.log('ok B3 TRICK SHOT after Skip Shot bounce');
  }

  // B4: no hit events for self damage or teammates (2v2, FF off)
  {
    const { m, msgs } = makeMatch(['bulwark', 'heavy', 'scout', 'bounce'], '2v2');
    const shooter = m.players[m.current];
    const mate = m.players.find((p) => p.team === shooter.team && p.slot !== shooter.slot);
    const phys = require('../shared/physics');
    let n = 0;
    steerShells(m, () => {
      n += 1;
      const tgt = n === 1 ? mate : shooter;
      return { x: tgt.x, y: phys.groundY(m.terrain, tgt.x) - 4, vy: 3 };
    });
    assert(m.useItem(`p${shooter.slot}`, 'encore').ok, '2v2 encore');
    assert(m.fire(`p${shooter.slot}`, 0.5, 45, shooter.facing, 1), '2v2 fire');
    m.wind = 0;
    assert(stepUntil(m, () => m.current !== shooter.slot || m.over), 'resolves');
    const dmg = allEvents(msgs).filter((e) => e.kind === 'damage');
    assert(dmg.some((e) => e.slot === shooter.slot), 'shooter did take self damage');
    assert(allEvents(msgs).filter((e) => e.kind === 'hit').length === 0, 'no popups for self / teammate');
    console.log('ok B4 self + teammate blasts emit no popups');
  }

  // B5: Encore cannot combine with Haymaker (server-authoritative)
  {
    const { m, msgs } = makeMatch(['bulwark', 'heavy']);
    const p0 = m.players[0];
    p0.haymakerMeter = 100;
    assert(m.selectWeapon('p0', 'haymaker'), 'select haymaker');
    const r = m.useItem('p0', 'encore');
    assert(!r.ok && r.reason === 'haymaker_encore', `use rejected: ${r.reason}`);
    assert(!p0.itemsUsed.encore && p0.delay === 0 && p0.itemThisTurn === null, 'not spent, no delay');
    assert(m.selectWeapon('p0', 1) && m.useItem('p0', 'encore').ok, 'slot 1 + Encore ok');
    assert(!m.selectWeapon('p0', 'haymaker') && p0.weaponSlot === 1, 'select Haymaker rejected while Encore active');
    assert(!m.fire('p0', 0.5, 45, 1, 'haymaker') && p0.haymakerMeter === 100, 'fire Haymaker rejected, meter unspent');
    p0.weaponSlot = 'haymaker'; // forged / desynced selection
    assert(!m.fire('p0', 0.5, 45, 1, 'haymaker') && p0.haymakerMeter === 100 && !m.waitingShot, 'forged Haymaker + Encore rejected');
    const evs = allEvents(msgs).concat(m.events); // fire_reject waits for the next broadcast
    assert(evs.some((e) => e.kind === 'item_reject' && e.reason === 'haymaker_encore'), 'item_reject event');
    assert(evs.some((e) => e.kind === 'weapon_reject' && e.reason === 'haymaker_encore'), 'weapon_reject event');
    assert(evs.filter((e) => e.kind === 'fire_reject' && e.reason === 'haymaker_encore').length === 2, 'fire_reject events');
    console.log('ok B5 Encore + Haymaker blocked on server');
  }

  // B6: Patch Kit / Overcharge stay +400 on server
  {
    const { m } = makeMatch(['bulwark', 'heavy']);
    assert(m.useItem('p0', 'overcharge').ok && m.players[0].delay === 400, 'overcharge +400');
    const { m: m2 } = makeMatch(['bulwark', 'heavy']);
    m2.players[0].hp = 100;
    assert(m2.useItem('p0', 'patchKit').ok && m2.players[0].delay === 400, 'patch +400');
    console.log('ok B6 Patch Kit / Overcharge +400');
  }

  // B7: Haymaker fired → meter empty → next turn snaps to slot 1
  {
    const { m, msgs } = makeMatch(['bulwark', 'heavy']);
    const p0 = m.players[0];
    p0.haymakerMeter = 100;
    assert(m.selectWeapon('p0', 'haymaker') && m.fire('p0', 0.4, 60, 1, 'haymaker'), 'fire Haymaker');
    assert(p0.haymakerMeter === 0 && p0.weaponSlot === 'haymaker', 'meter spent');
    assert(stepUntil(m, () => m.current !== 0 || m.over), 'turn passes');
    assert(p0.weaponSlot === 1 && p0.weaponName === weapons.getWeaponDef('bulwark', 1).name, `snapped to slot 1 (${p0.weaponSlot})`);
    const snap = msgs[msgs.length - 1].players[0];
    assert(snap.weaponSlot === 1 && snap.selectedWeapon === 1, 'snapshot shows slot 1');
    // Still slot 1 when the turn comes back (fire as p1 until p0 acts)
    let guard = 0;
    while (m.current !== 0 && !m.over && guard++ < 6) {
      m.fire(`p${m.current}`, 0.3, 70, m.players[m.current].facing, 1);
      stepUntil(m, () => !m.waitingShot && !m.endTurnQueued);
    }
    assert(m.over || (m.current === 0 && p0.weaponSlot === 1), 'p0 next turn opens on slot 1');
    console.log('ok B7 Haymaker → slot 1 snap after empty meter');
  }
}

// ---------------------------------------------------------------- C
function startLobbyServer() {
  const lobby = new Lobby();
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const client = lobby.addClient(ws, req.socket.remoteAddress || '127.0.0.1');
    ws.on('message', (d) => lobby.handle(client, d.toString()));
    ws.on('close', () => lobby.removeClient(client.id));
  });
  return new Promise((resolve) => server.listen(WS_PORT, () => resolve({ lobby, server, wss })));
}
function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}/ws`);
    const inbox = [];
    const all = [];
    ws.on('message', (d) => { try { const m = JSON.parse(d.toString()); inbox.push(m); all.push(m); } catch (_) {} });
    ws.once('open', () => { ws.send(JSON.stringify({ type: 'hello', name })); resolve({ ws, inbox, all, name }); });
    ws.once('error', reject);
  });
}
function waitFor(client, pred, ms = 6000, label = 'msg') {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const i = client.inbox.findIndex(pred);
      if (i >= 0) return resolve(client.inbox.splice(i, 1)[0]);
      if (Date.now() - t0 > ms) return reject(new Error(`timeout ${label} (${client.name})`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

async function phaseWire() {
  const srv = await startLobbyServer();
  const a = await connect('PopA');
  const b = await connect('PopB');
  try {
    a.ws.send(JSON.stringify({ type: 'create_room', mode: '1v1', mapId: 'flatlands' }));
    const room = await waitFor(a, (m) => m.type === 'room', 5000, 'room');
    b.ws.send(JSON.stringify({ type: 'join_room', code: room.code }));
    await waitFor(a, (m) => m.type === 'room' && m.phase === 'pick' && m.players.length === 2, 5000, 'pick');
    a.ws.send(JSON.stringify({ type: 'pick_tank', tankId: 'bulwark' }));
    b.ws.send(JSON.stringify({ type: 'pick_tank', tankId: 'heavy' }));
    await wait(80);
    a.ws.send(JSON.stringify({ type: 'ready', ready: true }));
    b.ws.send(JSON.stringify({ type: 'ready', ready: true }));
    const sa = await waitFor(a, (m) => m.type === 'match_start', 8000, 'start');
    await waitFor(b, (m) => m.type === 'match_start', 8000, 'start');
    const match = srv.lobby.rooms.get(room.code).match;
    assert(match, 'in-process match');
    const actor = sa.current === sa.yourSlot ? a : b;
    const actorSlot = sa.current;
    const foeSlot = 1 - actorSlot;
    const foe = match.players[foeSlot];
    placeServerTank(match, foeSlot, match.players[actorSlot].x + (actorSlot === 0 ? 300 : -300));
    steerShells(match, () => ({ x: foe.x, y: foe.y - 22, vy: 3 }));
    actor.ws.send(JSON.stringify({ type: 'use_item', item: 'encore' }));
    await waitFor(actor, (m) => m.type === 'state' && (m.events || []).some((e) => e.kind === 'item'), 4000, 'item');
    actor.ws.send(JSON.stringify({ type: 'fire', power: 0.5, angle: 45, facing: match.players[actorSlot].facing, weapon: 1 }));
    const hitsOf = (c) => c.all.filter((m) => m.type === 'state').flatMap((m) => (m.events || []).filter((e) => e.kind === 'hit'));
    const t0 = Date.now();
    while (Date.now() - t0 < 10000 && (hitsOf(a).length < 2 || hitsOf(b).length < 2)) await wait(50);
    const ha = hitsOf(a);
    const hb = hitsOf(b);
    assert(ha.length === 2 && hb.length === 2, `both clients got 2 hit events (${ha.length}/${hb.length})`);
    assert(JSON.stringify(ha) === JSON.stringify(hb), 'identical hit events on every client');
    assert(ha[0].direct && ha[1].hitCount === 2 && ha[1].total === ha[0].dmg + ha[1].dmg && ha[0].ownerSlot === actorSlot, 'wire event content');
    console.log('ok C wire: identical hit events to every client');
    return ha;
  } finally {
    a.ws.close();
    b.ws.close();
    srv.lobby.shutdown();
    srv.wss.close();
    srv.server.close();
  }
}

// ---------------------------------------------------------------- D
function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), RAILWAY_GIT_COMMIT_SHA: 'popuptest1234567' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ready = false;
    const onData = (buf) => { if (!ready && buf.toString().includes('listening')) { ready = true; resolve(child); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { if (!ready) reject(new Error(`server exited ${code}`)); });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}

const overlap = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

async function localTriplePopup(page) {
  // P1 (slot 0) drops two shells onto a far CPU: TRICK SHOT! + CRITICAL!! + 2 HIT!!
  await page.evaluate(() => {
    const B = window.__boundshot;
    B.clearPopups(); B.clearHitLog(); B.setWind(0);
    const p0 = B.getPlayers()[0];
    B.placeTank(1, p0.x + B.getWorldW() * 0.6);
    const foe = B.getPlayers()[1];
    B.dropShell(0, foe.x, foe.y - 22, { vy: 3 });
    B.dropShell(0, foe.x, foe.y - 80, { vy: 3, tap: 2 });
  });
  await page.waitForFunction(() => window.__boundshot.getHitLog().length >= 2, { timeout: 8000 });
  await wait(350); // pop-in animation settles
  return page.evaluate(() => ({ log: window.__boundshot.getHitLog(), pops: window.__boundshot.getPopups(), vw: innerWidth, vh: innerHeight }));
}

function checkStack(r, label) {
  const types = r.pops.map((p) => p.type).join(',');
  assert(types === 'good,critical,multi', `${label}: stack order ${types}`);
  const [good, crit, multi] = r.pops;
  assert(good.text === 'TRICK SHOT!' && crit.text === 'CRITICAL!!' && multi.text === '2 HIT!!', `${label}: texts ${JSON.stringify(r.pops.map((p) => p.text))}`);
  const [h1, h2] = r.log;
  assert(h1.direct && h1.trickShot && h1.trickReason === 'far' && h2.hitCount === 2, `${label}: events ${JSON.stringify(r.log)}`);
  assert(crit.value === `-${h2.dmg}` && multi.value === `${h1.dmg + h2.dmg} dmg`, `${label}: values ${crit.value} / ${multi.value}`);
  for (let i = 0; i < r.pops.length; i++) {
    const a = r.pops[i].rect;
    assert(a.left >= 0 && a.top >= 0 && a.right <= r.vw && a.bottom <= r.vh, `${label}: popup ${i} on-screen ${JSON.stringify(a)}`);
    for (let j = i + 1; j < r.pops.length; j++) assert(!overlap(a, r.pops[j].rect), `${label}: popups ${i}/${j} overlap`);
  }
  assert(crit.fontPx >= 22 && multi.fontPx >= 18 && good.fontPx >= 18, `${label}: readable font ${r.pops.map((p) => p.fontPx)}`);
}

async function phaseBrowser(wireHits) {
  let puppeteer;
  try { puppeteer = require('puppeteer-core'); } catch (_) { puppeteer = null; }
  if (!puppeteer || !fs.existsSync(CHROME)) {
    if (process.env.POPUPS_REQUIRE_BROWSER) throw new Error('browser phase required but puppeteer-core/Chrome missing');
    console.warn('WARN: puppeteer-core or Chrome missing — browser phase SKIPPED');
    return;
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,720', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    // ---- Desktop
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.setViewport({ width: 1280, height: 720 });
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'heavy', mapId: 'flatlands' }));
    await wait(400);
    const desk = await localTriplePopup(page);
    checkStack(desk, 'desktop');
    await page.screenshot({ path: path.join(SHOTS, 'popups-01-desktop-stack.png') });
    // Popups expire
    await page.waitForFunction(() => window.__boundshot.getPopups().length === 0, { timeout: 5000 });

    // Online path: the server's wire events render the same popups as local
    await page.evaluate((evs) => { window.__boundshot.clearPopups(); window.__boundshot.applyNetEvents(evs); }, wireHits);
    await wait(50);
    const netPops = await page.evaluate(() => window.__boundshot.getPopups().map((p) => [p.type, p.text, p.value]));
    await page.evaluate((evs) => { window.__boundshot.clearPopups(); for (const e of evs) window.__boundshot.showHitEvent(e); }, wireHits);
    await wait(50);
    const localPops = await page.evaluate(() => window.__boundshot.getPopups().map((p) => [p.type, p.text, p.value]));
    assert(netPops.length >= 2 && JSON.stringify(netPops) === JSON.stringify(localPops), `net == local render ${JSON.stringify(netPops)}`);
    assert(netPops.some((p) => p[0] === 'critical') && netPops.some((p) => p[0] === 'multi' && p[1] === '2 HIT!!'), 'wire popups');

    // Mute respects new cues (M key toggles)
    const crit = { kind: 'hit', ownerSlot: 0, slot: 1, dmg: 300, direct: true, hitCount: 2, total: 500, trickShot: true, trickReason: 'bounce' };
    await page.evaluate(() => { window.__boundshot.clearPopups(); if (window.__boundshot.isMuted()) window.__boundshot.setMuted(false); window.__boundshot.clearCueLog(); });
    await page.keyboard.press('m');
    let mute = await page.evaluate((ev) => { window.__boundshot.showHitEvent(ev); return { muted: window.__boundshot.isMuted(), cues: window.__boundshot.getCueLog(), pops: window.__boundshot.getPopups().length }; }, crit);
    assert(mute.muted && mute.cues.length === 0 && mute.pops === 3, `muted: no cues but popups still show ${JSON.stringify(mute)}`);
    await page.keyboard.press('m');
    mute = await page.evaluate((ev) => { window.__boundshot.clearPopups(); window.__boundshot.showHitEvent(ev); return { muted: window.__boundshot.isMuted(), cues: window.__boundshot.getCueLog() }; }, { ...crit, slot: 1, ownerSlot: 1 });
    assert(!mute.muted && mute.cues.join(',') === 'critical,good', `unmuted cues ${JSON.stringify(mute)}`);
    await page.evaluate(() => window.__boundshot.clearPopups());

    // HUD: Encore blocked while Haymaker selected; Haymaker blocked while Encore active
    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'heavy', mapId: 'flatlands' }));
    await wait(300);
    let hud = await page.evaluate(() => {
      const B = window.__boundshot;
      B.setHaymakerMeter(100, 0);
      const sel = B.selectWeapon('haymaker');
      const dt = document.querySelector('#item-row .item-btn[data-item="encore"]');
      const used = B.useItem('encore');
      return { sel, state: dt.dataset.state, disabled: dt.disabled, used, banner: B.getMessageBanner(), items: B.getItems(0), delay: B.getDelay(0) };
    });
    assert(hud.sel && hud.state === 'blocked' && hud.disabled, `Encore button blocked with Haymaker ${JSON.stringify(hud)}`);
    assert(!hud.used && /Haymaker/.test(hud.banner) && !hud.items.itemsUsed.encore && hud.delay === 0, `Encore use rejected with Haymaker ${JSON.stringify(hud)}`);
    hud = await page.evaluate(() => {
      const B = window.__boundshot;
      B.selectWeapon(1);
      const ready = document.querySelector('#item-row .item-btn[data-item="encore"]').dataset.state;
      const used = B.useItem('encore');
      const haymaker = [...document.querySelectorAll('#weapon-row .weapon-btn')].find((b) => b.classList.contains('weapon-haymaker'));
      const sel = B.selectWeapon('haymaker');
      return { ready, used, delay: B.getDelay(0), haymakerDisabled: haymaker.disabled, haymakerTitle: haymaker.title, sel, cur: B.getSelectedWeapon(0) };
    });
    assert(hud.ready === 'ready' && hud.used && hud.delay === 550, `Encore ok on slot 1, +550 ${JSON.stringify(hud)}`);
    assert(hud.haymakerDisabled && /Encore/.test(hud.haymakerTitle) && !hud.sel && hud.cur === 1, `Haymaker chip blocked by Encore ${JSON.stringify(hud)}`);
    await page.screenshot({ path: path.join(SHOTS, 'popups-02-desktop-encore-blocks-haymaker.png') });

    // Local Haymaker snap: fire Haymaker (meter → 0) → next turn starts on slot 1
    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'heavy', mapId: 'flatlands' }));
    await wait(300);
    const pre = await page.evaluate(() => {
      const B = window.__boundshot;
      B.setHaymakerMeter(100, 0);
      B.selectWeapon('haymaker');
      B.setWind(0);
      B.forceFire(60, 0.45);
      return { sel: B.getSelectedWeapon(0), meter: B.getHaymakerMeter(0) };
    });
    assert(pre.sel === 'haymaker' && pre.meter === 0, `fired Haymaker ${JSON.stringify(pre)}`);
    await page.waitForFunction(() => window.__boundshot.getCurrent() === 1, { timeout: 15000 });
    const snap = await page.evaluate(() => ({
      sel: window.__boundshot.getSelectedWeapon(0),
      def: window.__boundshot.activeWeaponDef(0)?.slot,
    }));
    assert(snap.sel === 1 && snap.def === 1, `local snap to slot 1 ${JSON.stringify(snap)}`);
    assert(errors.length === 0, 'desktop page errors: ' + errors.join(' | '));

    // ---- Phone 844x390 (and 844x360 very-short landscape)
    for (const vp of [{ width: 844, height: 390 }, { width: 844, height: 360 }]) {
      const mp = await browser.newPage();
      const perr = [];
      mp.on('pageerror', (e) => perr.push(String(e)));
      await mp.emulate({ viewport: { ...vp, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: true },
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
      await mp.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
      await mp.evaluate(() => { window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'heavy', mapId: 'flatlands' }); window.__boundshot.dismissMobileHint(); });
      await wait(400);
      const label = `phone ${vp.width}x${vp.height}`;
      const touch = await mp.evaluate(() => {
        const R = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
        return {
          touchUi: document.body.classList.contains('touch-ui'),
          items: [...document.querySelectorAll('#touch-items .touch-item')].map(R),
          fire: R(document.querySelector('.touch-fire')),
          cancel: R(document.querySelector('.touch-cancel')),
          left: R(document.querySelector('.touch-cluster-left')),
          vw: innerWidth, vh: innerHeight,
        };
      });
      assert(touch.touchUi && touch.items.length === 3, `${label}: touch items`);
      for (const r of touch.items) {
        assert(r.width >= 44 && r.height >= 44, `${label}: item ${r.width}x${r.height} >= 44x44`);
        assert(r.left >= 0 && r.top >= 0 && r.right <= touch.vw && r.bottom <= touch.vh, `${label}: item on-screen`);
        assert(!overlap(r, touch.fire) && !overlap(r, touch.cancel) && !overlap(r, touch.left), `${label}: item clear of FIRE/CANCEL/pads ${JSON.stringify({ r, fire: touch.fire })}`);
      }
      for (let i = 1; i < touch.items.length; i++) assert(!overlap(touch.items[i - 1], touch.items[i]), `${label}: items don't overlap`);
      const r = await localTriplePopup(mp);
      checkStack(r, label);
      for (const p of r.pops) assert(!overlap(p.rect, touch.fire) && !overlap(p.rect, touch.cancel), `${label}: popup clear of FIRE`);
      const hc = await mp.evaluate(() => { const b = document.querySelector('.hud-center').getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; });
      const low = await mp.evaluate(() => [document.getElementById('weapon-row'), document.querySelector('.aim-readout')]
        .map((el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; }));
      for (const p of r.pops) for (const b of low) assert(!overlap(p.rect, b), `${label}: popup clear of weapon chips / readout`);
      if (vp.height >= 390) for (const p of r.pops) assert(!overlap(p.rect, hc), `${label}: popup clear of wind/turn panel`);
      await mp.screenshot({ path: path.join(SHOTS, `popups-0${vp.height === 390 ? 3 : 4}-phone-${vp.width}x${vp.height}.png`) });
      // Haymaker selected → touch Encore blocked too
      const tb = await mp.evaluate(() => {
        const B = window.__boundshot;
        B.clearPopups();
        B.setHaymakerMeter(100, 0);
        B.selectWeapon('haymaker');
        const b = document.querySelector('#touch-items .touch-item[data-item="encore"]');
        return { state: b.dataset.state, disabled: b.disabled };
      });
      assert(tb.state === 'blocked' && tb.disabled, `${label}: touch Encore blocked with Haymaker`);
      assert(perr.length === 0, `${label} page errors: ` + perr.join(' | '));
      await mp.close();
    }
    console.log('ok D browser popups / net render / mute / HUD blocks / snap / touch 44px (shots in ' + SHOTS + ')');
  } finally {
    await browser.close();
  }
}

async function main() {
  await phaseShared();
  phaseMatch();
  const wireHits = await phaseWire();
  const server = await startServer();
  try {
    await phaseBrowser(wireHits);
  } finally {
    server.kill('SIGTERM');
  }
  console.log('popups-test: all passed');
  process.exit(0);
}

main().catch((e) => { console.error('popups-test FAILED:', e && e.stack || e); process.exit(1); });
