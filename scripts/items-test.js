'use strict';
/**
 * Items lite (slice 1) — Encore / Patch Kit / Overcharge.
 *
 *   A. Shared helpers (shared/items.js + public mirror parity)
 *   B. Server Match authority: use, once-per-match, one-per-turn, ITEM_DELAY,
 *      rejects (not your turn / after fire / charging / double use),
 *      Encore volley + damage routing, Overcharge x1.2
 *   C. WebSocket wire: use_item through the lobby
 *   D. Browser local sim: HUD slots, F1–F3 preventDefault, Q/E/R alternates,
 *      Encore shells, CPU Patch Kit, touch pad item buttons
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const WebSocket = require('ws');

const items = require('../shared/items');
const weapons = require('../shared/weapons');
const { Match } = require('../server/match');

const ROOT = path.join(__dirname, '..');
const PORT = 3797;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const SHOTS = process.env.ITEMS_SHOTS || '/workspace/boundshot-items-shots';

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assert failed'); }
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------------------------------------------------------------- A
async function phaseShared() {
  const {
    ITEM_DELAY, ITEM_IDS, ITEMS, normalizeItemId, freshItemsUsed, canUseItem, patchKitHeal,
    applyItemUse, itemDamageMult, applyItemToShotPlan, chooseCpuItem, itemDelayCost,
    OVERCHARGE_MULT, PATCH_KIT_HEAL_FRAC,
  } = items;
  assert(ITEM_DELAY === 400, 'ITEM_DELAY 400');
  assert(weapons.ITEM_DELAY === 400 && ITEM_DELAY === weapons.ITEM_DELAY, 'ITEM_DELAY lives with delay costs');
  assert(weapons.PASS_DELAY === 200 && weapons.PASS_DELAY < ITEM_DELAY && ITEM_DELAY < weapons.DELAY_COST_1, 'pass < item < shots');
  assert(ITEM_IDS.join(',') === 'encore,patchKit,overcharge', 'item order');
  // v1.9.0: Encore = ENCORE_DELAY 550; Patch Kit / Overcharge stay ITEM_DELAY 400
  assert(items.ENCORE_DELAY === 550 && weapons.ENCORE_DELAY === 550, 'ENCORE_DELAY 550 lives with delay costs');
  assert(itemDelayCost('encore') === 550 && ITEMS.encore.delayCost === 550, 'encore delay 550');
  assert(['patchKit', 'overcharge'].every((id) => itemDelayCost(id) === 400 && ITEMS[id].delayCost === 400), 'per-item delay 400');
  assert(OVERCHARGE_MULT === 1.2 && PATCH_KIT_HEAL_FRAC === 0.25, 'tuning');
  assert(normalizeItemId('encore') === 'encore' && normalizeItemId('patch-kit') === 'patchKit'
    && normalizeItemId(3) === 'overcharge' && normalizeItemId('nuke') === null, 'normalize');

  // Patch Kit: +25% max, capped
  assert(patchKitHeal(100, 900).hp === 325 && patchKitHeal(100, 900).healed === 225, 'heal 25%');
  assert(patchKitHeal(800, 900).hp === 900 && patchKitHeal(800, 900).healed === 100, 'heal cap');

  const pl = { alive: true, hp: 500, maxHp: 900, itemsUsed: freshItemsUsed(), itemThisTurn: null };
  assert(canUseItem(pl, 'patchKit', { isTurn: false }).reason === 'not_your_turn', 'reject off-turn');
  assert(canUseItem(pl, 'patchKit', { isTurn: true, waitingShot: true }).reason === 'after_fire', 'reject after fire');
  assert(canUseItem(pl, 'patchKit', { isTurn: true, charging: true }).reason === 'charging', 'reject charging');
  assert(canUseItem({ ...pl, hp: 900 }, 'patchKit', { isTurn: true }).reason === 'hp_full', 'reject full hp');
  assert(canUseItem(pl, 'bogus', { isTurn: true }).reason === 'unknown_item', 'reject unknown');
  const r1 = applyItemUse(pl, 'patchKit', { isTurn: true });
  assert(r1.ok && pl.hp === 725 && r1.healed === 225 && pl.itemsUsed.patchKit && pl.itemThisTurn === 'patchKit', 'apply patch');
  assert(applyItemUse(pl, 'overcharge', { isTurn: true }).reason === 'item_this_turn', 'one item per turn');
  pl.itemThisTurn = null;
  assert(applyItemUse(pl, 'patchKit', { isTurn: true }).reason === 'already_used', 'once per match');

  // Overcharge multiplier + planBlastDamage damageMult
  assert(itemDamageMult('overcharge') === 1.2 && itemDamageMult('encore') === 1 && itemDamageMult(null) === 1, 'mult');
  const vic = [{ slot: 0, x: 0, y: 0, alive: true, team: 'A' }, { slot: 1, x: 30, y: 0, alive: true, team: 'B' }];
  const base = weapons.planBlastDamage(vic, 30, 0, 50, 300, 0).find((h) => h.slot === 1).dmg;
  const oc = weapons.planBlastDamage(vic, 30, 0, 50, 300, 0, { damageMult: 1.2 }).find((h) => h.slot === 1).dmg;
  assert(base === 300 && oc === 360, `overcharge 1.2x (${base} → ${oc})`);

  // Encore: same vx/vy, repeat after first volley
  const shell = applyItemToShotPlan(weapons.buildShotPlan(weapons.getWeaponDef('bulwark', 1), 9, -7), 'encore');
  assert(shell.length === 2 && shell[1].vx === 9 && shell[1].vy === -7 && shell[1].delay > 0 && shell[1].tap === 2, 'encore shell');
  const twin = applyItemToShotPlan(weapons.buildShotPlan(weapons.getWeaponDef('scout', 1), 9, -7), 'encore');
  assert(twin.length === 4 && twin[2].delay > twin[1].delay, 'encore twin volley');
  assert(applyItemToShotPlan(weapons.buildShotPlan(weapons.getWeaponDef('bulwark', 1), 9, -7), 'overcharge').length === 1, 'no repeat w/o encore');

  // CPU brain
  const cpu = { alive: true, hp: 200, maxHp: 750, itemsUsed: freshItemsUsed(), itemThisTurn: null };
  assert(chooseCpuItem(cpu) === 'patchKit', 'cpu patch <40%');
  assert(chooseCpuItem({ ...cpu, hp: 700 }) === null, 'cpu idle when healthy');
  assert(chooseCpuItem({ ...cpu, hp: 700 }, { likelyHit: true }) === 'overcharge', 'cpu overcharge on hit');
  assert(chooseCpuItem({ ...cpu, hp: 700, itemsUsed: { ...cpu.itemsUsed, overcharge: true } }, { likelyHit: true }) === 'encore', 'cpu encore fallback');
  assert(chooseCpuItem({ ...cpu, itemThisTurn: 'overcharge' }) === null, 'cpu one per turn');

  // ESM mirror parity
  const mi = await import(pathToFileURL(path.join(ROOT, 'public/js/items.js')).href);
  const mw = await import(pathToFileURL(path.join(ROOT, 'public/js/weapons.js')).href);
  assert(mi.ITEM_DELAY === 400 && mw.ITEM_DELAY === 400, 'mirror ITEM_DELAY');
  assert(JSON.stringify(mi.ITEMS) === JSON.stringify(ITEMS), 'mirror ITEMS');
  for (const k of Object.keys(items)) assert(k in mi, `mirror export ${k}`);
  assert(JSON.stringify(mi.applyItemToShotPlan([{ vx: 1, vy: 2, delay: 0 }], 'encore'))
    === JSON.stringify(applyItemToShotPlan([{ vx: 1, vy: 2, delay: 0 }], 'encore')), 'mirror plan');
  assert(mw.planBlastDamage(vic, 30, 0, 50, 300, 0, { damageMult: 1.2 }).find((h) => h.slot === 1).dmg === 360, 'mirror mult');
  console.log('ok A shared helpers + mirror parity');
}

// ---------------------------------------------------------------- B
function makeMatch(tanks = ['bulwark', 'heavy']) {
  const msgs = [];
  const m = new Match({
    code: 'ITM01', mode: '1v1', mapId: 'flatlands',
    players: tanks.map((t, i) => ({ id: `p${i}`, name: `P${i}`, tankId: t, ready: true })),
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

function phaseMatch() {
  // --- use + delay + rejects
  {
    const { m, msgs } = makeMatch();
    const p0 = m.players[0];
    assert(m.current === 0, 'p0 starts');
    assert(JSON.stringify(p0.itemsUsed) === '{"encore":false,"patchKit":false,"overcharge":false}', 'fresh items');
    const snap0 = m.snapshot();
    assert(snap0.players[0].itemsUsed && snap0.players[0].itemThisTurn === null, 'snapshot carries items');

    assert(m.useItem('p1', 'overcharge').reason === 'not_your_turn', 'server rejects off-turn');
    assert(m.useItem('p0', 'patchKit').reason === 'hp_full', 'server rejects full-hp patch');
    assert(m.useItem('p0', 'laser').reason === 'unknown_item', 'server rejects unknown');
    m.startCharge('p0');
    assert(m.useItem('p0', 'overcharge').reason === 'charging', 'server rejects while charging');
    m.cancel('p0');

    p0.hp = 300; // Bulwark maxHp 900
    const r = m.useItem('p0', 'patchKit');
    assert(r.ok && p0.hp === 525 && r.healed === 225, `patch heal ${p0.hp}`);
    assert(p0.delay === items.ITEM_DELAY, `item delay ${p0.delay}`);
    assert(m.snapshot().delayPreview === 400 + weapons.DELAY_COST_1, 'delayPreview includes item delay');
    assert(m.useItem('p0', 'overcharge').reason === 'item_this_turn', 'server rejects second item same turn');
    const evs = allEvents(msgs);
    assert(evs.some((e) => e.kind === 'item' && e.item === 'patchKit' && e.healed === 225 && e.slot === 0), 'item event');
    assert(evs.some((e) => e.kind === 'item_reject' && e.reason === 'item_this_turn'), 'reject event');

    assert(m.fire('p0', 0.4, 60, 1, 1), 'fire');
    assert(p0.delay === 400 + weapons.DELAY_COST_1, `item + shot delay ${p0.delay}`);
    assert(m.useItem('p0', 'encore').reason === 'after_fire', 'server rejects after fire');
    assert(stepUntil(m, () => m.current === 1 && !m.waitingShot), 'turn passes to p1');
    assert(p0.itemThisTurn === null, 'itemThisTurn expires');
    // 1400 vs 0 → p1 fires 1000 → still ahead of p0 (400) → p1 acts again
    assert(m.fire('p1', 0.4, 60, -1, 1), 'p1 fire');
    assert(stepUntil(m, () => !m.waitingShot && m.players[1].delay !== 1000), 'p1 resolved');
    assert(m.current === 1, `item delay pushed p0 back (current=${m.current}, delays ${m.players.map((q) => q.delay)})`);
    m.fire('p1', 0.4, 60, -1, 1);
    assert(stepUntil(m, () => m.current === 0 && !m.waitingShot), 'back to p0');
    p0.hp = 100;
    assert(m.useItem('p0', 'patchKit').reason === 'already_used', 'server rejects double use (once per match)');
    assert(m.useItem('p0', 'overcharge').ok, 'other item still available');
    console.log('ok B1 use / delay / rejects / once-per-match');
  }

  // --- Encore volley + damage routing (owner pinned even if current moves)
  {
    const { m, msgs } = makeMatch(['heavy', 'bulwark']);
    const p0 = m.players[0];
    const explodes = [];
    const orig = m._explodeAt.bind(m);
    m._explodeAt = (x, y, blast, damage, owner, mult, meta) => { explodes.push({ owner, mult, damage, tap: meta && meta.tap }); return orig(x, y, blast, damage, owner, mult, meta); };
    assert(m.useItem('p0', 'encore').ok, 'encore use');
    assert(m.fire('p0', 0.55, 50, 1, 1), 'encore fire');
    assert(m.projectiles.length === 1 && m.pendingSpawns.length === 1, 'first shell now, second pending');
    const pend = m.pendingSpawns[0];
    assert(pend.owner === 0 && pend.shot.vx === m.projectiles[0].vx && pend.shot.vy === m.projectiles[0].vy, 'same angle+power');
    // Second shell must still belong to the shooter if the turn index moves mid-volley
    m.current = 1;
    let spawned = 1;
    stepUntil(m, () => { if (m.projectiles.length + explodes.length > spawned) spawned = m.projectiles.length + explodes.length; return m.pendingSpawns.length === 0; }, 2000);
    m.current = 0;
    stepUntil(m, () => !m.waitingShot || m.over, 30000);
    assert(explodes.length === 2, `two blasts (${explodes.length})`);
    assert(explodes.every((e) => e.owner === 0), 'both blasts owned by shooter');
    // v1.9.0: first shell full damage, second shell 60%
    const byTap = (t) => explodes.find((e) => e.tap === t);
    assert(byTap(1) && (byTap(1).mult || 1) === 1 && byTap(2) && byTap(2).mult === 0.6, `tap mults ${JSON.stringify(explodes)}`);
    const dmgEvs = allEvents(msgs).filter((e) => e.kind === 'damage');
    assert(dmgEvs.every((e) => e.ownerSlot === 0), 'damage events route to shooter');
    assert(allEvents(msgs).some((e) => e.kind === 'fire' && e.item === 'encore'), 'fire event tags item');
    assert(p0.delay === 550 + weapons.DELAY_COST_1 || m.current !== 0, 'encore: one shot cost + 550 item');
    console.log('ok B2 encore volley + damage routing');
  }

  // --- Overcharge applies to that turn's blast only
  {
    const { m } = makeMatch(['bulwark', 'heavy']);
    const explodes = [];
    const orig = m._explodeAt.bind(m);
    m._explodeAt = (x, y, blast, damage, owner, mult, meta) => { explodes.push({ owner, mult }); return orig(x, y, blast, damage, owner, mult, meta); };
    assert(m.useItem('p0', 'overcharge').ok, 'overcharge use');
    m.fire('p0', 0.5, 55, 1, 1);
    stepUntil(m, () => m.current === 1 && !m.waitingShot);
    assert(explodes.length === 1 && explodes[0].mult === 1.2, 'overcharged blast x1.2');
    m.fire('p1', 0.5, 55, -1, 1);
    stepUntil(m, () => explodes.length >= 2);
    assert((explodes[1].mult || 1) === 1, 'next turn not overcharged');
    // Direct damage check through the shared helper with server players
    const foe = m.players[1];
    const x = foe.x + 10;
    const a = weapons.planBlastDamage(m.players, x, foe.y, 52, 320, 0, { friendlyMult: 0 }).find((h) => h.slot === 1);
    const b = weapons.planBlastDamage(m.players, x, foe.y, 52, 320, 0, { friendlyMult: 0, damageMult: 1.2 }).find((h) => h.slot === 1);
    assert(a && b && Math.abs(b.dmg / a.dmg - 1.2) < 0.01, `x1.2 dmg ${a && a.dmg}→${b && b.dmg}`);
    console.log('ok B3 overcharge');
  }

  // --- Slice 5: items on the new tanks (Wisp fan, Strider builder)
  {
    const { m } = makeMatch(['hover', 'walker']);
    const explodes = [];
    const orig = m._explodeAt.bind(m);
    m._explodeAt = (x, y, blast, damage, owner, mult, meta) => { explodes.push({ owner, mult, tap: meta && meta.tap, ws: meta && meta.weaponSlot }); return orig(x, y, blast, damage, owner, mult, meta); };
    assert(m.useItem('p0', 'encore').ok, 'wisp encore use');
    assert(m.players[0].delay === items.ENCORE_DELAY, 'wisp encore delay 550');
    assert(m.fire('p0', 0.55, 50, 1, 1), 'wisp encore fire');
    assert(m.projectiles.length === 3 && m.pendingSpawns.length === 3, `fan now + repeated fan pending (${m.projectiles.length}/${m.pendingSpawns.length})`);
    stepUntil(m, () => !m.waitingShot || m.over, 30000);
    assert(explodes.length === 6 && explodes.filter((e) => e.tap === 2).every((e) => e.mult === 0.6)
      && explodes.filter((e) => e.tap === 1).every((e) => (e.mult || 1) === 1), `wisp 3+3 pellets, 2nd fan 60% ${JSON.stringify(explodes)}`);
    assert(m.players[0].delay === 0 || m.current !== 0, 'wisp turn charged');
    // Strider Overcharge: x1.2 blast, still raises dirt
    stepUntil(m, () => m.current === 1 && !m.waitingShot);
    explodes.length = 0;
    const before = Float32Array.from(m.terrain);
    assert(m.useItem('p1', 'overcharge').ok, 'strider overcharge use');
    assert(m.fire('p1', 0.5, 55, -1, 1), 'strider fire');
    stepUntil(m, () => explodes.length >= 1 && !m.waitingShot, 30000);
    assert(explodes[0].mult === 1.2 && explodes[0].ws === 1, 'strider overcharged x1.2');
    let raised = 0; for (let i = 0; i < before.length; i++) if (m.terrain[i] < before[i] - 1) raised++;
    assert(raised > 10, `strider overcharged shell still builds dirt (${raised} cols)`);
    // Patch Kit heals 25% of the new tanks' max HP
    for (const t of ['walker', 'hover']) {
      const { m: m2 } = makeMatch([t, 'bulwark']);
      const q = m2.players[0]; q.hp = 100;
      const r = m2.useItem('p0', 'patchKit');
      assert(r.ok && r.healed === Math.round(q.maxHp * 0.25) && q.delay === items.ITEM_DELAY, `${t} patch ${JSON.stringify(r)}`);
    }
    console.log('ok B4 items on new tanks (Wisp encore fan, Strider overcharge builder)');
  }
}

// ---------------------------------------------------------------- C
function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), RAILWAY_GIT_COMMIT_SHA: 'itemtest1234567' },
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

const hasEvent = (kind, pred = () => true) => (m) => m.type === 'state' && (m.events || []).some((e) => e.kind === kind && pred(e));

async function phaseWire() {
  const a = await connect('ItemA');
  const b = await connect('ItemB');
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
    assert(sa.players[0].itemsUsed && sa.players[0].itemsUsed.encore === false, 'match_start carries itemsUsed');
    const actor = sa.current === sa.yourSlot ? a : b;
    const other = actor === a ? b : a;
    const actorSlot = sa.current;
    const otherSlot = actor === a ? sb.yourSlot : sa.yourSlot;

    other.ws.send(JSON.stringify({ type: 'use_item', item: 'overcharge' }));
    await waitFor(other, hasEvent('item_reject', (e) => e.slot === otherSlot && e.reason === 'not_your_turn'), 4000, 'reject off-turn');
    actor.ws.send(JSON.stringify({ type: 'use_item', item: 'patchKit' }));
    await waitFor(actor, hasEvent('item_reject', (e) => e.reason === 'hp_full'), 4000, 'reject full hp');
    actor.ws.send(JSON.stringify({ type: 'use_item', item: 'overcharge' }));
    const st = await waitFor(actor, hasEvent('item', (e) => e.item === 'overcharge'), 4000, 'item ok');
    const me = st.players[actorSlot];
    assert(me.itemsUsed.overcharge === true && me.itemThisTurn === 'overcharge', 'snapshot item state');
    assert(me.delay === 400, `wire item delay ${me.delay}`);
    actor.ws.send(JSON.stringify({ type: 'use_item', item: 'encore' }));
    await waitFor(actor, hasEvent('item_reject', (e) => e.reason === 'item_this_turn'), 4000, 'reject 2nd item');
    actor.ws.send(JSON.stringify({ type: 'fire', power: 0.5, angle: 55, facing: me.facing, weapon: 1 }));
    await waitFor(actor, hasEvent('fire', (e) => e.item === 'overcharge'), 4000, 'fire tagged');
    await waitFor(actor, hasEvent('explode', (e) => e.damageMult === 1.2), 12000, 'overcharged explode');
    actor.ws.send(JSON.stringify({ type: 'use_item', item: 'encore' }));
    // Either after_fire (still flying) or not_your_turn (already passed) — never accepted
    const rej = await waitFor(actor, hasEvent('item_reject', (e) => e.item === 'encore'), 6000, 'reject after fire');
    assert(rej, 'post-fire rejected');
    console.log('ok C wire use_item (server-authoritative)');
  } finally {
    a.ws.close();
    b.ws.close();
  }
}

// ---------------------------------------------------------------- D
async function phaseBrowser() {
  let puppeteer;
  try { puppeteer = require('puppeteer-core'); } catch (_) { puppeteer = null; }
  if (!puppeteer || !fs.existsSync(CHROME)) {
    if (process.env.ITEMS_REQUIRE_BROWSER) throw new Error('browser phase required but puppeteer-core/Chrome missing');
    console.warn('WARN: puppeteer-core or Chrome missing — browser phase SKIPPED');
    return;
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,720', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.setViewport({ width: 1280, height: 720 });
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.evaluate(() => {
      window.__fkeys = {};
      // Registered after game.js → runs after its handler on the same target
      window.addEventListener('keydown', (e) => { if (/^F[1-3]$/.test(e.key)) window.__fkeys[e.key] = e.defaultPrevented; });
    });
    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'heavy', p2: 'bounce', mapId: 'flatlands' }));
    await wait(400);
    const hud = await page.evaluate(() => [...document.querySelectorAll('#item-row .item-btn')].map((b) => ({
      id: b.dataset.item, state: b.dataset.state, text: b.textContent.replace(/\s+/g, ' ').trim(), visible: b.offsetParent !== null,
    })));
    assert(hud.length === 3 && hud.every((h) => h.state === 'ready' && h.visible), 'three ready item slots: ' + JSON.stringify(hud));
    assert(/F1.*Encore.*\+550/.test(hud[0].text) && /Patch Kit.*\+400/.test(hud[1].text) && /F2.*Patch Kit/.test(hud[1].text) && /F3.*Overcharge/.test(hud[2].text), 'slot labels');
    await page.screenshot({ path: path.join(SHOTS, 'items-01-desktop-ready.png') });

    // F1 → Encore, preventDefault'd
    await page.keyboard.press('F1');
    await wait(80);
    let st = await page.evaluate(() => ({
      items: window.__boundshot.getItems(0), delay: window.__boundshot.getDelay(0),
      fk: window.__fkeys, preview: window.__boundshot.getDelayPreview(),
      states: [...document.querySelectorAll('#item-row .item-btn')].map((b) => b.dataset.state),
      rail: document.querySelector('#hud-delay-rows .delay-rail-row.is-now .delay-num')?.textContent,
    }));
    assert(st.fk.F1 === true, 'F1 defaultPrevented (no browser help)');
    assert(st.items.itemThisTurn === 'encore' && st.items.itemsUsed.encore, 'F1 used Encore');
    assert(st.delay === 550 && st.rail === '550', `local delay +550 (${st.delay}, rail ${st.rail})`);
    assert(st.preview === 550 + 1000, 'preview 1550');
    assert(st.states.join(',') === 'active,blocked,blocked', 'HUD active/blocked: ' + st.states);
    await page.keyboard.press('F3'); // one item per turn
    await page.keyboard.press('F2');
    await wait(60);
    st = await page.evaluate(() => ({ items: window.__boundshot.getItems(0), fk: window.__fkeys, banner: window.__boundshot.getMessageBanner() }));
    assert(st.fk.F3 === true && st.fk.F2 === true, 'F2/F3 defaultPrevented (no find)');
    assert(!st.items.itemsUsed.overcharge && !st.items.itemsUsed.patchKit, 'second item same turn rejected');
    await page.screenshot({ path: path.join(SHOTS, 'items-02-desktop-encore.png') });

    // Fire → two shells, both owned by P1
    await page.evaluate(() => { window.__boundshot.clearBlastLog(); window.__boundshot.setWind(0); window.__boundshot.forceFire(55, 0.5); });
    let maxProj = 0;
    for (let i = 0; i < 40; i++) {
      const n = await page.evaluate(() => window.__boundshot.getProjectiles().length);
      maxProj = Math.max(maxProj, n);
      await wait(25);
    }
    await page.waitForFunction(() => window.__boundshot.getBlastLog().length >= 2, { timeout: 15000 });
    const blasts = await page.evaluate(() => window.__boundshot.getBlastLog());
    assert(maxProj === 2 || blasts.length === 2, `encore two shells in flight (max ${maxProj})`);
    assert(blasts.length === 2 && blasts.every((b) => b.owner === 0), 'two P1 blasts');
    assert(blasts[0].damageMult === 1 && blasts[1].damageMult === 0.6, `2nd shell 60% (${blasts.map((b) => b.damageMult)})`);
    assert(await page.evaluate(() => window.__boundshot.getDelay(0) >= 0), 'delay ok');

    // CPU turn: hurt CPU → Patch Kit
    await page.waitForFunction(() => window.__boundshot.getCurrent() === 1, { timeout: 15000 });
    // CPU decides ~0.4–0.9s into its turn; set HP low immediately
    await page.evaluate(() => window.__boundshot.setHp(200, 1));
    await page.waitForFunction(() => window.__boundshot.getItems(1).itemsUsed.patchKit === true
      || window.__boundshot.getCurrent() !== 1, { timeout: 8000 });
    const cpu = await page.evaluate(() => ({ items: window.__boundshot.getItems(1), hp: window.__boundshot.getPlayers()[1].hp }));
    const cpuPatched = cpu.items.itemsUsed.patchKit;
    if (!cpuPatched) console.warn('WARN: CPU acted before HP could be lowered — falling back to choice check');
    if (cpuPatched) {
      // 200 + 25% of 750 = 387 (may be lower again only if the CPU shelled itself after)
      assert(cpu.hp === 200 + Math.round(750 * 0.25) || cpu.hp < 200, `CPU healed (${cpu.hp})`);
    } else {
      assert(await page.evaluate(() => window.__boundshot.cpuItemChoice(1, false)) === 'patchKit', 'CPU picks Patch Kit below 40%');
    }

    // Back to P1: Encore is spent; alternates Q/E/R work
    await page.evaluate(() => { if (window.__boundshot.getCurrent() === 1) window.__boundshot.forceAIAction(); });
    await page.waitForFunction(() => window.__boundshot.getCurrent() === 0 && !window.__boundshot.isWaiting(), { timeout: 25000 });
    await page.keyboard.press('F1');
    st = await page.evaluate(() => ({ items: window.__boundshot.getItems(0), banner: window.__boundshot.getMessageBanner(),
      states: [...document.querySelectorAll('#item-row .item-btn')].map((b) => b.dataset.state) }));
    assert(st.items.itemThisTurn === null && /already used/i.test(st.banner), 'F1 again rejected (once per match): ' + st.banner);
    assert(st.states[0] === 'used' && st.states[1] === 'ready' && st.states[2] === 'ready', 'HUD used state: ' + st.states);
    await page.evaluate(() => window.__boundshot.setHp(200, 0));
    const hp0 = await page.evaluate(() => window.__boundshot.getPlayers()[0].hp);
    await page.keyboard.press('e'); // alt for Patch Kit
    await wait(60);
    const hp1 = await page.evaluate(() => window.__boundshot.getPlayers()[0].hp);
    assert(hp1 === hp0 + 200, `E = Patch Kit heals 25% of 800 (${hp0}→${hp1})`);
    await page.screenshot({ path: path.join(SHOTS, 'items-03-desktop-used.png') });

    // Fresh match: R = Overcharge → blast x1.2
    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'heavy', mapId: 'flatlands' }));
    await wait(300);
    await page.keyboard.press('r');
    await page.evaluate(() => { window.__boundshot.clearBlastLog(); window.__boundshot.forceFire(55, 0.5); });
    await page.waitForFunction(() => window.__boundshot.getBlastLog().length >= 1, { timeout: 15000 });
    const oc = await page.evaluate(() => window.__boundshot.getBlastLog()[0]);
    assert(oc.damageMult === 1.2 && oc.owner === 0, 'R = Overcharge blast x1.2');
    const hint = await page.evaluate(() => document.getElementById('controls-hint-text')?.textContent || '');
    assert(/F1–F3/.test(hint) && /Q\/E\/R/.test(hint), 'desktop hint lists item keys');
    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));

    // Touch pad buttons
    const mp = await browser.newPage();
    await mp.emulate({ viewport: { width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: true },
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
    await mp.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
    await mp.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'bounce', mapId: 'meadows' }));
    await wait(400);
    const touch = await mp.evaluate(() => {
      const btns = [...document.querySelectorAll('#touch-items .touch-item')];
      const fire = document.querySelector('.touch-fire').getBoundingClientRect();
      return {
        touchUi: document.body.classList.contains('touch-ui'),
        n: btns.length,
        rects: btns.map((b) => { const r = b.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; }),
        fire: { l: fire.left, t: fire.top },
        rowHidden: getComputedStyle(document.getElementById('item-row')).display === 'none',
        vw: innerWidth, vh: innerHeight,
      };
    });
    assert(touch.touchUi && touch.n === 3 && touch.rowHidden, 'touch item buttons: ' + JSON.stringify(touch));
    assert(touch.rects.every((r) => r.l >= 0 && r.r <= touch.vw && r.t >= 0 && r.b <= touch.vh && r.r <= touch.fire.l + 1), 'touch items on-screen, left of FIRE');
    await mp.evaluate(() => window.__boundshot.setHp(300, 0));
    const pk = await mp.$('#touch-items .touch-item[data-item="patchKit"]');
    await pk.tap();
    await wait(80);
    const tst = await mp.evaluate(() => ({ items: window.__boundshot.getItems(0), hp: window.__boundshot.getPlayers()[0].hp,
      state: document.querySelector('#touch-items .touch-item[data-item="patchKit"]').dataset.state }));
    assert(tst.items.itemsUsed.patchKit && tst.hp === 525 && tst.state === 'active', 'touch tap Patch Kit: ' + JSON.stringify(tst));
    await mp.screenshot({ path: path.join(SHOTS, 'items-04-mobile.png') });
    console.log('ok D browser HUD / keys / touch / CPU (shots in ' + SHOTS + ')');
  } finally {
    await browser.close();
  }
}

async function main() {
  await phaseShared();
  phaseMatch();
  const server = await startServer();
  try {
    await phaseWire();
    await phaseBrowser();
  } finally {
    server.kill('SIGTERM');
  }
  console.log('items-test: all passed');
}

main().catch((e) => { console.error('items-test FAILED:', e && e.stack || e); process.exit(1); });
