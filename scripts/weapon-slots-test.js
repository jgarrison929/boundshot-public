'use strict';
/**
 * P0.1 server-auth: weapon slots + Haymaker Meter + ammo2.
 * Unit tests on Match + light WS smoke.
 */
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { Match, AMMO2_START } = require('../server/match');
const {
  HAYMAKER_COST, canFireHaymaker, spendHaymaker, chargeHaymaker, validateFireWeapon, getWeaponDef,
} = require('../shared/weapons');

const PORT = 3771;
const ROOT = path.join(__dirname, '..');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assert failed');
}

function makeMatch(extras = {}) {
  const events = [];
  const room = {
    code: 'TEST1',
    mode: '1v1',
    mapId: 'meadows',
    players: [
      { id: 'a', name: 'Alpha', tankId: 'bulwark', ready: true },
      { id: 'b', name: 'Bravo', tankId: 'heavy', ready: true },
    ],
    ...extras,
  };
  const m = new Match(room, (msg) => { events.push(msg); });
  return { m, events };
}

function testSharedHelpers() {
  assert(HAYMAKER_COST === 100, 'HAYMAKER_COST');
  assert(canFireHaymaker(100) === true, 'canFireHaymaker 100');
  assert(canFireHaymaker(99) === false, 'canFireHaymaker 99');
  assert(spendHaymaker(100) === 0, 'spendHaymaker');
  assert(chargeHaymaker(0, 800) === 100, 'chargeHaymaker caps');
  assert(getWeaponDef('bulwark', 1).weapon === 'shell', 'slot1');
  assert(getWeaponDef('bulwark', 2).id === 'spike_bolt', 'slot2 spike');
  assert(getWeaponDef('bulwark', 'haymaker').haymakerFx === true, 'haymaker');
  const spoof = validateFireWeapon('bulwark', 1, 'haymaker', 0);
  assert(!spoof.ok && spoof.reason === 'slot_mismatch', 'spoof haymaker vs select=1');
  const empty = validateFireWeapon('bulwark', 'haymaker', 'haymaker', 0);
  assert(!empty.ok && empty.reason === 'haymaker_meter', 'haymaker meter empty');
  const mismatch = validateFireWeapon('bulwark', 1, 2, 0);
  assert(!mismatch.ok && mismatch.reason === 'slot_mismatch', 'mismatch');
  const ok = validateFireWeapon('bulwark', 'haymaker', 'haymaker', 100);
  assert(ok.ok && ok.meterAfter === 0, 'happy haymaker spend');
  console.log('ok shared_helpers');
}

function testMatchRejects() {
  const { m } = makeMatch();
  const p0 = m.players[0];
  assert(p0.weaponSlot === 1, 'start slot 1');
  assert(p0.ammo2 === AMMO2_START, 'ammo2 start');
  assert(p0.haymakerMeter === 0, 'meter start 0');

  // Spoof Haymaker (fire haymaker while selected=1) → slot_mismatch
  assert(m.selectWeapon('a', 'haymaker') === false, 'select haymaker empty');
  assert(m.fire('a', 0.5, 45, 1, 'haymaker') === false, 'fire spoof haymaker');
  assert(m.events.some((e) => e.kind === 'fire_reject' && e.reason === 'slot_mismatch'), 'spoof mismatch event');
  assert(p0.haymakerMeter === 0, 'meter unchanged after reject');
  assert(!m.waitingShot, 'not waiting after reject');

  // Haymaker selected but meter empty (auth on fire)
  p0.weaponSlot = 'haymaker';
  p0.haymakerMeter = 0;
  assert(m.fire('a', 0.5, 45, 1, 'haymaker') === false, 'fire haymaker empty meter');
  assert(m.events.some((e) => e.kind === 'fire_reject' && e.reason === 'haymaker_meter'), 'fire_reject haymaker_meter');

  // Weapon mismatch vs last select
  p0.weaponSlot = 1;
  assert(m.selectWeapon('a', 1) === true, 'select 1');
  assert(m.fire('a', 0.5, 45, 1, 2) === false, 'mismatch 1 vs 2');
  assert(m.events.some((e) => e.kind === 'fire_reject' && e.reason === 'slot_mismatch'), 'mismatch event');

  // Illegal slot
  assert(m.selectWeapon('a', 9) === false, 'illegal select');
  assert(m.fire('a', 0.5, 45, 1, 'nope') === false, 'illegal fire');

  console.log('ok match_rejects');
}

function testAmmo2() {
  const { m } = makeMatch();
  const p0 = m.players[0];
  p0.ammo2 = 1;
  assert(m.selectWeapon('a', 2) === true, 'select 2');
  assert(m.fire('a', 0.4, 40, 1, 2) === true, 'fire slot2');
  assert(p0.ammo2 === 0, 'ammo spent');
  assert(m.waitingShot === true, 'shot in flight');
  // Resolve shot so we can try again on a later turn — force clear
  m.projectiles = [];
  m.pendingSpawns = [];
  m.waitingShot = false;
  m.charging = false;
  // Same turn: try fire again without ammo
  assert(m.selectWeapon('a', 2) === false, 'select 2 empty ammo');
  p0.weaponSlot = 2; // spoof client selection
  assert(m.fire('a', 0.4, 40, 1, 2) === false, 'fire no ammo');
  assert(m.events.some((e) => e.kind === 'fire_reject' && e.reason === 'no_ammo'), 'no_ammo event');
  console.log('ok ammo2');
}

