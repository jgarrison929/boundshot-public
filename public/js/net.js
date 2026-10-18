/** WebSocket client for Boundshot online multiplayer. */

const RESUME_KEY = 'boundshot_resume';
/** Client-side retry window aligned with server RESUME_GRACE_MS (45s). */
const RESUME_RETRY_MS = 45_000;

export function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

export function loadDisplayName() {
  try {
    const n = localStorage.getItem('boundshot_name');
    if (n && n.trim()) return n.trim().slice(0, 12);
  } catch (_) {}
  return '';
}

export function saveDisplayName(name) {
  const n = String(name || '').trim().slice(0, 12);
  try {
    if (n) localStorage.setItem('boundshot_name', n);
    else localStorage.removeItem('boundshot_name');
  } catch (_) {}
  return n;
}

export function loadResumeSession() {
  try {
    const raw = sessionStorage.getItem(RESUME_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !s.token) return null;
    return s;
  } catch (_) {
    return null;
  }
}

export function saveResumeSession( partial ) {
  try {
    if (!partial || !partial.token) {
      sessionStorage.removeItem(RESUME_KEY);
      return null;
    }
    const prev = loadResumeSession() || {};
    const next = {
      token: partial.token,
      matchId: partial.matchId ?? prev.matchId ?? null,
      code: partial.code ?? prev.code ?? null,
      playerId: partial.playerId ?? prev.playerId ?? null,
      slot: partial.slot ?? prev.slot ?? null,
    };
    sessionStorage.setItem(RESUME_KEY, JSON.stringify(next));
    return next;
  } catch (_) {
    return null;
  }
}

export function clearResumeSession() {
  try {
    sessionStorage.removeItem(RESUME_KEY);
  } catch (_) {}
}

export class NetClient {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.ws = null;
    this.playerId = null;
    this.displayName = loadDisplayName() || 'Pilot';
    this.connected = false;
    this._wantReconnect = false;
    this._retry = 0;
    this._resumeDeadline = null;
    this.catalog = { modes: [], maps: [] };
  }

  hasResumeSession() {
    return !!loadResumeSession()?.token;
  }

  connect() {
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    this._wantReconnect = true;
    const ws = new WebSocket(wsUrl());
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this._retry = 0;
      this.send({ type: 'hello', name: this.displayName });
      const session = loadResumeSession();
      if (session?.token) {
        this.send({
          type: 'resume',
          token: session.token,
          matchId: session.matchId || undefined,
          name: this.displayName,
        });
      }
      this.handlers.onOpen?.();
    };
    ws.onclose = () => {
      this.connected = false;
      this.handlers.onClose?.();
      const session = loadResumeSession();
      if (session?.token) {
        if (!this._resumeDeadline) this._resumeDeadline = Date.now() + RESUME_RETRY_MS;
      } else {
        this._resumeDeadline = null;
      }
      const withinGrace = this._resumeDeadline && Date.now() < this._resumeDeadline;
      const maxRetry = withinGrace ? 40 : 5;
      if (this._wantReconnect && this._retry < maxRetry && (!session?.token || withinGrace)) {
        const delay = Math.min(4000, 400 * 2 ** Math.min(this._retry, 4));
        this._retry++;
        setTimeout(() => this.connect(), delay);
      }
    };
    ws.onerror = () => {
      /* close handler will fire */
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        this.playerId = msg.playerId;
        if (msg.displayName) this.displayName = msg.displayName;
        if (msg.modes) this.catalog.modes = msg.modes;
        if (msg.maps) this.catalog.maps = msg.maps;
      }
      if (msg.type === 'hello_ok' && msg.displayName) {
        this.displayName = msg.displayName;
      }
      if (msg.type === 'resume_ok') {
        this.playerId = msg.playerId;
        this._resumeDeadline = null;
        saveResumeSession({
          token: msg.resumeToken,
          matchId: msg.matchId,
          code: msg.code,
          playerId: msg.playerId,
          slot: msg.yourSlot,
        });
      }
      if (msg.type === 'match_start' && msg.resumeToken) {
        saveResumeSession({
          token: msg.resumeToken,
          matchId: msg.matchId,
          code: msg.code,
          playerId: this.playerId,
          slot: msg.yourSlot,
        });
      }
      this.handlers.onMessage?.(msg);
    };
  }

  disconnect() {
    this._wantReconnect = false;
    this._resumeDeadline = null;
    try {
      this.ws?.close();
    } catch (_) {}
    this.ws = null;
    this.connected = false;
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  setName(name) {
    this.displayName = saveDisplayName(name) || 'Pilot';
    this.send({ type: 'set_name', name: this.displayName });
  }

  quickMatch(mode = '1v1') {
    this.send({ type: 'quick_match', mode });
  }

  cancelQueue() {
    this.send({ type: 'cancel_queue' });
  }

  createRoom(mode = '1v1', mapId = 'meadows') {
    this.send({ type: 'create_room', mode, mapId });
  }

  setMap(mapId) {
    this.send({ type: 'set_map', mapId });
  }

  joinRoom(code) {
    this.send({ type: 'join_room', code: String(code || '').toUpperCase().trim() });
  }

  leave() {
    clearResumeSession();
    this._resumeDeadline = null;
    this.send({ type: 'leave' });
  }

  pickTank(tankId) {
    this.send({ type: 'pick_tank', tankId });
  }

  ready(ready = true) {
    this.send({ type: 'ready', ready: !!ready });
  }

  rematch(ready = true) {
    this.send({ type: 'rematch', ready: !!ready });
  }

  input(partial) {
    this.send({ type: 'input', ...partial });
  }

  chargeStart() {
    this.send({ type: 'charge_start' });
  }

  selectWeapon(slot) {
    this.send({ type: 'select_weapon', slot });
  }

  /** Items lite: server validates turn / once-per-match / one-per-turn / pre-fire. */
  useItem(item) {
    this.send({ type: 'use_item', item });
  }

  /** @param {1|2|'haymaker'} weapon wire slot — must match last select_weapon */
  fire(power, angle, facing, weapon) {
    this.send({ type: 'fire', power, angle, facing, weapon });
  }

  /** Slice 3: end turn without firing (+PASS_DELAY). */
  pass() {
    this.send({ type: 'pass' });
  }

  cancel() {
    this.send({ type: 'cancel' });
  }
}
