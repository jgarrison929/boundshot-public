'use strict';

const phys = require('../shared/physics');
const { getTank } = require('../shared/tanks');
const weapons = require('../shared/weapons');
const {
  HAYMAKER_METER_START, normalizeSlot, getWeaponDef, buildShotPlan,
  validateFireWeapon, chargeHaymaker, trickleHaymaker, canFireHaymaker,
  delayCost, applyActionDelay, pickNextTurn, buildTurnOrder, delayPreview,
  PASS_DELAY, DELAY_COST_TIMEOUT, planBlastDamage, settleWeaponSlot,
  blastTerrainShape,
} = weapons;
const {
  freshItemsUsed, applyItemUse, itemDelayCost, applyItemToShotPlan,
  normalizeItemId, shotDamageMult, itemBlocksWeapon,
} = require('../shared/items');
const { createTurnTally, recordBlastHits, isDirectHit } = require('../shared/combat');
const { createScore, tallyKOs, recordSeries } = require('../shared/score');

/** Slot-2 secondary ammo at match start (Feel loadouts have no ammo field yet). */
const AMMO2_START = 2;
const {
  getMap, getMode, generateMapTerrain, spawnXForSlot, teamOfSlot,
  FRIENDLY_FIRE_MULT,
} = require('../shared/maps');

const {
  TURN_SECONDS, VIEW_H, FIXED_DT,
  muzzlePoint, launchVelocity, stepBallistic, groundY,
  carveCircle, settlePlayer, tryMove,
  ANGLE_SPEED, ANGLE_SPEED_FAST, MOVE_ACCEL, MOVE_FRICTION,
} = phys;

let matchSeq = 1;

const TEAM_COLORS = {
  A: { color: '#4da3ff', accent: '#1e5a9e', label: 'Team Azure' },
  B: { color: '#ff6b6b', accent: '#a82828', label: 'Team Crimson' },
};

class Match {
  /**
   * @param {{ code:string, mode:string, mapId:string, players:Array<{id:string,name:string,tankId:string|null,ready:boolean}> }} room
   * @param {(msg:object, toId?:string) => void} broadcast
   */
  constructor(room, broadcast) {
    this.id = `m${matchSeq++}`;
    this.code = room.code;
    this.broadcast = broadcast;
    this.modeId = room.mode || '1v1';
    this.mode = getMode(this.modeId);
    this.teamSize = this.mode.teamSize;
    this.mapId = room.mapId || 'meadows';
    this.map = getMap(this.mapId);
    this.playerIds = room.players.map((p) => p.id);
    this.names = room.players.map((p) => p.name);
    this.tankIds = room.players.map((p) => p.tankId);
    this.seed = (Date.now() ^ (Math.random() * 0xffffffff)) >>> 0;
    const gen = generateMapTerrain(this.mapId, this.seed);
    this.terrain = gen.terrain;
    this.worldW = this.terrain.length;
    this.players = this.tankIds.map((tid, slot) => this._makePlayer(slot, tid));
    // Slice 4 team score: server-authoritative, carried in every snapshot.
    this.room = room;
    this.score = createScore();
    this._scoreCredited = new Set();
    this._seriesRecorded = false;
    this.players.forEach((p) => settlePlayer(p, this.terrain));
    this.current = 0;
    this.wind = 0;
    this.projectiles = [];
    this.pendingSpawns = [];
    this.waitingShot = false;
    this.charging = false;
    this.chargePower = 0;
    this.chargeDir = 1;
    this.turnTime = TURN_SECONDS;
    this.turnAcc = 0;
    this.shotIdleFrames = 0;
    this.endTurnQueued = false;
    this.endTurnDelay = 0; // cosmetic pause after shot settles (not turn delay)
    this.delayAppliedThisTurn = false;
    this.turnTally = null; // combat popups: per-turn hit tally (shared/combat.js)
    this.turnOrder = buildTurnOrder(this.players);
    this.winnerSlot = null;
    this.winnerTeam = null;
    this.over = false;
    this.overReason = null;
    this.moveVel = 0;
    this.inputs = {};
    for (let i = 0; i < this.players.length; i++) {
      this.inputs[i] = { move: 0, angleDelta: 0, shift: false, aimAngle: null, facing: null };
    }
    this.events = [];
    this.tickAcc = 0;
    this.lastBroadcast = 0;
    this._beginTurn(true);
  }