function testHaymakerHappyPath() {
  const { m } = makeMatch();
  const p0 = m.players[0];
  p0.haymakerMeter = 100;
  assert(m.selectWeapon('a', 'haymaker') === true, 'select haymaker');
  assert(m.fire('a', 0.8, 50, 1, 'haymaker') === true, 'fire haymaker');
  assert(p0.haymakerMeter === 0, 'meter spent');
  assert(m.waitingShot === true, 'haymaker shot flying');
  const fireEv = m.events.find((e) => e.kind === 'fire' && e.weapon === 'haymaker');
  assert(fireEv, 'fire event includes weapon=haymaker');
  assert(fireEv.haymakerMeter === 0, 'fire event meter');
  // Snapshot fields
  const snap = m.snapshot();
  assert(snap.players[0].haymakerMeter === 0, 'snap haymakerMeter');
  assert(snap.players[0].weaponSlot === 'haymaker', 'snap weaponSlot');
  assert(snap.players[0].selectedWeapon === 'haymaker', 'snap selectedWeapon alias');
  assert(typeof snap.players[0].ammo2 === 'number', 'snap ammo2');
  console.log('ok haymaker_happy');
}

function testChargeOnHit() {
  const { m } = makeMatch();
  const owner = m.players[0];
  const foe = m.players[1];
  owner.haymakerMeter = 0;
  // Deal damage via explode at foe position
  m._explodeAt(foe.x, foe.y, 80, 400, 0);
  assert(owner.haymakerMeter > 0, `charged got ${owner.haymakerMeter}`);
  assert(owner.haymakerMeter <= 100, 'meter max');
  console.log('ok charge_on_hit', owner.haymakerMeter);
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ready = false;
    const onData = (buf) => {
      const s = buf.toString();
      if (!ready && s.includes('listening')) {
        ready = true;
        resolve(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      if (!ready) reject(new Error(`server exited ${code}`));
    });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}

function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const inbox = [];
    ws.on('message', (d) => {
      try { inbox.push(JSON.parse(d.toString())); } catch (_) {}
    });
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'hello', name }));
      resolve({ ws, inbox, name });
    });
    ws.once('error', reject);
  });
}

function waitMsg(client, type, ms = 8000, pred) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const i = client.inbox.findIndex((m) => m.type === type && (!pred || pred(m)));
      if (i >= 0) {
        const m = client.inbox.splice(i, 1)[0];
        return resolve(m);
      }
      if (Date.now() - start > ms) return reject(new Error(`timeout ${type} (${client.name})`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

async function testWsWire() {
  const child = await startServer();
  try {
    const a = await connect('Alpha');
    const b = await connect('Bravo');
    a.ws.send(JSON.stringify({ type: 'create_room', mode: '1v1', mapId: 'meadows' }));
    const room = await waitMsg(a, 'room');
    b.ws.send(JSON.stringify({ type: 'join_room', code: room.code }));
    await waitMsg(b, 'room');
    await waitMsg(a, 'room', 5000, (m) => m.phase === 'pick');
    a.ws.send(JSON.stringify({ type: 'pick_tank', tankId: 'bulwark' }));
    b.ws.send(JSON.stringify({ type: 'pick_tank', tankId: 'heavy' }));
    await wait(50);
    a.ws.send(JSON.stringify({ type: 'ready', ready: true }));
    b.ws.send(JSON.stringify({ type: 'ready', ready: true }));
    const startA = await waitMsg(a, 'match_start', 10000);
    await waitMsg(b, 'match_start', 10000);
    assert(startA.players[0].haymakerMeter === 0, 'ws snap meter');
    assert(startA.players[0].ammo2 === AMMO2_START, 'ws snap ammo2');
    assert(startA.players[0].weaponSlot === 1 || startA.players[0].selectedWeapon === 1, 'ws snap slot');

    const shooter = startA.yourSlot === 0 ? a : b;
    const other = startA.yourSlot === 0 ? b : a;
    // Spoof haymaker over the wire
    shooter.ws.send(JSON.stringify({ type: 'select_weapon', slot: 'haymaker' }));
    await wait(40);
    shooter.ws.send(JSON.stringify({
      type: 'fire', power: 0.7, angle: 45, facing: 1, weapon: 'haymaker',
    }));
    await wait(80);
    // Should still be turn 0 / not waiting (reject) — grab latest state
    const states = [...shooter.inbox, ...other.inbox].filter((m) => m.type === 'state' || m.type === 'match_start');
    const last = states[states.length - 1] || startA;
    assert(last.waitingShot !== true, 'ws spoof haymaker did not start shot');
    const pShoot = last.players[startA.yourSlot];
    assert(pShoot.haymakerMeter === 0, 'ws meter still 0');

    // Happy path: select 1 and fire
    shooter.ws.send(JSON.stringify({ type: 'select_weapon', slot: 1 }));
    await wait(30);
    shooter.ws.send(JSON.stringify({
      type: 'fire', power: 0.6, angle: 48, facing: startA.yourSlot === 0 ? 1 : -1, weapon: 1,
    }));
    let sawWaiting = false;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('ws fire timeout')), 10000);
      const onMsg = (d) => {
        const msg = JSON.parse(d.toString());
        if (msg.type === 'state' && msg.waitingShot) sawWaiting = true;
        if (sawWaiting && msg.type === 'state' && !msg.waitingShot && msg.current !== startA.yourSlot) {
          clearTimeout(t);
          resolve();
        }
        if (msg.type === 'state' && msg.over) {
          clearTimeout(t);
          resolve();
        }
      };
      shooter.ws.on('message', onMsg);
      other.ws.on('message', onMsg);
    });
    assert(sawWaiting, 'ws happy fire');
    console.log('ok ws_wire');
  } finally {
    try { child.kill('SIGKILL'); } catch (_) {}
    await wait(100);
  }
}

async function main() {
  testSharedHelpers();
  testMatchRejects();
  testAmmo2();
  testHaymakerHappyPath();
  testChargeOnHit();
  await testWsWire();
  console.log('ALL weapon-slots tests passed');
}

main().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
