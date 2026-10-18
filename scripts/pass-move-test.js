'use strict';
/**
 * Slice 3 — PASS + MOVE budget gauge.
 *
 *   A. Shared constants (PASS_DELAY=200 = DELAY_COST_TIMEOUT)
 *   B. Match.pass rules: out of turn / after fire / charging rejected;
 *      delay +200; timer expiry = PASS with timeout:true
 *   C. WebSocket: pass through lobby; out-of-turn rejected (no delay change)
 *   D. Fuel / MOVE gauge state helpers (Match fuel refill on turn)
 */
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const weapons = require('../shared/weapons');
const { Match } = require('../server/match');

const ROOT = path.join(__dirname, '..');
const PORT = 3798;

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assert failed'); }
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function makeMatch(tanks = ['bulwark', 'heavy']) {
  const events = [];
  const room = {
    code: 'PASS1',
    mode: '1v1',
    mapId: 'meadows',
    players: tanks.map((tankId, i) => ({
      id: `p${i}`,
      name: `P${i}`,
      tankId,
      ready: true,
    })),
  };
  const m = new Match(room, (msg) => { events.push(msg); });
  return { m, events, drain() { const e = events.splice(0); return e; } };
}

function allEvents(broadcastMsgs) {
  return broadcastMsgs.flatMap((msg) => msg.events || []);
}

// ---------------------------------------------------------------- A
function phaseConstants() {
  const { PASS_DELAY, DELAY_COST_TIMEOUT, DELAY_COST_1, ITEM_DELAY } = weapons;
  assert(PASS_DELAY === 200, 'PASS_DELAY 200');
  assert(DELAY_COST_TIMEOUT === PASS_DELAY, 'timeout alias = PASS');
  assert(PASS_DELAY < ITEM_DELAY && ITEM_DELAY < DELAY_COST_1, 'pass < item < shot');
  console.log('ok A constants');
}

// ---------------------------------------------------------------- B
function phaseMatchPass() {
  const { PASS_DELAY } = weapons;

  // Happy path
  {
    const { m, drain } = makeMatch();
    assert(m.current === 0, 'start slot0');
    const before = m.players[0].delay | 0;
    const res = m.pass('p0');
    assert(res.ok === true && !res.timeout, 'pass ok');
    assert(m.players[0].delay === before + PASS_DELAY, `delay +${PASS_DELAY}`);
    assert(m.current === 1, 'advanced after pass');
    const ev = allEvents(drain()).find((e) => e.kind === 'pass');
    assert(ev && ev.slot === 0 && ev.timeout === false, 'pass event');
    console.log('ok B1 pass applies 200');
  }

  // Out of turn
  {
    const { m } = makeMatch();
    assert(m.current === 0);
    const res = m.pass('p1');
    assert(!res.ok && res.reason === 'not_your_turn', 'reject out of turn');
    assert(m.players[0].delay === 0 && m.players[1].delay === 0, 'no delay applied');
    assert(m.current === 0, 'turn unchanged');
    console.log('ok B2 out of turn');
  }

  // After fire (waitingShot)
  {
    const { m } = makeMatch();
    assert(m.fire('p0', 0.4, 45, 1, 1) === true, 'fire');
    assert(m.waitingShot === true, 'waitingShot');
    const delayAfterFire = m.players[0].delay | 0;
    const res = m.pass('p0');
    assert(!res.ok && res.reason === 'after_fire', 'reject after fire');
    assert(m.players[0].delay === delayAfterFire, 'delay unchanged by reject');
    console.log('ok B3 after fire');
  }

  // While charging
  {
    const { m } = makeMatch();
    assert(m.startCharge('p0') === true, 'charge');
    assert(m.charging === true);
    const res = m.pass('p0');
    assert(!res.ok && res.reason === 'charging', 'reject charging');
    assert(m.charging === true, 'still charging');
    assert(m.current === 0, 'turn unchanged');
    console.log('ok B4 charging');
  }

  // Timer expiry = PASS with 200
  {
    const broadcast = [];
    const room = {
      code: 'PASS2', mode: '1v1', mapId: 'meadows',
      players: [
        { id: 'a', name: 'P0', tankId: 'bulwark', ready: true },
        { id: 'b', name: 'P1', tankId: 'heavy', ready: true },
      ],
    };
    const m = new Match(room, (msg) => broadcast.push(msg));
    m.charging = false;
    m.waitingShot = false;
    m.turnTime = 0;
    m.turnAcc = 0;
    m.update(1000);
    assert(m.current === 1, 'timer advances');
    assert(m.players[0].delay === PASS_DELAY, 'timer cost 200');
    const passEv = allEvents(broadcast).find((e) => e.kind === 'pass' && e.timeout);
    assert(passEv && passEv.slot === 0, 'pass timeout event');
    console.log('ok B5 timer = PASS 200');
  }

  // Move then pass allowed
  {
    const { m } = makeMatch();
    const p = m.players[0];
    const fuel0 = p.fuel;
    m.setInput('p0', { move: 1 });
    for (let i = 0; i < 30; i++) m.update(50);
    assert(p.fuel < fuel0, 'drove some fuel');
    const res = m.pass('p0');
    assert(res.ok, 'pass after move');
    assert(m.players[0].delay === PASS_DELAY, 'pass delay after move');
    console.log('ok B6 move then pass');
  }

  // Fuel gauge state: refill on next turn
  {
    const { m } = makeMatch();
    const p0 = m.players[0];
    const maxF = p0.maxFuel;
    p0.fuel = Math.max(1, Math.floor(maxF * 0.3));
    m.pass('p0'); // → slot 1
    m.pass('p1'); // → slot 0 beginTurn refills
    assert(m.current === 0, 'back to 0');
    assert(m.players[0].fuel === maxF, 'fuel refilled at next turn');
    console.log('ok B7 fuel refill');
  }
}