  _makePlayer(slot, tankId) {
    const def = getTank(tankId);
    const team = teamOfSlot(slot, this.teamSize);
    const x = spawnXForSlot(this.map, slot, this.teamSize);
    const y = groundY(this.terrain, x) - phys.TANK_FOOT;
    const tc = TEAM_COLORS[team];
    const w1 = getWeaponDef(def.id, 1);
    return {
      slot,
      team,
      tankId: def.id,
      name: `${this.names[slot] || `P${slot + 1}`} · ${def.name}`,
      displayName: this.names[slot] || `P${slot + 1}`,
      x,
      y,
      facing: team === 'A' ? 1 : -1,
      angle: 45,
      lastAngle: null,
      tilt: 0,
      hp: def.hp,
      maxHp: def.hp,
      fuel: def.fuel,
      maxFuel: def.fuel,
      // Legacy aliases = slot 1; live fire uses weaponSlot + getWeaponDef
      weapon: w1.weapon,
      weaponName: w1.name,
      damage: w1.damage,
      blast: w1.blast,
      weaponSlot: 1, // wire: 1 | 2 | 'haymaker' (alias selectedWeapon in snapshots)
      ammo2: AMMO2_START,
      haymakerMeter: HAYMAKER_METER_START, // integer 0..100; server owns charge/spend
      delay: 0, // P0.2 delay-based turn order
      itemsUsed: freshItemsUsed(), // Items lite: true = spent this match
      itemThisTurn: null, // item id used this turn (Encore / Overcharge apply on fire)
      moveSpeed: def.moveSpeed,
      color: def.color,
      accent: def.accent,
      teamColor: tc.color,
      hurtFlash: 0,
      alive: true,
      lastHitBy: null,
    };
  }

  slotOf(playerId) {
    const i = this.playerIds.indexOf(playerId);
    return i >= 0 ? i : null;
  }

  setInput(playerId, partial) {
    const slot = this.slotOf(playerId);
    if (slot == null || this.over) return;
    const inp = this.inputs[slot];
    if (partial.move !== undefined) inp.move = Math.max(-1, Math.min(1, partial.move | 0));
    if (partial.angleDelta !== undefined) inp.angleDelta = partial.angleDelta;
    if (partial.shift !== undefined) inp.shift = !!partial.shift;
    if (partial.aimAngle != null) {
      inp.aimAngle = Math.max(5, Math.min(85, partial.aimAngle));
      if (partial.facing === 1 || partial.facing === -1) inp.facing = partial.facing;
    }
    if (partial.facing === 1 || partial.facing === -1) inp.facing = partial.facing;
  }

  /**
   * Wire: select_weapon { slot: 1|2|'haymaker' }
   * Rejects illegal slots; Haymaker selectable only when meter >= HAYMAKER_COST;
   * slot 2 selectable only when ammo2 > 0.
   */
  selectWeapon(playerId, slot) {
    const s = this.slotOf(playerId);
    if (s == null || this.over) return false;
    const p = this.players[s];
    if (!p || !p.alive) return false;
    const norm = normalizeSlot(slot);
    if (norm == null) return false;
    if (!getWeaponDef(p.tankId, norm)) return false;
    if (norm === 'haymaker' && !canFireHaymaker(p.haymakerMeter)) return false;
    if (norm === 2 && (p.ammo2 | 0) <= 0) return false;
    if (itemBlocksWeapon(p.itemThisTurn, norm)) {
      // Encore never combines with Haymaker
      this._pushEvent({ kind: 'weapon_reject', slot: s, weapon: norm, reason: 'haymaker_encore' });
      this._broadcastState(false);
      return false;
    }
    p.weaponSlot = norm;
    const def = getWeaponDef(p.tankId, norm);
    p.weapon = def.weapon;
    p.weaponName = def.name;
    p.damage = def.damage;
    p.blast = def.blast;
    this._pushEvent({ kind: 'select_weapon', slot: s, weapon: norm });
    this._broadcastState(false);
    return true;
  }

  startCharge(playerId) {
    const slot = this.slotOf(playerId);
    if (slot == null || this.over || this.waitingShot || slot !== this.current) return false;
    if (this.charging) return true;
    this.charging = true;
    this.chargePower = 0;
    this.chargeDir = 1;
    this.moveVel = 0;
    this._pushEvent({ kind: 'charge', slot });
    return true;
  }

  /**
   * Wire: use_item { item: 'encore'|'patchKit'|'overcharge' }
   * Server-auth: only the current actor, before firing / charging, once per
   * match per item, one item per turn. Adds ITEM_DELAY to the actor's delay.
   * @returns {{ ok:boolean, reason?:string, item?:string|null, healed?:number }}
   */
  useItem(playerId, itemId) {
    const slot = this.slotOf(playerId);
    if (slot == null) return { ok: false, reason: 'not_in_match', item: null };
    const p = this.players[slot];
    const res = applyItemUse(p, itemId, {
      over: this.over,
      isTurn: slot === this.current,
      waitingShot: this.waitingShot,
      charging: this.charging,
    });
    if (!res.ok) {
      if (!this.over) {
        this._pushEvent({ kind: 'item_reject', slot, item: res.item || normalizeItemId(itemId), reason: res.reason });
        this._broadcastState(false);
      }
      return res;
    }
    this.turnOrder = applyActionDelay(this.players, p.slot, itemDelayCost(res.item));
    this._pushEvent({
      kind: 'item', slot, item: res.item, healed: res.healed, hp: p.hp,
      x: p.x, y: p.y - 30, delay: p.delay | 0,
    });
    this._broadcastState(false);
    return res;
  }

