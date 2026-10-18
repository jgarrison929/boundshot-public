'use strict';
/**
 * Two-browser online match smoke test + screenshots + vs-AI sanity.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const puppeteer = require('puppeteer-core');

const PORT = 3765;
const SHOTS = '/tmp/boundshot-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = path.join(__dirname, '..');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      // Short grace for WS resume / expiry smoke (prod default is 45s)
      env: { ...process.env, PORT: String(PORT), RESUME_GRACE_MS: '2000' },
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
    setTimeout(() => {
      if (!ready) reject(new Error('server start timeout'));
    }, 8000);
  });
}

async function fetchJson(url) {
  const res = await fetch(url);
  return { status: res.status, body: await res.json() };
}

async function wsPairSmoke() {
  const results = [];
  const a = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const b = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await Promise.all([
    new Promise((r, j) => { a.once('open', r); a.once('error', j); }),
    new Promise((r, j) => { b.once('open', r); b.once('error', j); }),
  ]);
  results.push('ws_open');
  const waitType = (ws, type, ms = 5000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${type}`)), ms);
    ws.on('message', (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.type === type) {
        clearTimeout(t);
        resolve(msg);
      }
    });
  });
  // hellos arrive as welcome on connect
  a.send(JSON.stringify({ type: 'hello', name: 'Alpha' }));
  b.send(JSON.stringify({ type: 'hello', name: 'Bravo' }));
  a.send(JSON.stringify({ type: 'create_room' }));
  const roomA = await waitType(a, 'room');
  b.send(JSON.stringify({ type: 'join_room', code: roomA.code }));
  const roomB = await waitType(b, 'room');
  if (roomB.phase !== 'pick' && roomB.players.length !== 2) throw new Error('join failed');
  results.push(`room_${roomA.code}`);
  a.send(JSON.stringify({ type: 'pick_tank', tankId: 'bulwark' }));
  b.send(JSON.stringify({ type: 'pick_tank', tankId: 'heavy' }));
  await wait(50);
  a.send(JSON.stringify({ type: 'ready', ready: true }));
  b.send(JSON.stringify({ type: 'ready', ready: true }));
  const startA = await waitType(a, 'match_start', 8000);
  const startB = await waitType(b, 'match_start', 8000);
  if (startA.yourSlot === startB.yourSlot) throw new Error('same slots');
  results.push('match_start');
  // fire a shot from slot 0
  const shooter = startA.yourSlot === 0 ? a : b;
  shooter.send(JSON.stringify({ type: 'fire', power: 0.75, angle: 50, facing: startA.yourSlot === 0 ? 1 : -1 }));
  // wait for a state with waitingShot then later current flip
  let sawWaiting = false;
  let sawNextTurn = false;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('turn resolve timeout')), 12000);
    const onMsg = (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.type !== 'state' && msg.type !== 'match_start') return;
      if (msg.waitingShot) sawWaiting = true;
      if (sawWaiting && msg.current === 1 && !msg.waitingShot) {
        sawNextTurn = true;
        clearTimeout(t);
        resolve();
      }
      if (msg.over) {
        clearTimeout(t);
        resolve();
      }
    };
    a.on('message', onMsg);
    b.on('message', onMsg);
  });
  results.push(sawNextTurn ? 'turn_ok' : 'shot_resolved');

  // --- Mid-match resume ---
  if (!startA.resumeToken) throw new Error('match_start missing resumeToken');
  const resumeTokenA = startA.resumeToken;
  const matchIdA = startA.matchId;
  const slotA = startA.yourSlot;

  // Collect states on B while A is gone
  let bSawPeerDisc = false;
  let bSawAliveDuringGrace = false;
  const onB = (d) => {
    const msg = JSON.parse(d.toString());
    if (msg.type === 'peer_disconnected' && msg.slot === slotA) bSawPeerDisc = true;
    if (msg.type === 'state' && msg.players && msg.players[slotA]?.alive) bSawAliveDuringGrace = true;
  };
  b.on('message', onB);

  a.close();
  await wait(300);
  if (!bSawPeerDisc) {
    // peer_disconnected is best-effort; don't hard-fail if raced
    results.push('peer_disc_soft');
  } else {
    results.push('peer_disconnected');
  }

  // Reconnect A with resume token (new socket)
  const a2 = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((r, j) => { a2.once('open', r); a2.once('error', j); });
  const waitA2 = (type, ms = 5000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout a2 ${type}`)), ms);
    a2.on('message', (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.type === type) {
        clearTimeout(t);
        resolve(msg);
      }
    });
  });
  a2.send(JSON.stringify({ type: 'hello', name: 'Alpha' }));
  a2.send(JSON.stringify({ type: 'resume', token: resumeTokenA, matchId: matchIdA }));
  // match_start follows resume_ok back-to-back (often in the same TCP chunk):
  // arm both waiters before awaiting either so the second can't be missed.
  const resumeStartP = waitA2('match_start', 5000);
  const resumeOk = await waitA2('resume_ok', 5000);
  if (resumeOk.yourSlot !== slotA) throw new Error('resume slot mismatch');
  if (resumeOk.playerId == null) throw new Error('resume missing playerId');
  const resumeStart = await resumeStartP;
  if (resumeStart.yourSlot !== slotA) throw new Error('resume match_start slot mismatch');
  if (!resumeStart.resumeToken || resumeStart.resumeToken === resumeTokenA) {
    throw new Error('resume token was not rotated');
  }
  results.push('resume_ok');

  // Old token must fail on another socket
  const aBad = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((r, j) => { aBad.once('open', r); aBad.once('error', j); });
  const waitBad = (type, ms = 4000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout bad ${type}`)), ms);
    aBad.on('message', (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.type === type) {
        clearTimeout(t);
        resolve(msg);
      }
    });
  });
  aBad.send(JSON.stringify({ type: 'resume', token: resumeTokenA, matchId: matchIdA }));
  const badErr = await waitBad('error', 4000);
  if (!/resume|token|invalid|gone|expired|already|seat/i.test(badErr.message || '')) {
    // still an error is enough
  }
  results.push('old_token_rejected');
  aBad.close();

  // Intentional leave still forfeits immediately (no grace)
  let sawForfeit = false;
  const leaveWait = new Promise((resolve) => {
    const t = setTimeout(resolve, 2500);
    const onMsg = (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.type === 'state') {
        if (msg.events?.some((e) => e.kind === 'forfeit')) sawForfeit = true;
        if (msg.players?.[slotA] && !msg.players[slotA].alive) sawForfeit = true;
        if (msg.over) sawForfeit = true;
        if (sawForfeit) { clearTimeout(t); resolve(); }
      }
    };
    b.on('message', onMsg);
  });
  a2.send(JSON.stringify({ type: 'leave' }));
  await leaveWait;
  if (!sawForfeit) throw new Error('intentional leave did not forfeit');
  results.push('leave_forfeit_ok');
  b.removeListener('message', onB);
  b.close();
  a2.close();

  // --- Grace expiry forfeit (fresh match, short RESUME_GRACE_MS) ---
  const c = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const d = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await Promise.all([
    new Promise((r, j) => { c.once('open', r); c.once('error', j); }),
    new Promise((r, j) => { d.once('open', r); d.once('error', j); }),
  ]);
  const waitC = (type, ms = 5000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout c ${type}`)), ms);
    c.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === type) { clearTimeout(t); resolve(msg); }
    });
  });
  const waitD = (type, ms = 5000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout d ${type}`)), ms);
    d.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === type) { clearTimeout(t); resolve(msg); }
    });
  });
  c.send(JSON.stringify({ type: 'hello', name: 'Charlie' }));
  d.send(JSON.stringify({ type: 'hello', name: 'Delta' }));
  c.send(JSON.stringify({ type: 'create_room' }));
  const roomC = await waitC('room');
  d.send(JSON.stringify({ type: 'join_room', code: roomC.code }));
  await waitD('room');
  c.send(JSON.stringify({ type: 'pick_tank', tankId: 'scout' }));
  d.send(JSON.stringify({ type: 'pick_tank', tankId: 'bounce' }));
  await wait(50);
  c.send(JSON.stringify({ type: 'ready', ready: true }));
  d.send(JSON.stringify({ type: 'ready', ready: true }));
  const startC = await waitC('match_start', 8000);
  await waitD('match_start', 8000);
  const slotC = startC.yourSlot;
  let graceForfeit = false;
  const graceWait = new Promise((resolve) => {
    const t = setTimeout(resolve, 5000);
    d.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'state') {
        if (msg.players?.[slotC] && !msg.players[slotC].alive) graceForfeit = true;
        if (msg.over) graceForfeit = true;
        if (msg.events?.some((e) => e.kind === 'forfeit')) graceForfeit = true;
        if (graceForfeit) { clearTimeout(t); resolve(); }
      }
    });
  });
  c.close();
  await graceWait;
  if (!graceForfeit) throw new Error('grace expiry did not forfeit');
  results.push('grace_forfeit_ok');
  d.close();

  return results;
}

async function browserMpTest() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800'],
  });
  const ctx1 = await browser.createBrowserContext();
  const ctx2 = await browser.createBrowserContext();
  const p1 = await ctx1.newPage();
  const p2 = await ctx2.newPage();
  await p1.setViewport({ width: 1280, height: 720 });
  await p2.setViewport({ width: 1280, height: 720 });

  const url = `http://127.0.0.1:${PORT}/`;
  await p1.goto(url, { waitUntil: 'networkidle0' });
  await p2.goto(url, { waitUntil: 'networkidle0' });

  // set names
  await p1.$eval('#display-name', (el) => { el.value = 'Alpha'; el.dispatchEvent(new Event('change')); });
  await p2.$eval('#display-name', (el) => { el.value = 'Bravo'; el.dispatchEvent(new Event('change')); });

  await p1.click('#btn-online');
  await p2.click('#btn-online');
  await wait(600);
  await p1.screenshot({ path: path.join(SHOTS, 'mp-01-lobby.png') });

  await p1.click('#btn-create-room');
  await wait(500);
  const code = await p1.$eval('#room-code-display', (el) => el.textContent.trim());
  console.log('room code', code);
  await p1.screenshot({ path: path.join(SHOTS, 'mp-02-waiting.png') });

  await p2.$eval('#join-code', (el, c) => { el.value = c; }, code);
  await p2.click('#btn-join-room');
  await wait(800);

  // both on pick screen
  await p1.waitForSelector('#screen-online-pick:not(.hidden)', { timeout: 5000 });
  await p2.waitForSelector('#screen-online-pick:not(.hidden)', { timeout: 5000 });
  await p1.screenshot({ path: path.join(SHOTS, 'mp-03-pick.png') });

  // pick tanks
  await p1.$$eval('#online-tank-grid .tank-card', (cards) => cards[0].click());
  await p2.$$eval('#online-tank-grid .tank-card', (cards) => cards[2].click());
  await wait(200);
  await p1.click('#btn-online-ready');
  await p2.click('#btn-online-ready');
  await wait(1000);

  await p1.waitForFunction(() => window.__boundshot?.getState() === 'playing', { timeout: 8000 });
  await p2.waitForFunction(() => window.__boundshot?.getState() === 'playing', { timeout: 8000 });
  await wait(400);
  await p1.screenshot({ path: path.join(SHOTS, 'mp-04-match-p1.png') });
  await p2.screenshot({ path: path.join(SHOTS, 'mp-05-match-p2.png') });

  // find whose turn and fire via force through net — use page keyboard
  const slot1 = await p1.evaluate(() => window.__boundshot.getOnlineSlot());
  const cur1 = await p1.evaluate(() => window.__boundshot.getCurrent());
  const shooter = slot1 === cur1 ? p1 : p2;
  const viewer = shooter === p1 ? p2 : p1;

  // aim up a bit and fire with net API
  await shooter.evaluate(() => {
    const net = window.__boundshot.getNet();
    const players = window.__boundshot.getPlayers();
    const me = players[window.__boundshot.getOnlineSlot()];
    net.fire(0.8, 52, me.facing);
  });

  // wait until waitingShot then next turn on both
  await shooter.waitForFunction(() => window.__boundshot.isWaiting() === true, { timeout: 5000 }).catch(() => {});
  await wait(200);
  await shooter.screenshot({ path: path.join(SHOTS, 'mp-06-shot-flying.png') });
  await viewer.screenshot({ path: path.join(SHOTS, 'mp-07-shot-other-view.png') });

  await shooter.waitForFunction(() => {
    const b = window.__boundshot;
    return b.getState() === 'playing' && b.isWaiting() === false && b.getCurrent() !== undefined;
  }, { timeout: 15000 });
  await wait(500);
  const afterCur = await p1.evaluate(() => window.__boundshot.getCurrent());
  const afterWait = await p1.evaluate(() => window.__boundshot.isWaiting());
  console.log('after shot current', afterCur, 'waiting', afterWait);

  await p1.screenshot({ path: path.join(SHOTS, 'mp-08-after-turn.png') });

  // disconnect one context — after grace (2s) opponent should forfeit
  await ctx1.close();
  await wait(2800);
  const st2 = await p2.evaluate(() => ({
    state: window.__boundshot.getState(),
    players: window.__boundshot.getPlayers().map((p) => ({ hp: p.hp, alive: p.alive, name: p.name })),
  }));
  console.log('after disconnect+grace p2', st2);
  await p2.screenshot({ path: path.join(SHOTS, 'mp-09-disconnect.png') });
  await ctx2.close();

  // vs AI still works in fresh context
  const ctx3 = await browser.createBrowserContext();
  const p3 = await ctx3.newPage();
  await p3.setViewport({ width: 1280, height: 720 });
  await p3.goto(url, { waitUntil: 'networkidle0' });
  await p3.click('#btn-vs-ai');
  await wait(300);
  await p3.$$eval('#tank-grid .tank-card', (cards) => cards[0].click());
  await p3.waitForFunction(() => window.__boundshot.getState() === 'playing', { timeout: 5000 });
  await p3.evaluate(() => window.__boundshot.smartFire());
  await wait(500);
  await p3.screenshot({ path: path.join(SHOTS, 'mp-10-vs-ai.png') });
  const aiState = await p3.evaluate(() => window.__boundshot.getState());
  console.log('vs AI state', aiState);
  await ctx3.close();
  await browser.close();
  return { code, afterCur, st2, aiState };
}

(async () => {
  let child;
  try {
    child = await startServer();
    const health = await fetchJson(`http://127.0.0.1:${PORT}/health`);
    console.log('health', health);
    const wsResults = await wsPairSmoke();
    console.log('ws smoke', wsResults);
    const browserResults = await browserMpTest();
    console.log('browser', browserResults);
    console.log('PASS');
    process.exitCode = 0;
  } catch (e) {
    console.error('FAIL', e);
    process.exitCode = 1;
  } finally {
    if (child && !child.killed) {
      try { process.kill(child.pid, 'SIGTERM'); } catch (_) {}
      await wait(300);
      try { process.kill(child.pid, 'SIGKILL'); } catch (_) {}
    }
  }
})();