// ---------------------------------------------------------------- C
function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), RAILWAY_GIT_COMMIT_SHA: 'passmove1234567' },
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

function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const inbox = [];
    ws.on('message', (d) => { try { inbox.push(JSON.parse(d.toString())); } catch (_) {} });
    ws.once('open', () => { ws.send(JSON.stringify({ type: 'hello', name })); resolve({ ws, inbox, name }); });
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

const hasEvent = (kind, pred = () => true) => (m) =>
  m.type === 'state' && (m.events || []).some((e) => e.kind === kind && pred(e));

async function phaseWire() {
  const a = await connect('PassA');
  const b = await connect('PassB');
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
    const sb = await waitFor(b, (m) => m.type === 'match_start', 8000, 'start');
    const actor = sa.current === sa.yourSlot ? a : b;
    const other = actor === a ? b : a;
    const actorSlot = sa.current;

    // Out-of-turn pass rejected: no pass event, delays stay 0
    other.ws.send(JSON.stringify({ type: 'pass' }));
    await wait(400);
    const sneaky = other.inbox.filter((m) => m.type === 'state' && (m.events || []).some((e) => e.kind === 'pass'));
    assert(sneaky.length === 0, 'WS out-of-turn pass produces no pass event');
    const snap = other.inbox.filter((m) => m.type === 'state').pop() || sa;
    assert((snap.players || sa.players).every((p) => (p.delay | 0) === 0), 'delays still 0 after reject');

    // Legal pass
    actor.ws.send(JSON.stringify({ type: 'pass' }));
    const st = await waitFor(actor, hasEvent('pass', (e) => e.slot === actorSlot && !e.timeout), 4000, 'pass ok');
    assert(st.players[actorSlot].delay === weapons.PASS_DELAY, `wire pass delay ${st.players[actorSlot].delay}`);
    assert(st.current !== actorSlot, 'turn advanced over WS');
    console.log('ok C wire pass (server-authoritative)');
  } finally {
    a.ws.close();
    b.ws.close();
  }
}

async function main() {
  phaseConstants();
  phaseMatchPass();
  let child;
  try {
    child = await startServer();
    await phaseWire();
  } finally {
    if (child) child.kill('SIGTERM');
  }
  console.log('ALL pass-move tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