  /**
   * Wire: fire { power, angle, facing, weapon: 1|2|'haymaker' }
   * Server-auth: reject illegal slot, unknown weapon, Haymaker without meter,
   * slot-2 without ammo, or mismatch vs last select_weapon.
   */
  fire(playerId, power01, angle, facing, weaponArg) {
    const slot = this.slotOf(playerId);
    if (slot == null || this.over || this.waitingShot || slot !== this.current) return false;
    const p = this.players[slot];
    if (!p || !p.alive) return false;
    const requested = weaponArg != null ? weaponArg : p.weaponSlot;
    if (itemBlocksWeapon(p.itemThisTurn, requested) || itemBlocksWeapon(p.itemThisTurn, p.weaponSlot)) {
      // Checked before validateFireWeapon so a rejected Haymaker never spends meter
      this._pushEvent({ kind: 'fire_reject', slot, reason: 'haymaker_encore' });
      return false;
    }
    const check = validateFireWeapon(p.tankId, p.weaponSlot, requested, p.haymakerMeter);
    if (!check.ok) {
      this._pushEvent({ kind: 'fire_reject', slot, reason: check.reason });
      return false;
    }
    if (check.slot === 2 && (p.ammo2 | 0) <= 0) {
      this._pushEvent({ kind: 'fire_reject', slot, reason: 'no_ammo' });
      return false;
    }
    p.weaponSlot = check.slot;
    p.haymakerMeter = check.meterAfter;
    if (check.slot === 2) p.ammo2 = Math.max(0, (p.ammo2 | 0) - 1);
    p.weapon = check.def.weapon;
    p.weaponName = check.def.name;
    p.damage = check.def.damage;
    p.blast = check.def.blast;
    if (typeof angle === 'number') p.angle = Math.max(5, Math.min(85, angle));
    if (facing === 1 || facing === -1) p.facing = facing;
    p.lastAngle = p.angle;
    const pow = Math.max(0.05, Math.min(1, Number(power01) || 0.05));
    this.charging = false;
    this.chargePower = 0;
    this.chargeDir = 1;
    this._fireShot(p, pow, check.def);
    this._applyFireDelay(p, check.def);
    return true;
  }

  cancel(playerId) {
    const slot = this.slotOf(playerId);
    if (slot == null || this.over || slot !== this.current) return false;
    if (this.charging) {
      this.charging = false;
      this.chargePower = 0;
      this.chargeDir = 1;
      this._pushEvent({ kind: 'cancel_charge', slot });
      return true;
    }
    if (this.waitingShot) {
      this.pendingSpawns = [];
      const copy = this.projectiles.splice(0, this.projectiles.length);
      for (const pr of copy) {
        this._explodeAt(pr.x, pr.y, pr.blast, pr.damage, pr.owner, pr.damageMult, {
          bounces: pr.bounced ? 1 : 0, tap: pr.tap, weaponSlot: pr.weaponSlot,
        });
      }
      this._pushEvent({ kind: 'early_detonate', slot });
      return true;
    }
    return false;
  }

  forfeit(playerId, reason = 'disconnect') {
    const slot = this.slotOf(playerId);
    if (slot == null || this.over) return;
    const p = this.players[slot];
    p.forfeited = true; // not a KO → no score point
    p.alive = false;
    p.hp = 0;
    this._pushEvent({ kind: 'forfeit', slot, reason });
    // If whole team wiped by disconnects / KOs, end; else continue
    if (!this._checkWin('disconnect')) {
      if (this.current === slot && !this.waitingShot) {
        this._advanceTurn();
      }
      this._broadcastState(true);
    }
  }

