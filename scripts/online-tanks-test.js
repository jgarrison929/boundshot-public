'use strict';
/**
 * v1.12.1 hotfix: online rooms must accept EVERY tank in shared/tanks.js.
 * (v1.12.0 lobby._pickTank hardcoded the original four → walker/hover got
 * "Unknown tank." and Ready never started a match.)
 *
 *   A. For each id in TANK_IDS: 1v1 room, both pilots pick it, no error, room
 *      echoes the pick, Ready → match_start with that tankId.
 *   B. 2v2 with Strider (walker) + Wisp (hover) on both teams: match starts;
 *      a Strider shell raises a mound that every client sees in the synced
 *      terrain (identical on all 4); a Wisp Fan Shot shows 3 'spread' pellets
 *      in flight on every client.
 *
 *   node scripts/online-tanks-test.js   (ROOT=<repo> to test another checkout)
 */
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = process.env.ROOT || path.join(__dirname, '..');
const TANK_IDS = require(path.join(ROOT, 'shared/tanks')).TANKS.map((t) => t.id);
const PORT = Number(process.env.PORT_OVERRIDE || 3812);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function assert(c, m) { if (!c) throw new Error(`FAIL: ${m}`); passed++; }

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let ready = false;
    const on = (b) => { if (!ready && b.toString().includes('listening')) { ready = true; resolve(child); } };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.on('exit', (code) => { if (!ready) reject(new Error(`server exited ${code}`)); });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}
function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const c = { ws, inbox: [], all: [], name };
    ws.on('message', (d) => { try { const m = JSON.parse(d.toString()); c.inbox.push(m); c.all.push(m); } catch (_) {} });
    ws.once('open', () => { ws.send(JSON.stringify({ type: 'hello', name })); resolve(c); });
    ws.once('error', reject);
  });
}
function waitMsg(c, type, ms = 6000, pred) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const i = c.inbox.findIndex((m) => m.type === type && (!pred || pred(m)));
      if (i >= 0) return resolve(c.inbox.splice(i, 1)[0]);
      if (Date.now() - t0 > ms) {
        const errs = c.all.filter((m) => m.type === 'error').map((m) => m.message);
        return reject(new Error(`timeout ${type} (${c.name}) errors=${JSON.stringify(errs)}`));
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}
const send = (c, m) => c.ws.send(JSON.stringify(m));

async function room(mode, tanks, mapId = 'flatlands') {
  const cs = [];
  for (let i = 0; i < tanks.length; i++) cs.push(await connect(`P${i}-${tanks[i]}`));
  send(cs[0], { type: 'create_room', mode, mapId });
  const r = await waitMsg(cs[0], 'room');
  for (let i = 1; i < cs.length; i++) { send(cs[i], { type: 'join_room', code: r.code }); await waitMsg(cs[i], 'room'); }
  await waitMsg(cs[0], 'room', 5000, (m) => m.phase === 'pick' && m.players.length === tanks.length);
  tanks.forEach((t, i) => send(cs[i], { type: 'pick_tank', tankId: t }));
  const echoed = await waitMsg(cs[0], 'room', 5000, (m) => tanks.every((t, i) => m.players.find((p) => p.name === cs[i].name)?.tankId === t));
  void echoed;
  for (const c of cs) assert(!c.all.some((m) => m.type === 'error'), `${mode} ${tanks}: no pick error for ${c.name} (${JSON.stringify(c.all.filter((m) => m.type === 'error'))})`);
  cs.forEach((c) => send(c, { type: 'ready', ready: true }));
  const starts = await Promise.all(cs.map((c) => waitMsg(c, 'match_start', 10000)));
  return { cs, starts };
}
const close = (cs) => cs.forEach((c) => { try { c.ws.close(); } catch (_) {} });

async function phaseEveryTank() {
  for (const id of TANK_IDS) {
    const { cs, starts } = await room('1v1', [id, id]);
    assert(starts.every((s) => s.players.every((p) => p.tankId === id)), `1v1 ${id}: match_start carries tankId on every client`);
    console.log(`ok A ${id}: pick + ready → match_start`);
    close(cs);
  }
}

