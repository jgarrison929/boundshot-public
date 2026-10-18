'use strict';

const crypto = require('crypto');
const { Match } = require('./match');
const { createSeries } = require('../shared/score');
const { isTankId } = require('../shared/tanks');
const { MAPS, MODES, getMode, getMap, randomMapId } = require('../shared/maps');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LEN = 5;
const MAX_ROOMS = 200;
const MAX_NAME = 12;
/** Mid-match disconnect grace before forfeit (ms). Override with RESUME_GRACE_MS. */
const RESUME_GRACE_MS = Number(process.env.RESUME_GRACE_MS) > 0
  ? Number(process.env.RESUME_GRACE_MS)
  : 45_000;

function mintResumeToken() {
  return crypto.randomBytes(18).toString('base64url');
}
const RATE = {
  roomCreatePerMin: 8,
  messagesPerSec: 40,
  quickMatchPerMin: 20,
};

function filterName(raw) {
  let s = String(raw || '').replace(/[^\w\s\-.'!]/gi, '').trim();
  if (s.length > MAX_NAME) s = s.slice(0, MAX_NAME);
  return s || 'Pilot';
}

function genCode(existing) {
  for (let attempt = 0; attempt < 40; attempt++) {
    let c = '';
    for (let i = 0; i < ROOM_CODE_LEN; i++) {
      c += CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0];
    }
    if (!existing.has(c)) return c;
  }
  return `R${Date.now().toString(36).slice(-4).toUpperCase()}`;
}

function normalizeMode(id) {
  const m = getMode(id);
  return m.id;
}

function normalizeMap(id) {
  if (!id || id === 'random') return null;
  return getMap(id).id;
}

class Lobby {
  constructor() {
    /** @type {Map<string, object>} */
    this.clients = new Map();
    /** @type {Map<string, object>} */
    this.rooms = new Map();
    /** Per-mode quick-match queues: modeId -> clientId[] */
    this.queues = { '1v1': [], '2v2': [], '3v3': [] };
    /** @type {Map<string, Match>} */
    this.matches = new Map();
    this.ipBuckets = new Map();
    this._tickTimer = setInterval(() => this._tick(), 1000 / 60);
  }

  _ipBucket(ip) {
    if (!this.ipBuckets.has(ip)) this.ipBuckets.set(ip, { creates: [], quicks: [] });
    return this.ipBuckets.get(ip);
  }

  _prune(arr, windowMs) {
    const now = Date.now();
    while (arr.length && now - arr[0] > windowMs) arr.shift();
  }

  allowCreate(ip) {
    const b = this._ipBucket(ip);
    this._prune(b.creates, 60000);
    if (b.creates.length >= RATE.roomCreatePerMin) return false;
    b.creates.push(Date.now());
    return true;
  }

  allowQuick(ip) {
    const b = this._ipBucket(ip);
    this._prune(b.quicks, 60000);
    if (b.quicks.length >= RATE.quickMatchPerMin) return false;
    b.quicks.push(Date.now());
    return true;
  }

  allowMessage(client) {
    const now = Date.now();
    if (!client.msgWindow || now - client.msgWindow > 1000) {
      client.msgWindow = now;
      client.msgCount = 0;
    }
    client.msgCount++;
    return client.msgCount <= RATE.messagesPerSec;
  }

  addClient(ws, ip) {
    const id = `c${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const client = {
      id, ws, ip: ip || '0.0.0.0',
      name: 'Pilot',
      roomCode: null,
      queued: false,
      queueMode: null,
      msgCount: 0,
      msgWindow: 0,
    };
    this.clients.set(id, client);
    this.send(client, {
      type: 'welcome',
      playerId: id,
      displayName: client.name,
      modes: MODES.map((m) => ({ id: m.id, label: m.label, players: m.players })),
      maps: MAPS.map((m) => ({ id: m.id, name: m.name, theme: m.theme })),
      limits: {
        roomCodeLen: ROOM_CODE_LEN,
        maxName: MAX_NAME,
        friendlyFire: 'off',
        note: 'Rooms are in-memory; deploys wipe open lobbies. Mid-match disconnect has a short resume grace. Friendly fire off (teammates take 0 blast damage; self still reduced).',
      },
    });
    return client;
  }

  removeClient(id) {
    const client = this.clients.get(id);
    if (!client) return;
    this._leaveQueue(client);
    if (client.roomCode) {
      const room = this.rooms.get(client.roomCode);
      if (room) {
        if (room.phase === 'playing' && room.match && !room.match.over) {
          // Grace period — hold seat + token; forfeit later in _tick if no resume
          const slot = room.players.findIndex((p) => p.id === id);
          const p = slot >= 0 ? room.players[slot] : null;
          if (p) {
            p.disconnectedAt = Date.now();
            if (!p.resumeToken) p.resumeToken = mintResumeToken();
            this.broadcastRoom(room, {
              type: 'peer_disconnected',
              slot,
              graceMs: RESUME_GRACE_MS,
            }, id);
          }
        } else {
          this._leaveRoom(client, 'left');
        }
      }
    }
    this.clients.delete(id);
  }

  send(client, msg) {
    if (!client || !client.ws || client.ws.readyState !== 1) return;
    try {
      client.ws.send(JSON.stringify(msg));
    } catch (_) { /* ignore */ }
  }

  broadcastRoom(room, msg, exceptId = null) {
    for (const p of room.players) {
      if (exceptId && p.id === exceptId) continue;
      const c = this.clients.get(p.id);
      if (c) this.send(c, msg);
    }
  }

  handle(client, raw) {
    if (!this.allowMessage(client)) {
      this.send(client, { type: 'error', message: 'Too many messages — slow down.' });
      return;
    }
    let msg;
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      this.send(client, { type: 'error', message: 'Bad JSON' });
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'hello':
        client.name = filterName(msg.name);
        this.send(client, { type: 'hello_ok', displayName: client.name });
        break;
      case 'set_name':
        client.name = filterName(msg.name);
        this.send(client, { type: 'hello_ok', displayName: client.name });
        if (client.roomCode) this._syncRoom(this.rooms.get(client.roomCode));
        break;
      case 'quick_match':
        this._quickMatch(client, normalizeMode(msg.mode));
        break;
      case 'cancel_queue':
        this._leaveQueue(client);
        this.send(client, { type: 'queue_canceled' });
        break;
      case 'create_room':
        this._createRoom(client, normalizeMode(msg.mode), normalizeMap(msg.mapId));
        break;
      case 'join_room':
        this._joinRoom(client, String(msg.code || '').toUpperCase().trim());
        break;
      case 'set_map':
        this._setMap(client, normalizeMap(msg.mapId));
        break;
      case 'leave':
        this._leaveQueue(client);
        this._leaveRoom(client, 'left');
        this.send(client, { type: 'left' });
        break;
      case 'pick_tank':
        this._pickTank(client, msg.tankId);
        break;
      case 'ready':
        this._setReady(client, !!msg.ready);
        break;
      case 'rematch':
        this._setRematch(client, msg.ready !== false);
        break;
      case 'test_end_match':
        if (process.env.ALLOW_TEST_HOOKS === '1') this._testEndMatch(client);
        else this.send(client, { type: 'error', message: 'Unknown: test_end_match' });
        break;
      case 'input':
        this._input(client, msg);
        break;
      case 'charge_start':
        this._charge(client);
        break;
      case 'select_weapon':
        this._selectWeapon(client, msg);
        break;
      case 'use_item':
        this._useItem(client, msg);
        break;
      case 'fire':
        this._fire(client, msg);
        break;
      case 'pass':
        this._pass(client);
        break;
      case 'cancel':
        this._cancel(client);
        break;
      case 'resume':
        this._resume(client, msg);
        break;
      case 'ping':
        this.send(client, { type: 'pong', t: msg.t || Date.now() });
        break;
      default:
        this.send(client, { type: 'error', message: `Unknown: ${msg.type}` });
    }
  }

  _quickMatch(client, modeId) {
    if (!this.allowQuick(client.ip)) {
      this.send(client, { type: 'error', message: 'Quick Match rate limit — try again shortly.' });
      return;
    }
    if (client.roomCode) this._leaveRoom(client, 'left');
    if (client.queued) this._leaveQueue(client);

    const mode = getMode(modeId);
    const need = mode.players;
    const q = this.queues[mode.id];

    // Collect waiting clients still valid
    const ready = [];
    while (q.length && ready.length < need - 1) {
      const otherId = q.shift();
      const other = this.clients.get(otherId);
      if (!other || other.queued !== true || other.roomCode) continue;
      if (other.queueMode !== mode.id) continue;
      ready.push(other);
    }

    if (ready.length >= need - 1) {
      for (const o of ready) o.queued = false;
      client.queued = false;
      client.queueMode = null;
      const code = genCode(this.rooms);
      const mapId = randomMapId();
      this._makeRoom(code, [...ready, client], 'quick', mode.id, mapId);
      return;
    }

    // Put collected back + self
    for (const o of ready) q.push(o.id);
    client.queued = true;
    client.queueMode = mode.id;
    q.push(client.id);
    this.send(client, {
      type: 'queued',
      mode: mode.id,
      need,
      waiting: q.filter((id) => {
        const c = this.clients.get(id);
        return c && c.queued && c.queueMode === mode.id;
      }).length,
    });
  }

  _leaveQueue(client) {
    if (!client.queued) return;
    const mode = client.queueMode;
    client.queued = false;
    client.queueMode = null;
    if (mode && this.queues[mode]) {
      this.queues[mode] = this.queues[mode].filter((id) => id !== client.id);
    }
    // also scrub all queues just in case
    for (const k of Object.keys(this.queues)) {
      this.queues[k] = this.queues[k].filter((id) => id !== client.id);
    }
  }

  _createRoom(client, modeId, mapId) {
    if (!this.allowCreate(client.ip)) {
      this.send(client, { type: 'error', message: 'Room create rate limit.' });
      return;
    }
    if (this.rooms.size >= MAX_ROOMS) {
      this.send(client, { type: 'error', message: 'Server full — try later.' });
      return;
    }
    this._leaveQueue(client);
    if (client.roomCode) this._leaveRoom(client, 'left');
    const code = genCode(this.rooms);
    const mode = getMode(modeId);
    this._makeRoom(code, [client], 'private', mode.id, mapId || 'meadows');
  }

  _setMap(client, mapId) {
    const room = this.rooms.get(client.roomCode);
    if (!room || room.phase === 'playing' || room.phase === 'over') return;
    if (!mapId) return;
    // Host is first player
    if (room.players[0]?.id !== client.id) {
      this.send(client, { type: 'error', message: 'Only the host can pick the map.' });
      return;
    }
    room.mapId = mapId;
    this._syncRoom(room);
  }

  _joinRoom(client, code) {
    if (!code || code.length < 4 || code.length > 8) {
      this.send(client, { type: 'error', message: 'Invalid room code.' });
      return;
    }
    const room = this.rooms.get(code);
    if (!room) {
      this.send(client, { type: 'error', message: 'Room not found.' });
      return;
    }
    if (room.phase !== 'waiting' && room.phase !== 'pick') {
      this.send(client, { type: 'error', message: 'Match already started.' });
      return;
    }
    if (room.players.some((p) => p.id === client.id)) {
      this._syncRoom(room);
      return;
    }
    const cap = getMode(room.mode).players;
    if (room.players.length >= cap) {
      this.send(client, { type: 'error', message: 'Room is full.' });
      return;
    }
    this._leaveQueue(client);
    if (client.roomCode) this._leaveRoom(client, 'left');
    const teamSize = getMode(room.mode).teamSize;
    const slot = room.players.length;
    room.players.push({
      id: client.id,
      name: client.name,
      tankId: null,
      ready: false,
      rematch: false,
      team: slot < teamSize ? 'A' : 'B',
    });
    client.roomCode = code;
    this._resetSeries(room); // roster changed
    if (room.players.length >= cap) room.phase = 'pick';
    else room.phase = room.players.length >= 2 ? 'waiting' : 'waiting';
    // Enter pick as soon as room is full; also allow early picks while waiting
    if (room.players.length >= 2) {
      // stay waiting until full, but sync so UI shows filling slots
    }
    if (room.players.length >= cap) room.phase = 'pick';
    this._syncRoom(room);
  }

  _makeRoom(code, clients, kind, modeId, mapId) {
    const mode = getMode(modeId);
    const room = {
      code,
      kind,
      mode: mode.id,
      mapId: mapId || (kind === 'quick' ? randomMapId() : 'meadows'),
      phase: 'waiting',
      players: clients.map((c, i) => ({
        id: c.id,
        name: c.name,
        tankId: null,
        ready: false,
        rematch: false,
        team: i < mode.teamSize ? 'A' : 'B',
      })),
      hostId: clients[0]?.id || null,
      match: null,
      series: createSeries(), // slice 4: in-room rematch wins; reset on roster change / leave
      seriesRoster: clients.map((c) => c.id).join('|'),
      createdAt: Date.now(),
    };
    this.rooms.set(code, room);
    for (const c of clients) {
      c.roomCode = code;
      c.queued = false;
      c.queueMode = null;
    }
    if (room.players.length >= mode.players) room.phase = 'pick';
    this._syncRoom(room);
  }

  _leaveRoom(client, reason) {
    const code = client.roomCode;
    if (!code) return;
    const room = this.rooms.get(code);
    client.roomCode = null;
    if (!room) return;
    if (room.match && room.phase === 'playing') {
      const seat = room.players.find((x) => x.id === client.id);
      if (seat) {
        seat.resumeToken = null;
        seat.disconnectedAt = null;
      }
      // Someone left → series resets; this match's result is not recorded.
      room.match._seriesRecorded = true;
      this._resetSeries(room);
      // forfeit may call _finishMatch via broadcast (nulls room.match on partial roster)
      room.match.forfeit(client.id, reason || 'left');
      if (room.phase === 'playing' && room.match?.over) this._finishMatch(room);
      return;
    }
    // Leaving during over / pick / waiting — drop seat from roster
    if (room.match) {
      this.matches.delete(code);
      room.match = null;
    }
    room.players = room.players.filter((p) => p.id !== client.id);
    this._resetSeries(room);
    if (room.players.length === 0) {
      this.rooms.delete(code);
      return;
    }
    const cap = getMode(room.mode).players;
    const teamSize = getMode(room.mode).teamSize;
    room.players.forEach((p, i) => {
      p.team = i < teamSize ? 'A' : 'B';
      p.ready = false;
      p.rematch = false;
      // Keep tanks only while room stays full enough for rematch pick; otherwise reset
      if (room.players.length < cap) p.tankId = null;
    });
    room.hostId = room.players[0].id;
    room.phase = room.players.length >= cap ? 'pick' : 'waiting';
    this._syncRoom(room);
    this.broadcastRoom(room, { type: 'peer_left', reason });
  }

  _pickTank(client, tankId) {
    const room = this.rooms.get(client.roomCode);
    if (!room || (room.phase !== 'pick' && room.phase !== 'waiting')) return;
    // v1.12.1: allowed list comes from shared/tanks.js (was hardcoded to the first 4 tanks)
    if (!isTankId(tankId)) {
      this.send(client, { type: 'error', message: 'Unknown tank.' });
      return;
    }
    const p = room.players.find((x) => x.id === client.id);
    if (!p) return;
    p.tankId = tankId;
    p.ready = false;
    const cap = getMode(room.mode).players;
    if (room.players.length >= cap) room.phase = 'pick';
    this._syncRoom(room);
  }

  _setReady(client, ready) {
    const room = this.rooms.get(client.roomCode);
    if (!room) return;
    const cap = getMode(room.mode).players;
    if (room.players.length < cap) {
      this.send(client, { type: 'error', message: `Need ${cap} players to start.` });
      return;
    }
    if (room.phase !== 'pick') room.phase = 'pick';
    const p = room.players.find((x) => x.id === client.id);
    if (!p || !p.tankId) {
      this.send(client, { type: 'error', message: 'Pick a tank first.' });
      return;
    }
    p.ready = !!ready;
    this._syncRoom(room);
    if (room.players.length === cap && room.players.every((x) => x.ready && x.tankId)) {
      this._startMatch(room);
    }
  }

  _startMatch(room) {
    room.phase = 'playing';
    room.overAt = null;
    const broadcast = (stateMsg) => {
      this.broadcastRoom(room, stateMsg);
      if (stateMsg.over) this._finishMatch(room);
    };
    const match = new Match(room, broadcast);
    room.match = match;
    this.matches.set(room.code, match);
    for (const p of room.players) {
      p.resumeToken = mintResumeToken();
      p.disconnectedAt = null;
      const c = this.clients.get(p.id);
      if (c) {
        const payload = match.startPayload(p.id);
        payload.resumeToken = p.resumeToken;
        payload.code = room.code;
        this.send(c, payload);
      }
    }
  }

  _finishMatch(room) {
    if (!room) return;
    if (room.phase === 'over') return;
    room.phase = 'over';

    // Invalidate resume tokens — match is over
    for (const p of room.players) {
      p.resumeToken = null;
      p.disconnectedAt = null;
    }

    // Drop seats whose clients already disconnected (forfeit mid-match / still in grace)
    room.players = room.players.filter((p) => {
      const c = this.clients.get(p.id);
      return c && c.roomCode === room.code;
    });
    // Roster changed during the match (drop / leave) → series resets
    if (this._rosterKey(room) !== room.seriesRoster) this._resetSeries(room);
    const mode = getMode(room.mode);
    const cap = mode.players;
    room.players.forEach((p, i) => {
      p.team = i < mode.teamSize ? 'A' : 'B';
      p.ready = false;
      p.rematch = false;
    });
    if (room.players[0]) room.hostId = room.players[0].id;

    // Soft-clear match sim shortly after; keep the room for rematch
    const code = room.code;
    setTimeout(() => {
      const r = this.rooms.get(code);
      if (r && r.phase === 'over' && r.match) {
        this.matches.delete(code);
        r.match = null;
      }
    }, 2000);

    if (room.players.length === 0) {
      this.matches.delete(room.code);
      room.match = null;
      this.rooms.delete(room.code);
      return;
    }

    if (room.players.length < cap) {
      // Not a full roster — can't rematch in-place; wait for fills
      if (room.match) {
        this.matches.delete(room.code);
        room.match = null;
      }
      room.phase = 'waiting';
      room.players.forEach((p) => {
        p.tankId = null;
        p.ready = false;
        p.rematch = false;
      });
      this._syncRoom(room);
      this.broadcastRoom(room, { type: 'peer_left', reason: 'disconnect' });
      return;
    }

    // Full roster still here — stay in room for rematch votes
    room.overAt = Date.now();
    this._syncRoom(room);
  }

  _setRematch(client, want) {
    const room = this.rooms.get(client.roomCode);
    if (!room || room.phase !== 'over') {
      this.send(client, { type: 'error', message: 'No rematch available.' });
      return;
    }
    const p = room.players.find((x) => x.id === client.id);
    if (!p) return;
    const cap = getMode(room.mode).players;
    if (room.players.length < cap) {
      this.send(client, { type: 'error', message: `Need ${cap} players to rematch.` });
      return;
    }
    p.rematch = !!want;
    this._syncRoom(room);
    if (room.players.length === cap && room.players.every((x) => x.rematch)) {
      this._beginRematchPick(room);
    }
  }

  _beginRematchPick(room) {
    if (room.match) {
      this.matches.delete(room.code);
      room.match = null;
    }
    room.phase = 'pick';
    for (const p of room.players) {
      p.ready = false;
      p.rematch = false;
      // keep tankId — optional re-pick
    }
    this._syncRoom(room);
  }

  /** Test-only: KO everyone except slot 0 so match ends with full roster still connected. */
  _testEndMatch(client) {
    const room = this.rooms.get(client.roomCode);
    if (!room || !room.match || room.phase !== 'playing') return;
    const m = room.match;
    for (const p of m.players) {
      if (p.slot === 0) continue;
      p.alive = false;
      p.hp = 0;
    }
    // _checkWin broadcasts; Match broadcast callback calls _finishMatch when over
    m._checkWin('test');
  }

  /**
   * Rebind a fresh WS client onto a disconnected match seat (keep-old-id).
   * @param {object} client temp client from addClient
   * @param {{ token?:string, matchId?:string, name?:string }} msg
   */
  _resume(client, msg) {
    const token = String(msg.token || '');
    if (!token || token.length < 16) {
      this.send(client, { type: 'error', message: 'Invalid resume token.' });
      return;
    }

    let found = null;
    for (const room of this.rooms.values()) {
      if (room.phase !== 'playing' || !room.match || room.match.over) continue;
      const slot = room.players.findIndex((p) => p.resumeToken && p.resumeToken === token);
      if (slot < 0) continue;
      found = { room, player: room.players[slot], slot };
      break;
    }

    if (!found) {
      this.send(client, { type: 'error', message: 'Resume failed — match gone or token invalid.' });
      return;
    }

    const { room, player, slot } = found;
    if (msg.matchId && room.match.id !== msg.matchId) {
      this.send(client, { type: 'error', message: 'Resume failed — match mismatch.' });
      return;
    }

    const live = this.clients.get(player.id);
    if (live && live !== client && live.ws && live.ws.readyState === 1) {
      this.send(client, { type: 'error', message: 'Already connected in this match.' });
      return;
    }

    if (!player.disconnectedAt) {
      this.send(client, { type: 'error', message: 'Seat is not waiting to resume.' });
      return;
    }
    if (Date.now() - player.disconnectedAt > RESUME_GRACE_MS) {
      this.send(client, { type: 'error', message: 'Resume window expired.' });
      return;
    }

    const oldId = player.id;
    const tempId = client.id;
    if (msg.name) client.name = filterName(msg.name);

    this.clients.delete(tempId);
    client.id = oldId;
    client.roomCode = room.code;
    client.name = player.name;
    this.clients.set(oldId, client);

    player.disconnectedAt = null;
    player.resumeToken = mintResumeToken();

    this.send(client, {
      type: 'resume_ok',
      playerId: oldId,
      yourSlot: slot,
      resumeToken: player.resumeToken,
      matchId: room.match.id,
      code: room.code,
    });

    const payload = room.match.startPayload(oldId);
    payload.resumeToken = player.resumeToken;
    payload.code = room.code;
    this.send(client, payload);

    this.broadcastRoom(room, { type: 'peer_reconnected', slot }, oldId);
  }

  _input(client, msg) {
    const room = this.rooms.get(client.roomCode);
    if (!room || !room.match || room.phase !== 'playing') return;
    room.match.setInput(client.id, {
      move: msg.move,
      angleDelta: msg.angleDelta,
      shift: msg.shift,
      aimAngle: msg.aimAngle,
      facing: msg.facing,
    });
  }

  _charge(client) {
    const room = this.rooms.get(client.roomCode);
    if (!room || !room.match) return;
    room.match.startCharge(client.id);
  }

  _selectWeapon(client, msg) {
    const room = this.rooms.get(client.roomCode);
    if (!room || !room.match) return;
    // Pass-through; Match.selectWeapon validates slot + Haymaker meter.
    room.match.selectWeapon(client.id, msg.slot);
  }

  _useItem(client, msg) {
    const room = this.rooms.get(client.roomCode);
    if (!room || !room.match || room.phase !== 'playing') return;
    // Match.useItem server-auths turn / once-per-match / one-per-turn / pre-fire.
    room.match.useItem(client.id, msg.item);
  }

  _fire(client, msg) {
    const room = this.rooms.get(client.roomCode);
    if (!room || !room.match) return;
    // Pass weapon slot through; Match.fire server-auths vs select + meter.
    room.match.fire(client.id, msg.power, msg.angle, msg.facing, msg.weapon);
  }

  _pass(client) {
    const room = this.rooms.get(client.roomCode);
    if (!room || !room.match || room.phase !== 'playing') return;
    // Match.pass server-auths turn / not charging / not after fire.
    room.match.pass(client.id);
  }

  _cancel(client) {
    const room = this.rooms.get(client.roomCode);
    if (!room || !room.match) return;
    room.match.cancel(client.id);
  }

  _rosterKey(room) { return room.players.map((p) => p.id).join('|'); }

  /** Slice 4: series wins reset whenever the roster changes or someone leaves. */
  _resetSeries(room) {
    room.series = createSeries();
    room.seriesRoster = this._rosterKey(room);
  }

  _syncRoom(room) {
    if (!room) return;
    const mode = getMode(room.mode);
    const map = getMap(room.mapId);
    const payload = {
      type: 'room',
      code: room.code,
      kind: room.kind,
      phase: room.phase,
      mode: room.mode,
      mapId: room.mapId,
      mapName: map.name,
      capacity: mode.players,
      hostId: room.hostId || room.players[0]?.id,
      players: room.players.map((p, i) => ({
        slot: i,
        id: p.id,
        name: p.name,
        tankId: p.tankId,
        ready: p.ready,
        rematch: !!p.rematch,
        team: p.team || (i < mode.teamSize ? 'A' : 'B'),
      })),
      series: room.series ? { ...room.series } : null,
      rematchCount: room.players.filter((p) => p.rematch).length,
      rematchNeed: mode.players,
      linkPath: `?room=${room.code}`,
      maps: MAPS.map((m) => ({ id: m.id, name: m.name })),
    };
    this.broadcastRoom(room, payload);
  }

  _tick() {
    const dt = 1000 / 60;
    const now = Date.now();
    for (const room of this.rooms.values()) {
      if (room.match && room.phase === 'playing' && !room.match.over) {
        // Expire disconnect grace → forfeit
        for (const p of room.players) {
          if (!p.disconnectedAt) continue;
          if (now - p.disconnectedAt <= RESUME_GRACE_MS) continue;
          p.disconnectedAt = null;
          p.resumeToken = null;
          room.match._seriesRecorded = true;
          this._resetSeries(room);
          room.match.forfeit(p.id, 'disconnect');
          // forfeit may finish+null match via broadcast callback
          if (!room.match || room.match.over || room.phase !== 'playing') break;
        }
      }
      if (room.match && room.phase === 'playing') {
        room.match.update(dt);
        if (room.phase === 'playing' && room.match?.over) {
          this._finishMatch(room);
        }
      }
    }
    for (const [code, room] of this.rooms) {
      const cap = getMode(room.mode).players;
      const waitingExpired = room.phase === 'waiting' && room.players.length < cap
        && now - room.createdAt > 30 * 60 * 1000;
      const overExpired = room.phase === 'over' && room.overAt
        && now - room.overAt > 10 * 60 * 1000;
      if (waitingExpired || overExpired) {
        for (const p of room.players) {
          const c = this.clients.get(p.id);
          if (c) {
            c.roomCode = null;
            this.send(c, { type: 'error', message: 'Room expired.' });
            this.send(c, { type: 'left' });
          }
        }
        if (room.match) this.matches.delete(code);
        this.rooms.delete(code);
      }
    }
  }

  status() {
    return {
      clients: this.clients.size,
      rooms: this.rooms.size,
      queue: Object.values(this.queues).reduce((n, q) => n + q.length, 0),
      queues: Object.fromEntries(Object.entries(this.queues).map(([k, v]) => [k, v.length])),
      matches: this.matches.size,
    };
  }

  shutdown() {
    clearInterval(this._tickTimer);
  }
}

module.exports = { Lobby, filterName, RESUME_GRACE_MS, mintResumeToken };