  _fireShot(p, power01, weaponDef) {
    this.waitingShot = true;
    this.charging = false;
    this.moveVel = 0;
    this.pendingSpawns = [];
    const wdef = weaponDef || getWeaponDef(p.tankId, p.weaponSlot) || getWeaponDef(p.tankId, 1);
    p.lastAngle = p.angle;
    phys.updateBodyTilt(p, this.terrain, true);
    const m = muzzlePoint(p);
    const { vx, vy } = launchVelocity(p, power01);
    // Items lite: Encore repeats the volley (2nd volley 60%); Overcharge scales blast damage.
    const shots = applyItemToShotPlan(buildShotPlan(wdef, vx, vy), p.itemThisTurn);
    const item = p.itemThisTurn;
    // Combat popups: fresh per-turn tally pinned to this shooter + fire x
    this.turnTally = createTurnTally(p.slot, p.x, this.worldW);
    const bounceVy = wdef.bounceVy != null ? wdef.bounceVy : 0.72;
    const spawn = (s) => {
      this.projectiles.push({
        x: m.x, y: m.y, vx: s.vx, vy: s.vy,
        owner: p.slot, weapon: wdef.weapon,
        damage: wdef.damage, blast: wdef.blast,
        damageMult: shotDamageMult(item, s),
        tap: s.tap || 1,
        bounceVy,
        haymakerFx: !!wdef.haymakerFx,
        weaponSlot: wdef.slot,
        bounced: false, trail: [], life: 0,
      });
    };
    for (const s of shots) {
      if (s.delay === 0) spawn(s);
      // Pin owner + weapon at fire time: a delayed spawn must never read the
      // turn index (current may already belong to the next actor).
      else this.pendingSpawns.push({ framesLeft: s.delay, shot: s, muzzle: m, wdef, owner: p.slot, damageMult: shotDamageMult(item, s) });
    }
    this._pushEvent({
      kind: 'fire',
      slot: p.slot,
      power: power01,
      angle: p.angle,
      facing: p.facing,
      weapon: wdef.slot,
      haymakerMeter: p.haymakerMeter,
      item: p.itemThisTurn || null,
      x: m.x, y: m.y,
    });
  }

  /**
   * @param {{ directSlot?:number|null, bounces?:number, tap?:number }} [meta]
   *   combat popups: directSlot = tank whose body the shell touched (CRITICAL!!),
   *   bounces = Skip Shot bounces before this blast, tap = Encore volley.
   */
  _explodeAt(x, y, blast, damage, ownerSlot, damageMult = 1, meta = {}) {
    // Slice 5: Strider's terrain-builder shells raise dirt instead of carving
    const owner0 = this.players.find((q) => q && q.slot === ownerSlot) || null;
    const shape = blastTerrainShape(
      (owner0 && meta.weaponSlot != null && getWeaponDef(owner0.tankId, meta.weaponSlot)) || 'shell', blast,
    );
    if (shape.carve > 0) carveCircle(this.terrain, x, y, shape.carve);
    if (shape.mound > 0) phys.raiseMound(this.terrain, x, y, shape.mound, this.players);
    this._pushEvent({ kind: 'explode', x, y, blast, ownerSlot, damageMult });
    const owner = this.players.find((q) => q && q.slot === ownerSlot) || null;
    // Shared with local game.js explodeAt: per-victim distance, owner-only self dmg
    const hits = planBlastDamage(this.players, x, y, blast, damage, ownerSlot, { friendlyMult: FRIENDLY_FIRE_MULT, damageMult });
    // Shared popup rules (vs AI uses the same helper) — computed pre-knockback
    const hitEvents = recordBlastHits(this.turnTally, hits, this.players, {
      ownerSlot,
      directSlot: meta.directSlot != null ? meta.directSlot : null,
      bounces: meta.bounces | 0,
      tap: meta.tap,
    });
    for (const hit of hits) {
      const p = this.players.find((q) => q && q.slot === hit.slot);
      if (!p || !p.alive) continue;
      const dx = p.x - x;
      const dist = hit.dist;
      const { isSelf, dmg } = hit;
      if (dmg > 0) {
        p.hp = Math.max(0, p.hp - dmg);
        p.hurtFlash = dmg >= 280 ? 28 : dmg >= 160 ? 22 : 18;
        if (!isSelf) p.lastHitBy = ownerSlot;
        // Server-owned Haymaker Meter charge on foe damage (not self/friendly)
        if (hit.chargesOwner && owner) {
          owner.haymakerMeter = chargeHaymaker(owner.haymakerMeter, dmg);
        }
        this._pushEvent({ kind: 'damage', slot: p.slot, dmg, ownerSlot, x: p.x, y: p.y - 30, haymakerMeter: owner ? owner.haymakerMeter : undefined });
        p.x += (dx / (dist || 1)) * Math.max(0, 1 - dist / (blast + 28)) * 8;
        const fate = settlePlayer(p, this.terrain);
        if (p.hp <= 0) {
          p.alive = false;
          if (fate && fate.buried) {
            this._pushEvent({ kind: 'buried', slot: p.slot, by: p.lastHitBy });
          } else {
            this._pushEvent({ kind: 'ko', slot: p.slot });
          }
        }
      }
    }
    for (const ev of hitEvents) this._pushEvent(ev);
    for (const p of this.players) {
      if (!p.alive) continue;
      const fate = settlePlayer(p, this.terrain);
      if (fate && fate.buried) {
        this._pushEvent({ kind: 'buried', slot: p.slot, by: p.lastHitBy });
      }
    }
    this._tallyScore();
  }

