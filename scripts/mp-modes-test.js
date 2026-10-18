'use strict';
/**
 * Modes + maps smoke: WS 1v1 / 2v2 / 3v3, map terrain variance, optional browser shots.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = 3766;
const SHOTS = '/tmp/boundshot-shots';
const ROOT = path.join(__dirname, '..');
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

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

async function fillRoom(mode, mapId, count) {
  const clients = [];
  for (let i = 0; i < count; i++) {
    clients.push(await connect(`${mode[0]}${i}`));
  }
  const host = clients[0];
  host.ws.send(JSON.stringify({ type: 'create_room', mode, mapId }));
  const room0 = await waitMsg(host, 'room');
  for (let i = 1; i < count; i++) {
    clients[i].ws.send(JSON.stringify({ type: 'join_room', code: room0.code }));
    await waitMsg(clients[i], 'room');
  }
  // wait until pick phase
  await waitMsg(host, 'room', 5000, (m) => m.phase === 'pick' && m.players.length === count);
  const { TANK_IDS } = require('../shared/tanks');
  const tanks = Array.from({ length: 6 }, (_, i) => TANK_IDS[i % TANK_IDS.length]); // every tank online (v1.12.1)
  for (let i = 0; i < count; i++) {
    clients[i].ws.send(JSON.stringify({ type: 'pick_tank', tankId: tanks[i] }));
  }
  await wait(80);
  for (let i = 0; i < count; i++) {
    clients[i].ws.send(JSON.stringify({ type: 'ready', ready: true }));
  }
  const starts = await Promise.all(clients.map((c) => waitMsg(c, 'match_start', 10000)));
  const slots = starts.map((s) => s.yourSlot).sort((a, b) => a - b);
  if (slots.join(',') !== [...Array(count).keys()].join(',')) {
    throw new Error(`bad slots ${slots}`);
  }
  return { clients, starts, code: room0.code };
}

async function playTurns(clients, starts, turnsWanted) {
  // Play turnsWanted shots cycling through who is current
  let fired = 0;
  const bySlot = {};
  starts.forEach((s, i) => { bySlot[s.yourSlot] = clients[i]; });

  while (fired < turnsWanted) {
    // find latest state on any client
    let state = null;
    for (const c of clients) {
      for (let i = c.inbox.length - 1; i >= 0; i--) {
        if (c.inbox[i].type === 'state' || c.inbox[i].type === 'match_start') {
          state = c.inbox[i];
          break;
        }
      }
      if (state) break;
    }
    if (!state) {
      // wait for state
      state = await waitMsg(clients[0], 'state', 5000);
    }
    if (state.over) break;
    if (state.waitingShot) {
      await wait(100);
      continue;
    }
    const shooter = bySlot[state.current];
    if (!shooter) throw new Error('no shooter for ' + state.current);
    const p = state.players[state.current];
    shooter.ws.send(JSON.stringify({
      type: 'fire',
      power: 0.55 + (fired % 3) * 0.1,
      angle: 48 + (fired % 5) * 2,
      facing: p.facing,
    }));
    // wait until current advances or over
    const prev = state.current;
    await new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = () => {
        for (const c of clients) {
          for (let i = c.inbox.length - 1; i >= 0; i--) {
            const m = c.inbox[i];
            if (m.type !== 'state') continue;
            if (m.over || (m.current !== prev && !m.waitingShot)) {
              return resolve(m);
            }
          }
        }
        if (Date.now() - t0 > 15000) return reject(new Error('turn advance timeout'));
        setTimeout(tick, 40);
      };
      tick();
    });
    fired++;
  }
  return fired;
}

async function testMapsDistinct() {
  const { generateMapTerrain, MAPS } = require('../shared/maps');
  const hashes = {};
  for (const m of MAPS) {
    const { terrain } = generateMapTerrain(m.id, 999);
    let h = 0;
    for (let i = 0; i < terrain.length; i += 7) h = (h * 31 + Math.round(terrain[i])) | 0;
    hashes[m.id] = h;
  }
  const vals = Object.values(hashes);
  if (new Set(vals).size !== vals.length) throw new Error('maps not distinct: ' + JSON.stringify(hashes));
  return hashes;
}

async function browserShots() {
  let puppeteer;
  try {
    puppeteer = require('puppeteer-core');
  } catch {
    console.log('puppeteer-core missing — skip browser shots');
    return null;
  }
  if (!fs.existsSync(CHROME)) {
    console.log('chrome missing — skip browser shots');
    return null;
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720 });
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0' });
    await page.click('#btn-online');
    await page.waitForSelector('#map-thumbs .map-thumb', { timeout: 5000 });
    await wait(300);
    await page.screenshot({ path: path.join(SHOTS, 'modes-01-lobby.png') });

    await page.evaluate(() => {
      document.querySelector('.mode-btn[data-mode="2v2"]')?.click();
    });
    await wait(200);
    await page.screenshot({ path: path.join(SHOTS, 'modes-02-2v2.png') });

    const nMaps = await page.$$eval('#map-thumbs .map-thumb', (els) => els.length);
    for (let i = 0; i < Math.min(4, nMaps); i++) {
      await page.evaluate((idx) => {
        document.querySelectorAll('#map-thumbs .map-thumb')[idx]?.click();
      }, i);
      await wait(180);
      await page.screenshot({ path: path.join(SHOTS, `maps-0${i + 1}.png`) });
    }

    await page.evaluate(() => document.querySelector('#btn-lobby-back')?.click());
    await wait(300);
    await page.click('#btn-vs-ai');
    await wait(200);
    await page.$$eval('#tank-grid .tank-card', (cards) => cards[0].click());
    await page.waitForFunction(() => window.__boundshot?.getState() === 'playing', { timeout: 5000 });
    await page.screenshot({ path: path.join(SHOTS, 'modes-03-vs-ai.png') });
    await page.evaluate(() => window.__boundshot.smartFire());
    await wait(600);
    await page.screenshot({ path: path.join(SHOTS, 'modes-04-vs-ai-shot.png') });
    return true;
  } finally {
    await browser.close();
  }
}

(async () => {
  let child;
  const results = {};
  try {
    child = await startServer();
    const health = await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.json());
    console.log('health', health);
    results.health = health.ok;

    results.maps = await testMapsDistinct();
    console.log('maps distinct', results.maps);

    // 1v1 regression
    {
      const { clients, starts } = await fillRoom('1v1', 'meadows', 2);
      const fired = await playTurns(clients, starts, 2);
      console.log('1v1 turns', fired, 'map', starts[0].mapName);
      results['1v1'] = { fired, map: starts[0].mapName, mode: starts[0].mode };
      clients.forEach((c) => c.ws.close());
      await wait(200);
    }

    // 2v2
    {
      const { clients, starts } = await fillRoom('2v2', 'spires', 4);
      if (starts[0].players.length !== 4) throw new Error('2v2 player count');
      const teams = starts[0].players.map((p) => p.team);
      if (teams.filter((t) => t === 'A').length !== 2) throw new Error('2v2 teams ' + teams);
      const fired = await playTurns(clients, starts, 4);
      console.log('2v2 turns', fired, 'map', starts[0].mapName, 'teams', teams);
      results['2v2'] = { fired, map: starts[0].mapName, teams };
      clients.forEach((c) => c.ws.close());
      await wait(200);
    }

    // 3v3
    {
      const { clients, starts } = await fillRoom('3v3', 'canyon', 6);
      if (starts[0].players.length !== 6) throw new Error('3v3 player count');
      const fired = await playTurns(clients, starts, 6);
      console.log('3v3 turns', fired, 'map', starts[0].mapName, 'worldW', starts[0].worldW);
      results['3v3'] = { fired, map: starts[0].mapName, worldW: starts[0].worldW };
      clients.forEach((c) => c.ws.close());
      await wait(200);
    }

    results.browser = await browserShots();
    console.log('RESULTS', JSON.stringify(results, null, 2));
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