async function phase2v2() {
  const tanks = ['walker', 'hover', 'walker', 'hover'];
  const { cs, starts } = await room('2v2', tanks);
  const bySlot = {};
  starts.forEach((s, i) => { bySlot[s.yourSlot] = cs[i]; });
  const s0 = starts[0];
  assert(s0.players.length === 4 && tanks.every((t) => s0.players.some((p) => p.tankId === t)), '2v2 walker+hover started');
  const stride = s0.terrainStride || 2;
  let sawMound = false; let sawFan = false;
  for (let turn = 0; turn < 12 && !(sawMound && sawFan); turn++) {
    // latest state from client 0
    await wait(150);
    const st = [...cs[0].all].reverse().find((m) => (m.type === 'state' || m.type === 'match_start') && !m.waitingShot && m.current != null);
    if (!st || st.over) break;
    const cur = st.players[st.current];
    const shooter = bySlot[st.current];
    const foe = st.players.find((p) => p.team !== cur.team && p.alive);
    const facing = foe.x > cur.x ? 1 : -1;
    const before = cs.map((c) => [...c.all].reverse().find((m) => m.terrainSample).terrainSample.slice());
    cs.forEach((c) => { c.inbox.length = 0; });
    send(shooter, { type: 'select_weapon', slot: 1 });
    await wait(40);
    send(shooter, { type: 'fire', power: 0.55, angle: 55, facing, weapon: 1 });
    // follow the volley on every client until the turn moves on
    const fan = cs.map(() => 0);
    let explodeX = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 12000) {
      cs.forEach((c, i) => {
        for (const m of c.inbox) {
          if (m.type !== 'state') continue;
          const n = (m.projectiles || []).filter((p) => p.owner === st.current && p.weapon === 'spread').length;
          if (n > fan[i]) fan[i] = n;
          for (const e of (m.events || [])) if (e.kind === 'explode' && e.ownerSlot === st.current && explodeX == null) explodeX = e.x;
        }
      });
      const done = cs[0].inbox.some((m) => m.type === 'state' && (m.over || (!m.waitingShot && m.current !== st.current)));
      if (done) break;
      await wait(30);
    }
    await wait(200);
    const after = cs.map((c) => [...c.all].reverse().find((m) => m.terrainSample).terrainSample);
    if (cur.tankId === 'hover') {
      assert(fan.every((n) => n === 3), `Wisp Fan Shot: every client saw 3 spread pellets (${fan})`);
      sawFan = true;
      console.log('ok B Wisp fan synced: 3 pellets on all 4 clients');
    } else if (cur.tankId === 'walker' && explodeX != null && explodeX > 0 && explodeX < s0.worldW) {
      const i = Math.round(explodeX / stride);
      const rise = before[0][i] - after[0][i];
      assert(rise > 8, `Strider mound raised terrain at x=${Math.round(explodeX)} by ${rise.toFixed(1)}px`);
      assert(after.every((a) => JSON.stringify(a) === JSON.stringify(after[0])), 'mound terrain identical on all 4 clients');
      assert(before[0].every((h, k) => after[0][k] <= h + 1e-6), 'Strider dug no crater');
      sawMound = true;
      console.log(`ok B Strider mound synced: +${rise.toFixed(1)}px at x=${Math.round(explodeX)} on all 4 clients`);
    }
  }
  assert(sawMound && sawFan, `2v2 covered both tanks (mound ${sawMound}, fan ${sawFan})`);
  close(cs);
}

(async () => {
  const server = await startServer();
  try {
    await phaseEveryTank();
    await phase2v2();
  } finally { server.kill(); }
  console.log(`online-tanks-test: PASS (${passed} assertions, tanks ${TANK_IDS.join(',')})`);
  process.exit(0);
})().catch((e) => { console.error(e.message || e); console.error(`online-tanks-test: FAIL after ${passed} assertions`); process.exit(1); });