  _aliveOnTeam(team) {
    return this.players.filter((p) => p.team === team && p.alive && p.hp > 0);
  }

  /** Credit any new KOs (shot, burial, fall, self) to the opposing team. Idempotent. */
  _tallyScore() {
    for (const ko of tallyKOs(this.score, this.players, this._scoreCredited)) {
      this._pushEvent({ kind: 'score', slot: ko.slot, scoredBy: ko.scoredBy, score: { ...this.score } });
    }
  }

  /** Series lives on the lobby room; a disconnect/leave ending is not recorded (lobby resets). */
  _recordSeries() {
    if (this._seriesRecorded || !this.room) return;
    this._seriesRecorded = true;
    if (this.overReason === 'disconnect' || this.overReason === 'left') return;
    if (!this.room.series) return;
    recordSeries(this.room.series, this.winnerTeam);
  }

  _checkWin(reason = 'ko') {
    this._tallyScore();
    const a = this._aliveOnTeam('A');
    const b = this._aliveOnTeam('B');
    if (a.length === 0 && b.length === 0) {
      this.winnerSlot = null;
      this.winnerTeam = null;
      this.over = true;
      this.overReason = reason;
      this._recordSeries();
      this._pushEvent({ kind: 'match_over', winnerSlot: null, winnerTeam: null, score: { ...this.score } });
      this._broadcastState(true);
      return true;
    }
    if (a.length === 0 || b.length === 0) {
      this.winnerTeam = a.length ? 'A' : 'B';
      const surviving = this.players.find((p) => p.team === this.winnerTeam && p.alive);
      this.winnerSlot = surviving ? surviving.slot : null;
      this.over = true;
      this.overReason = reason;
      this._recordSeries();
      this._pushEvent({ kind: 'match_over', winnerSlot: this.winnerSlot, winnerTeam: this.winnerTeam, score: { ...this.score } });
      this._broadcastState(true);
      return true;
    }
    return false;
  }

  _beginTurn(isFirst = false) {
    // Skip to next alive if current is dead
    if (!this.players[this.current]?.alive) {
      this._advanceTurnIndex();
    }
    const p = this.players[this.current];
    // v1.12.3: shared range (±WIND_MAX, never 0, map windBias clamped)
    this.wind = phys.rollWind(this.map.windBias || 0);
    this.turnTime = TURN_SECONDS;
    this.turnAcc = 0;
    this.charging = false;
    this.chargePower = 0;
    this.chargeDir = 1;
    this.moveVel = 0;
    this.waitingShot = false;
    this.pendingSpawns = [];
    this.projectiles = [];
    this.shotIdleFrames = 0;
    this.endTurnQueued = false;
    this.delayAppliedThisTurn = false;
    this.turnTally = null;
    // Items lite: per-turn item modifiers expire when the turn passes
    for (const q of this.players) q.itemThisTurn = null;
    this.turnOrder = buildTurnOrder(this.players);
    if (p) {
      p.fuel = p.maxFuel;
      // Feel trickle: skip on opening turn so match_start haymakerMeter stays 0
      if (!isFirst) p.haymakerMeter = trickleHaymaker(p.haymakerMeter);
    }
    // v1.9.0: Haymaker fired with the meter now empty (or slot 2 out of ammo) → slot 1
    for (const q of this.players) {
      if (!q) continue;
      const settled = settleWeaponSlot(q);
      if (settled !== q.weaponSlot) this._setWeaponFields(q, settled);
    }
    for (const k of Object.keys(this.inputs)) {
      this.inputs[k].move = 0;
      this.inputs[k].angleDelta = 0;
      this.inputs[k].aimAngle = null;
    }
    this._pushEvent({ kind: 'turn', slot: this.current, wind: this.wind, first: !!isFirst, team: p?.team });
  }

  _setWeaponFields(p, slot) {
    const def = getWeaponDef(p.tankId, slot) || getWeaponDef(p.tankId, 1);
    p.weaponSlot = def.slot;
    p.weapon = def.weapon;
    p.weaponName = def.name;
    p.damage = def.damage;
    p.blast = def.blast;
  }

  _applyFireDelay(p, weaponDef) {
    if (this.delayAppliedThisTurn) return;
    const cost = delayCost(weaponDef || (p && p.weaponSlot));
    this.turnOrder = applyActionDelay(this.players, p.slot, cost);
    this.delayAppliedThisTurn = true;
  }

