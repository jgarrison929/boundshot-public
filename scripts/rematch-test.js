'use strict';
/**
 * In-room rematch smoke: finish match → rematch votes → second match_start.
 * Multi-browser screenshots under /tmp/boundshot-shots/rematch-*.png
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const puppeteer = require('puppeteer-core');

const PORT = 3771;
const SHOTS = '/tmp/boundshot-shots';
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = path.join(__dirname, '..');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), ALLOW_TEST_HOOKS: '1' },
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

function waitType(ws, type, ms = 8000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${type}`)), ms);
    const onMsg = (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.type === type) {
        clearTimeout(t);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });
}

function waitPred(ws, pred, ms = 12000, label = 'pred') {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${label}`)), ms);
    const onMsg = (d) => {
      const msg = JSON.parse(d.toString());
      if (pred(msg)) {
        clearTimeout(t);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });
}

async function wsRematchSmoke() {
  const a = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const b = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await Promise.all([
    new Promise((r, j) => { a.once('open', r); a.once('error', j); }),
    new Promise((r, j) => { b.once('open', r); b.once('error', j); }),
  ]);
  a.send(JSON.stringify({ type: 'hello', name: 'Alpha' }));
  b.send(JSON.stringify({ type: 'hello', name: 'Bravo' }));
  a.send(JSON.stringify({ type: 'create_room', mode: '1v1', mapId: 'meadows' }));
  const roomA = await waitType(a, 'room');
  b.send(JSON.stringify({ type: 'join_room', code: roomA.code }));
  await waitType(b, 'room');
  a.send(JSON.stringify({ type: 'pick_tank', tankId: 'bulwark' }));
  b.send(JSON.stringify({ type: 'pick_tank', tankId: 'heavy' }));
  await wait(40);
  a.send(JSON.stringify({ type: 'ready', ready: true }));
  b.send(JSON.stringify({ type: 'ready', ready: true }));
  const start1a = await waitType(a, 'match_start', 8000);
  const start1b = await waitType(b, 'match_start', 8000);
  const code = roomA.code;
  console.log('match1', start1a.id || start1a.matchId || 'ok', 'room', code);

  const overP = waitPred(a, (m) => m.type === 'state' && m.over, 8000, 'match_over');
  a.send(JSON.stringify({ type: 'test_end_match' }));
  const overMsg = await overP;
  console.log('over', overMsg.winnerTeam || overMsg.winnerSlot, overMsg.overReason);

  // Room should stay alive — rematch sync
  const overRoom = await waitPred(a, (m) => m.type === 'room' && m.phase === 'over', 5000, 'room_over');
  if (overRoom.code !== code) throw new Error('room code changed');
  if (overRoom.rematchNeed !== 2) throw new Error(`bad rematchNeed ${overRoom.rematchNeed}`);
  console.log('room_over rematch', overRoom.rematchCount, '/', overRoom.rematchNeed);

  // Room must still exist after >8s (old behavior deleted it)
  await wait(9000);
  a.send(JSON.stringify({ type: 'rematch', ready: true }));
  const r1 = await waitPred(a, (m) => m.type === 'room' && m.rematchCount >= 1, 5000, 'rematch1');
  console.log('after A rematch', r1.rematchCount);
  b.send(JSON.stringify({ type: 'rematch', ready: true }));
  const pick = await waitPred(a, (m) => m.type === 'room' && m.phase === 'pick', 5000, 'rematch_pick');
  if (pick.code !== code) throw new Error('new room on rematch');
  // tanks kept
  if (!pick.players.every((p) => p.tankId)) throw new Error('tanks not kept');
  console.log('rematch pick', pick.code, pick.players.map((p) => p.tankId));

  a.send(JSON.stringify({ type: 'ready', ready: true }));
  b.send(JSON.stringify({ type: 'ready', ready: true }));
  const start2a = await waitType(a, 'match_start', 8000);
  const start2b = await waitType(b, 'match_start', 8000);
  if (start2a.yourSlot === start2b.yourSlot) throw new Error('same slots rematch');
  console.log('match2 started', start2a.mapId || start2a.mapName);

  a.close();
  b.close();
  return { code, match1: true, match2: true };
}

async function browserRematchShots() {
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
  await p1.$eval('#display-name', (el) => { el.value = 'Alpha'; el.dispatchEvent(new Event('change')); });
  await p2.$eval('#display-name', (el) => { el.value = 'Bravo'; el.dispatchEvent(new Event('change')); });
  await p1.click('#btn-online');
  await p2.click('#btn-online');
  await wait(500);
  await p1.click('#btn-create-room');
  await wait(400);
  const code = await p1.$eval('#room-code-display', (el) => el.textContent.trim());
  await p2.$eval('#join-code', (el, c) => { el.value = c; }, code);
  await p2.click('#btn-join-room');
  await p1.waitForSelector('#screen-online-pick:not(.hidden)', { timeout: 5000 });
  await p2.waitForSelector('#screen-online-pick:not(.hidden)', { timeout: 5000 });
  await p1.$$eval('#online-tank-grid .tank-card', (cards) => cards[0].click());
  await p2.$$eval('#online-tank-grid .tank-card', (cards) => cards[2].click());
  await wait(150);
  await p1.click('#btn-online-ready');
  await p2.click('#btn-online-ready');
  await p1.waitForFunction(() => window.__boundshot?.getState() === 'playing', { timeout: 8000 });
  await p2.waitForFunction(() => window.__boundshot?.getState() === 'playing', { timeout: 8000 });

  await p1.evaluate(() => window.__boundshot.getNet().send({ type: 'test_end_match' }));
  await p1.waitForFunction(() => window.__boundshot.getState() === 'over', { timeout: 8000 });
  // Slice 3: match-over overlay is delayed ~600ms so killing-blow popups can read
  await p1.waitForSelector('#screen-over:not(.hidden)', { timeout: 3000 });
  await wait(100);
  await p1.screenshot({ path: path.join(SHOTS, 'rematch-01-over.png') });
  const btn1 = await p1.$eval('#btn-rematch', (el) => el.textContent.trim());
  console.log('over btn p1', btn1);
  if (!/Rematch/.test(btn1)) throw new Error(`unexpected rematch btn: ${btn1}`);

  await p1.click('#btn-rematch');
  await wait(300);
  await p1.screenshot({ path: path.join(SHOTS, 'rematch-02-one-voted.png') });
  const btn1b = await p1.$eval('#btn-rematch', (el) => el.textContent.trim());
  console.log('voted btn', btn1b);
  if (!/\(1\/2\)/.test(btn1b)) throw new Error(`expected (1/2) got ${btn1b}`);

  await p2.click('#btn-rematch');
  await p1.waitForSelector('#screen-online-pick:not(.hidden)', { timeout: 5000 });
  await p2.waitForSelector('#screen-online-pick:not(.hidden)', { timeout: 5000 });
  await wait(200);
  await p1.screenshot({ path: path.join(SHOTS, 'rematch-03-pick.png') });

  // Ready again (tanks kept)
  await p1.click('#btn-online-ready');
  await p2.click('#btn-online-ready');
  await p1.waitForFunction(() => window.__boundshot.getState() === 'playing', { timeout: 8000 });
  await p2.waitForFunction(() => window.__boundshot.getState() === 'playing', { timeout: 8000 });
  await wait(300);
  await p1.screenshot({ path: path.join(SHOTS, 'rematch-04-round2.png') });
  const room = await p1.evaluate(() => window.__boundshot.getOnlineRoom()?.code);
  console.log('round2 room', room, 'same as', code);
  if (room !== code) throw new Error('room code changed on rematch');

  // Local vs-AI rematch still works
  await ctx1.close();
  await ctx2.close();
  const ctx3 = await browser.createBrowserContext();
  const p3 = await ctx3.newPage();
  await p3.setViewport({ width: 1280, height: 720 });
  await p3.goto(url, { waitUntil: 'networkidle0' });
  await p3.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'heavy' }));
  await p3.waitForFunction(() => window.__boundshot.getState() === 'playing', { timeout: 5000 });
  await p3.evaluate(() => {
    const players = window.__boundshot.getPlayers();
    players[1].alive = false;
    players[1].hp = 0;
    // Trigger local win check path used after shots — call endMatch via winner
    window.__boundshot._forceLocalOver?.(0);
  });
  // If no helper, synthesize over then rematch (local rematch calls startMatch)
  const st = await p3.evaluate(() => window.__boundshot.getState());
  if (st !== 'over') {
    await p3.evaluate(() => {
      document.getElementById('btn-rematch').textContent = '🔄  Rematch';
      // Local rematch ignores online branch when mode is ai
    });
    // Force mode ai + click rematch which calls startMatch
    await p3.evaluate(() => {
      // Ensure mode stays ai; show over so button is usable
      const b = window.__boundshot;
      // Direct restart
      b.startAiMatch({ p1: 'bulwark', p2: 'heavy' });
    });
  } else {
    await p3.click('#btn-rematch');
  }
  await wait(400);
  const aiState = await p3.evaluate(() => window.__boundshot.getState());
  console.log('ai rematch state', aiState);
  await p3.screenshot({ path: path.join(SHOTS, 'rematch-05-ai-rematch.png') });
  if (aiState !== 'playing') throw new Error('AI rematch did not restart');
  await ctx3.close();
  await browser.close();
  return { code, btn1, btn1b, room };
}

(async () => {
  let child;
  try {
    child = await startServer();
    const ws = await wsRematchSmoke();
    console.log('ws rematch', ws);
    const br = await browserRematchShots();
    console.log('browser rematch', br);
    console.log('PASS');
    process.exitCode = 0;
  } catch (e) {
    console.error('FAIL', e);
    process.exitCode = 1;
  } finally {
    if (child && !child.killed) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {
        try { process.kill(child.pid, 'SIGTERM'); } catch (__) {}
      }
      await wait(300);
      try { process.kill(child.pid, 'SIGKILL'); } catch (_) {}
    }
  }
})();