  /**
   * Wire: pass {} — end turn without firing (+PASS_DELAY). Blocked while charging
   * or after fire (waitingShot). Out-of-turn / dead / over → reject.
   * Timer expiry uses the same path with timeout:true.
   * @returns {{ ok:boolean, reason?:string, timeout?:boolean }}
   */
  pass(playerId, opts = {}) {
    const slot = this.slotOf(playerId);
    if (slot == null) return { ok: false, reason: 'not_in_match' };
    return this._pass(slot, { timeout: !!opts.timeout });
  }

  _pass(slot, opts = {}) {
    const timeout = !!opts.timeout;
    if (this.over) return { ok: false, reason: 'over', timeout };
    if (slot !== this.current) return { ok: false, reason: 'not_your_turn', timeout };
    if (this.waitingShot) return { ok: false, reason: 'after_fire', timeout };
    if (this.charging) return { ok: false, reason: 'charging', timeout };
    const p = this.players[slot];
    if (!p || !p.alive) return { ok: false, reason: 'dead', timeout };
    if (!this.delayAppliedThisTurn) {
      this.turnOrder = applyActionDelay(this.players, slot, PASS_DELAY);
      this.delayAppliedThisTurn = true;
    }
    this._pushEvent({ kind: 'pass', slot, timeout });
    this._afterShotResolve();
    // Ensure pass + turn events flush even if update() isn't mid-tick
    if (!this.over) this._broadcastState(false);
    return { ok: true, timeout };
  }

  /** @deprecated use _pass — kept name for older call sites / tests */
  _applyTimeoutDelay(slot) {
    if (this.delayAppliedThisTurn) return;
    this.turnOrder = applyActionDelay(this.players, slot, PASS_DELAY);
    this.delayAppliedThisTurn = true;
  }

  /** Skip dead current without applying delay cost (forfeit / KO mid-turn). */
  _advanceTurnIndex() {
    const { slot, turnOrder } = pickNextTurn(this.players);
    if (slot != null) this.current = slot;
    this.turnOrder = turnOrder;
  }

  _advanceTurn() {
    // If actor never fired/timed out (e.g. forfeit), still normalize + pick
    this._advanceTurnIndex();
    this._beginTurn(false);
  }

  _afterShotResolve() {
    if (this._checkWin('ko')) return;
    this._advanceTurn();
  }

  update(dt) {
    if (this.over) return;

    this.turnAcc += dt;
    while (this.turnAcc >= 1000) {
      this.turnAcc -= 1000;
      if (!this.waitingShot) {
        this.turnTime -= 1;
        if (this.turnTime <= 0) {
          const p = this.players[this.current];
          if (this.charging && p) {
            // Timeout mid-charge: same auth as fire() for Haymaker spend / ammo / slot
            const check = validateFireWeapon(p.tankId, p.weaponSlot, p.weaponSlot, p.haymakerMeter);
            const ammoOk = check.ok && !(check.slot === 2 && (p.ammo2 | 0) <= 0)
              && !itemBlocksWeapon(p.itemThisTurn, check.slot);
            if (!ammoOk) {
              // Can't Haymaker/slot2 — fall back to slot 1 rather than soft-lock the match
              p.weaponSlot = 1;
              const d1 = getWeaponDef(p.tankId, 1);
              p.weapon = d1.weapon; p.weaponName = d1.name;
              p.damage = d1.damage; p.blast = d1.blast;
              this._fireShot(p, Math.min(1, Math.max(0.05, this.chargePower)), d1);
              this._applyFireDelay(p, d1);
            } else {
              p.weaponSlot = check.slot;
              p.haymakerMeter = check.meterAfter;
              if (check.slot === 2) p.ammo2 = Math.max(0, (p.ammo2 | 0) - 1);
              p.weapon = check.def.weapon; p.weaponName = check.def.name;
              p.damage = check.def.damage; p.blast = check.def.blast;
              this._fireShot(p, Math.min(1, Math.max(0.05, this.chargePower)), check.def);
              this._applyFireDelay(p, check.def);
            }
          } else {
            // Timer expiry = PASS (PASS_DELAY); emit pass with timeout:true
            this._pass(this.current, { timeout: true });
          }
        }
      }
    }

    if (this.endTurnQueued) {
      this.endTurnDelay -= dt;
      if (this.endTurnDelay <= 0) {
        this.endTurnQueued = false;
        this.waitingShot = false;
        this._afterShotResolve();
      }
    }

    this.tickAcc += dt;
    let guard = 0;
    while (this.tickAcc >= FIXED_DT && guard++ < 5) {
      this.tickAcc -= FIXED_DT;
      this._fixedTick();
    }

    const now = Date.now();
    if (now - this.lastBroadcast > 50 || this.events.length) {
      this._broadcastState(false);
      this.lastBroadcast = now;
    }
  }

  _fixedTick() {
    for (let i = this.pendingSpawns.length - 1; i >= 0; i--) {
      const ps = this.pendingSpawns[i];
      ps.framesLeft--;
      if (ps.framesLeft <= 0) {
        if (this.waitingShot) {
          const shooter = this.players.find((q) => q && q.slot === ps.owner) || this.players[ps.owner];
          const wd = ps.wdef
            || (shooter && (getWeaponDef(shooter.tankId, shooter.weaponSlot) || getWeaponDef(shooter.tankId, 1)))
            || getWeaponDef('bulwark', 1);
          this.projectiles.push({
            x: ps.muzzle.x, y: ps.muzzle.y,
            vx: ps.shot.vx, vy: ps.shot.vy,
            owner: ps.owner,
            weapon: wd.weapon,
            damage: wd.damage,
            blast: wd.blast,
            damageMult: ps.damageMult || 1,
            tap: ps.shot.tap || 1,
            bounceVy: wd.bounceVy != null ? wd.bounceVy : 0.72,
            haymakerFx: !!wd.haymakerFx,
            weaponSlot: wd.slot,
            bounced: false, trail: [], life: 0,
          });
        }
        this.pendingSpawns.splice(i, 1);
      }
    }

    if (!this.waitingShot && !this.over) {
      this._tickControl();
    }

    this._updateProjectiles();

    for (const p of this.players) {
      if (p.hurtFlash > 0) p.hurtFlash--;
      phys.updateBodyTilt(p, this.terrain, false);
    }
  }

  _tickControl() {
    const slot = this.current;
    const p = this.players[slot];
    if (!p || !p.alive) return;
    const inp = this.inputs[slot];

    if (inp.aimAngle != null) {
      p.angle = inp.aimAngle;
      inp.aimAngle = null;
    }
    if (inp.facing === 1 || inp.facing === -1) {
      p.facing = inp.facing;
      inp.facing = null;
    }

    if (inp.angleDelta) {
      const step = inp.shift ? ANGLE_SPEED_FAST : ANGLE_SPEED;
      p.angle = Math.max(5, Math.min(85, p.angle + inp.angleDelta * step));
    }

    if (this.charging) {
      this.moveVel = 0;
      const next = phys.stepChargeOscillator(this.chargePower, this.chargeDir);
      this.chargePower = next.chargePower;
      this.chargeDir = next.chargeDir;
    } else {
      const wish = inp.move;
      const maxSp = p.moveSpeed;
      if (wish !== 0 && p.fuel > 0) {
        this.moveVel += wish * MOVE_ACCEL;
        if (this.moveVel > maxSp) this.moveVel = maxSp;
        if (this.moveVel < -maxSp) this.moveVel = -maxSp;
      } else {
        this.moveVel *= MOVE_FRICTION;
        if (Math.abs(this.moveVel) < 0.05) this.moveVel = 0;
      }
      if (this.moveVel !== 0) {
        const dir = this.moveVel > 0 ? 1 : -1;
        const ok = tryMove(p, dir, Math.abs(this.moveVel), this.terrain);
        if (!ok) this.moveVel = 0;
      }
    }
  }

  _updateProjectiles() {
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const pr = this.projectiles[i];
      pr.life++;
      ({ x: pr.x, y: pr.y, vx: pr.vx, vy: pr.vy, wdv: pr.wdv } = stepBallistic(pr.x, pr.y, pr.vx, pr.vy, this.wind, pr.wdv));
      pr.trail.push({ x: pr.x, y: pr.y });
      if (pr.trail.length > 18) pr.trail.shift();

      if (pr.x < -40 || pr.x > this.worldW + 40 || pr.y > VIEW_H + 80) {
        this.projectiles.splice(i, 1);
        continue;
      }

      const gy = groundY(this.terrain, pr.x);
      if (pr.y >= gy) {
        if (pr.weapon === 'bounce' && !pr.bounced) {
          pr.bounced = true;
          pr.y = gy - 2;
          const bvy = pr.bounceVy != null ? pr.bounceVy : 0.72;
          pr.vy = -Math.abs(pr.vy) * bvy;
          pr.vx *= 0.85;
          continue;
        }
        this._explodeAt(pr.x, gy, pr.blast, pr.damage, pr.owner, pr.damageMult, {
          bounces: pr.bounced ? 1 : 0, tap: pr.tap, weaponSlot: pr.weaponSlot,
        });
        this.projectiles.splice(i, 1);
        continue;
      }

      for (const p of this.players) {
        if (!p.alive) continue;
        if (p.slot === pr.owner && pr.life < 12) continue;
        // Skip teammate direct hits when FF is off (blast still applies with 0 dmg)
        const owner = this.players[pr.owner];
        if (owner && p.team === owner.team && p.slot !== pr.owner) continue;
        if (isDirectHit(p, pr.x, pr.y)) {
          // Shell touched this tank's body → CRITICAL!! (label only, same damage)
          this._explodeAt(pr.x, pr.y, pr.blast, pr.damage, pr.owner, pr.damageMult, {
            directSlot: p.slot, bounces: pr.bounced ? 1 : 0, tap: pr.tap, weaponSlot: pr.weaponSlot,
          });
          this.projectiles.splice(i, 1);
          break;
        }
      }
    }

    if (this.waitingShot && this.projectiles.length === 0 && this.pendingSpawns.length === 0) {
      this.shotIdleFrames++;
      if (this.shotIdleFrames > 35 && !this.endTurnQueued) {
        this.endTurnQueued = true;
        this.endTurnDelay = 550;
      }
    } else {
      this.shotIdleFrames = 0;
    }
  }

  _pushEvent(ev) {
    this.events.push({ ...ev, t: Date.now() });
    if (this.events.length > 40) this.events.shift();
  }

  _teamAliveCounts() {
    return {
      A: this._aliveOnTeam('A').length,
      B: this._aliveOnTeam('B').length,
    };
  }

  snapshot(fullTerrain = false) {
    const terrainSample = [];
    for (let x = 0; x < this.worldW; x += 2) {
      terrainSample.push(Math.round(this.terrain[x] * 10) / 10);
    }
    this._tallyScore();
    const events = this.events.splice(0, this.events.length);
    const series = this.room && this.room.series ? { ...this.room.series } : null;

    return {
      type: 'state',
      matchId: this.id,
      code: this.code,
      mode: this.modeId,
      mapId: this.mapId,
      mapName: this.map.name,
      worldW: this.worldW,
      over: this.over,
      overReason: this.overReason,
      winnerSlot: this.winnerSlot,
      winnerTeam: this.winnerTeam,
      current: this.current,
      wind: this.wind,
      turnTime: this.turnTime,
      waitingShot: this.waitingShot,
      charging: this.charging,
      chargePower: Math.round(this.chargePower * 1000) / 1000,
      chargeDir: this.chargeDir,
      seed: this.seed,
      teamAlive: this._teamAliveCounts(),
      score: { ...this.score },
      series,
      turnOrder: this.turnOrder || buildTurnOrder(this.players),
      delayPreview: delayPreview(this.players[this.current]),
      terrainSample,
      terrainStride: 2,
      players: this.players.map((p) => ({
        slot: p.slot,
        team: p.team,
        tankId: p.tankId,
        name: p.name,
        displayName: p.displayName,
        x: Math.round(p.x * 10) / 10,
        y: Math.round(p.y * 10) / 10,
        facing: p.facing,
        angle: Math.round(p.angle * 10) / 10,
        hp: p.hp,
        maxHp: p.maxHp,
        fuel: Math.round(p.fuel * 10) / 10,
        maxFuel: p.maxFuel,
        weapon: p.weapon,
        weaponName: p.weaponName,
        weaponSlot: p.weaponSlot,
        selectedWeapon: p.weaponSlot, // Feel HUD alias
        ammo2: p.ammo2 | 0,
        haymakerMeter: p.haymakerMeter | 0,
        delay: p.delay | 0,
        itemsUsed: { ...p.itemsUsed },
        itemThisTurn: p.itemThisTurn || null,
        lastAngle: p.lastAngle,
        color: p.color,
        accent: p.accent,
        teamColor: p.teamColor,
        hurtFlash: p.hurtFlash,
        lastHitBy: p.lastHitBy,
        alive: p.alive,
      })),
      projectiles: this.projectiles.map((pr) => ({
        x: Math.round(pr.x * 10) / 10,
        y: Math.round(pr.y * 10) / 10,
        vx: pr.vx,
        vy: pr.vy,
        owner: pr.owner,
        weapon: pr.weapon,
        tap: pr.tap || 1,
        life: pr.life,
        trail: pr.trail.slice(-8).map((t) => ({ x: Math.round(t.x), y: Math.round(t.y) })),
      })),
      events,
    };
  }

  _broadcastState(forceFull) {
    this.broadcast(this.snapshot(forceFull));
  }

  startPayload(forPlayerId, extras = {}) {
    const slot = this.slotOf(forPlayerId);
    return {
      ...this.snapshot(true),
      type: 'match_start',
      yourSlot: slot,
      matchId: this.id,
      code: this.code,
      seed: this.seed,
      mode: this.modeId,
      mapId: this.mapId,
      mapName: this.map.name,
      friendlyFire: 'off',
      ...extras,
    };
  }
}

module.exports = { Match, TEAM_COLORS, AMMO2_START };
