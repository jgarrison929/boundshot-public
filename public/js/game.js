/**
 * Boundshot — turn-based multiplayer artillery game.
 * Original art/SFX.
 */
import { TANKS, getTank, drawTankSprite } from './tanks.js';
import {
  HAYMAKER_COST, haymakerMeterMax, HAYMAKER_METER_START,
  normalizeSlot, getWeaponDef, buildShotPlan, listSlots,
  canFireHaymaker, spendHaymaker, chargeHaymaker, trickleHaymaker,
  delayCost, applyActionDelay, pickNextTurn, buildTurnOrder, delayPreview,
  PASS_DELAY, DELAY_COST_TIMEOUT, planBlastDamage, BLAST_PAD, settleWeaponSlot, ENCORE_DELAY,
  blastTerrainShape,
} from './weapons.js';
import { raiseMound, stepBallistic, rollWind, WIND_MAX, WIND_SCALE } from './physics.js';
import {
  ITEM_DELAY, ITEM_IDS, ITEMS, freshItemsUsed, canUseItem, applyItemUse, itemDelayCost,
  applyItemToShotPlan, chooseCpuItem, normalizeItemId, shotDamageMult, itemBlocksWeapon,
  ENCORE_SECOND_MULT,
} from './items.js';
import {
  createTurnTally, recordBlastHits, popupsForHitEvent, isDirectHit,
  POPUP_LIFE_MS, POPUP_MAX,
} from './combat.js';
import { sfx, setMuted, isMuted, startMusic, unlockAudio, getCueLog, clearCueLog } from './audio.js';
import { NetClient, loadDisplayName, saveDisplayName, loadResumeSession, clearResumeSession } from './net.js';
import { createScore, tallyKOs, scoreView } from './score.js';
import { MAPS, MODES, getMap, getMode, generateMapTerrain, spawnXForSlot, teamOfSlot, drawMapThumb } from './maps.js';

// ---------- DOM ----------
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const W = 1280;
const H = 720;
canvas.width = W;
canvas.height = H;

const $ = (id) => document.getElementById(id);
const screenTitle = $('screen-title');
const screenPick = $('screen-pick');
const screenOver = $('screen-over');
const hud = $('hud');
const powerBarWrap = $('power-bar-wrap');
const powerFill = $('power-fill');
const muteBtn = $('btn-mute');

// ---------- Constants ----------
const GRAVITY = 0.245;
const MAX_POWER = 22;
/** Soft horizontal launch cap — flat max-power shots arc instead of laser off-map. */
const MAX_HORIZ_VX = 15;
const HORIZ_VX_KEEP = 0.25; // retain this fraction of excess |vx| above the soft cap
const TURN_SECONDS = 40;
const WORLD = { w: 1400, h: 720 };
const FIXED_DT = 1000 / 60; // ms — one physics/input tick
// ~1.1s one-way base; end-easing stretches full up+down into ~2.2–2.5s wall-clock
const CHARGE_HALF_MS = 1100;
const ANGLE_SPEED = 1.0; // deg per tick (fine)
const ANGLE_SPEED_FAST = 3.0; // deg per tick with Shift
const MOVE_ACCEL = 0.18; // approach moveSpeed per tick
const MOVE_FRICTION = 0.55; // idle slowdown factor per tick
const MUZZLE_LEN = 22; // must match tanks.js barrel length
const TANK_FOOT = 12; // y offset above groundY
const MAX_CLIMB = 18; // max uphill delta per move step (px)
const MAX_DROP = 36; // max downhill delta per move step (px)
const FUEL_PER_PX = 0.22; // fuel drained per pixel traveled
const TANK_HALF_W = 18; // chassis half-width for slope sampling
const TILT_SMOOTH = 0.22; // body tilt lerp per tick
const MAX_TILT_DEG = 55;
const RESCUE_RADIUS = 160;
const RESCUE_STEP = 4;
const RESCUE_MIN_DEPTH = 36;
const PIT_HORIZON = 280;
const PIT_BURIED_DEPTH = 64;
const PIT_ESCAPE_RANGE = 300;
const PIT_ESCAPE_STEP = 4;

// ---------- State ----------
let state = 'title'; // title | pick | playing | over
let mode = 'ai'; // ai | hotseat | online
let pickStep = 0; // 0 = p1, 1 = p2 (hotseat)
let selectedP1 = null;
let selectedP2 = null;

let terrain = null; // Float32Array heights, length WORLD.w
let players = [];
let current = 0;
let delayAppliedThisTurn = false;
let turnOrder = [];
let lastDelayPreview = 0;
let wind = 0;
let projectiles = [];
let particles = [];
let floatingTexts = [];
let explosions = [];
let camera = { x: 0, y: 0, shake: 0, follow: null };

/** Screen-shake amplitude from blast radius (+ optional hit weight). */
function shakeForBlast(blast = 40, hitWeight = 0) {
  const base = (blast || 40) * 0.28 + (hitWeight || 0) * 0.04;
  camera.shake = Math.max(camera.shake || 0, Math.min(26, 6 + base));
}

/** Readable floating damage / status text. */
function pushFloat(x, y, text, opts = {}) {
  const {
    life = 55,
    color = '#ff4d6a',
    size = 16,
    vy = 0.75,
    outline = true,
  } = opts;
  floatingTexts.push({ x, y, text, life, color, size, vy, outline });
}

function pushDamageFloat(x, y, dmg) {
  const heavy = dmg >= 280;
  const mid = dmg >= 160;
  pushFloat(x, y - (heavy ? 6 : 0), `-${dmg}`, {
    life: heavy ? 78 : mid ? 64 : 52,
    color: heavy ? '#ffe066' : mid ? '#ff7a90' : '#ff4d6a',
    size: heavy ? 28 : mid ? 22 : 17,
    vy: heavy ? 1.05 : mid ? 0.9 : 0.72,
  });
}

let keys = Object.create(null);
let charging = false;
let chargePower = 0;
let turnTime = TURN_SECONDS;
let turnAcc = 0;
let waitingShot = false;
let winner = null;
// Slice 4 team score: server snapshot online; shared tallyKOs in the local sim.
let matchScore = createScore();
let scoreCredited = new Set();
let matchSeries = null; // online in-room series { A, B, draws, games } (null locally)
let animId = 0;
let lastTs = 0;
let aiThinking = false;
let aiPlan = null;
let aiTimerId = null; // pending scheduleAI timeout
let aiTurnEpoch = 0; // bump to invalidate stale scheduleAI callbacks
let aiTurnStartedAt = 0; // performance.now() when CPU turn began
const AI_IDLE_LIMIT_MS = 12000; // force action if CPU idle this long with no shot
let messageBanner = '';
let messageTimer = 0;
let dragAim = null; // {sx,sy,ax,ay} mouse/touch aim
let spaceHeld = false;
let spaceArmed = true; // require Space up after fire / cancel before re-charge
let chargeDir = 1; // +1 rising, -1 falling (oscillating meter)
let lastChargeTickBucket = -1; // for charge tick SFX
let pendingSpawns = []; // delayed Twin Pop interval ids
let keyboardAimUntil = 0; // ignore pointer aim briefly after keyboard angle
let moveVel = 0; // signed horizontal move velocity for current tank
let physicsAcc = 0; // accumulate real dt into fixed ticks
let lastFiredPreview = null; // ghost arc shown while the shot flies
let blastLog = []; // recent local explosions {x,y,blast,owner,current,hits} (tests)
let aiShotLog = []; // recent CPU shots: plan vs fire position/tilt + predicted landing (tests)
let aiShotPlanX = null; // x the CPU solved its current shot from
let aiShotPlanTilt = null; // fire tilt the CPU solved its current shot with
let turnTally = null; // combat popups: local per-turn hit tally (shared/combat.js)
let lastPassSlot = null; // delay-rail PASS tag: who last passed (slice 3)
let bannerHoldUntil = 0; // performance.now(): PASS / Time up banners must stay readable (v1.10.1)
const PASS_BANNER_HOLD_MS = 800;
let pendingTurnBanner = null; // { text, frames } queued behind a held PASS banner
let pendingTurnBannerTimer = 0;
// v1.10.1 banner / MOVE gauge layout (see bannerCanvasY / layoutMoveGauge)
const BANNER_W = 320; // canvas units
const BANNER_H = 36;
const BANNER_GAP_CSS = 6; // CSS px between wind/turn panel bottom and banner top
const BANNER_FALLBACK_Y = 118;
let bannerYCache = null; // canvas-space y; null → re-measure
let moveGaugeLayoutDirty = true;
let moveGaugeLayoutAt = 0;
const MOVE_GAUGE_OBSTACLES = '#weapon-row .weapon-btn, #item-row .item-btn, .aim-readout, #controls-hint, #touch-pad .touch-btn, #touch-pad .touch-item';
let hitLog = []; // recent hit events rendered (local + online) — tests
const popupEls = new Map(); // popup key → { el, timer, born }

// ---------- Online ----------
let net = null;
let onlineSlot = 0;
let onlineRoom = null; // last room payload
let onlineSelectedTank = null;
let onlineStatusText = '';
let pendingRoomCode = null; // from ?room=
let onlineInputSeq = 0;
let lastOnlineInputSent = 0;
let lobbyMode = '1v1';
let lobbyMapId = 'meadows';
let matchMode = '1v1';
let matchMapId = 'meadows';
let matchMapName = 'Rolling Meadows';
let worldW = WORLD.w;
let touchUIWanted = false; // on-screen pads: coarse/touch/narrow
let touchFireHeld = false; // virtual FIRE button held
let mobileHintDismissed = false;
let mobileHintHideTimer = 0;
let loadedBuild = null; // {version, commit, builtAt} from page load
let updateBannerDismissed = false;

// Expose for smoke tests
window.__boundshot = {
  getScore: () => ({ score: { ...matchScore }, series: matchSeries ? { ...matchSeries } : null, view: currentScoreView() }),
  getState: () => state,
  getPlayers: () => players,
  getTerrain: () => terrain,
  groundSlopeDeg: (x) => groundSlopeDeg(x),
  worldAimDeg: (pl) => worldAimDeg(pl || players[current]),
  launchVelocity: (pl, power01) => launchVelocity(pl || players[current], power01 == null ? 0.55 : power01),
  getCurrent: () => current,
  getWind: () => wind,
  isWaiting: () => waitingShot,
  isCharging: () => charging,
  getCharge: () => chargePower,
  getHaymakerMeter: (slot) => players[slot ?? current]?.haymakerMeter ?? 0,
  getDelay: (slot) => players[slot ?? current]?.delay ?? 0,
  getTurnOrder: () => turnOrder.slice(),
  getDelayPreview: () => lastDelayPreview,
  delayCost,
  // Items lite (slice 1)
  ITEM_DELAY,
  ITEM_IDS: ITEM_IDS.slice(),
  useItem: (id) => useLocalItem(id),
  getItems: (slot) => {
    const p = players[slot ?? current];
    return p ? { itemsUsed: { ...(p.itemsUsed || {}) }, itemThisTurn: p.itemThisTurn || null } : null;
  },
  setHp: (hp, slot) => {
    const p = players[slot ?? current];
    if (!p) return false;
    p.hp = Math.max(1, Math.min(p.maxHp, hp | 0));
    return true;
  },
  /** Test-only: run the CPU item brain for slot (no fire). */
  cpuItemChoice: (slot, likelyHit) => chooseCpuItem(players[slot ?? current], { likelyHit: !!likelyHit }),

  getSelectedWeapon: (slot) => {
    const p = players[slot ?? current];
    return p?.weaponSlot ?? p?.selectedWeapon ?? 1;
  },
  selectWeapon: (slot) => selectLocalWeapon(slot),
  getWeaponDef,
  canFireHaymaker,
  HAYMAKER_COST,
  activeWeaponDef: (slot) => {
    const p = players[slot ?? current];
    return p ? activeWeaponDef(p) : null;
  },
  setHaymakerMeter: (meter, playerSlot) => {
    const target = players[playerSlot != null ? playerSlot : current];
    if (!target) return;
    target.haymakerMeter = Math.max(0, Math.min(100, meter | 0));
  },
  getProjectiles: () => projectiles.map((pr) => ({ x: pr.x, y: pr.y, vx: pr.vx, vy: pr.vy, life: pr.life, trail: pr.trail.map((t) => ({ x: t.x, y: t.y })) })),
  previewPath: (power01) => {
    const p = players[current];
    if (!p) return [];
    return simulateTrajectory(p, power01 == null ? (charging ? chargePower : 0.55) : power01, 200);
  },
  forceFire: (angle, power) => {
    const p = players[current];
    if (!p || waitingShot || state !== 'playing') return false;
    p.angle = angle;
    fireShot(p, Math.max(0.05, Math.min(1, power)));
    return true;
  },
  PASS_DELAY,
  passTurn: (opts) => passTurn(opts || {}),
  getLastPassSlot: () => lastPassSlot,
  /** v1.10.1: message banner rect in CSS px (positioned from .hud-center bottom). */
  getBannerRect: () => bannerCssRect(),
  relayoutHud: () => { invalidateHudLayout(); layoutMoveGauge(true); return bannerCanvasY(); },
  getFuel: (slot) => {
    const pl = players[slot ?? current];
    return pl ? { fuel: pl.fuel, maxFuel: pl.maxFuel } : null;
  },
  smartFire: () => {
    const p = players[current];
    if (!p || waitingShot || state !== 'playing') return false;
    const foe = players.find((o) => o.slot !== p.slot && o.alive);
    if (!foe) return false;
    const best = findAIShot(p, foe);
    if (!best) return passTurn({ cpu: true });
    noteAIShotPlan(p);
    p.facing = best.facing;
    p.angle = best.angle;
    aiThinking = false;
    aiPlan = null;
    fireShot(p, best.power);
    return true;
  },
  skipToPlaying: (m = 'ai') => {
    mode = m;
    selectedP1 = 'heavy';
    selectedP2 = 'bulwark';
    startMatch();
  },
  getChargeDir: () => chargeDir,
  getChargeHalfMs: () => CHARGE_HALF_MS,
  getBallistics: () => ({
    gravity: GRAVITY,
    windScale: WIND_SCALE,
    maxPower: MAX_POWER,
    maxHorizVx: MAX_HORIZ_VX,
    horizVxKeep: HORIZ_VX_KEEP,
  }),
  getLastFiredPreview: () => (lastFiredPreview ? lastFiredPreview.map((p) => ({ x: p.x, y: p.y })) : null),
  setWind: (w) => { wind = Math.max(-WIND_MAX, Math.min(WIND_MAX, Math.round(w))); updateWindHud(); },
  /** Test helper: spawn damage float + shake + hurt flash on slot. */
  forceHitFx: (slot = 1, dmg = 320) => {
    const p = players[slot] || players.find((x) => x && x.alive && x.slot !== current);
    if (!p) return false;
    p.hurtFlash = dmg >= 280 ? 28 : 18;
    sfx.hit(dmg >= 250);
    shakeForBlast(70, dmg);
    pushDamageFloat(p.x, p.y - 30, dmg);
    return true;
  },
  getFloating: () => floatingTexts.map((f) => ({ ...f })),
  getShake: () => camera.shake,
  cancelCharge: () => cancelCharge(),
  cancelShot: () => cancelShotInFlight(),
  handleCancel: () => handleCancel(),
  getMode: () => mode,
  getAiThinking: () => aiThinking,
  getAiPlan: () => (aiPlan ? { ...aiPlan } : null),
  getPendingSpawns: () => pendingSpawns.length,
  /** Recent local explosions with per-victim damage (damage-target regression). */
  getBlastLog: () => blastLog.map((b) => ({ ...b, hits: b.hits.map((h) => ({ ...h })) })),
  clearBlastLog: () => { blastLog = []; },
  /** Recent CPU shots: where the AI solved vs where it fired from. */
  getAiShotLog: () => aiShotLog.map((a) => ({ ...a })),
  getLastAiStats: () => (lastAiStats ? { ...lastAiStats } : null),
  clearAiShotLog: () => { aiShotLog = []; },
  /** Test-only: move the turn index mid-volley (pending spawns must keep their shooter). */
  _forceCurrent: (slot) => { if (players[slot]) current = slot; return current; },
  /** Test-only (slice 5): would a landing at sim {x,y,selfDist} bury/wall in slot's CPU? */
  aiShotBuriesSelf: (slot, sim) => aiShotBuriesSelf(players[slot ?? current], sim),
  /** Test-only (v1.12.0): full-turn burial check for slot firing angle/power/facing. */
  aiTurnBuriesSelf: (slot, angle, power, facing) => aiTurnBuriesSelf(players[slot ?? current], angle, power, facing),
  /** Test-only (slice 5): impact shape for slot's weapon slot { carve, mound }. */
  blastShapeFor: (slot, weaponSlot) => {
    const d = getWeaponDef(players[slot]?.tankId, weaponSlot);
    return blastTerrainShape(d || 'shell', d?.blast || 40);
  },
  /** Test-only: ask the CPU brain for a shot from slot's current spot (no fire). */
  planAIShot: (slot) => {
    const p = players[slot ?? current];
    if (!p) return null;
    const foe = players.find((o) => o.slot !== p.slot && o.alive && o.hp > 0);
    if (!foe) return null;
    const plan = findAIShot(p, foe);
    if (!plan) return null;
    // Infinity (off-map landing) doesn't survive JSON; report a large finite distance
    return { ...plan, selfDist: Number.isFinite(plan.selfDist) ? plan.selfDist : 1e9, fireTilt: aiFireTilt(p) };
  },
  getTurnTime: () => turnTime,
  forceAIAction: () => forceAIAction(),
  /** Test helper: force live AI plan power (repro charge hang). */
  _patchAiPower: (pow) => {
    if (!aiPlan) return false;
    aiPlan.power = pow;
    return true;
  },
  setTurnTime: (s) => { turnTime = Math.max(0, Math.min(TURN_SECONDS, Number(s) || 0)); },
  /** Start local vs-AI with explicit tanks + map (test helper). */
  startAiMatch: (opts = {}) => {
    mode = 'ai';
    selectedP1 = opts.p1 || 'heavy';
    selectedP2 = opts.p2 || 'bounce';
    matchMapId = opts.mapId || 'meadows';
    startMatch();
  },
  getOnlineSlot: () => onlineSlot,
  getOnlineRoom: () => onlineRoom,
  getNet: () => net,
  wantsTouchUI: () => touchUIWanted,
  refreshTouchUI: () => refreshTouchUI(),
  isAimingUi: () => document.body.classList.contains('aiming'),
  getCamera: () => ({ x: camera.x, follow: camera.follow, shake: camera.shake }),
  touchCamBiasFrac: (follow) => touchCamBiasFrac(follow || players[current]),
  dismissMobileHint: () => dismissMobileHint(true),
  getLoadedBuild: () => loadedBuild,
  getBuildLabel: () => formatBuildLabel(loadedBuild),
  pollVersionNow: () => pollVersion(true),
  simulateRemoteBuild: (info) => {
    // Test helper: pretend server reported a different build
    if (!loadedBuild) loadedBuild = { version: '0.0.0', commit: 'local', builtAt: '' };
    return handleRemoteBuild(info || { version: '9.9.9', commit: 'deadbeef', builtAt: new Date().toISOString() });
  },
  isTouchFireHeld: () => touchFireHeld,
  isOnline: () => mode === 'online',
  getMatchMode: () => matchMode,
  getMapId: () => matchMapId,
  getMapName: () => matchMapName,
  getWorldW: () => worldW,
  getTeamAlive: () => ({
    A: players.filter((p) => p.team === 'A' && p.alive).length,
    B: players.filter((p) => p.team === 'B' && p.alive).length,
  }),
  findBestLedge: (x, r) => findBestLedge(x, r),
  isTrappedInPit: (x) => isTrappedInPit(x),
  settlePlayerSlot: (slot) => {
    const p = players[slot];
    if (!p) return null;
    return settlePlayer(p);
  },
  digPit: (cx, halfW, depth) => {
    if (!terrain) return false;
    const x0 = Math.max(0, Math.floor(cx - halfW));
    const x1 = Math.min(terrain.length - 1, Math.ceil(cx + halfW));
    for (let x = x0; x <= x1; x++) {
      terrain[x] = Math.min(H - 8, terrain[x] + depth);
    }
    // Steepen lips so climb is blocked
    const lip = 10;
    for (let i = 0; i < lip; i++) {
      const t = (i + 1) / lip;
      if (x0 - 1 - i >= 0) terrain[x0 - 1 - i] = Math.min(H - 8, terrain[x0] * (1 - t) + terrain[x0 - 1 - i] * t);
      if (x1 + 1 + i < terrain.length) terrain[x1 + 1 + i] = Math.min(H - 8, terrain[x1] * (1 - t) + terrain[x1 + 1 + i] * t);
    }
    return true;
  },
  getMessageBanner: () => messageBanner,
  // Combat popups (slice 2)
  ENCORE_DELAY,
  ENCORE_SECOND_MULT,
  getHitLog: () => hitLog.map((h) => ({ ...h })),
  clearHitLog: () => { hitLog = []; },
  /** Visible popup stack, top → bottom: [{ key, type, text, value, rect }] */
  getPopups: () => [...document.querySelectorAll('#combat-popups .cpop')].map((el) => {
    const r = el.getBoundingClientRect();
    return {
      key: el.dataset.key, type: el.dataset.type,
      text: el.querySelector('.cpop-text')?.textContent || '',
      value: el.querySelector('.cpop-value')?.textContent || '',
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      fontPx: parseFloat(getComputedStyle(el.querySelector('.cpop-text')).fontSize) || 0,
    };
  }),
  /** Test-only: render a hit event (local path). */
  showHitEvent: (ev) => showHitEvent(ev),
  /** Test-only: feed server snapshot events through the online handler. */
  applyNetEvents: (events) => handleNetEvents(events),
  clearPopups: () => clearCombatPopups(),
  getCueLog: () => getCueLog(),
  clearCueLog: () => clearCueLog(),
  isMuted: () => isMuted(),
  setMuted: (m) => { setMuted(!!m); return isMuted(); },
  /** Test-only: place a tank (x on the ground) for deterministic shots. */
  placeTank: (slot, x) => {
    const p = players[slot];
    if (!p || !terrain) return false;
    p.x = Math.max(30, Math.min(terrain.length - 30, x));
    stickToGround(p);
    updateBodyTilt(p, true);
    return true;
  },
  /** Test-only: drop a projectile owned by ownerSlot straight onto a point (bypasses aim). */
  dropShell: (ownerSlot, x, y, opts = {}) => {
    const owner = players[ownerSlot];
    if (!owner) return false;
    const wdef = getWeaponDef(owner.tankId || owner.def?.id || 'bulwark', opts.slot || 1);
    if (!turnTally || turnTally.ownerSlot !== ownerSlot) turnTally = createTurnTally(ownerSlot, owner.x, worldW || WORLD.w);
    waitingShot = true;
    projectiles.push({
      x, y, vx: opts.vx || 0, vy: opts.vy != null ? opts.vy : 2,
      owner: ownerSlot, weapon: wdef.weapon, damage: wdef.damage, blast: wdef.blast,
      damageMult: opts.damageMult || 1, tap: opts.tap || 1,
      bounceVy: wdef.bounceVy != null ? wdef.bounceVy : 0.72, haymakerFx: false, weaponSlot: wdef.slot,
      bounced: !!opts.bounced, trail: [], life: 20,
    });
    return true;
  },
};


// ---------- Terrain ----------
function generateTerrain(seed = Date.now(), mapId = matchMapId || 'meadows') {
  const { terrain, map } = generateMapTerrain(mapId, seed);
  matchMapId = map.id;
  matchMapName = map.name;
  worldW = terrain.length;
  WORLD.w = worldW;
  return terrain;
}

function flatten(h, start, width, soft) {
  let sum = 0;
  for (let i = 0; i < width; i++) sum += h[start + i];
  const avg = sum / width;
  for (let i = 0; i < width; i++) {
    const edge = Math.min(i, width - 1 - i);
    const t = Math.min(1, edge / soft);
    h[start + i] = h[start + i] * (1 - t) + avg * t;
  }
}

function groundY(x) {
  if (!terrain) return H * 0.7;
  const w = terrain.length || worldW || WORLD.w;
  const clamped = Math.max(0, Math.min(w - 1, x));
  const x0 = Math.floor(clamped);
  const x1 = Math.min(w - 1, x0 + 1);
  const t = clamped - x0;
  return terrain[x0] * (1 - t) + terrain[x1] * t;
}

/** Local ground slope deg (canvas + = clockwise / downhill-right). */
function groundSlopeDeg(x, halfW = TANK_HALF_W) {
  if (!terrain) return 0;
  const w = terrain.length || worldW || WORLD.w;
  const xL = Math.max(0, Math.min(w - 1, x - halfW));
  const xR = Math.max(0, Math.min(w - 1, x + halfW));
  const yL = groundY(xL);
  const yR = groundY(xR);
  const dx = xR - xL;
  if (Math.abs(dx) < 0.001) return 0;
  let deg = (Math.atan2(yR - yL, dx) * 180) / Math.PI;
  if (deg > MAX_TILT_DEG) deg = MAX_TILT_DEG;
  if (deg < -MAX_TILT_DEG) deg = -MAX_TILT_DEG;
  return deg;
}

/** Smooth chassis tilt to match terrain. snap=true after spawn/crater. */
function updateBodyTilt(p, snap = false) {
  const target = groundSlopeDeg(p.x);
  if (p.tilt == null || snap) {
    p.tilt = target;
  } else {
    p.tilt += (target - p.tilt) * TILT_SMOOTH;
    if (Math.abs(target - p.tilt) < 0.05) p.tilt = target;
  }
  return p.tilt;
}

/** Body-relative aim → world elevation (deg). Downhill leans the shot with the slope. */
function worldAimDeg(p) {
  return (p.angle || 0) - (p.facing || 1) * (p.tilt || 0);
}

/** Shared muzzle spawn — body-relative aim; world direction follows chassis tilt. */
function muzzlePoint(p) {
  const tilt = ((p.tilt || 0) * Math.PI) / 180;
  const rad = (worldAimDeg(p) * Math.PI) / 180;
  const tx = p.x + 10 * Math.sin(tilt);
  const ty = p.y - 10 * Math.cos(tilt);
  return {
    x: tx + p.facing * Math.cos(rad) * MUZZLE_LEN,
    y: ty - Math.sin(rad) * MUZZLE_LEN,
  };
}

function launchVelocity(p, power01) {
  const rad = (worldAimDeg(p) * Math.PI) / 180;
  const speed = power01 * MAX_POWER;
  let vx = p.facing * Math.cos(rad) * speed;
  const vy = -Math.sin(rad) * speed;
  // Soft-cap horizontal so low-angle max power still arcs on a typical map
  const ax = Math.abs(vx);
  if (ax > MAX_HORIZ_VX) {
    vx = Math.sign(vx) * (MAX_HORIZ_VX + (ax - MAX_HORIZ_VX) * HORIZ_VX_KEEP);
  }
  return { vx, vy };
}

// One ballistic tick: stepBallistic from ./physics.js (shared with the server; v1.12.3 wind drift cap).

/** Simulate dotted aim path with the live integrator. */
function simulateTrajectory(p, power01, maxSteps = 160) {
  const m = muzzlePoint(p);
  let { vx, vy } = launchVelocity(p, power01);
  let x = m.x;
  let y = m.y;
  let wdv = 0;
  const pts = [{ x, y }];
  for (let i = 0; i < maxSteps; i++) {
    ({ x, y, vx, vy, wdv } = stepBallistic(x, y, vx, vy, wind, wdv));
    pts.push({ x, y });
    if (x < -60 || x > (worldW || WORLD.w) + 60 || y > H + 100) break;
    if (y >= groundY(x)) break;
  }
  return pts;
}

function carveCircle(cx, cy, r) {
  const x0 = Math.max(0, Math.floor(cx - r - 1));
  const x1 = Math.min((terrain?.length || WORLD.w) - 1, Math.ceil(cx + r + 1));
  for (let x = x0; x <= x1; x++) {
    const dx = x - cx;
    const under = r * r - dx * dx;
    if (under < 0) continue;
    const half = Math.sqrt(under);
    const cTop = cy - half;
    const cBot = cy + half;
    const surf = terrain[x];
    // Heightmap Y grows downward: digging increases surface Y.
    if (cTop <= surf + 2 && cBot > surf) {
      terrain[x] = Math.min(H - 8, Math.max(surf, cBot));
    }
  }
}

/**
 * Slice 5: crater (default) or dirt mound (Strider terrain-builder) for an impact.
 * Shared shape rule (weapons.js blastTerrainShape) + physics.js raiseMound, same as server.
 */
function blastShapeFor(ownerSlot, weaponSlot, blast) {
  const owner = players.find((q) => q && q.slot === ownerSlot);
  const def = owner && weaponSlot != null ? getWeaponDef(owner.tankId || owner.def?.id, weaponSlot) : null;
  return blastTerrainShape(def || 'shell', blast);
}

function applyBlastTerrain(x, y, blast, ownerSlot, weaponSlot) {
  const shape = blastShapeFor(ownerSlot, weaponSlot, blast);
  if (shape.carve > 0) carveCircle(x, y, shape.carve);
  if (shape.mound > 0) raiseMound(terrain, x, y, shape.mound, players);
}

// ---------- Players ----------
function makePlayer(slot, tankId, isAI) {
  const def = getTank(tankId);
  const map = getMap(matchMapId || 'meadows');
  const teamSize = 1;
  const team = teamOfSlot(slot, teamSize);
  const x = spawnXForSlot(map, slot, teamSize);
  const y = groundY(x) - TANK_FOOT;
  return {
    slot,
    team,
    teamColor: team === 'A' ? '#4da3ff' : '#ff6b6b',
    def,
    isAI: !!isAI,
    name: isAI ? `CPU · ${def.name}` : `P${slot + 1} · ${def.name}`,
    x,
    y,
    vx: 0,
    facing: team === 'A' ? 1 : -1,
    angle: 45,
    tilt: 0,
    hp: def.hp,
    maxHp: def.hp,
    fuel: def.fuel,
    maxFuel: def.fuel,
    tankId: def.id,
    weapon: def.weapon,
    weaponSlot: 1,
    selectedWeapon: 1,
    ammo2: 2,
    haymakerMeter: HAYMAKER_METER_START,
    delay: 0,
    itemsUsed: freshItemsUsed(), // Items lite: true = spent this match
    itemThisTurn: null,
    lastAngle: null,
    hurtFlash: 0,
    alive: true,
    lastHitBy: null,
  };
}

/** Snap tank to heightmap without lateral teleport. */
function stickToGround(p) {
  const w = terrain ? terrain.length : worldW || WORLD.w;
  p.y = groundY(p.x) - TANK_FOOT;
  updateBodyTilt(p, false);
  if (p.y > H - 5 || p.x < 10 || p.x > w - 10) {
    p.hp = 0;
    p.alive = false;
  }
}

/** Highest ledge near x (lowest Y); closest column among near-ties. */
function findBestLedge(x, radius = RESCUE_RADIUS) {
  const w = terrain?.length || worldW || WORLD.w;
  let bestY = groundY(x);
  for (let d = -radius; d <= radius; d += RESCUE_STEP) {
    const nx = Math.max(30, Math.min(w - 30, x + d));
    const gy = groundY(nx);
    if (gy < bestY) bestY = gy;
  }
  let bestX = x;
  let bestDist = Infinity;
  for (let d = -radius; d <= radius; d += RESCUE_STEP) {
    const nx = Math.max(30, Math.min(w - 30, x + d));
    const gy = groundY(nx);
    if (gy <= bestY + 3) {
      const dist = Math.abs(nx - x);
      if (dist < bestDist) {
        bestDist = dist;
        bestX = nx;
      }
    }
  }
  return { bestX, bestY, depth: groundY(x) - bestY };
}

function canWalkToHeight(startX, targetY, maxDist = PIT_ESCAPE_RANGE) {
  const w = terrain?.length || worldW || WORLD.w;
  for (const dir of [-1, 1]) {
    let x = startX;
    let y = groundY(startX);
    let dist = 0;
    while (dist < maxDist) {
      if (y <= targetY) return true;
      const nx = x + dir * PIT_ESCAPE_STEP;
      if (nx < 30 || nx > w - 30) break;
      const gy = groundY(nx);
      if (y - gy > MAX_CLIMB) break;
      if (gy - y > MAX_DROP) break;
      x = nx;
      y = gy;
      dist += PIT_ESCAPE_STEP;
    }
    if (y <= targetY) return true;
  }
  return false;
}

function isTrappedInPit(x) {
  if (!terrain) return false;
  const rim = findBestLedge(x, PIT_HORIZON);
  if (rim.depth < PIT_BURIED_DEPTH) return false;
  if (canWalkToHeight(x, rim.bestY + 24, PIT_ESCAPE_RANGE)) return false;
  return true;
}

/** After craters: slide to rim if deep + unclimbable (skip driveable valleys). */
function rescueFromCrater(p) {
  const rim = findBestLedge(p.x, RESCUE_RADIUS);
  let rescued = false;
  // Slide to rim only for deep + unclimbable pits (jagged explosion holes).
  if (rim.depth > RESCUE_MIN_DEPTH
      && !canWalkToHeight(p.x, rim.bestY + 24, RESCUE_RADIUS + 40)) {
    p.x = rim.bestX;
    rescued = true;
  }
  stickToGround(p);
  return { rescued, depth: findBestLedge(p.x, RESCUE_RADIUS).depth };
}

function announceBuried(p) {
  sfx.buried();
  pushFloat(p.x, p.y - 50, 'Buried!', {
    life: 90, color: '#c4a484', size: 22, vy: 0.55,
  });
  const by = (p.lastHitBy != null && players[p.lastHitBy]) ? players[p.lastHitBy] : null;
  if (by && by.team !== p.team) {
    messageBanner = `${p.name} buried!`;
  } else {
    messageBanner = `${p.name} — Buried!`;
  }
  messageTimer = 100;
}

/** Rescue + tilt; fall-death if still in an unclimbable deep pit. */
function settlePlayer(p) {
  const { rescued } = rescueFromCrater(p);
  updateBodyTilt(p, true);
  let buried = false;
  if (p.alive && p.hp > 0 && isTrappedInPit(p.x)) {
    p.hp = 0;
    p.alive = false;
    buried = true;
    announceBuried(p);
  }
  return { rescued, buried };
}

// ---------- Projectiles ----------
function clearPendingSpawns() {
  for (const id of pendingSpawns) clearInterval(id);
  pendingSpawns = [];
}

/** Esc / X / right-click: abort charge, or early-detonate in-flight volley. */
function handleCancel() {
  if (state !== 'playing') return false;
  if (mode === 'online') {
    if (onlineSlot !== current) return false;
    net?.cancel();
    if (charging) {
      charging = false;
      chargePower = 0;
      chargeDir = 1;
      powerBarWrap.classList.add('hidden');
      spaceArmed = false;
      return true;
    }
    return true;
  }
  const p = players[current];
  if (p && p.isAI) return false;
  if (charging) return cancelCharge();
  if (waitingShot) return cancelShotInFlight();
  return false;
}

function cancelCharge() {
  if (!charging) return false;
  charging = false;
  chargePower = 0;
  chargeDir = 1;
  lastChargeTickBucket = -1;
  powerBarWrap.classList.add('hidden');
  powerBarWrap.classList.remove('falling', 'at-peak', 'at-bottom');
  // Space must be released before a new charge can start
  spaceArmed = false;
  messageBanner = 'Charge canceled';
  messageTimer = 45;
  updateHud();
  return true;
}

/** Detonate all active projectiles at their current positions (normal blast/dmg); cancel pending Twin spawns. Turn then passes. */
function cancelShotInFlight() {
  if (!waitingShot) return false;
  const hadPending = pendingSpawns.length > 0;
  clearPendingSpawns();
  if (projectiles.length === 0 && !hadPending) return false;
  const copy = projectiles.splice(0, projectiles.length);
  for (const pr of copy) {
    explodeAt(pr.x, pr.y, pr.blast, pr.damage, pr.owner, pr.damageMult, {
      bounces: pr.bounced ? 1 : 0, tap: pr.tap, weaponSlot: pr.weaponSlot,
    });
  }
  messageBanner = copy.length ? 'Early detonate!' : 'Volley canceled';
  messageTimer = 55;
  camera.follow = players[current] || null;
  // endTurnSoon fires once projectiles empty via updateProjectiles idle path
  return true;
}

function activeWeaponDef(p) {
  const tankId = p.tankId || p.def?.id || 'bulwark';
  const slot = p.weaponSlot != null ? p.weaponSlot : (p.selectedWeapon || 1);
  return getWeaponDef(tankId, slot) || getWeaponDef(tankId, 1);
}

function selectLocalWeapon(slot) {
  const p = players[current];
  if (!p || state !== 'playing') return false;
  if (mode === 'online' ? onlineSlot !== current : p.isAI) return false;
  if (waitingShot || charging) return false;
  const norm = normalizeSlot(slot);
  if (norm == null) return false;
  const tankId = p.tankId || p.def?.id;
  if (!getWeaponDef(tankId, norm)) return false;
  if (norm === 'haymaker' && !canFireHaymaker(p.haymakerMeter)) return false;
  if (norm === 2 && (p.ammo2 | 0) <= 0) return false;
  if (itemBlocksWeapon(p.itemThisTurn, norm)) {
    messageBanner = ITEM_REJECT_TEXT.haymaker_encore;
    messageTimer = 55;
    return false;
  }
  p.weaponSlot = norm;
  p.selectedWeapon = norm;
  const def = getWeaponDef(tankId, norm);
  p.weapon = def.weapon;
  lastDelayPreview = delayPreview(p);
  if (mode === 'online') net?.selectWeapon(norm);
  updateHud();
  return true;
}

const ITEM_REJECT_TEXT = {
  already_used: 'Item already used this match',
  item_this_turn: 'One item per turn',
  not_your_turn: 'Not your turn',
  after_fire: 'Items must be used before firing',
  charging: 'Release charge first (Esc cancels)',
  hp_full: 'HP already full',
  dead: 'Tank is down',
  match_over: 'Match over',
  unknown_item: 'Unknown item',
  haymaker_encore: "Encore can't fire Haymaker",
};

function itemFeedback(p, item, healed) {
  const def = ITEMS[item];
  if (!def || !p) return;
  sfx.item(item === 'patchKit' ? 'heal' : 'buff');
  if (item === 'patchKit') {
    pushFloat(p.x, p.y - 44, `+${healed | 0}`, { life: 70, color: '#5dff9b', size: 22, vy: 0.7 });
  } else {
    pushFloat(p.x, p.y - 44, def.name.toUpperCase(), {
      life: 70, color: item === 'overcharge' ? '#ffe066' : '#7fe3ff', size: 18, vy: 0.6,
    });
  }
  for (let i = 0; i < 10; i++) {
    const a = Math.random() * Math.PI * 2;
    particles.push({
      x: p.x, y: p.y - 10,
      vx: Math.cos(a) * (1 + Math.random() * 2.5),
      vy: Math.sin(a) * (1 + Math.random() * 2.5) - 1.5,
      life: 18 + Math.random() * 10,
      color: item === 'patchKit' ? '#5dff9b' : item === 'overcharge' ? '#ffe066' : '#7fe3ff',
      size: 2 + Math.random() * 2,
    });
  }
}

/**
 * Items lite: use item (F1–F3 / Q E R / HUD / touch). Local + CPU apply
 * immediately; online sends use_item and waits for the server snapshot.
 */
function useLocalItem(id, opts = {}) {
  const item = normalizeItemId(id);
  const p = players[current];
  if (!item || !p || state !== 'playing') return false;
  const cpu = !!opts.cpu;
  if (mode === 'online') {
    if (onlineSlot !== current) return false;
  } else if (p.isAI !== cpu) {
    return false;
  }
  const ctx = { isTurn: true, waitingShot, charging, over: state !== 'playing' };
  const check = canUseItem(p, item, ctx);
  if (!check.ok) {
    if (!cpu) {
      messageBanner = ITEM_REJECT_TEXT[check.reason] || 'Item unavailable';
      messageTimer = 55;
    }
    return false;
  }
  if (mode === 'online') {
    // Server-authoritative: effect + delay arrive via snapshot / item event
    net?.useItem(item);
    return true;
  }
  const res = applyItemUse(p, item, ctx);
  if (!res.ok) return false;
  turnOrder = applyActionDelay(players, p.slot, itemDelayCost(item));
  lastDelayPreview = delayPreview(p);
  clearPassTag(p.slot);
  itemFeedback(p, item, res.healed);
  messageBanner = `${cpu ? 'CPU' : p.name.split('·')[0].trim()} used ${ITEMS[item].name} (+${itemDelayCost(item)})`;
  messageTimer = 70;
  updateHud();
  return true;
}

function fireShot(p, power01) {
  if (waitingShot) return;
  unlockAudio();
  sfx.fire();
  waitingShot = true;
  charging = false;
  chargePower = 0;
  chargeDir = 1;
  lastChargeTickBucket = -1;
  powerBarWrap.classList.add('hidden');
  powerBarWrap.classList.remove('falling', 'at-peak', 'at-bottom');
  moveVel = 0;
  // Prevent Space-held-after-fire from immediately re-charging on next turn
  spaceArmed = false;
  // clear any leftover delayed spawns (safety)
  clearPendingSpawns();

  if (itemBlocksWeapon(p.itemThisTurn, p.weaponSlot)) {
    // Fail-safe (HUD + select already block it): Encore never fires Haymaker
    p.weaponSlot = 1;
    p.selectedWeapon = 1;
  }
  const wdef = activeWeaponDef(p);
  if (wdef.slot === 'haymaker') {
    if (!canFireHaymaker(p.haymakerMeter)) {
      waitingShot = false;
      messageBanner = 'Haymaker Meter empty!';
      messageTimer = 50;
      updateHud();
      return;
    }
    p.haymakerMeter = spendHaymaker(p.haymakerMeter);
  } else if (wdef.slot === 2) {
    if ((p.ammo2 | 0) <= 0) {
      waitingShot = false;
      messageBanner = 'No secondary ammo!';
      messageTimer = 50;
      updateHud();
      return;
    }
    p.ammo2 = Math.max(0, (p.ammo2 | 0) - 1);
  }
  p.lastAngle = p.angle;
  p.weapon = wdef.weapon;
  clearPassTag(p.slot); // v1.10.1: the passer acted again → PASS tag no longer current

  updateBodyTilt(p, true);
  const m = muzzlePoint(p);
  const { vx, vy } = launchVelocity(p, power01);
  // Items lite: Encore repeats the volley (2nd volley 60%); Overcharge scales blast damage (shared helpers)
  const shots = applyItemToShotPlan(buildShotPlan(wdef, vx, vy), p.itemThisTurn);
  const shotItem = p.itemThisTurn;
  // Combat popups: per-turn tally pinned to this shooter + fire x (same helper as server)
  turnTally = createTurnTally(p.slot, p.x, terrain?.length || worldW || WORLD.w);
  if (p.isAI && mode !== 'online') {
    aiShotLog.push({
      slot: p.slot,
      weaponSlot: wdef.slot,
      planX: aiShotPlanX, planTilt: aiShotPlanTilt,
      fireX: Math.round(p.x * 10) / 10, fireTilt: Math.round(p.tilt * 10) / 10,
      angle: p.angle, facing: p.facing, worldAim: Math.round(worldAimDeg(p)),
      power: Math.round(power01 * 100) / 100,
      blast: wdef.blast,
      item: p.itemThisTurn || null,
    });
    if (aiShotLog.length > 40) aiShotLog.shift();
    aiShotPlanX = null;
    aiShotPlanTilt = null;
  }
  const bounceVy = wdef.bounceVy != null ? wdef.bounceVy : 0.72;

  if (wdef.haymakerFx) {
    for (let i = 0; i < 10; i++) {
      const a = Math.random() * Math.PI * 2;
      particles.push({
        x: m.x, y: m.y,
        vx: Math.cos(a) * (2 + Math.random() * 3),
        vy: Math.sin(a) * (2 + Math.random() * 3) - 1,
        life: 16 + Math.random() * 10,
        color: '#ffe066',
        size: 2 + Math.random() * 3,
      });
    }
  }

  const spawn = (s) => {
    projectiles.push({
      x: m.x,
      y: m.y,
      vx: s.vx,
      vy: s.vy,
      owner: p.slot,
      weapon: wdef.weapon,
      damage: wdef.damage,
      blast: wdef.blast,
      damageMult: shotDamageMult(shotItem, s),
      tap: s.tap || 1,
      bounceVy,
      haymakerFx: !!wdef.haymakerFx,
      weaponSlot: wdef.slot,
      bounced: false,
      trail: [],
      life: 0,
    });
  };

  shots.forEach((s) => {
    if (s.delay === 0) spawn(s);
    else {
      let frames = s.delay;
      const iv = setInterval(() => {
        frames--;
        if (frames <= 0) {
          clearInterval(iv);
          pendingSpawns = pendingSpawns.filter((id) => id !== iv);
          if (waitingShot) spawn(s);
        }
      }, 16);
      pendingSpawns.push(iv);
    }
  });

  // Freeze the exact arc we claimed we'd follow (for ghost + sanity)
  lastFiredPreview = simulateTrajectory(p, power01, 180);
  camera.follow = 'projectile';
  messageBanner = '';
  // P0.2: commit fire delay cost (shared helper; matches online)
  if (!delayAppliedThisTurn) {
    turnOrder = applyActionDelay(players, p.slot, delayCost(wdef));
    delayAppliedThisTurn = true;
    lastDelayPreview = delayPreview(p);
  }
}

/**
 * @param {{ directSlot?:number|null, bounces?:number, tap?:number }} [meta]
 *   combat popups (shared/combat.js): directSlot = tank whose body the shell
 *   touched (CRITICAL!!), bounces = Skip Shot bounces, tap = Encore volley.
 */
function explodeAt(x, y, blast, damage, ownerSlot, damageMult = 1, meta = {}) {
  const intensity = Math.min(1.35, 0.55 + (blast || 40) / 70);
  sfx.explode(intensity);
  shakeForBlast(blast);
  applyBlastTerrain(x, y, blast, ownerSlot, meta.weaponSlot);
  explosions.push({ x, y, r: 4, max: blast * 1.35, life: 0, maxLife: 32 });
  for (let i = 0; i < 18; i++) {
    const a = Math.random() * Math.PI * 2;
    const sp = 1 + Math.random() * 4;
    particles.push({
      x, y,
      vx: Math.cos(a) * sp,
      vy: Math.sin(a) * sp - 2,
      life: 20 + Math.random() * 20,
      color: Math.random() > 0.5 ? '#ffb020' : '#ff4d6a',
      size: 2 + Math.random() * 3,
    });
  }
  // dirt bits
  for (let i = 0; i < 10; i++) {
    particles.push({
      x, y: y - 2,
      vx: (Math.random() - 0.5) * 5,
      vy: -Math.random() * 4 - 1,
      life: 30 + Math.random() * 20,
      color: '#6b4a2a',
      size: 2 + Math.random() * 2,
    });
  }

  // Shared with server Match._explodeAt: each victim's damage comes from its own
  // distance to the impact; the shooter only takes self damage if it is in range.
  const hits = planBlastDamage(players, x, y, blast, damage, ownerSlot, { damageMult });
  const owner = players.find((q) => q && q.slot === ownerSlot) || null;
  blastLog.push({
    x: Math.round(x), y: Math.round(y), blast, owner: ownerSlot, current, damage, damageMult,
    hits: hits.map((h) => ({ slot: h.slot, dmg: h.dmg, dist: Math.round(h.dist), isSelf: h.isSelf })),
  });
  if (blastLog.length > 40) blastLog.shift();
  // Same popup rules as the server (computed pre-knockback); rendered after damage floats
  const hitEvents = recordBlastHits(turnTally, hits, players, {
    ownerSlot,
    directSlot: meta.directSlot != null ? meta.directSlot : null,
    bounces: meta.bounces | 0,
    tap: meta.tap,
  });
  for (const hit of hits) {
    const p = players.find((q) => q && q.slot === hit.slot);
    if (!p || !p.alive) continue;
    const dx = p.x - x;
    const dist = hit.dist;
    const falloff = hit.falloff;
    const dmg = hit.dmg;
    if (dmg > 0) {
      p.hp = Math.max(0, p.hp - dmg);
      p.hurtFlash = dmg >= 280 ? 28 : dmg >= 160 ? 22 : 18;
      if (!hit.isSelf) p.lastHitBy = ownerSlot;
      if (hit.chargesOwner && owner) owner.haymakerMeter = chargeHaymaker(owner.haymakerMeter, dmg);
      sfx.hit(dmg >= 250);
      shakeForBlast(blast, dmg);
      pushDamageFloat(p.x, p.y - 30, dmg);
      // hit spark burst
      for (let k = 0; k < 8; k++) {
        const a = Math.random() * Math.PI * 2;
        particles.push({
          x: p.x, y: p.y - 8,
          vx: Math.cos(a) * (2 + Math.random() * 3),
          vy: Math.sin(a) * (2 + Math.random() * 3) - 1,
          life: 14 + Math.random() * 12,
          color: dmg >= 250 ? '#ffe066' : '#fff',
          size: 2 + Math.random() * 2.5,
        });
      }
      // knockback
      p.x += (dx / (dist || 1)) * falloff * 8;
      const fate = settlePlayer(p);
      if (p.hp <= 0) {
        p.alive = false;
        if (!fate.buried) {
          sfx.ko();
          pushFloat(p.x, p.y - 50, 'KO!', {
            life: 85, color: '#ffb020', size: 26, vy: 0.5,
          });
        }
      }
    }
  }
  for (const ev of hitEvents) showHitEvent(ev);
  // settle everyone after terrain change (rescue or Buried! fall-death)
  for (const p of players) {
    if (!p.alive) continue;
    settlePlayer(p);
  }
}

// ---------- Combat popups (slice 2) ----------
/**
 * Render one shared hit event (local sim or server 'hit' event) into the DOM
 * popup stack. Same input → same popups on every client. Keys are stable per
 * shooter+victim, so a later hit updates its popup in place (no overlap).
 */
function showHitEvent(ev) {
  if (!ev || ev.kind !== 'hit') return;
  hitLog.push({ ...ev });
  if (hitLog.length > 60) hitLog.shift();
  const specs = popupsForHitEvent(ev);
  if (!specs.length) return;
  for (const spec of specs) upsertPopup(spec);
  // New cues go through audio.js beep → silent when muted (M / speaker)
  if (specs.some((sp) => sp.type === 'critical')) sfx.critical();
  else if (specs.some((sp) => sp.type === 'multi')) sfx.multiHit(ev.hitCount);
  if (specs.some((sp) => sp.type === 'good')) sfx.trickShot();
}

/**
 * Park the stack just under the top-center HUD (wind / turn panel) so popups
 * don't cover turn info. If that would push it into the bottom HUD (weapon
 * chips / aim readout) on a short phone, slide it up instead — the bottom
 * controls always stay clear.
 */
function positionPopupStack(stack) {
  const vh = window.innerHeight || 720;
  const hudOn = hud && !hud.classList.contains('hidden');
  let top = vh * 0.19;
  if (hudOn) {
    const r = hud.querySelector('.hud-center')?.getBoundingClientRect();
    if (r && r.height > 0) top = Math.max(top, r.bottom + 6);
  }
  let floor = vh * 0.62;
  if (hudOn) {
    for (const el of [$('weapon-row'), hud.querySelector('.aim-readout')]) {
      const r = el?.getBoundingClientRect();
      if (r && r.height > 0 && r.top > vh * 0.3) floor = Math.min(floor, r.top - 6);
    }
  }
  const h = stack.offsetHeight || 0;
  if (top + h > floor) top = Math.max(vh * 0.12, floor - h);
  stack.style.top = `${Math.round(top)}px`;
}

function upsertPopup(spec) {
  const stack = $('combat-popups');
  if (!stack) return;
  let entry = popupEls.get(spec.key);
  if (!entry) {
    const el = document.createElement('div');
    el.className = `cpop cpop-${spec.type}`;
    el.dataset.key = spec.key;
    el.dataset.type = spec.type;
    el.dataset.order = String(spec.order);
    el.innerHTML = '<span class="cpop-text"></span><span class="cpop-value"></span>';
    // Keep stack order good → critical → multi; same-type popups keep arrival order
    const after = [...stack.children].find((c) => Number(c.dataset.order) > spec.order);
    stack.insertBefore(el, after || null);
    entry = { el, timer: 0, born: performance.now() };
    popupEls.set(spec.key, entry);
  }
  entry.el.querySelector('.cpop-text').textContent = spec.text;
  entry.el.querySelector('.cpop-value').textContent = spec.value;
  entry.el.classList.remove('cpop-in', 'cpop-out');
  void entry.el.offsetWidth; // restart pop animation on refresh
  entry.el.classList.add('cpop-in');
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => removePopup(spec.key), POPUP_LIFE_MS);
  positionPopupStack(stack);
  // Cap the stack: drop the oldest first
  while (popupEls.size > POPUP_MAX) {
    let oldestKey = null;
    let oldest = Infinity;
    for (const [k, e] of popupEls) if (e.born < oldest) { oldest = e.born; oldestKey = k; }
    if (oldestKey == null || oldestKey === spec.key) break;
    removePopup(oldestKey, true);
  }
}

function removePopup(key, now = false) {
  const entry = popupEls.get(key);
  if (!entry) return;
  popupEls.delete(key);
  if (entry.timer) clearTimeout(entry.timer);
  if (now) { entry.el.remove(); return; }
  entry.el.classList.add('cpop-out');
  setTimeout(() => entry.el.remove(), 260);
}

function clearCombatPopups() {
  for (const key of [...popupEls.keys()]) removePopup(key, true);
  const stack = $('combat-popups');
  if (stack) stack.innerHTML = '';
}

function updateProjectiles() {
  for (let i = projectiles.length - 1; i >= 0; i--) {
    const pr = projectiles[i];
    pr.life++;
    ({ x: pr.x, y: pr.y, vx: pr.vx, vy: pr.vy, wdv: pr.wdv } = stepBallistic(pr.x, pr.y, pr.vx, pr.vy, wind, pr.wdv));
    pr.trail.push({ x: pr.x, y: pr.y });
    if (pr.trail.length > 18) pr.trail.shift();

    camera.follow = pr;

    // out of bounds
    if (pr.x < -40 || pr.x > WORLD.w + 40 || pr.y > H + 80) {
      projectiles.splice(i, 1);
      continue;
    }

    const gy = groundY(pr.x);
    if (pr.y >= gy) {
      if (pr.weapon === 'bounce' && !pr.bounced) {
        pr.bounced = true;
        pr.y = gy - 2;
        const bvy = pr.bounceVy != null ? pr.bounceVy : 0.72;
        pr.vy = -Math.abs(pr.vy) * bvy;
        pr.vx *= 0.85;
        // small spark
        particles.push({
          x: pr.x, y: pr.y, vx: 0, vy: -2, life: 15, color: '#fff', size: 3,
        });
        continue;
      }
      explodeAt(pr.x, gy, pr.blast, pr.damage, pr.owner, pr.damageMult, {
        bounces: pr.bounced ? 1 : 0, tap: pr.tap, weaponSlot: pr.weaponSlot,
      });
      projectiles.splice(i, 1);
      continue;
    }

    // Near-miss whoosh + direct tank hit
    if (!pr._whooshSlots) pr._whooshSlots = new Set();
    let hitTank = false;
    for (const p of players) {
      if (!p.alive) continue;
      if (p.slot === pr.owner && pr.life < 12) continue;
      const dist = Math.hypot(p.x - pr.x, p.y - pr.y);
      if (isDirectHit(p, pr.x, pr.y)) {
        // Shell touched this tank's body → CRITICAL!! (label only, same damage)
        explodeAt(pr.x, pr.y, pr.blast, pr.damage, pr.owner, pr.damageMult, {
          directSlot: p.slot, bounces: pr.bounced ? 1 : 0, tap: pr.tap, weaponSlot: pr.weaponSlot,
        });
        projectiles.splice(i, 1);
        hitTank = true;
        break;
      }
      // Fly-by cue when shell skims a live tank (not owner)
      if (
        p.slot !== pr.owner
        && dist < 62
        && dist >= 18
        && pr.life > 8
        && !pr._whooshSlots.has(p.slot)
      ) {
        pr._whooshSlots.add(p.slot);
        sfx.whoosh();
      }
    }
    if (hitTank) continue;
  }

  // Don't end turn while Twin Pop delayed spawn is still pending
  if (waitingShot && projectiles.length === 0 && pendingSpawns.length === 0) {
    shotIdleFrames = (shotIdleFrames || 0) + 1;
    if (shotIdleFrames > 35) endTurnSoon();
  } else {
    shotIdleFrames = 0;
  }
}
let shotIdleFrames = 0;

let endTurnQueued = false;
function endTurnSoon() {
  if (endTurnQueued) return;
  endTurnQueued = true;
  setTimeout(() => {
    endTurnQueued = false;
    waitingShot = false;
    afterShotResolve();
  }, 550);
}

/** v1.10.1: PASS tag on the delay rail belongs to the last passer only until they act again. */
function clearPassTag(slot) {
  if (lastPassSlot != null && slot === lastPassSlot) lastPassSlot = null;
}

/**
 * Turn-start banner ("CPU is aiming…", "your turn!"). If a PASS / Time-up banner
 * was just raised, keep it readable ~800 ms and show the turn banner after.
 */
function showTurnBanner(text, frames = 90) {
  if (pendingTurnBannerTimer) { clearTimeout(pendingTurnBannerTimer); pendingTurnBannerTimer = 0; }
  const holdMs = bannerHoldUntil - performance.now();
  if (holdMs > 0) {
    pendingTurnBanner = { text, frames };
    const held = messageBanner;
    pendingTurnBannerTimer = setTimeout(() => {
      pendingTurnBannerTimer = 0;
      const next = pendingTurnBanner;
      pendingTurnBanner = null;
      // Only replace the held PASS banner (something newer — item, buried — wins)
      if (next && state === 'playing' && messageBanner === held) {
        messageBanner = next.text;
        messageTimer = next.frames;
      }
    }, holdMs);
    // Make sure the held banner lasts at least until the swap
    messageTimer = Math.max(messageTimer, Math.ceil(holdMs / 16) + 6);
    return;
  }
  pendingTurnBanner = null;
  messageBanner = text;
  messageTimer = frames;
}

/**
 * Slice 3 PASS: end turn without firing (+PASS_DELAY). Allowed after moving.
 * Blocked while charging or after fire (waitingShot). Online → net.pass().
 * @param {{ timeout?:boolean, cpu?:boolean, onlineAck?:boolean }} [opts]
 * @returns {boolean}
 */
function passTurn(opts = {}) {
  const timeout = !!opts.timeout;
  const p = players[current];
  if (state !== 'playing' || !p) return false;
  if (waitingShot) return false;
  if (charging && !timeout) return false; // timer mid-charge still auto-fires elsewhere
  if (mode === 'online') {
    if (onlineSlot !== current) return false;
    if (!opts.onlineAck) {
      net?.pass();
      return true;
    }
  } else if (p.isAI && !opts.cpu && !timeout) {
    return false;
  }
  // Cancel any local charge UI without firing
  if (charging) {
    charging = false;
    chargePower = 0;
    chargeDir = 1;
    powerBarWrap.classList.add('hidden');
  }
  if (aiTimerId) { clearTimeout(aiTimerId); aiTimerId = null; }
  aiThinking = false;
  aiPlan = null;
  if (!delayAppliedThisTurn) {
    turnOrder = applyActionDelay(players, current, PASS_DELAY);
    delayAppliedThisTurn = true;
  }
  lastPassSlot = current;
  messageBanner = timeout ? 'Time up! (PASS)' : (opts.cpu ? 'CPU passes…' : 'PASS');
  messageTimer = 70;
  bannerHoldUntil = performance.now() + PASS_BANNER_HOLD_MS;
  afterShotResolve({ passed: true });
  return true;
}

function afterShotResolve(opts = {}) {
  const alive = players.filter((p) => p.alive && p.hp > 0);
  if (alive.length <= 1) {
    winner = alive[0] || null;
    endMatch();
    return;
  }
  // PASS / timeout with no fire → PASS_DELAY; fire already applied cost in fireShot
  if (!delayAppliedThisTurn && (opts.timeout || opts.passed)) {
    turnOrder = applyActionDelay(players, current, PASS_DELAY);
    delayAppliedThisTurn = true;
  }
  const picked = pickNextTurn(players);
  delayAppliedThisTurn = false;
  if (picked.slot == null) {
    winner = null;
    endMatch();
    return;
  }
  current = picked.slot;
  turnOrder = picked.turnOrder;
  beginTurn();
}

function beginTurn() {
  const p = players[current];
  wind = rollWind(getMap(matchMapId || 'meadows').windBias || 0); // shared range (v1.12.3), same as server
  turnTime = TURN_SECONDS;
  turnAcc = 0;
  charging = false;
  chargePower = 0;
  chargeDir = 1;
  lastChargeTickBucket = -1;
  moveVel = 0;
  lastFiredPreview = null;
  delayAppliedThisTurn = false;
  turnTally = null;
  // Items lite: per-turn item modifiers expire when the turn passes
  for (const q of players) if (q) q.itemThisTurn = null;
  turnOrder = buildTurnOrder(players);
  clearPendingSpawns();
  powerBarWrap.classList.add('hidden');
  p.fuel = p.maxFuel;
  p.haymakerMeter = trickleHaymaker(p.haymakerMeter);
  // v1.9.0: Haymaker fired with the meter now empty (or slot 2 dry) → snap to slot 1
  for (const q of players) {
    if (!q) continue;
    const settled = settleWeaponSlot(q);
    if (settled !== q.weaponSlot) {
      q.weaponSlot = settled;
      q.selectedWeapon = settled;
      q.weapon = activeWeaponDef(q).weapon;
    }
  }
  lastDelayPreview = delayPreview(p);
  camera.follow = p;
  camera.x = p.x - W * touchCamBiasFrac(p);
  aiThinking = false;
  aiPlan = null;
  aiTurnEpoch++;
  if (aiTimerId) { clearTimeout(aiTimerId); aiTimerId = null; }
  aiTurnStartedAt = performance.now();
  // If Space is still physically held from last shot, wait for release
  spaceArmed = !spaceHeld;
  showTurnBanner(p.isAI ? 'CPU is aiming…' : `${p.name} — your turn!`, 90);
  sfx.windTick(Math.abs(wind) / WIND_MAX);
  updateHud();
  refreshTouchUI();
  if (p.isAI) scheduleAI();
}

// ---------- AI ----------
function scheduleAI() {
  aiThinking = true;
  if (aiTimerId) { clearTimeout(aiTimerId); aiTimerId = null; }
  const epoch = aiTurnEpoch;
  aiTimerId = setTimeout(() => {
    aiTimerId = null;
    if (epoch !== aiTurnEpoch) return; // stale callback from prior turn
    runAI();
  }, 400 + Math.random() * 500);
}

function runAI() {
  const p = players[current];
  if (!p || !p.isAI || waitingShot || state !== 'playing') {
    aiThinking = false;
    return;
  }
  if (!p.alive || p.hp <= 0) {
    aiThinking = false;
    afterShotResolve();
    return;
  }
  const foe = players.find((o) => o.slot !== p.slot && o.alive && o.hp > 0);
  if (!foe) { aiThinking = false; passTurn({ cpu: true }); return; }

  // Items lite: Patch Kit when hurt (<40% HP) — decided before moving
  const preItem = chooseCpuItem(p, { likelyHit: false });
  if (preItem) useLocalItem(preItem, { cpu: true });

  // maybe move a bit toward / away
  const dist = foe.x - p.x;
  const moveDir = (Math.sign(dist) || p.facing || 1) * (Math.random() > 0.35 ? 1 : -1);
  const moveAmt = 20 + Math.random() * 50;
  aiPlan = { moveDir, moveLeft: moveAmt, angle: 45, power: 0.55, phase: 'move' };

  if (canFireHaymaker(p.haymakerMeter) && Math.random() < 0.7) {
    p.weaponSlot = 'haymaker';
  } else if ((p.ammo2 | 0) > 0 && Math.random() < 0.4) {
    p.weaponSlot = 2;
  } else {
    p.weaponSlot = 1;
  }
  p.selectedWeapon = p.weaponSlot;
  p.weapon = activeWeaponDef(p).weapon;

  // Shot is solved AFTER the move phase (see solveAIPlan): moving changes x and
  // chassis tilt, and aim is body-relative, so a pre-move solution fires the
  // CPU's shell straight up / backward / into its own hill (self-damage).
  aiPlan.facing = Math.sign(dist) || p.facing || 1;
}

/** Solve angle/power from where the CPU will actually fire (post-move x + fire tilt). */
function solveAIPlan(p) {
  if (!aiPlan) return;
  const foe = players.find((o) => o.slot !== p.slot && o.alive && o.hp > 0);
  if (!foe) return;
  const best = findAIShot(p, foe);
  if (!best) {
    // No safe shot → PASS (also clears the idle watchdog cleanly)
    aiThinking = false;
    aiPlan = null;
    passTurn({ cpu: true });
    return;
  }
  aiPlan.angle = best.angle;
  // Cap below 1.0 — oscillator flips chargeDir to -1 on the same frame it hits 1,
  // so chargeDir===1 && power>=1 never succeeds and the CPU hangs forever.
  aiPlan.power = Math.min(0.97, Math.max(0.15, best.power));
  aiPlan.facing = best.facing;
  aiPlan.solvedAt = { x: p.x, tilt: aiFireTilt(p), facing: best.facing, landX: best.landX, landY: best.landY };
  noteAIShotPlan(p);
  // Items lite: Overcharge (else Encore) when the solved shot looks like a hit
  const item = chooseCpuItem(p, { likelyHit: aiLikelyHit(best, foe) });
  if (item) useLocalItem(item, { cpu: true });
}

/** CPU "likely hit": solved landing within the weapon's blast of the foe. */
function aiLikelyHit(shot, foe) {
  if (!shot || !foe || !Number.isFinite(shot.landX)) return false;
  const p = players[current];
  const blast = (p && activeWeaponDef(p)?.blast) || 40;
  return Math.hypot((shot.landX || 0) - foe.x, (shot.landY || 0) - foe.y) < blast * 0.6 + 10;
}

function noteAIShotPlan(p) {
  aiShotPlanX = Math.round(p.x * 10) / 10;
  aiShotPlanTilt = Math.round(aiFireTilt(p) * 10) / 10;
}

/** Force CPU to fire or skip when idle/stuck (timer expiry or watchdog). */
function forceAIAction(reason = 'watchdog') {
  const p = players[current];
  if (!p || !p.isAI || waitingShot || state !== 'playing') return false;
  console.warn('[boundshot] forceAIAction:', reason, {
    phase: aiPlan?.phase, power: aiPlan?.power, charge: chargePower, turnTime,
  });
  if (aiTimerId) { clearTimeout(aiTimerId); aiTimerId = null; }
  aiThinking = false;
  const phase = aiPlan?.phase;
  aiPlan = null;
  if (charging || phase === 'charge') {
    const pow = Math.min(0.97, Math.max(0.05, chargePower || 0.55));
    charging = false;
    fireShot(p, pow);
    return true;
  }
  const foe = players.find((o) => o.slot !== p.slot && o.alive && o.hp > 0);
  if (foe) {
    const best = findAIShot(p, foe);
    if (best) {
      noteAIShotPlan(p);
      p.facing = best.facing;
      p.angle = best.angle;
      charging = false;
      fireShot(p, Math.min(0.85, Math.max(0.2, best.power)));
      return true;
    }
  }
  charging = false;
  powerBarWrap.classList.add('hidden');
  return passTurn({ cpu: true, timeout: reason === 'turn-timer' });
}

/**
 * Chassis tilt the shot will launch with. fireShot() snaps tilt to the ground
 * slope before computing the muzzle, so the AI must aim with that same tilt.
 */
function aiFireTilt(p) {
  return groundSlopeDeg(p.x);
}

/** Landing within this distance of the CPU would put it inside its own blast. */
function aiSelfDangerRadius(p) {
  const wdef = activeWeaponDef(p);
  // Slice 5: Wisp's fan pellets land off the center line — widen the margin.
  const fan = wdef?.weapon === 'spread' ? AI_SPREAD_PAD : 0;
  return (wdef?.blast || 50) + BLAST_PAD + 40 + fan;
}

/** Extra self-danger margin for spread (fan) weapons. */
const AI_SPREAD_PAD = 40;
/** Mound landings closer than mound radius + this to the CPU are rejected (would wall it in). */
const AI_MOUND_WALL_PAD = 90;

/** Test/debug: candidate counts from the CPU's last findAIShot (why it fired or passed). */
let lastAiStats = null;

function findAIShot(p, foe) {
  // Collect decent candidates, then pick with human-like error (Joshua: AI was deadly).
  const facing = Math.sign(foe.x - p.x) || p.facing;
  const danger = aiSelfDangerRadius(p);
  const candidates = [];
  // Body-relative angle limits are 5..85 — search the full range so steep
  // chassis tilt still leaves forward-arcing options.
  for (let angle = 5; angle <= 85; angle += 2) {
    for (let power = 0.2; power <= 1.0; power += 0.04) {
      const sim = simulateLanding(p, foe, angle, power, facing);
      candidates.push({
        angle, power, facing, err: sim.err, landX: sim.x, landY: sim.y, selfDist: sim.selfDist,
        buries: aiShotBuriesSelf(p, sim),
      });
    }
  }
  candidates.sort((a, b) => a.err - b.err);
  // A "whiff" should miss the foe, never shell the CPU itself.
  // Slice 3: if every candidate is self-danger, PASS instead of suicide shot.
  // v1.10.2: also reject shots whose crater would leave the CPU Buried! (0 dmg).
  // v1.12.0: then re-check the WHOLE turn (every shell / Encore crater, wall
  // clips, wobble) — the single-landing filter missed wide-rim shaft burials.
  const safe = candidates.filter((c) => c.selfDist > danger && !c.buries
    && !aiTurnBuriesSelf(p, c.angle, c.power, c.facing));
  lastAiStats = {
    x: Math.round(p.x), total: candidates.length, safe: safe.length,
    selfDanger: candidates.filter((c) => !(c.selfDist > danger)).length,
    buries: candidates.filter((c) => c.buries).length,
    trapped: isTrappedInPit(p.x),
  };
  if (!safe.length) return null;
  const pool = safe;
  // Prefer a near-miss / ok shot over perfect; sometimes whiff hard.
  const roll = Math.random();
  let pick;
  if (roll < 0.12) {
    pick = pool[Math.floor(pool.length * (0.55 + Math.random() * 0.4))] || pool[0];
  } else if (roll < 0.45) {
    pick = pool[Math.min(pool.length - 1, 8 + Math.floor(Math.random() * 18))];
  } else {
    pick = pool[Math.min(pool.length - 1, Math.floor(Math.random() * 8))];
  }
  const base = { ...pick };
  pick = { ...pick };
  pick.angle += Math.round((Math.random() - 0.5) * 10);
  // Keep under 1.0 so AI charge rising-edge check can fire (see updateAI)
  pick.power = Math.max(0.15, Math.min(0.97, pick.power + (Math.random() - 0.5) * 0.18));
  pick.angle = Math.max(5, Math.min(85, pick.angle));
  // Jitter must not turn a safe shot into a self-hit; fall back to the clean pick.
  const jit = simulateLanding(p, foe, pick.angle, pick.power, pick.facing);
  if (jit.selfDist <= danger || aiShotBuriesSelf(p, jit) || aiTurnBuriesSelf(p, pick.angle, pick.power, pick.facing)) {
    return { ...base, power: Math.max(0.15, Math.min(0.97, base.power)) };
  }
  pick.err = jit.err;
  pick.landX = jit.x;
  pick.landY = jit.y;
  pick.selfDist = jit.selfDist;
  return pick;
}

/**
 * v1.10.2: would this landing's crater bury the shooter? Carves the crater on the
 * live heightmap, runs the same rescue + isTrappedInPit check settlePlayer() uses
 * on a copy of the tank, then restores the touched columns.
 */
function aiShotBuriesSelf(p, sim) {
  if (!terrain || !sim || !Number.isFinite(sim.selfDist)) return false; // off-map: no crater, no settle
  const def = activeWeaponDef(p);
  const shape = blastTerrainShape(def || 'shell', def?.blast || 40);
  // Slice 5: a terrain-builder mound landing close to the CPU walls it in.
  if (shape.mound > 0 && Math.abs(sim.x - p.x) < shape.mound + AI_MOUND_WALL_PAD) return true;
  const r = Math.max(shape.carve, shape.mound);
  const x0 = Math.max(0, Math.floor(sim.x - r - 1));
  const saved = terrain.slice(x0, Math.min(terrain.length, Math.ceil(sim.x + r + 2)));
  if (shape.carve > 0) carveCircle(sim.x, sim.y, shape.carve);
  if (shape.mound > 0) raiseMound(terrain, sim.x, sim.y, shape.mound, players);
  const ghost = { ...p };
  rescueFromCrater(ghost);
  const bad = !ghost.alive || isTrappedInPit(ghost.x) || groundY(ghost.x) < ghost.y - 2;
  for (let i = 0; i < saved.length; i++) terrain[x0 + i] = saved[i];
  return bad;
}

/** Power / angle wobble the full-turn burial check also tries (charge release overshoot, tilt rounding). */
const AI_TURN_WOBBLE = [[0, 0], [0.02, 0], [-0.02, 0], [0, 1], [0, -1]];

/**
 * v1.12.0: burial check for the CPU's WHOLE turn, not just one landing point.
 * Re-traces every shell the turn would fire — multi-shell bursts / fans and a
 * Encore repeat (assumed whenever the CPU still owns one, since it may pick
 * it after solving) — exactly like updateProjectiles does (same bounds, one
 * Skip Shot bounce, wall clips, a shell dropping back onto the CPU's own body),
 * carving each crater in order so the next shell sees the deeper hole. Tried
 * with a small power/angle wobble, so a shot that only just clears a shaft lip
 * in the sim but clips it for real is rejected. Restores the heightmap.
 * @returns {boolean} true if any variant ends with the CPU buried / trapped / in its own blast
 */
function aiTurnBuriesSelf(p, angle, power, facing) {
  if (!terrain) return false;
  const def = activeWeaponDef(p) || getWeaponDef(p.tankId, 1);
  const shape = blastTerrainShape(def, def.blast);
  const danger = aiSelfDangerRadius(p);
  const item = p.itemThisTurn || (p.itemsUsed && !p.itemsUsed.encore && def.slot !== 'haymaker' ? 'encore' : null);
  const saved = terrain.slice();
  const ww = terrain.length;
  const sv = { angle: p.angle, facing: p.facing, tilt: p.tilt };
  let bad = false;
  try {
    for (const [dp, da] of AI_TURN_WOBBLE) {
      p.angle = Math.max(5, Math.min(85, angle + da));
      p.facing = facing;
      p.tilt = aiFireTilt(p);
      const m = muzzlePoint(p);
      const v = launchVelocity(p, Math.max(0.05, Math.min(1, power + dp)));
      p.angle = sv.angle; p.facing = sv.facing; p.tilt = sv.tilt;
      const shells = applyItemToShotPlan(buildShotPlan(def, v.vx, v.vy), item);
      for (const sh of shells) {
        let x = m.x; let y = m.y; let vx = sh.vx; let vy = sh.vy; let wdv = 0; let bounced = false; let hit = null;
        for (let life = 1; life < 600; life++) {
          ({ x, y, vx, vy, wdv } = stepBallistic(x, y, vx, vy, wind, wdv));
          if (x < -40 || x > ww + 40 || y > H + 80) break; // truly off-map: no crater
          const gy = groundY(x);
          if (y >= gy) {
            if (def.weapon === 'bounce' && !bounced) {
              bounced = true; y = gy - 2;
              vy = -Math.abs(vy) * (def.bounceVy != null ? def.bounceVy : 0.72); vx *= 0.85;
              continue;
            }
            hit = { x, y: gy }; break;
          }
          if (life >= 12 && isDirectHit(p, x, y)) { hit = { x, y }; break; } // falls back onto itself
        }
        if (!hit) continue;
        if (Math.hypot(p.x - hit.x, p.y - hit.y) <= danger) { bad = true; break; }
        if (shape.mound > 0 && Math.abs(hit.x - p.x) < shape.mound + AI_MOUND_WALL_PAD) { bad = true; break; }
        if (shape.carve > 0) carveCircle(hit.x, hit.y, shape.carve);
        if (shape.mound > 0) raiseMound(terrain, hit.x, hit.y, shape.mound, players);
      }
      if (!bad) {
        const ghost = { ...p };
        rescueFromCrater(ghost);
        bad = !ghost.alive || isTrappedInPit(ghost.x) || groundY(ghost.x) < ghost.y - 2;
      }
      terrain.set(saved);
      if (bad) break;
    }
  } finally {
    terrain.set(saved);
    p.angle = sv.angle; p.facing = sv.facing; p.tilt = sv.tilt;
  }
  return bad;
}

/**
 * Trace a CPU candidate shot from the spot + tilt it will fire with.
 * @returns {{ err:number, x:number, y:number, selfDist:number }}
 */
function simulateLanding(p, foe, angle, power01, facing) {
  const savedAngle = p.angle;
  const savedFacing = p.facing;
  const savedTilt = p.tilt;
  p.angle = angle;
  p.facing = facing;
  p.tilt = aiFireTilt(p);
  const m = muzzlePoint(p);
  let { vx, vy } = launchVelocity(p, power01);
  p.angle = savedAngle;
  p.facing = savedFacing;
  p.tilt = savedTilt;
  let x = m.x;
  let y = m.y;
  const ww = terrain?.length || worldW || WORLD.w;
  let wdv = 0;
  for (let step = 0; step < 400; step++) {
    ({ x, y, vx, vy, wdv } = stepBallistic(x, y, vx, vy, wind, wdv));
    if (x < -20 || x > ww + 20 || y > H + 40) {
      return { err: Math.abs(foe.x - x) + 200, x, y, selfDist: Infinity };
    }
    if (y >= groundY(x)) {
      const gy = groundY(x);
      return {
        err: Math.abs(foe.x - x) + Math.abs(foe.y - y) * 0.3,
        x, y: gy,
        selfDist: Math.hypot(p.x - x, p.y - gy),
      };
    }
  }
  return { err: 9999, x, y, selfDist: Infinity };
}

function updateAI() {
  if (!aiPlan || !aiThinking) return;
  const p = players[current];
  if (!p || waitingShot) return;

  if (aiPlan.phase === 'move') {
    if (aiPlan.moveLeft > 0 && p.fuel > 0 && p.def.moveSpeed > 0) {
      const step = Math.max(0.5, Math.min(p.def.moveSpeed, aiPlan.moveLeft));
      const moved = tryMove(p, aiPlan.moveDir, step);
      // Always consume plan distance so cliffs can't trap the CPU in 'move' forever
      aiPlan.moveLeft -= step;
      if (!moved) aiPlan.moveLeft -= step; // fail faster on blocked terrain
    } else {
      aiPlan.phase = 'aim';
      const plan = aiPlan;
      solveAIPlan(p);
      // v1.10.1: solveAIPlan may PASS (no safe shot, e.g. CPU in a pit). passTurn()
      // nulls aiPlan and hands the turn over (possibly straight back to a CPU
      // with a fresh plan) — never touch the stale/null plan or the loop dies.
      if (!aiPlan || aiPlan !== plan || players[current] !== p) return;
      p.facing = aiPlan.facing || p.facing;
    }
  } else if (aiPlan.phase === 'aim') {
    const da = aiPlan.angle - p.angle;
    if (Math.abs(da) > 0.8) {
      p.angle += Math.sign(da) * ANGLE_SPEED;
    } else {
      p.angle = aiPlan.angle;
      aiPlan.phase = 'charge';
      charging = true;
      chargePower = 0;
      chargeDir = 1;
      lastChargeTickBucket = -1;
      powerBarWrap.classList.remove('hidden');
      powerBarWrap.classList.remove('falling', 'at-peak');
      powerBarWrap.classList.add('at-bottom');
    }
  } else if (aiPlan.phase === 'charge') {
    // AI rides the rising edge of the oscillator and releases at target power.
    // Also fire at peak: when target≈1 the oscillator sets chargeDir=-1 on the
    // same frame chargePower hits 1, so a pure rising-edge check never fires.
    stepChargeOscillator();
    const target = Math.min(aiPlan.power, 0.97);
    const atPeak = chargePower >= 0.995;
    if ((chargeDir === 1 && chargePower >= target) || (atPeak && chargePower >= target)) {
      aiThinking = false;
      aiPlan = null;
      fireShot(p, Math.min(1, Math.max(0.05, chargePower)));
    }
  }
}

// ---------- Movement ----------
function tryMove(p, dir, amount) {
  if (waitingShot || !p.alive || amount <= 0) return false;
  if (p.fuel <= 0) return false;
  const nx = p.x + dir * amount;
  if (nx < 30 || nx > (terrain?.length || worldW || WORLD.w) - 30) return false;
  const gy0 = groundY(p.x);
  const gy1 = groundY(nx);
  // uphill: smaller Y. Block cliffs; allow gentle slopes & drops.
  if (gy0 - gy1 > MAX_CLIMB) return false;
  if (gy1 - gy0 > MAX_DROP) return false;
  const dist = Math.abs(nx - p.x);
  const cost = dist * FUEL_PER_PX;
  if (p.fuel < cost * 0.25) return false;
  p.x = nx;
  p.facing = dir < 0 ? -1 : 1;
  p.fuel = Math.max(0, p.fuel - cost);
  stickToGround(p);
  camera.follow = p;
  return true;
}

// ---------- Match flow ----------
function startMatch() {
  if (mode === 'online') return; // online matches start via match_start
  const rematchBtn = $('btn-rematch');
  if (rematchBtn) rematchBtn.textContent = '🔄  Rematch';
  matchMode = '1v1';
  matchMapId = matchMapId || 'meadows';
  terrain = generateTerrain(Date.now(), matchMapId);
  const p2ai = mode === 'ai';
  players = [
    makePlayer(0, selectedP1, false),
    makePlayer(1, selectedP2, p2ai),
  ];
  players.forEach(settlePlayer);
  projectiles = [];
  clearPendingSpawns();
  particles = [];
  floatingTexts = [];
  explosions = [];
  turnTally = null;
  clearCombatPopups();
  current = 0;
  delayAppliedThisTurn = false;
  turnOrder = buildTurnOrder(players);
  lastDelayPreview = 0;
  matchScore = createScore();
  scoreCredited = new Set();
  matchSeries = null;
  winner = null;
  waitingShot = false;
  endTurnQueued = false;
  lastPassSlot = null;
  bannerHoldUntil = 0;
  if (pendingTurnBannerTimer) { clearTimeout(pendingTurnBannerTimer); pendingTurnBannerTimer = 0; }
  pendingTurnBanner = null;
  endMatchOverlayEpoch++; // cancel pending match-over overlay from prior game
  state = 'playing';
  showScreen(null);
  hud.classList.remove('hidden');
  startMusic();
  beginTurn();
  updateHud();
  if (!animId) {
    lastTs = performance.now();
    animId = requestAnimationFrame(loop);
  }
  window.analytics?.gameStart({ mode: mode === 'ai' ? 'ai' : 'local' }); // analytics hook
}

function endMatch() {
  if (mode !== 'online') tallyKOs(matchScore, players, scoreCredited);
  window.analytics?.gameEnd({ winner: winner ? (winner.isAI ? 'cpu' : 'p' + (players.indexOf(winner) + 1)) : 'none' }); // analytics hook
  state = 'over';
  waitingShot = false;
  charging = false;
  aiThinking = false;
  aiPlan = null;
  aiTurnEpoch++;
  if (aiTimerId) { clearTimeout(aiTimerId); aiTimerId = null; }
  powerBarWrap.classList.add('hidden');
  const title = $('over-title');
  const sub = $('over-sub');
  if (winner) {
    title.textContent = winner.isAI ? 'Defeat…' : 'Victory!';
    sub.textContent = `${winner.name} wins the duel.`;
    if (winner.isAI) sfx.lose();
    else sfx.win();
  } else {
    title.textContent = 'Draw';
    sub.textContent = 'Both tanks are down.';
    sfx.lose();
  }
  renderOverScore();
  // Delay overlay ~600ms so killing-blow popups can read before match-over covers them
  const epoch = ++endMatchOverlayEpoch;
  setTimeout(() => {
    if (epoch !== endMatchOverlayEpoch || state !== 'over') return;
    screenOver.classList.remove('hidden');
    updateHud();
    refreshTouchUI();
  }, 600);
  updateHud();
  refreshTouchUI(); // endMatch touch (pads hide; overlay pending)
}
let endMatchOverlayEpoch = 0;

function showScreen(which) {
  screenTitle.classList.toggle('hidden', which !== 'title');
  screenPick.classList.toggle('hidden', which !== 'pick');
  screenOver.classList.toggle('hidden', which !== 'over');
  const lobby = $('screen-lobby');
  const opick = $('screen-online-pick');
  if (lobby) lobby.classList.toggle('hidden', which !== 'lobby');
  if (opick) opick.classList.toggle('hidden', which !== 'online-pick');
  if (which === 'title' || which === 'pick' || which === 'lobby' || which === 'online-pick') {
    hud.classList.add('hidden');
    powerBarWrap.classList.add('hidden');
    clearCombatPopups();
  }
  // Fresh match: re-show tip once when HUD comes back
  if (which == null && state === 'playing') {
    mobileHintDismissed = false;
    if (mobileHintHideTimer) { clearTimeout(mobileHintHideTimer); mobileHintHideTimer = 0; }
  }
  syncBuildBadgeVisibility();
  refreshTouchUI();
}

// ---------- HUD ----------
function fillTeamList(el, team) {
  if (!el) return;
  el.innerHTML = '';
  const list = players.filter((p) => (p.team || (p.slot === 0 ? 'A' : 'B')) === team);
  for (const p of list) {
    const row = document.createElement('div');
    const dead = !p.alive || p.hp <= 0;
    row.className = 'hud-slot' + (team === 'B' ? ' team-b' : '') + (dead ? ' dead' : '') + (p.slot === current && state === 'playing' ? ' active-turn' : '');
    const label = p.displayName || p.name?.split('·')[0]?.trim() || `P${p.slot + 1}`;
    row.innerHTML = `<span class="sn">${label}</span><span class="hp-mini"><i style="width:${Math.max(0, 100 * p.hp / p.maxHp)}%"></i></span>`;
    el.appendChild(row);
  }
}

function updateWindHud() {
  const windEl = $('wind-gauge');
  const needleEl = $('wind-needle');
  const valEl = $('wind-val');
  const degEl = $('wind-deg');
  if (!windEl || !valEl) return;
  const absW = Math.abs(wind);
  const deg = wind === 0 ? 0 : (wind / WIND_MAX) * 90;
  if (needleEl) needleEl.style.transform = `rotate(${deg}deg)`;
  valEl.textContent = String(absW);
  if (degEl) {
    const dir = wind > 0 ? 'R' : wind < 0 ? 'L' : '·';
    degEl.textContent = wind === 0 ? '0°' : `${dir}${absW} · ${Math.abs(Math.round(deg))}°`;
  }
  let wClass = 'wind-calm';
  if (absW >= 8) wClass = 'wind-gale';
  else if (absW >= 5) wClass = 'wind-strong';
  else if (absW >= 2) wClass = 'wind-breezy';
  windEl.className = `wind-gauge wind-dial-wrap ${wClass}` + (wind < 0 ? ' wind-left' : wind > 0 ? ' wind-right' : '');
}


function updateMoveGauge(cur) {
  const wrap = $('move-gauge-wrap');
  const fill = $('move-gauge-fill');
  const label = $('move-gauge-val');
  if (!wrap || !fill) return;
  const show = state === 'playing' && cur && cur.alive;
  wrap.classList.toggle('hidden', !show);
  if (!show) return;
  const maxF = Math.max(1, Number(cur.maxFuel) || 1);
  const fuel = Math.max(0, Number(cur.fuel) || 0);
  const pct = Math.max(0, Math.min(100, (fuel / maxF) * 100));
  fill.style.width = `${pct}%`;
  wrap.title = `MOVE ${Math.round(fuel)} / ${Math.round(maxF)}`;
  if (label) label.textContent = `${Math.round(fuel)}`;
  wrap.classList.toggle('move-empty', fuel <= 0);
  wrap.classList.toggle('move-low', fuel > 0 && pct < 30);
  layoutMoveGauge();
}

function shortDelayName(p) {
  if (!p) return '?';
  if (p.displayName) return String(p.displayName).slice(0, 10);
  const raw = (p.name && String(p.name).split('·')[0].trim()) || `P${(p.slot | 0) + 1}`;
  return raw.slice(0, 10);
}

/** Mid-left turn-order rail: pip · name · delay (+ NOW / preview ghost). */
function updateDelayRail() {
  const rail = $('hud-delay-rail');
  const rowsEl = $('hud-delay-rows');
  if (!rail || !rowsEl) return;

  const order = (turnOrder && turnOrder.length) ? turnOrder : buildTurnOrder(players);
  rowsEl.innerHTML = '';
  rail.classList.toggle('is-empty', order.length === 0);

  for (const entry of order) {
    const p = players.find((pl) => pl && pl.slot === entry.slot) || players[entry.slot];
    const team = (p && p.team) || (entry.slot === 0 ? 'A' : 'B');
    const isNow = entry.slot === current && state === 'playing';
    const row = document.createElement('div');
    row.className = 'delay-rail-row'
      + (team === 'B' ? ' team-b' : ' team-a')
      + (isNow ? ' is-now' : '');
    row.dataset.slot = String(entry.slot);

    const pip = document.createElement('span');
    pip.className = 'delay-pip';
    pip.setAttribute('aria-hidden', 'true');

    const name = document.createElement('span');
    name.className = 'delay-name';
    name.textContent = shortDelayName(p);

    const delayNum = document.createElement('span');
    delayNum.className = 'delay-num';
    delayNum.textContent = String(entry.delay | 0);

    row.appendChild(pip);
    row.appendChild(name);
    row.appendChild(delayNum);

    if (isNow) {
      const now = document.createElement('span');
      now.className = 'delay-now';
      now.textContent = 'NOW';
      row.appendChild(now);
    }

    if (lastPassSlot != null && entry.slot === lastPassSlot) {
      const passTag = document.createElement('span');
      passTag.className = 'delay-pass';
      passTag.textContent = 'PASS';
      passTag.title = `Passed (+${PASS_DELAY})`;
      row.appendChild(passTag);
    }

    // Ghost next delay on current/local actor row when preview is available
    const localActor = mode !== 'online' || onlineSlot === current;
    if (isNow && localActor && Number.isFinite(lastDelayPreview)) {
      const ghost = document.createElement('span');
      ghost.className = 'delay-ghost';
      ghost.textContent = `→ ${lastDelayPreview | 0}`;
      row.appendChild(ghost);
    }

    rowsEl.appendChild(row);
  }
}

function updateHud() {
  if (state !== 'playing' && state !== 'over') return;
  if (!players.length) return;

  const aliveA = players.filter((p) => (p.team || (p.slot === 0 ? 'A' : 'B')) === 'A' && p.alive && p.hp > 0).length;
  const aliveB = players.filter((p) => (p.team || (p.slot === 0 ? 'A' : 'B')) === 'B' && p.alive && p.hp > 0).length;
  const elA = $('hud-alive-a');
  const elB = $('hud-alive-b');
  if (elA) elA.textContent = String(aliveA);
  if (elB) elB.textContent = String(aliveB);
  fillTeamList($('hud-list-a'), 'A');
  fillTeamList($('hud-list-b'), 'B');
  updateDelayRail();
  layoutDelayRail();
  if (mode !== 'online') tallyKOs(matchScore, players, scoreCredited);
  renderScorePanel();

  const mapEl = $('hud-map-name');
  if (mapEl) mapEl.textContent = matchMapName || getMap(matchMapId).name;
  const modeEl = $('hud-mode');
  if (modeEl) modeEl.textContent = matchMode || '1v1';

  updateWindHud();
  const cur = players[current];
  let turnLabel = 'Match over';
  if (state === 'playing' && cur) {
    if (mode === 'online') {
      turnLabel = cur.slot === onlineSlot ? 'Your turn' : `${cur.displayName || cur.name} turn`;
    } else {
      turnLabel = cur.isAI ? 'CPU turn' : `P${current + 1} turn`;
    }
  }
  $('turn-info').textContent = turnLabel;
  $('turn-timer').textContent = state === 'playing' ? `${Math.ceil(turnTime)}s` : '';

  if (cur) {
    const angEl = $('hud-angle');
    if (angEl) angEl.textContent = `${Math.round(cur.angle)}°`;
    const lastEl = $('hud-last-angle');
    if (lastEl) lastEl.textContent = cur.lastAngle != null ? `${Math.round(cur.lastAngle)}°` : '—';
    $('hud-power').textContent = charging ? `${Math.round(chargePower * 100)}%` : '—';
    $('hud-fuel').textContent = String(Math.round(cur.fuel));
    updateMoveGauge(cur);
    const meterEl = $('hud-haymaker-meter');
    if (meterEl) {
      const m = cur.haymakerMeter | 0;
      meterEl.textContent = String(m);
      meterEl.parentElement?.style.setProperty('--haymaker-fill', `${m}%`);
      meterEl.parentElement?.classList.toggle('haymaker-ready', canFireHaymaker(m));
    }
  }

  updateItemRow(cur);

  const row = $('weapon-row');
  row.innerHTML = '';
  if (cur) {
    const tankId = cur.tankId || cur.def?.id || 'bulwark';
    const human = mode === 'online' ? (onlineSlot === current) : !cur.isAI;
    const sel = cur.weaponSlot != null ? cur.weaponSlot : cur.selectedWeapon;
    for (const slot of listSlots()) {
      const def = getWeaponDef(tankId, slot);
      if (!def) continue;
      const b = document.createElement('button');
      const isHaymaker = slot === 'haymaker';
      const short = isHaymaker ? 'Haymaker' : String(slot);
      b.type = 'button';
      b.className = 'weapon-btn' + (sel === slot ? ' active' : '') + (isHaymaker ? ' weapon-haymaker' : '');
      let label = `${short}  ${def.name}`;
      if (slot === 2) label += ` (${cur.ammo2 | 0})`;
      const cost = delayCost(def);
      b.textContent = '';
      b.append(label + ' ');
      const costEl = document.createElement('span');
      costEl.className = 'wpn-delay-cost';
      costEl.textContent = `+${cost}`;
      b.appendChild(costEl);
      b.title = isHaymaker
        ? `Haymaker · costs ${HAYMAKER_COST} meter · delay +${cost}`
        : `Weapon ${slot} · delay +${cost}`;
      const haymakerShort = isHaymaker && !canFireHaymaker(cur.haymakerMeter);
      const ammoShort = slot === 2 && (cur.ammo2 | 0) <= 0;
      const itemBlocked = itemBlocksWeapon(cur.itemThisTurn, slot);
      b.disabled = !human || state !== 'playing' || waitingShot || haymakerShort || ammoShort || itemBlocked;
      if (haymakerShort || ammoShort || itemBlocked) b.classList.add('haymaker-disabled');
      if (itemBlocked) {
        b.classList.add('item-blocked');
        b.title = "Encore is active — can't combine with Haymaker";
      }
      b.addEventListener('click', () => selectLocalWeapon(slot));
      row.appendChild(b);
    }
  }
}


/** Desktop keys per item slot (HUD order). F-keys preventDefault'd; Q/E/R are non-F alternates. */
const ITEM_KEYS = {
  encore: { f: 'F1', alt: 'Q' },
  patchKit: { f: 'F2', alt: 'E' },
  overcharge: { f: 'F3', alt: 'R' },
};

/** Build item slots once (desktop HUD row + touch pad), then just toggle state. */
function ensureItemButtons() {
  const containers = [
    { el: $('item-row'), cls: 'item-btn', touch: false },
    { el: $('touch-items'), cls: 'touch-btn touch-item', touch: true },
  ];
  for (const { el, cls, touch } of containers) {
    if (!el || el.dataset.built === '1') continue;
    el.dataset.built = '1';
    for (const id of ITEM_IDS) {
      const def = ITEMS[id];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.dataset.item = id;
      b.setAttribute('aria-label', `${def.name}: ${def.desc} (delay +${def.delayCost})`);
      if (touch) {
        b.innerHTML = `<span class="ti-icon">${def.icon}</span><span class="ti-short">${def.short}</span>`;
      } else {
        const k = ITEM_KEYS[id];
        b.innerHTML = `<span class="item-key">${k.f}</span><span class="item-icon">${def.icon}</span>`
          + `<span class="item-name">${def.name}</span><span class="item-delay-cost">+${def.delayCost}</span>`;
        b.title = `${def.name} — ${def.desc}. Once per match · delay +${def.delayCost} · ${k.f} or ${k.alt}`;
      }
      // pointerdown so a tap on a touch pad registers instantly (and never starts aim drag)
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        unlockAudio();
        useLocalItem(id);
      });
      b.addEventListener('click', (e) => e.preventDefault());
      el.appendChild(b);
    }
  }
}

function updateItemRow(cur) {
  ensureItemButtons();
  const human = cur && (mode === 'online' ? (onlineSlot === current) : !cur.isAI);
  // Show the local player's own items online (even off-turn); else the current actor's
  const owner = mode === 'online' ? (players[onlineSlot] || cur) : cur;
  const used = (owner && owner.itemsUsed) || {};
  const active = owner && owner.itemThisTurn;
  const ownerSlotSel = owner ? (owner.weaponSlot != null ? owner.weaponSlot : owner.selectedWeapon) : 1;
  for (const b of document.querySelectorAll('#item-row .item-btn, #touch-items .touch-item')) {
    const id = b.dataset.item;
    const isUsed = !!used[id];
    const isActive = active === id && state === 'playing';
    // Encore never combines with Haymaker: blocked while Haymaker is selected
    const haymakerBlock = id === 'encore' && normalizeSlot(ownerSlotSel) === 'haymaker';
    b.classList.toggle('haymaker-block', haymakerBlock && !isUsed && !isActive);
    const blocked = !human || state !== 'playing' || waitingShot || charging || !!active || haymakerBlock;
    b.classList.toggle('used', isUsed && !isActive);
    b.classList.toggle('active', isActive);
    b.classList.toggle('blocked', !isUsed && blocked && !isActive);
    b.disabled = isUsed || blocked;
    b.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    b.dataset.state = isActive ? 'active' : isUsed ? 'used' : blocked ? 'blocked' : 'ready';
  }
}

// ---------- Touch / mobile virtual controls ----------
const DESKTOP_HINT = 'A/D move · ↑↓ aim · 1/2/Haymaker · F1–F3 (Q/E/R) items · hold Space · P pass · Esc/X cancel · M mute';
const MOBILE_HINT = '◀▶ move · ▲▼ aim · hold FIRE · Cancel · drag to aim';

function detectTouchUI() {
  try {
    // Coarse pointer (phones/tablets) or any touch surface
    if (window.matchMedia('(pointer: coarse)').matches) return true;
    if (typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 0) return true;
    // Narrow viewport (phone/tablet CSS width) — even with a mouse plugged in
    if (window.matchMedia('(max-width: 820px)').matches) return true;
    // Note: do not use (hover: none) alone — headless Chrome reports it on desktop
  } catch (_) { /* ignore */ }
  return false;
}

function clearVirtualMoveAimKeys() {
  for (const k of ['a', 'd', 'w', 's', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'KeyA', 'KeyD', 'KeyW', 'KeyS']) {
    keys[k] = false;
  }
}

function setVirtualKey(codes, down) {
  for (const c of codes) keys[c] = down;
}

function formatBuildLabel(info) {
  if (!info) return '…';
  const ver = info.version ? `v${String(info.version).replace(/^v/i, '')}` : 'v?';
  const c = info.commit && info.commit !== 'unknown' ? String(info.commit).slice(0, 7) : 'local';
  return `${ver} · ${c}`;
}

function applyBuildLabel(info) {
  const label = formatBuildLabel(info);
  const titleEl = $('title-version');
  if (titleEl) titleEl.textContent = label;
  const badge = $('build-badge');
  if (badge) {
    badge.textContent = label;
    badge.title = info?.builtAt ? `Built ${info.builtAt}` : 'Build version';
  }
  syncBuildBadgeVisibility();
}

function syncBuildBadgeVisibility() {
  const badge = $('build-badge');
  if (!badge) return;
  // Title panel already shows version; keep badge for in-match only
  const inMatch = state === 'playing' || state === 'over';
  badge.classList.toggle('hidden', !inMatch);
}

function dismissMobileHint(permanent) {
  mobileHintDismissed = !!permanent || mobileHintDismissed;
  if (mobileHintHideTimer) {
    clearTimeout(mobileHintHideTimer);
    mobileHintHideTimer = 0;
  }
  const hint = $('controls-hint');
  if (hint) hint.classList.add('hidden');
}

function scheduleMobileHintAutoHide() {
  if (mobileHintHideTimer) clearTimeout(mobileHintHideTimer);
  mobileHintHideTimer = setTimeout(() => {
    mobileHintHideTimer = 0;
    dismissMobileHint(true);
  }, 4000);
}

function syncControlsHint() {
  const hint = $('controls-hint');
  const text = $('controls-hint-text');
  if (!hint) return;
  const msg = touchUIWanted ? MOBILE_HINT : DESKTOP_HINT;
  if (text) text.textContent = msg;
  else hint.textContent = msg;
  hint.classList.add('hint-compact');
  const showPlaying = state === 'playing';
  const hide = !showPlaying || (touchUIWanted && mobileHintDismissed);
  hint.classList.toggle('hidden', hide);
  if (showPlaying && touchUIWanted && !mobileHintDismissed && !mobileHintHideTimer) {
    scheduleMobileHintAutoHide();
  }
}


/** Viewport fraction for tank X when framing on touch-ui (clears left/right pad clusters). */
function touchCamBiasFrac(follow) {
  if (!document.body.classList.contains('touch-ui')) return 0.5;
  if (!follow || follow.facing == null || follow.slot == null) return 0.5;
  // Facing right → sit ~30% from left; facing left → ~70% from left
  return follow.facing < 0 ? 0.7 : 0.3;
}

/** Fade touch pads while the local human is aiming (canvas arc under opaque DOM). */
function syncAimingClass() {
  const p = players[current];
  const human = mode === 'online' ? (onlineSlot === current) : !!(p && !p.isAI);
  const aiming =
    document.body.classList.contains('touch-ui') &&
    state === 'playing' &&
    !waitingShot &&
    human;
  document.body.classList.toggle('aiming', aiming);
}

function refreshTouchUI() {
  touchUIWanted = detectTouchUI();
  document.body.classList.toggle('touch-ui', touchUIWanted);
  invalidateHudLayout();
  const pad = $('touch-pad');
  syncControlsHint();
  const pch = document.querySelector('.power-cancel-hint');
  if (pch) pch.textContent = touchUIWanted ? 'Cancel' : 'Esc cancel';
  if (!pad) return;
  const show = touchUIWanted && state === 'playing';
  pad.classList.toggle('hidden', !show);
  pad.setAttribute('aria-hidden', show ? 'false' : 'true');
  if (!show) {
    clearVirtualMoveAimKeys();
    if (touchFireHeld) {
      touchFireHeld = false;
      spaceHeld = false;
      if (charging) releaseChargeFire();
      spaceArmed = true;
    }
    syncAimingClass();
    return;
  }
  const p = players[current];
  const human = mode === 'online' ? (onlineSlot === current) : !!(p && !p.isAI);
  pad.classList.toggle('inactive', !human);
  if (!human) {
    clearVirtualMoveAimKeys();
    if (touchFireHeld) {
      touchFireHeld = false;
      spaceHeld = false;
      pad.querySelector('.touch-fire')?.classList.remove('is-down');
      if (charging) { /* AI owns charge — don't release-fire */ }
      else spaceArmed = true;
    }
  }
  syncAimingClass();
}

function isSafeAutoReloadScreen() {
  return state === 'title' || state === 'lobby' || state === 'pick' || state === 'online-pick';
}

function showUpdateBanner() {
  const ban = $('update-banner');
  if (!ban || updateBannerDismissed) return;
  ban.classList.remove('hidden');
}

function hideUpdateBanner() {
  $('update-banner')?.classList.add('hidden');
}

function handleRemoteBuild(remote) {
  if (!remote || !remote.version) return false;
  if (!loadedBuild) {
    loadedBuild = remote;
    applyBuildLabel(remote);
    return false;
  }
  const same =
    String(remote.version) === String(loadedBuild.version) &&
    String(remote.commit || '') === String(loadedBuild.commit || '');
  if (same) return false;
  if (isSafeAutoReloadScreen() && !updateBannerDismissed) {
    // Soft reload on title/lobby so mid-match isn't nuked
    location.reload();
    return true;
  }
  showUpdateBanner();
  return true;
}

async function pollVersion(force) {
  try {
    const res = await fetch('/api/version', { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    if (force && !loadedBuild) {
      loadedBuild = data;
      applyBuildLabel(data);
      return data;
    }
    handleRemoteBuild(data);
    return data;
  } catch (_) {
    return null;
  }
}

function initVersionWatcher() {
  pollVersion(true);
  setInterval(() => pollVersion(false), 45000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') pollVersion(false);
  });
  $('btn-refresh-now')?.addEventListener('click', () => {
    location.reload();
  });
  $('btn-refresh-later')?.addEventListener('click', () => {
    updateBannerDismissed = true;
    hideUpdateBanner();
  });
  $('hint-dismiss')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dismissMobileHint(true);
  });
}

function bindTouchHold(btn, onDown, onUp) {
  if (!btn) return;
  const down = (e) => {
    e.preventDefault();
    e.stopPropagation();
    unlockAudio();
    btn.classList.add('is-down');
    try { btn.setPointerCapture?.(e.pointerId); } catch (_) {}
    onDown(e);
  };
  const up = (e) => {
    e.preventDefault();
    e.stopPropagation();
    btn.classList.remove('is-down');
    onUp(e);
  };
  btn.addEventListener('pointerdown', down);
  btn.addEventListener('pointerup', up);
  btn.addEventListener('pointercancel', up);
  btn.addEventListener('lostpointercapture', up);
}

function initTouchControls() {
  const pad = $('touch-pad');
  if (!pad || pad.dataset.haymaker === '1') return;
  pad.dataset.haymaker = '1';
  // v1.10.1: long-press on FIRE / pads / items must not open the OS context menu
  // (it stole the touch and released a charge early). Delegated → covers items too.
  const noMenu = (e) => { e.preventDefault(); };
  pad.addEventListener('contextmenu', noMenu);
  $('weapon-row')?.addEventListener('contextmenu', (e) => {
    if (document.body.classList.contains('touch-ui')) e.preventDefault();
  });

  const holdMap = {
    'move-left': ['a', 'ArrowLeft', 'KeyA'],
    'move-right': ['d', 'ArrowRight', 'KeyD'],
    'aim-up': ['w', 'ArrowUp', 'KeyW'],
    'aim-down': ['s', 'ArrowDown', 'KeyS'],
  };

  for (const btn of pad.querySelectorAll('.touch-btn[data-act]')) {
    const act = btn.getAttribute('data-act');
    if (holdMap[act]) {
      const codes = holdMap[act];
      const isAim = act.startsWith('aim');
      bindTouchHold(
        btn,
        () => {
          setVirtualKey(codes, true);
          if (isAim) {
            keyboardAimUntil = performance.now() + 450;
            dragAim = null;
          }
        },
        () => setVirtualKey(codes, false),
      );
    } else if (act === 'fire') {
      bindTouchHold(
        btn,
        () => {
          touchFireHeld = true;
          spaceHeld = true;
          tryStartCharge();
        },
        () => {
          touchFireHeld = false;
          spaceHeld = false;
          if (charging) releaseChargeFire();
          spaceArmed = true;
        },
      );
    } else if (act === 'cancel') {
      // Tap (not hold) — fire on pointerdown
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        unlockAudio();
        btn.classList.add('is-down');
        handleCancel();
        // If FIRE was held, cancelCharge already set spaceArmed=false; keep fire held state consistent
        if (touchFireHeld) {
          touchFireHeld = false;
          spaceHeld = false;
          btn.ownerDocument.getElementById('touch-pad')
            ?.querySelector('.touch-fire')?.classList.remove('is-down');
          spaceArmed = true;
        }
      });
      const clear = (e) => {
        e.preventDefault();
        btn.classList.remove('is-down');
      };
      btn.addEventListener('pointerup', clear);
      btn.addEventListener('pointercancel', clear);
    } else if (act === 'pass') {
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        unlockAudio();
        btn.classList.add('is-down');
        passTurn();
      });
      const clearP = (e) => {
        e.preventDefault();
        btn.classList.remove('is-down');
      };
      btn.addEventListener('pointerup', clearP);
      btn.addEventListener('pointercancel', clearP);
    }
  }

  const reeval = () => refreshTouchUI();
  window.addEventListener('resize', reeval);
  try {
    const mq = window.matchMedia('(pointer: coarse), (max-width: 820px)');
    mq.addEventListener?.('change', reeval);
    mq.addListener?.(reeval);
  } catch (_) { /* ignore */ }
  refreshTouchUI();
}

// ---------- Input ----------
function isSpaceEvent(e) {
  return e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
}

function releaseChargeFire() {
  if (state !== 'playing' || !charging) return;
  if (touchUIWanted) dismissMobileHint(true);
  const p = players[current];
  if (mode === 'online') {
    if (!p || onlineSlot !== current || waitingShot) {
      charging = false;
      powerBarWrap.classList.add('hidden');
      return;
    }
    const pow = Math.min(1, Math.max(0.05, chargePower));
    net?.fire(pow, p.angle, p.facing, p.weaponSlot || p.selectedWeapon || 1);
    charging = false;
    chargePower = 0;
    chargeDir = 1;
    powerBarWrap.classList.add('hidden');
    spaceArmed = false;
    return;
  }
  // During CPU turn the AI owns the charge bar — ignore Space release
  if (!p || p.isAI || waitingShot) {
    if (p && p.isAI) return;
    cancelCharge();
    return;
  }
  fireShot(p, Math.min(1, Math.max(0.05, chargePower)));
}

function tryStartCharge() {
  const p = players[current];
  if (state !== 'playing' || waitingShot || !p || charging) return;
  if (mode === 'online') {
    if (onlineSlot !== current) return;
  } else if (p.isAI) {
    return;
  }
  if (!spaceArmed) return;
  charging = true;
  chargePower = 0; // rise from empty
  chargeDir = 1;
  lastChargeTickBucket = -1;
  moveVel = 0;
  powerBarWrap.classList.remove('hidden');
  powerBarWrap.classList.remove('falling', 'at-peak');
  powerBarWrap.classList.add('at-bottom');
  powerFill.style.width = '0%';
  const dirEl = document.getElementById('power-dir');
  if (dirEl) dirEl.textContent = '▲';
  unlockAudio();
  sfx.charge();
  if (mode === 'online') net?.chargeStart();
}

function onKey(e, down) {
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  keys[k] = down;
  keys[e.code] = down;

  if (isSpaceEvent(e)) {
    e.preventDefault();
    spaceHeld = down;
    if (down) {
      tryStartCharge();
    } else {
      // falling edge: fire at current oscillator power, then re-arm for next press
      if (charging) releaseChargeFire();
      spaceArmed = true;
    }
    return;
  }

  // Items lite: F1–F3 (preventDefault so browser help / find never open) + Q/E/R
  const fItem = e.key === 'F1' || e.code === 'F1' ? 'encore'
    : e.key === 'F2' || e.code === 'F2' ? 'patchKit'
      : e.key === 'F3' || e.code === 'F3' ? 'overcharge' : null;
  if (fItem) {
    e.preventDefault();
    e.stopPropagation();
    if (down && !e.repeat) useLocalItem(fItem);
    return;
  }
  const inField = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA');
  if (!inField && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const altItem = e.code === 'KeyQ' ? 'encore' : e.code === 'KeyE' ? 'patchKit' : e.code === 'KeyR' ? 'overcharge' : null;
    if (altItem) {
      if (state === 'playing') e.preventDefault();
      if (down && !e.repeat) useLocalItem(altItem);
      return;
    }
  }

  if (!down) {
    if (k === 'm' || e.code === 'KeyM') {
      toggleMute();
      return;
    }
    return;
  }

  // keydown (non-space)
  if (e.code === 'Digit1' || e.code === 'Numpad1' || k === '1') {
    e.preventDefault();
    selectLocalWeapon(1);
    return;
  }
  if (e.code === 'Digit2' || e.code === 'Numpad2' || k === '2') {
    e.preventDefault();
    selectLocalWeapon(2);
    return;
  }
  if (e.code === 'Digit3' || e.code === 'Numpad3' || k === '3' || e.code === 'KeyH' || k === 'h') {
    e.preventDefault();
    selectLocalWeapon('haymaker');
    return;
  }
  if (k === 'escape' || e.code === 'Escape' || k === 'x' || e.code === 'KeyX') {
    e.preventDefault();
    handleCancel();
    return;
  }
  if (e.code === 'KeyP' || k === 'p') {
    e.preventDefault();
    // Holding P must not chain a 2nd PASS via OS key-repeat when the turn comes back
    if (e.repeat) return;
    passTurn();
    return;
  }
}

function toggleMute() {
  setMuted(!isMuted());
  muteBtn.textContent = isMuted() ? '🔇' : '🔊';
}

window.addEventListener('keydown', (e) => onKey(e, true));
window.addEventListener('keyup', (e) => onKey(e, false));

initTouchControls();

muteBtn.addEventListener('click', () => { unlockAudio(); toggleMute(); });

// Mouse / touch aim on canvas
function canvasPos(e) {
  const rect = canvas.getBoundingClientRect();
  const clientX = e.touches ? e.touches[0].clientX : e.clientX;
  const clientY = e.touches ? e.touches[0].clientY : e.clientY;
  const sx = ((clientX - rect.left) / rect.width) * W;
  const sy = ((clientY - rect.top) / rect.height) * H;
  return { sx, sy, wx: sx + camera.x, wy: sy + camera.y };
}

canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
});

canvas.addEventListener('pointerdown', (e) => {
  if (state !== 'playing') return;
  const p = players[current];
  if (!p) return;
  if (mode === 'online' ? onlineSlot !== current : p.isAI) return;
  unlockAudio();
  // Right-click / secondary button = cancel charge or early-detonate
  if (e.button === 2) {
    e.preventDefault();
    handleCancel();
    return;
  }
  if (waitingShot || charging) return;
  // Don't steal aim from recent keyboard angle tweaks
  if (performance.now() < keyboardAimUntil) return;
  const pos = canvasPos(e);
  dragAim = { sx0: pos.sx, sy0: pos.sy, active: false, ...pos };
  canvas.setPointerCapture?.(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragAim || state !== 'playing') return;
  const p = players[current];
  if (!p || waitingShot || charging) return;
  if (mode === 'online' ? onlineSlot !== current : p.isAI) return;
  if (performance.now() < keyboardAimUntil) return;
  const pos = canvasPos(e);
  const dist = Math.hypot(pos.sx - dragAim.sx0, pos.sy - dragAim.sy0);
  // Require a small drag so taps / accidental clicks don't fight keyboard aim
  if (!dragAim.active && dist < 10) return;
  dragAim.active = true;
  aimAt(p, pos.wx, pos.wy);
});
canvas.addEventListener('pointerup', () => {
  dragAim = null;
});
canvas.addEventListener('pointercancel', () => {
  dragAim = null;
});

function aimAt(p, wx, wy) {
  const dx = wx - p.x;
  const dy = p.y - wy; // up positive for angle
  if (Math.abs(dx) > 4) p.facing = dx > 0 ? 1 : -1;
  // Pointer gives world elevation; store body-relative so tilt still rotates launch
  const worldAng = (Math.atan2(dy, Math.abs(dx)) * 180) / Math.PI;
  const bodyAng = worldAng + (p.facing || 1) * (p.tilt || 0);
  p.angle = Math.max(5, Math.min(85, bodyAng));
  if (mode === 'online' && onlineSlot === current) {
    net?.input({ aimAngle: p.angle, facing: p.facing, move: 0 });
  }
}


/** Triangle oscillator step with mild ease near 0/100 (readable peaks, less twitchy). */
function stepChargeOscillator() {
  const edge = Math.min(chargePower, 1 - chargePower); // 0 at ends, 0.5 at mid
  const t = Math.min(1, edge / 0.16);
  // smoothstep: ~0.58x near ends → 1x through the mid band
  const ease = 0.58 + 0.42 * (t * t * (3 - 2 * t));
  chargePower += chargeDir * (FIXED_DT / CHARGE_HALF_MS) * ease;
  if (chargePower >= 1) { chargePower = 1; chargeDir = -1; }
  else if (chargePower <= 0) { chargePower = 0; chargeDir = 1; }
  powerFill.style.width = `${chargePower * 100}%`;
  powerBarWrap.classList.toggle('falling', chargeDir < 0);
  powerBarWrap.classList.toggle('at-peak', chargePower >= 0.98);
  powerBarWrap.classList.toggle('at-bottom', chargePower <= 0.02);
  const dirEl = document.getElementById('power-dir');
  if (dirEl) dirEl.textContent = chargeDir > 0 ? '▲' : '▼';
}

// ---------- Fixed-tick player control ----------
function tickPlayerControl(p) {
  const myTurn = mode === 'online' ? (onlineSlot === current) : (p && !p.isAI);
  if (!p || waitingShot || state !== 'playing' || !myTurn) {
    moveVel = 0;
    return;
  }

  const left = keys['a'] || keys['ArrowLeft'] || keys['KeyA'];
  const right = keys['d'] || keys['ArrowRight'] || keys['KeyD'];
  const up = keys['w'] || keys['ArrowUp'] || keys['KeyW'];
  const down = keys['s'] || keys['ArrowDown'] || keys['KeyS'];
  const shift = keys['Shift'] || keys['ShiftLeft'] || keys['ShiftRight'];

  if (mode === 'online') {
    // Local aim + charge UX; movement/fire authority on server
    if (charging) {
      moveVel = 0;
      stepChargeOscillator();
      const bucket = Math.floor(chargePower * 10);
      if (bucket !== lastChargeTickBucket) {
        lastChargeTickBucket = bucket;
        sfx.chargeTick(chargePower);
      }
    } else if (up || down) {
      const step = shift ? ANGLE_SPEED_FAST : ANGLE_SPEED;
      if (up) p.angle = Math.min(85, p.angle + step);
      if (down) p.angle = Math.max(5, p.angle - step);
      keyboardAimUntil = performance.now() + 450;
      dragAim = null;
    }
    const wish = charging ? 0 : ((right ? 1 : 0) - (left ? 1 : 0));
    const angleDelta = charging ? 0 : ((up ? 1 : 0) - (down ? 1 : 0));
    const now = performance.now();
    if (now - lastOnlineInputSent > 32) {
      lastOnlineInputSent = now;
      net?.input({
        move: wish,
        angleDelta,
        shift: !!shift,
        aimAngle: p.angle,
        facing: p.facing,
      });
    }
    return;
  }

  // No driving while charging — classic artillery lock
  if (charging) {
    moveVel = 0;
  } else {
    const wish = (right ? 1 : 0) - (left ? 1 : 0);
    const maxSp = p.def.moveSpeed;
    if (wish !== 0 && p.fuel > 0) {
      moveVel += wish * MOVE_ACCEL;
      if (moveVel > maxSp) moveVel = maxSp;
      if (moveVel < -maxSp) moveVel = -maxSp;
    } else {
      moveVel *= MOVE_FRICTION;
      if (Math.abs(moveVel) < 0.05) moveVel = 0;
    }
    if (moveVel !== 0) {
      const dir = moveVel > 0 ? 1 : -1;
      const ok = tryMove(p, dir, Math.abs(moveVel));
      if (!ok) moveVel = 0;
    }
  }

  if (up || down) {
    // Fine by default; Shift = coarse (faster) — classic desktop feel
    const step = shift ? ANGLE_SPEED_FAST : ANGLE_SPEED;
    if (up) p.angle = Math.min(85, p.angle + step);
    if (down) p.angle = Math.max(5, p.angle - step);
    keyboardAimUntil = performance.now() + 450;
    dragAim = null; // drop pointer aim so it doesn't fight
  }

  if (charging) {
    // Triangle oscillator: up then down while held
    stepChargeOscillator();
    // Soft tick each ~10% bucket change
    const bucket = Math.floor(chargePower * 10);
    if (bucket !== lastChargeTickBucket) {
      lastChargeTickBucket = bucket;
      sfx.chargeTick(chargePower);
    }
  }
}

// ---------- Update loop ----------
function loop(ts) {
  const dt = Math.min(40, ts - lastTs);
  lastTs = ts;
  if (state === 'playing') {
    updatePlaying(dt);
  }
  render();
  animId = requestAnimationFrame(loop);
}

function updatePlaying(dt) {
  const p = players[current];
  if (mode !== 'online') {
    turnAcc += dt;
    if (turnAcc >= 1000) {
      turnAcc -= 1000;
      if (!waitingShot) {
        turnTime -= 1;
        if (turnTime <= 5 && turnTime >= 0) sfx.tick();
        if (turnTime <= 0 && !waitingShot) {
          // auto-skip / weak fire
          if (!p.isAI) {
            if (charging) fireShot(p, Math.min(1, chargePower));
            else {
              passTurn({ timeout: true });
            }
          } else {
            forceAIAction('turn-timer');
          }
        }
      }
    }
  }

  // CPU idle watchdog: if turn advanced but AI never fired, force a shot/skip
  if (
    mode !== 'online' &&
    p &&
    p.isAI &&
    p.alive &&
    state === 'playing' &&
    !waitingShot &&
    projectiles.length === 0 &&
    pendingSpawns.length === 0
  ) {
    const idleMs = performance.now() - aiTurnStartedAt;
    if (idleMs > AI_IDLE_LIMIT_MS) {
      forceAIAction('idle-watchdog');
    }
  }

  // Fixed-tick input / move / charge / ballistics so preview == live at any FPS
  physicsAcc += dt;
  let guard = 0;
  while (physicsAcc >= FIXED_DT && guard++ < 5) {
    physicsAcc -= FIXED_DT;
    // Re-read current each tick: a CPU PASS inside updateAI() hands the turn over mid-frame
    tickPlayerControl(players[current]);
    if (mode !== 'online') {
      updateAI();
      updateProjectiles();
    }
  }

  // particles
  for (let i = particles.length - 1; i >= 0; i--) {
    const q = particles[i];
    q.vy += 0.12;
    q.x += q.vx;
    q.y += q.vy;
    q.life--;
    if (q.life <= 0) particles.splice(i, 1);
  }
  for (let i = floatingTexts.length - 1; i >= 0; i--) {
    const ft = floatingTexts[i];
    ft.y -= (ft.vy != null ? ft.vy : 0.7);
    ft.life--;
    if (ft.life <= 0) floatingTexts.splice(i, 1);
  }
  for (let i = explosions.length - 1; i >= 0; i--) {
    const ex = explosions[i];
    ex.life++;
    ex.r = ex.max * Math.min(1, ex.life / 8);
    if (ex.life > ex.maxLife) explosions.splice(i, 1);
  }

  // camera (touch-ui biases tank toward pad-clear side of viewport)
  let tx = camera.x;
  if (camera.follow && camera.follow.x != null) {
    tx = camera.follow.x - W * touchCamBiasFrac(camera.follow);
  } else if (p) {
    tx = p.x - W * touchCamBiasFrac(p);
  }
  camera.x += (tx - camera.x) * 0.08;
  const camMax = Math.max(0, (worldW || WORLD.w) - W);
  camera.x = Math.max(0, Math.min(camMax, camera.x));
  if (camera.shake > 0) camera.shake *= 0.86;

  // Derive / smooth chassis tilt from heightmap (local + online — stays synced after craters)
  if (terrain) {
    for (const pl of players) {
      if (pl) updateBodyTilt(pl, false);
    }
  }

  if (messageTimer > 0) messageTimer--;
  updateHud();
  syncAimingClass();
}

// ---------- Banner / bottom-HUD layout (v1.10.1) ----------

/**
 * Canvas-space y for the message banner: the center wind/turn panel's measured
 * getBoundingClientRect().bottom + gap, mapped through the canvas CSS scale
 * (the canvas is letterboxed / non-uniformly scaled on phones). Cached; cleared
 * on resize / panel resize.
 */
function bannerCanvasY() {
  if (bannerYCache != null) return bannerYCache;
  const panel = document.querySelector('.hud-center');
  const c = canvas.getBoundingClientRect();
  const pr = panel?.getBoundingClientRect();
  if (!pr || !c.height || (!pr.width && !pr.height)) return BANNER_FALLBACK_Y; // HUD hidden: retry next frame
  const sy = H / c.height;
  let y = (pr.bottom + BANNER_GAP_CSS - c.top) * sy;
  y = Math.max(4, Math.min(H - BANNER_H - 4, Math.ceil(y)));
  bannerYCache = y;
  return y;
}

/** Banner rect in CSS px (tests). */
function bannerCssRect() {
  const c = canvas.getBoundingClientRect();
  const sx = c.width / W;
  const sy = c.height / H;
  const y = bannerCanvasY();
  return {
    left: c.left + (W / 2 - BANNER_W / 2) * sx,
    top: c.top + y * sy,
    right: c.left + (W / 2 + BANNER_W / 2) * sx,
    bottom: c.top + (y + BANNER_H) * sy,
  };
}


function rectVisible(el) {
  if (!el || el.offsetParent === null) return null;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return null;
  const r = el.getBoundingClientRect();
  return r.width && r.height ? r : null;
}

/**
 * MOVE gauge: nearest vertical slot to its CSS default that overlaps none of the
 * weapon chips / item buttons / readout / hint / touch controls in its column.
 * The power bar is then kept directly above the gauge (gauge stays "under" it).
 */
function layoutMoveGauge(force = false) {
  const g = $('move-gauge-wrap');
  if (!g || g.classList.contains('hidden')) { moveGaugeLayoutDirty = true; return; }
  const now = performance.now();
  if (!force && !moveGaugeLayoutDirty && now - moveGaugeLayoutAt < 500) return;
  moveGaugeLayoutDirty = false;
  moveGaugeLayoutAt = now;
  g.style.bottom = '';
  powerBarWrap.style.bottom = '';
  const r0 = g.getBoundingClientRect();
  if (!r0.width || !r0.height) { moveGaugeLayoutDirty = true; return; }
  const baseBottom = parseFloat(getComputedStyle(g).bottom) || 0;
  const cbBottom = r0.bottom + baseBottom; // containing-block bottom edge (CSS px)
  const vh = window.innerHeight || cbBottom;
  const minTop = (rectVisible(document.querySelector('.hud-center'))?.bottom || 0) + 4;
  const PAD = 3;
  const obs = [...document.querySelectorAll(MOVE_GAUGE_OBSTACLES)]
    .map(rectVisible)
    .filter((r) => r && r.left < r0.right - 0.5 && r0.left < r.right - 0.5);
  const h = r0.height;
  const fits = (top) => top >= minTop && top + h <= vh - 2 &&
    obs.every((r) => !(top < r.bottom + PAD && r.top - PAD < top + h));
  let d = 0;
  if (!fits(r0.top)) {
    d = null;
    // Prefer a slot below (keeps the power bar where it is, off the battlefield),
    // else the nearest slot above.
    for (let k = 1; k <= 120 && d == null; k++) if (fits(r0.top + k)) d = k;
    for (let k = 1; k <= 400 && d == null; k++) if (fits(r0.top - k)) d = -k;
    if (d == null) d = 0;
  }
  if (d) g.style.bottom = `${Math.round(baseBottom - d)}px`;
  const gaugeTop = r0.top + d;
  // Power bar sits above the gauge; lift it if its default bottom would cover it
  const pbBottomPx = parseFloat(getComputedStyle(powerBarWrap).bottom);
  if (Number.isFinite(pbBottomPx)) {
    const pbEdge = cbBottom - pbBottomPx;
    if (pbEdge > gaugeTop - 2) powerBarWrap.style.bottom = `${Math.ceil(cbBottom - (gaugeTop - 2))}px`;
  }
}

// ---------- Team score panel (slice 4) ----------
function myScoreTeam() {
  if (mode === 'online') return players[onlineSlot]?.team || 'A';
  return 'A'; // vs AI: you are P1 (Azure); hotseat: P1's team is "My Team"
}
function currentScoreView() {
  return scoreView(matchScore, matchSeries, myScoreTeam());
}
function teamClass(t) { return t === 'B' ? 'team-crimson' : 'team-azure'; }
function renderScorePanel() {
  const el = $('hud-score');
  if (!el) return;
  const v = currentScoreView();
  const prominent = mode === 'online' && (matchMode === '2v2' || matchMode === '3v3');
  el.classList.toggle('prominent', prominent);
  el.classList.toggle('compact', !prominent);
  const mine = $('score-mine');
  const enemy = $('score-enemy');
  if (mine.textContent !== String(v.mine)) mine.textContent = String(v.mine);
  if (enemy.textContent !== String(v.enemy)) enemy.textContent = String(v.enemy);
  const ms = $('score-side-mine');
  const es = $('score-side-enemy');
  ms.className = `score-side mine ${teamClass(v.myTeam)}`;
  es.className = `score-side enemy ${teamClass(v.enemyTeam)}`;
  ms.title = `My Team (${v.myName})`;
  es.title = `Enemy (${v.enemyName})`;
  const ser = $('score-series');
  if (ser.textContent !== v.seriesText) ser.textContent = v.seriesText;
  ser.classList.toggle('hidden', !v.seriesText);
  el.setAttribute('aria-label', v.text + (v.seriesText ? ` · ${v.seriesText}` : ''));
  layoutScorePanel();
}
/**
 * Fixed slot: right-aligned directly under the enemy-side team card (#hud-team-b),
 * clear of .hud-center / banner (centre column), delay rail (left) and every
 * bottom control. Re-measured each HUD update so 3v3 lists push it down.
 */
function layoutScorePanel() {
  const el = $('hud-score');
  const tb = $('hud-team-b');
  if (!el || !tb) return;
  const r = tb.getBoundingClientRect();
  if (!r.width) return;
  const top = `${Math.round(r.bottom + 6)}px`;
  const right = `${Math.max(4, Math.round(window.innerWidth - r.right))}px`;
  if (el.style.top !== top) el.style.top = top;
  if (el.style.right !== right) el.style.right = right;
  layoutDelayRail();
}

/** v1.12.0: ORDER rail sits directly under the Azure card (3v3 lists push it down), never over it. */
function layoutDelayRail() {
  const rail = $('hud-delay-rail');
  const ta = $('hud-team-a');
  if (!rail || !ta) return;
  const r = ta.getBoundingClientRect();
  if (!r.width) return;
  const hud = rail.offsetParent ? rail.offsetParent.getBoundingClientRect() : { top: 0 };
  const top = `${Math.round(r.bottom - hud.top + 6)}px`;
  if (rail.style.top !== top) rail.style.top = top;
}
function renderOverScore() {
  const el = $('over-score');
  if (!el) return;
  const v = currentScoreView();
  el.innerHTML = '';
  const line = document.createElement('div');
  line.className = 'over-score-line';
  line.innerHTML = `<span class="${teamClass(v.myTeam)}">My Team <b>${v.mine}</b></span> : <span class="${teamClass(v.enemyTeam)}"><b>${v.enemy}</b> Enemy</span>`;
  el.appendChild(line);
  if (v.seriesText) {
    const ser = document.createElement('div');
    ser.className = 'over-series';
    ser.textContent = v.seriesText;
    el.appendChild(ser);
  }
}

function invalidateHudLayout() {
  bannerYCache = null;
  try { layoutScorePanel(); } catch (_) { /* pre-init */ }
  moveGaugeLayoutDirty = true;
}
window.addEventListener('resize', invalidateHudLayout);
window.addEventListener('orientationchange', invalidateHudLayout);
try {
  const ro = new ResizeObserver(invalidateHudLayout);
  for (const sel of ['.hud-center', '#game', '.hud-bottom', '#weapon-row', '#item-row', '#controls-hint']) {
    const el = document.querySelector(sel);
    if (el) ro.observe(el);
  }
} catch (_) { /* old browsers: resize + periodic relayout still apply */ }

// ---------- Render ----------
function render() {
  const shakeX = camera.shake ? (Math.random() - 0.5) * camera.shake : 0;
  const shakeY = camera.shake ? (Math.random() - 0.5) * camera.shake : 0;
  ctx.save();
  ctx.translate(-camera.x + shakeX, shakeY);

  drawSky();
  drawClouds();
  drawTerrain();
  drawPlayers();
  drawProjectiles();
  drawParticles();
  drawExplosions();
  drawFloating();
  if (state === 'playing' && !waitingShot) drawAimGuide(players[current]);
  if (state === 'playing' && waitingShot && lastFiredPreview) drawFiredGhost();

  ctx.restore();

  if (messageTimer > 0 && messageBanner) {
    // Below the wind/turn center panel (measured, see bannerCanvasY) so it never covers it
    const by = bannerCanvasY();
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(W / 2 - BANNER_W / 2, by, BANNER_W, BANNER_H);
    ctx.strokeStyle = '#ffb02066';
    ctx.strokeRect(W / 2 - BANNER_W / 2, by, BANNER_W, BANNER_H);
    ctx.fillStyle = '#fff';
    ctx.font = '600 16px system-ui,sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(messageBanner, W / 2, by + 24);
  }

  // Persistent Esc-cancel hint while charging or shot in flight (human turn)
  if (state === 'playing') {
    const cur = players[current];
    const humanTurn = mode === 'online' ? (onlineSlot === current) : (cur && !cur.isAI);
    const showCancel = humanTurn && (charging || (waitingShot && (projectiles.length > 0 || pendingSpawns.length > 0)));
    if (showCancel) {
      const touch = document.body.classList.contains('touch-ui');
      const cy = touch ? H - 168 : H - 100;
      ctx.fillStyle = 'rgba(10,16,28,0.7)';
      ctx.fillRect(W / 2 - 110, cy - 18, 220, 26);
      ctx.fillStyle = '#ffb020';
      ctx.font = '700 13px system-ui,sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        touch
          ? (charging ? 'Cancel aborts charge' : 'Cancel = early detonate')
          : (charging ? 'Esc / X cancel' : 'Esc / X early detonate'),
        W / 2,
        cy,
      );
    }
  }

  // title idle backdrop
  if (state === 'title' || state === 'pick') {
    // still draw world behind screens — ensure we have terrain preview
  }
}

function drawSky() {
  const map = getMap(matchMapId);
  const sky = map.sky || ['#6ec6ff', '#a8dffc', '#c8ebff', '#8bc34a'];
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, sky[0]);
  g.addColorStop(0.45, sky[1]);
  g.addColorStop(0.7, sky[2]);
  g.addColorStop(1, sky[3]);
  ctx.fillStyle = g;
  ctx.fillRect(camera.x - 20, 0, W + 40, H);

  // sun
  ctx.fillStyle = '#ffe566';
  ctx.beginPath();
  ctx.arc(camera.x + W * 0.82, 90, 40, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff6a088';
  ctx.beginPath();
  ctx.arc(camera.x + W * 0.82, 90, 55, 0, Math.PI * 2);
  ctx.fill();
}

function drawClouds() {
  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  const t = performance.now() * 0.00002;
  for (let i = 0; i < 6; i++) {
    const cx = ((i * 280 + t * (20 + i * 5) * 1000) % ((worldW || WORLD.w) + 200)) - 100;
    const cy = 60 + (i % 3) * 40;
    cloud(cx, cy, 28 + (i % 3) * 8);
  }
}

function cloud(x, y, r) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.arc(x + r * 0.9, y + 4, r * 0.75, 0, Math.PI * 2);
  ctx.arc(x - r * 0.8, y + 6, r * 0.65, 0, Math.PI * 2);
  ctx.fill();
}

function drawTerrain() {
  if (!terrain) return;
  const ww = terrain.length;
  const map = getMap(matchMapId);
  const dirtCols = map.dirt || ['#7ec850', '#5a9e38', '#8b5a2b', '#4a3018'];
  ctx.beginPath();
  ctx.moveTo(0, H);
  for (let x = 0; x < ww; x += 2) {
    ctx.lineTo(x, terrain[x]);
  }
  ctx.lineTo(ww - 1, H);
  ctx.closePath();
  const dirt = ctx.createLinearGradient(0, H * 0.4, 0, H);
  dirt.addColorStop(0, dirtCols[0]);
  dirt.addColorStop(0.08, dirtCols[1]);
  dirt.addColorStop(0.2, dirtCols[2]);
  dirt.addColorStop(1, dirtCols[3]);
  ctx.fillStyle = dirt;
  ctx.fill();

  ctx.strokeStyle = map.grass || '#4caf50';
  ctx.lineWidth = 4;
  ctx.beginPath();
  for (let x = 0; x < ww; x += 2) {
    if (x === 0) ctx.moveTo(x, terrain[x]);
    else ctx.lineTo(x, terrain[x]);
  }
  ctx.stroke();

  ctx.strokeStyle = map.tuft || '#66bb6a';
  ctx.lineWidth = 1.5;
  for (let x = 4; x < ww; x += 18) {
    const y = terrain[x];
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x - 2, y - 6);
    ctx.moveTo(x, y);
    ctx.lineTo(x + 3, y - 7);
    ctx.stroke();
  }
}

function drawPlayers() {
  for (const p of players) {
    const team = p.team || (p.slot === 0 ? 'A' : 'B');
    const tcol = p.teamColor || (team === 'A' ? '#4da3ff' : '#ff6b6b');
    const tilt = p.tilt || 0;
    const tiltRad = (tilt * Math.PI) / 180;
    // Body-relative aim: barrel local = p.angle; body rotate(tilt) yields worldAimDeg
    const barrelDeg = p.angle || 0;
    if (!p.alive && p.hp <= 0) {
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(tiltRad);
      ctx.globalAlpha = 0.5;
      drawTankSprite(ctx, p.def, { facing: p.facing, angleDeg: 15, hurt: true });
      ctx.restore();
      continue;
    }
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(tiltRad);
    const flashing = p.hurtFlash > 0;
    drawTankSprite(ctx, p.def, {
      facing: p.facing,
      angleDeg: barrelDeg,
      hurt: flashing,
    });
    if (flashing) {
      // Brief impact halo so hits read on mobile + desktop
      const pulse = Math.min(1, p.hurtFlash / 18);
      ctx.beginPath();
      ctx.arc(0, -6, 28 + (1 - pulse) * 10, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255,224,100,${0.55 * pulse})`;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.fillStyle = `rgba(255,255,255,${0.18 * pulse})`;
      ctx.beginPath();
      ctx.arc(0, -6, 22, 0, Math.PI * 2);
      ctx.fill();
      p.hurtFlash--;
    }
    ctx.restore();

    // team label
    const label = p.displayName || `P${p.slot + 1}`;
    ctx.font = '700 10px system-ui,sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(p.x - 28, p.y - 52, 56, 12);
    ctx.fillStyle = tcol;
    ctx.fillText(label.slice(0, 10), p.x, p.y - 43);

    // tiny HP pip (team color)
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.fillRect(p.x - 18, p.y - 36, 36, 5);
    ctx.fillStyle = tcol;
    ctx.fillRect(p.x - 18, p.y - 36, 36 * (p.hp / p.maxHp), 5);

    // active shooter ring
    if (p.slot === current && state === 'playing') {
      ctx.strokeStyle = '#ffb020';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(p.x, p.y - 8, 26, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

function drawAimGuide(p) {
  if (!p) return;
  if (mode === 'online') {
    if (onlineSlot !== current || p.slot !== onlineSlot) return;
  } else if (p.isAI) return;
  // Same integrator + muzzle + wind as live shots
  const pow = charging ? Math.max(0.05, chargePower) : 0.55;
  const pts = simulateTrajectory(p, pow, 220);
  const windish = Math.abs(wind) > 3;
  const touch = document.body.classList.contains('touch-ui');
  const col = charging
    ? (windish ? 'rgba(62,207,255,0.95)' : 'rgba(255,176,32,0.95)')
    : (touch ? 'rgba(255,255,255,0.82)' : 'rgba(255,255,255,0.6)');
  ctx.fillStyle = col;
  // Denser dotted arc for wind-aware clarity; stronger on touch-ui (shows through faded pads)
  const step = charging ? 1 : 1;
  for (let i = 0; i < pts.length; i += step) {
    const q = pts[i];
    const fade = 1 - i / Math.max(1, pts.length);
    ctx.globalAlpha = touch ? (0.45 + 0.55 * fade) : (0.3 + 0.7 * fade);
    const r = charging
      ? (i % 3 === 0 ? (touch ? 3.4 : 2.6) : (touch ? 2.4 : 1.8))
      : (i % 2 === 0 ? (touch ? 2.8 : 2.1) : (touch ? 1.9 : 1.4));
    ctx.beginPath();
    ctx.arc(q.x, q.y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  // Muzzle tip marker
  const m = pts[0];
  if (m) {
    ctx.strokeStyle = col;
    ctx.lineWidth = touch ? 2 : 1.5;
    ctx.beginPath();
    ctx.arc(m.x, m.y, touch ? 5 : 4, 0, Math.PI * 2);
    ctx.stroke();
  }
  // Large numeric angle near tank
  ctx.save();
  ctx.fillStyle = 'rgba(10,16,28,0.72)';
  const label = `${Math.round(p.angle)}°`;
  ctx.font = '700 18px system-ui,sans-serif';
  const tw = ctx.measureText(label).width;
  const lx = p.x - tw / 2 - 6;
  const ly = p.y - 58;
  ctx.fillRect(lx, ly, tw + 12, 24);
  ctx.strokeStyle = '#ffb02088';
  ctx.strokeRect(lx, ly, tw + 12, 24);
  ctx.fillStyle = '#ffb020';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, lx + 6, ly + 12);
  ctx.restore();
}

function drawFiredGhost() {
  if (!lastFiredPreview || !lastFiredPreview.length) return;
  ctx.fillStyle = 'rgba(255,220,120,0.35)';
  for (let i = 0; i < lastFiredPreview.length; i += 2) {
    const q = lastFiredPreview[i];
    ctx.beginPath();
    ctx.arc(q.x, q.y, 1.8, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawProjectiles() {
  for (const pr of projectiles) {
    ctx.strokeStyle = 'rgba(255,200,80,0.5)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < pr.trail.length; i++) {
      const t = pr.trail[i];
      if (i === 0) ctx.moveTo(t.x, t.y);
      else ctx.lineTo(t.x, t.y);
    }
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(pr.x, pr.y, pr.weapon === 'heavy' ? 5 : 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffb020';
    ctx.beginPath();
    ctx.arc(pr.x, pr.y, 2, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawParticles() {
  for (const q of particles) {
    ctx.globalAlpha = Math.min(1, q.life / 15);
    ctx.fillStyle = q.color;
    ctx.fillRect(q.x, q.y, q.size, q.size);
    ctx.globalAlpha = 1;
  }
}

function drawExplosions() {
  for (const ex of explosions) {
    const t = ex.life / ex.maxLife;
    ctx.globalAlpha = 1 - t;
    const g = ctx.createRadialGradient(ex.x, ex.y, 0, ex.x, ex.y, ex.r);
    g.addColorStop(0, '#fff');
    g.addColorStop(0.3, '#ffb020');
    g.addColorStop(0.7, '#ff4d6a');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(ex.x, ex.y, ex.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }
}

function drawFloating() {
  ctx.textAlign = 'center';
  for (const f of floatingTexts) {
    const sz = f.size || 16;
    ctx.globalAlpha = Math.min(1, f.life / 22);
    ctx.font = `800 ${sz}px system-ui,sans-serif`;
    if (f.outline !== false) {
      ctx.lineWidth = Math.max(3, sz * 0.18);
      ctx.strokeStyle = 'rgba(0,0,0,0.75)';
      ctx.strokeText(f.text, f.x, f.y);
    }
    ctx.fillStyle = f.color;
    ctx.fillText(f.text, f.x, f.y);
    ctx.globalAlpha = 1;
  }
}

// ---------- UI wiring ----------
function buildTankGrid() {
  const grid = $('tank-grid');
  grid.innerHTML = '';
  TANKS.forEach((t) => {
    const card = document.createElement('button');
    card.className = 'tank-card';
    card.type = 'button';
    const cnv = document.createElement('canvas');
    cnv.width = 80;
    cnv.height = 48;
    const c = cnv.getContext('2d');
    c.translate(40, 30);
    drawTankSprite(c, t, { facing: 1, angleDeg: 40, scale: 1 });
    card.appendChild(cnv);
    const name = document.createElement('div');
    name.className = 'tc-name';
    name.textContent = t.name;
    card.appendChild(name);
    const stats = document.createElement('div');
    stats.className = 'tc-stats';
    stats.innerHTML = `HP ${t.hp} · Fuel ${t.fuel}<br/>Move ${t.moveSpeed.toFixed(1)} · Dmg ${t.damage}`;
    card.appendChild(stats);
    const w = document.createElement('div');
    w.className = 'tc-weapon';
    w.textContent = t.weaponName;
    card.appendChild(w);
    card.addEventListener('click', () => onPickTank(t.id));
    grid.appendChild(card);
  });
}

function onPickTank(id) {
  sfx.select();
  unlockAudio();
  if (pickStep === 0) {
    selectedP1 = id;
    if (mode === 'ai') {
      // AI picks a different tank at random
      const others = TANKS.filter((t) => t.id !== id);
      selectedP2 = others[Math.floor(Math.random() * others.length)].id;
      startMatch();
    } else {
      pickStep = 1;
      $('pick-title').textContent = 'Player 2 — choose your tank';
    }
  } else {
    selectedP2 = id;
    startMatch();
  }
}

$('btn-vs-ai').addEventListener('click', () => {
  sfx.ui(); unlockAudio();
  mode = 'ai';
  pickStep = 0;
  $('pick-title').textContent = 'Choose your tank';
  showScreen('pick');
  buildTankGrid();
});
$('btn-vs-friend').addEventListener('click', () => {
  sfx.ui(); unlockAudio();
  mode = 'hotseat';
  pickStep = 0;
  $('pick-title').textContent = 'Player 1 — choose your tank';
  showScreen('pick');
  buildTankGrid();
});
$('btn-pick-back').addEventListener('click', () => {
  sfx.ui();
  state = 'title';
  showScreen('title');
});
$('btn-rematch').addEventListener('click', () => {
  sfx.ui(); unlockAudio();
  if (mode === 'online') {
    const me = onlineRoom?.players?.find((p) => p.id === net?.playerId);
    net?.rematch(!(me?.rematch));
    return;
  }
  startMatch();
});
$('btn-menu').addEventListener('click', () => {
  sfx.ui();
  if (mode === 'online') {
    teardownOnline(false);
  }
  state = 'title';
  showScreen('title');
});


// ---------- Online multiplayer ----------
function setLobbyStatus(text) {
  onlineStatusText = text || '';
  const el = $('lobby-status');
  if (el) el.textContent = onlineStatusText;
}

function setOnlinePickStatus(text) {
  const el = $('online-pick-status');
  if (el) el.textContent = text || '';
}

function ensureNet() {
  if (net) {
    if (!net.connected) net.connect();
    return net;
  }
  net = new NetClient({
    onOpen: () => setLobbyStatus('Connected — Quick Match or create/join a room.'),
    onClose: () => {
      if (mode === 'online' && state === 'playing') {
        messageBanner = loadResumeSession() ? 'Reconnecting…' : 'Disconnected';
        messageTimer = 120;
      }
      setLobbyStatus('Disconnected — reconnecting…');
    },
    onMessage: onNetMessage,
  });
  const nameInput = $('display-name');
  if (nameInput && nameInput.value.trim()) net.displayName = saveDisplayName(nameInput.value);
  else net.displayName = loadDisplayName() || 'Pilot';
  net.connect();
  return net;
}

function teardownOnline(disconnect = true) {
  if (net) {
    try { net.leave(); } catch (_) {}
    if (disconnect) net.disconnect();
  }
  clearResumeSession();
  onlineRoom = null;
  onlineSelectedTank = null;
  onlineSlot = 0;
  if (disconnect) net = null;
}

function leaveOnlineToLobby() {
  try { net?.leave(); } catch (_) {}
  clearResumeSession();
  onlineRoom = null;
  onlineSelectedTank = null;
  state = 'lobby';
  mode = 'online';
  showScreen('lobby');
  $('lobby-waiting')?.classList.add('hidden');
  $('lobby-actions')?.classList.remove('hidden');
  setLobbyStatus(net?.connected ? 'Ready for another match.' : 'Connecting…');
  ensureNet();
}

function applyTerrainSample(sample, stride = 2, widthHint) {
  if (!sample || !sample.length) return;
  const ww = widthHint || (sample.length - 1) * stride + 1;
  worldW = ww;
  WORLD.w = ww;
  const h = new Float32Array(ww);
  for (let x = 0; x < ww; x++) {
    const i0 = Math.min(sample.length - 1, Math.floor(x / stride));
    const i1 = Math.min(sample.length - 1, i0 + 1);
    const x0 = i0 * stride;
    const t = stride ? (x - x0) / stride : 0;
    h[x] = sample[i0] * (1 - t) + sample[i1] * t;
  }
  terrain = h;
}

function playersFromNet(list) {
  return list.map((np) => {
    const def = getTank(np.tankId);
    return {
      slot: np.slot,
      team: np.team || (np.slot === 0 ? 'A' : 'B'),
      teamColor: np.teamColor || (np.team === 'B' ? '#ff6b6b' : '#4da3ff'),
      def,
      isAI: false,
      name: np.name,
      displayName: np.displayName || np.name,
      x: np.x,
      y: np.y,
      facing: np.facing,
      angle: np.angle,
      tilt: 0,
      hp: np.hp,
      maxHp: np.maxHp,
      fuel: np.fuel,
      maxFuel: np.maxFuel,
      weapon: np.weapon || def.weapon,
      weaponName: np.weaponName || def.weaponName,
      weaponSlot: normalizeSlot(np.weaponSlot ?? np.selectedWeapon) || 1,
      selectedWeapon: normalizeSlot(np.selectedWeapon ?? np.weaponSlot) || 1,
      ammo2: np.ammo2 != null ? (np.ammo2 | 0) : 2,
      haymakerMeter: np.haymakerMeter != null ? (np.haymakerMeter | 0) : HAYMAKER_METER_START,
      delay: np.delay != null ? (np.delay | 0) : 0,
      itemsUsed: np.itemsUsed ? { ...freshItemsUsed(), ...np.itemsUsed } : freshItemsUsed(),
      itemThisTurn: np.itemThisTurn || null,
      lastAngle: np.lastAngle != null ? np.lastAngle : null,
      tankId: np.tankId || def.id,
      hurtFlash: np.hurtFlash || 0,
      alive: np.alive,
      lastHitBy: np.lastHitBy != null ? np.lastHitBy : null,
    };
  });
}

function handleNetEvents(events) {
  if (!events) return;
  for (const ev of events) {
    if (ev.kind === 'fire') {
      sfx.fire();
      clearPassTag(ev.slot);
    } else if (ev.kind === 'explode') {
      const blast = ev.blast || 40;
      sfx.explode(Math.min(1.35, 0.55 + blast / 70));
      shakeForBlast(blast);
      explosions.push({ x: ev.x, y: ev.y, r: 4, max: blast * 1.35, life: 0, maxLife: 32 });
      for (let i = 0; i < 14; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = 1 + Math.random() * 4;
        particles.push({
          x: ev.x, y: ev.y,
          vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 2,
          life: 20 + Math.random() * 20,
          color: Math.random() > 0.5 ? '#ffb020' : '#ff4d6a',
          size: 2 + Math.random() * 3,
        });
      }
    } else if (ev.kind === 'damage') {
      const dmg = ev.dmg || 0;
      sfx.hit(dmg >= 250);
      shakeForBlast(40, dmg);
      pushDamageFloat(ev.x, ev.y, dmg);
      const victim = players[ev.slot];
      if (victim) {
        victim.hurtFlash = dmg >= 280 ? 28 : dmg >= 160 ? 22 : 18;
        for (let k = 0; k < 6; k++) {
          const a = Math.random() * Math.PI * 2;
          particles.push({
            x: victim.x, y: victim.y - 8,
            vx: Math.cos(a) * (2 + Math.random() * 3),
            vy: Math.sin(a) * (2 + Math.random() * 3) - 1,
            life: 12 + Math.random() * 10,
            color: dmg >= 250 ? '#ffe066' : '#fff',
            size: 2 + Math.random() * 2,
          });
        }
      }
    } else if (ev.kind === 'ko') {
      sfx.ko();
      pushFloat(
        players[ev.slot]?.x || 0,
        (players[ev.slot]?.y || 0) - 50,
        'KO!',
        { life: 85, color: '#ffb020', size: 26, vy: 0.5 },
      );
    } else if (ev.kind === 'buried') {
      const bp = players[ev.slot];
      sfx.buried();
      pushFloat(bp?.x || 0, (bp?.y || 0) - 50, 'Buried!', {
        life: 90, color: '#c4a484', size: 22, vy: 0.55,
      });
      messageBanner = bp ? `${bp.displayName || bp.name} — Buried!` : 'Buried!';
      messageTimer = 100;
    } else if (ev.kind === 'turn') {
      if (typeof ev.wind === 'number') wind = ev.wind;
      sfx.windTick(Math.abs(wind) / WIND_MAX);
      const who = players[ev.slot];
      showTurnBanner(ev.slot === onlineSlot ? 'Your turn!'
        : (who ? `${who.displayName || who.name} turn` : 'Ally/foe turn…'), 90);
      charging = false;
      chargePower = 0;
      powerBarWrap.classList.add('hidden');
      spaceArmed = !spaceHeld;
    } else if (ev.kind === 'pass') {
      lastPassSlot = ev.slot;
      if (ev.timeout) {
        messageBanner = 'Time up! (PASS)';
      } else {
        const who = players[ev.slot];
        const name = ev.slot === onlineSlot ? 'You' : (who?.displayName || who?.name || 'Player');
        messageBanner = `${name} passed`;
      }
      messageTimer = 70;
      bannerHoldUntil = performance.now() + PASS_BANNER_HOLD_MS;
      charging = false;
      chargePower = 0;
      powerBarWrap.classList.add('hidden');
    } else if (ev.kind === 'timeout') {
      // Legacy; timer expiry now emits pass with timeout:true
      messageBanner = 'Time up!';
      messageTimer = 60;
    } else if (ev.kind === 'forfeit') {
      messageBanner = 'Opponent disconnected';
      messageTimer = 120;
    } else if (ev.kind === 'cancel_charge') {
      if (ev.slot !== onlineSlot) {
        /* remote canceled */
      }
    } else if (ev.kind === 'early_detonate') {
      messageBanner = 'Early detonate!';
      messageTimer = 55;
    } else if (ev.kind === 'item') {
      clearPassTag(ev.slot);
      const ip = players[ev.slot];
      const def = ITEMS[ev.item];
      if (ip && def) {
        itemFeedback(ip, ev.item, ev.healed);
        const who = ev.slot === onlineSlot ? 'You' : (ip.displayName || ip.name);
        messageBanner = `${who} used ${def.name} (+${itemDelayCost(ev.item)})`;
        messageTimer = 70;
      }
    } else if (ev.kind === 'item_reject') {
      if (ev.slot === onlineSlot) {
        messageBanner = ITEM_REJECT_TEXT[ev.reason] || 'Item unavailable';
        messageTimer = 55;
      }
    } else if (ev.kind === 'hit') {
      // Combat popups: server-emitted shared hit event → same render as local
      showHitEvent(ev);
    } else if (ev.kind === 'weapon_reject' || ev.kind === 'fire_reject') {
      if (ev.slot === onlineSlot && ev.reason === 'haymaker_encore') {
        messageBanner = ITEM_REJECT_TEXT.haymaker_encore;
        messageTimer = 55;
      }
    }
  }
}

function applyNetState(msg) {
  if (msg.mode) matchMode = msg.mode;
  if (msg.mapId) matchMapId = msg.mapId;
  if (msg.mapName) matchMapName = msg.mapName;
  if (msg.worldW) { worldW = msg.worldW; WORLD.w = msg.worldW; }
  if (msg.terrainSample) applyTerrainSample(msg.terrainSample, msg.terrainStride || 2, msg.worldW);
  // Preserve local aim while it's our turn (server snapshots lag behind keyboard)
  let keepAim = null;
  if (mode === 'online' && state === 'playing' && onlineSlot === current && !waitingShot && players[onlineSlot]) {
    keepAim = { angle: players[onlineSlot].angle, facing: players[onlineSlot].facing };
  }
  const prevTilt = (players || []).map((pl) => (pl && pl.tilt != null ? pl.tilt : null));
  if (msg.players) players = playersFromNet(msg.players);
  for (let i = 0; i < players.length; i++) {
    if (players[i] && prevTilt[i] != null) players[i].tilt = prevTilt[i];
    else if (players[i] && terrain) updateBodyTilt(players[i], true);
  }
  if (keepAim && players[onlineSlot]) {
    players[onlineSlot].angle = keepAim.angle;
    players[onlineSlot].facing = keepAim.facing;
  }
  if (msg.score && typeof msg.score === 'object') matchScore = { A: msg.score.A | 0, B: msg.score.B | 0 };
  if ('series' in msg) matchSeries = msg.series || null;
  if (typeof msg.current === 'number') current = msg.current;
  if (Array.isArray(msg.turnOrder)) turnOrder = msg.turnOrder;
  if (typeof msg.delayPreview === 'number') lastDelayPreview = msg.delayPreview;
  if (typeof msg.wind === 'number') wind = msg.wind;
  if (typeof msg.turnTime === 'number') turnTime = msg.turnTime;
  if (typeof msg.waitingShot === 'boolean') waitingShot = msg.waitingShot;
  // Mirror remote charge bar when opponent charging; keep local oscillator while we charge
  if (typeof msg.charging === 'boolean') {
    if (onlineSlot !== current) {
      charging = msg.charging;
      chargePower = msg.chargePower || 0;
      chargeDir = msg.chargeDir || 1;
      if (charging) {
        powerBarWrap.classList.remove('hidden');
        powerFill.style.width = `${chargePower * 100}%`;
      } else {
        powerBarWrap.classList.add('hidden');
      }
    } else if (!charging && msg.charging) {
      // server started charge (shouldn't happen without us) — sync
      charging = true;
      chargePower = msg.chargePower || 0;
      powerBarWrap.classList.remove('hidden');
    }
  }
  if (msg.projectiles) {
    projectiles = msg.projectiles.map((pr) => ({
      x: pr.x, y: pr.y, vx: pr.vx, vy: pr.vy,
      owner: pr.owner, weapon: pr.weapon, damage: 0, blast: 0,
      bounced: false, trail: pr.trail || [], life: pr.life || 0,
    }));
    if (projectiles.length) camera.follow = projectiles[0];
    else if (players[current]) camera.follow = players[current];
  }
  handleNetEvents(msg.events);

  if (msg.over) {
    clearResumeSession();
    const w = msg.winnerSlot != null ? players[msg.winnerSlot] : null;
    winner = w;
    { const wt = msg.winnerTeam || w?.team; window.analytics?.gameEnd({ winner: !wt ? 'none' : (players[onlineSlot]?.team === wt ? 'you' : 'opponent') }); } // analytics hook
    state = 'over';
    waitingShot = false;
    charging = false;
    powerBarWrap.classList.add('hidden');
    const title = $('over-title');
    const sub = $('over-sub');
    const reason = msg.overReason || '';
    if (w || msg.winnerTeam) {
      const myTeam = players[onlineSlot]?.team;
      const winTeam = msg.winnerTeam || w?.team;
      const youWin = myTeam && winTeam && myTeam === winTeam;
      const teamName = winTeam === 'A' ? 'Team Azure' : winTeam === 'B' ? 'Team Crimson' : (w?.name || 'Winner');
      title.textContent = youWin ? 'Victory!' : 'Defeat…';
      sub.textContent = reason === 'disconnect'
        ? (youWin ? 'Opponent(s) disconnected — your team wins.' : 'You disconnected.')
        : `${teamName} wins!`;
      if (youWin) sfx.win();
      else sfx.lose();
    } else {
      title.textContent = 'Draw';
      sub.textContent = 'All tanks are down.';
      sfx.lose();
    }
    renderOverScore();
    // Delay overlay so killing-blow popups can read
    const epoch = ++endMatchOverlayEpoch;
    setTimeout(() => {
      if (epoch !== endMatchOverlayEpoch || state !== 'over') return;
      screenOver.classList.remove('hidden');
      updateOnlineRematchButton(onlineRoom);
      updateHud();
      refreshTouchUI();
    }, 600);
  }
  updateHud();
  refreshTouchUI();
}

function onNetMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      // Prefer mid-match resume over deep-link join when a session exists
      if (loadResumeSession()?.token && (state === 'playing' || state === 'over')) {
        setLobbyStatus('Reconnecting to match…');
        break;
      }
      setLobbyStatus('Connected — Quick Match or create/join a room.');
      if (pendingRoomCode) {
        net.joinRoom(pendingRoomCode);
        pendingRoomCode = null;
      }
      break;
    case 'hello_ok':
      break;
    case 'resume_ok':
      onlineSlot = msg.yourSlot ?? onlineSlot;
      messageBanner = 'Reconnected!';
      messageTimer = 70;
      setLobbyStatus('Reconnected to match.');
      break;
    case 'queued':
      $('lobby-actions')?.classList.add('hidden');
      $('lobby-waiting')?.classList.remove('hidden');
      $('waiting-text').textContent = `Searching for ${msg.mode || lobbyMode}… (${msg.waiting || 1}/${msg.need || 2})`;
      $('room-code-display').textContent = '·····';
      const qm = $('waiting-meta');
      if (qm) qm.textContent = `${msg.mode || lobbyMode} · map random`;
      setLobbyStatus('In Quick Match queue…');
      break;
    case 'queue_canceled':
    case 'left':
      clearResumeSession();
      $('lobby-waiting')?.classList.add('hidden');
      $('lobby-actions')?.classList.remove('hidden');
      setLobbyStatus('Ready.');
      onlineRoom = null;
      if (state === 'online-pick' || state === 'playing') {
        state = 'lobby';
        showScreen('lobby');
      }
      break;
    case 'room':
      onlineRoom = msg;
      if ('series' in msg && mode === 'online') { matchSeries = msg.series || null; renderOverScore(); }
      renderOnlineRoom(msg);
      break;
    case 'match_start':
      beginOnlineMatch(msg);
      break;
    case 'state':
      if (mode === 'online' && (state === 'playing' || state === 'over')) applyNetState(msg);
      break;
    case 'error':
      setLobbyStatus(msg.message || 'Error');
      setOnlinePickStatus(msg.message || 'Error');
      messageBanner = msg.message || 'Error';
      messageTimer = 90;
      break;
    case 'peer_left':
      setLobbyStatus('Opponent left — waiting…');
      setOnlinePickStatus('Opponent left');
      break;
    case 'peer_disconnected':
      if (mode === 'online' && state === 'playing') {
        messageBanner = 'Opponent reconnecting…';
        messageTimer = Math.min(180, Math.ceil((msg.graceMs || 45000) / 250));
      }
      break;
    case 'peer_reconnected':
      if (mode === 'online' && state === 'playing') {
        messageBanner = 'Opponent reconnected';
        messageTimer = 60;
      }
      break;
    default:
      break;
  }
}

function updateOnlineRematchButton(msg) {
  const btn = $('btn-rematch');
  if (!btn) return;
  if (mode !== 'online') {
    btn.textContent = '🔄  Rematch';
    return;
  }
  const need = msg?.rematchNeed || msg?.capacity || msg?.players?.length || 2;
  const count = msg?.rematchCount
    ?? msg?.players?.filter((p) => p.rematch).length
    ?? 0;
  const me = msg?.players?.find((p) => p.id === net?.playerId);
  if (me?.rematch) {
    btn.textContent = `✓ Rematch (${count}/${need})`;
  } else {
    btn.textContent = `🔄  Rematch (${count}/${need})`;
  }
}

function renderOnlineRoom(msg) {
  const cap = msg.capacity || getMode(msg.mode || '1v1').players;
  const filled = msg.players.length;
  if (msg.mode) lobbyMode = msg.mode;
  if (msg.mapId) lobbyMapId = msg.mapId;

  if (msg.phase === 'over') {
    // Stay on game-over; refresh Rematch (n/m) counts
    if (state === 'over' || state === 'playing') {
      updateOnlineRematchButton(msg);
    }
    return;
  }

  if (msg.phase === 'waiting' || (msg.phase === 'pick' && filled < cap)) {
    state = 'lobby';
    showScreen('lobby');
    $('lobby-actions')?.classList.add('hidden');
    $('lobby-waiting')?.classList.remove('hidden');
    $('waiting-text').textContent = filled < cap
      ? `Waiting for players… (${filled}/${cap})`
      : 'Room full — pick tanks!';
    $('room-code-display').textContent = msg.code;
    const meta = $('waiting-meta');
    if (meta) meta.textContent = `${msg.mode || '1v1'} · ${msg.mapName || getMap(msg.mapId).name}`;
    setLobbyStatus(`Room ${msg.code} · ${msg.mode || '1v1'}`);
    // Host can still change map while waiting
    buildLobbyMapThumbs();
    return;
  }
  if (msg.phase === 'pick') {
    state = 'online-pick';
    showScreen('online-pick');
    screenOver.classList.add('hidden');
    $('lobby-waiting')?.classList.add('hidden');
    // Preserve last tank selection for optional re-pick
    const me = msg.players.find((p) => p.id === net?.playerId);
    if (me?.tankId) onlineSelectedTank = me.tankId;
    buildOnlineTankGrid();
    updateOnlinePeers(msg);
    const readyN = msg.players.filter((p) => p.ready).length;
    setOnlinePickStatus(
      `Room ${msg.code} · ${msg.mode} · ${msg.mapName} · Rematch — ready (${readyN}/${cap})`
    );
    const hostRow = $('online-host-map');
    const isHost = msg.hostId === net?.playerId;
    if (hostRow) {
      hostRow.classList.toggle('hidden', !isHost);
      if (isHost) buildOnlineMapThumbs(msg);
    }
    return;
  }
}

function updateOnlinePeers(msg) {
  const box = $('online-peers');
  if (!box) return;
  box.innerHTML = '';
  for (const p of msg.players) {
    const mine = p.id === net?.playerId;
    if (mine && typeof p.slot === 'number') onlineSlot = p.slot;
    const row = document.createElement('div');
    const team = p.team || 'A';
    row.className = 'peer' + (p.ready ? ' ready' : '') + (team === 'B' ? ' team-b' : ' team-a');
    const tank = p.tankId ? (getTank(p.tankId).name) : '—';
    const tag = `<span class="team-tag ${team === 'B' ? 'b' : 'a'}">${team === 'B' ? 'Crimson' : 'Azure'}</span>`;
    row.innerHTML = `<span>${tag}${mine ? 'You' : p.name}${p.ready ? ' ✓' : ''}</span><span class="tank">${tank}</span>`;
    box.appendChild(row);
  }
  const me = msg.players.find((p) => p.id === net?.playerId);
  const readyBtn = $('btn-online-ready');
  if (readyBtn) {
    readyBtn.disabled = !me?.tankId;
    readyBtn.textContent = me?.ready ? 'Unready' : 'Ready';
  }
  if (state === 'online-pick' && msg.code) {
    const cap2 = msg.capacity || msg.players.length;
    const readyN = msg.players.filter((p) => p.ready).length;
    const mapLabel = msg.mapName || getMap(msg.mapId).name;
    setOnlinePickStatus(
      `Room ${msg.code} · ${msg.mode || lobbyMode} · ${mapLabel} · ready (${readyN}/${cap2})`
    );
  }
}

function buildOnlineTankGrid() {
  const grid = $('online-tank-grid');
  if (!grid) return;
  grid.innerHTML = '';
  TANKS.forEach((t) => {
    const card = document.createElement('button');
    card.className = 'tank-card' + (onlineSelectedTank === t.id ? ' selected' : '');
    card.type = 'button';
    const cnv = document.createElement('canvas');
    cnv.width = 80; cnv.height = 48;
    const c = cnv.getContext('2d');
    c.translate(40, 30);
    drawTankSprite(c, t, { facing: 1, angleDeg: 40, scale: 1 });
    card.appendChild(cnv);
    const name = document.createElement('div');
    name.className = 'tc-name';
    name.textContent = t.name;
    card.appendChild(name);
    const stats = document.createElement('div');
    stats.className = 'tc-stats';
    stats.innerHTML = `HP ${t.hp} · Fuel ${t.fuel}<br/>Move ${t.moveSpeed.toFixed(1)} · Dmg ${t.damage}`;
    card.appendChild(stats);
    const w = document.createElement('div');
    w.className = 'tc-weapon';
    w.textContent = t.weaponName;
    card.appendChild(w);
    card.addEventListener('click', () => {
      sfx.select(); unlockAudio();
      onlineSelectedTank = t.id;
      net?.pickTank(t.id);
      buildOnlineTankGrid();
      $('btn-online-ready').disabled = false;
    });
    grid.appendChild(card);
  });
}

function beginOnlineMatch(msg) {
  mode = 'online';
  { const m = 'online_' + (msg.mode || '1v1'); window.analytics?.track('match_started_online', { mode: m }); window.analytics?.gameStart({ mode: m }); } // analytics hook
  onlineSlot = msg.yourSlot ?? onlineSlot;
  winner = null;
  state = 'playing';
  showScreen(null);
  screenOver.classList.add('hidden');
  hud.classList.remove('hidden');
  $('btn-rematch').textContent = '🔄  Rematch';
  clearPendingSpawns();
  particles = [];
  floatingTexts = [];
  explosions = [];
  clearCombatPopups();
  endTurnQueued = false;
  matchScore = createScore();
  applyNetState(msg);
  startMusic();
  messageBanner = onlineSlot === current ? 'Your turn!' : 'Waiting for turn…';
  messageTimer = 90;
  if (!animId) {
    lastTs = performance.now();
    animId = requestAnimationFrame(loop);
  }
}

function openOnlineLobby() {
  mode = 'online';
  state = 'lobby';
  showScreen('lobby');
  $('lobby-waiting')?.classList.add('hidden');
  $('lobby-actions')?.classList.remove('hidden');
  const nameInput = $('display-name');
  if (nameInput) nameInput.value = loadDisplayName();
  setLobbyStatus('Connecting…');
  initLobbyPickers();
  ensureNet();
}


function setLobbyMode(modeId) {
  lobbyMode = getMode(modeId).id;
  document.querySelectorAll('.mode-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === lobbyMode);
  });
}

function buildLobbyMapThumbs() {
  const box = $('map-thumbs');
  if (!box) return;
  box.innerHTML = '';
  for (const m of MAPS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'map-thumb' + (m.id === lobbyMapId ? ' active' : '');
    btn.dataset.map = m.id;
    const cnv = document.createElement('canvas');
    cnv.width = 96; cnv.height = 48;
    drawMapThumb(cnv.getContext('2d'), m.id, 96, 48);
    btn.appendChild(cnv);
    const nm = document.createElement('div');
    nm.className = 'mt-name';
    nm.textContent = m.name;
    btn.appendChild(nm);
    btn.addEventListener('click', () => {
      sfx.ui();
      lobbyMapId = m.id;
      buildLobbyMapThumbs();
      // If hosting a waiting room, push map to server
      if (onlineRoom && onlineRoom.hostId === net?.playerId && onlineRoom.phase !== 'playing') {
        net?.setMap(m.id);
      }
    });
    box.appendChild(btn);
  }
}

function buildOnlineMapThumbs(msg) {
  const box = $('online-map-thumbs');
  if (!box) return;
  box.innerHTML = '';
  const cur = msg?.mapId || lobbyMapId;
  for (const m of MAPS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'map-thumb' + (m.id === cur ? ' active' : '');
    const cnv = document.createElement('canvas');
    cnv.width = 88; cnv.height = 44;
    drawMapThumb(cnv.getContext('2d'), m.id, 88, 44);
    btn.appendChild(cnv);
    const nm = document.createElement('div');
    nm.className = 'mt-name';
    nm.textContent = m.name;
    btn.appendChild(nm);
    btn.addEventListener('click', () => {
      sfx.ui();
      lobbyMapId = m.id;
      net?.setMap(m.id);
    });
    box.appendChild(btn);
  }
}

function initLobbyPickers() {
  document.querySelectorAll('.mode-btn').forEach((b) => {
    b.addEventListener('click', () => {
      sfx.ui();
      setLobbyMode(b.dataset.mode);
    });
  });
  setLobbyMode(lobbyMode);
  buildLobbyMapThumbs();
}

// Wire online UI
$('btn-online')?.addEventListener('click', () => {
  sfx.ui(); unlockAudio();
  const nameInput = $('display-name');
  if (nameInput?.value.trim()) saveDisplayName(nameInput.value);
  openOnlineLobby();
});
$('btn-lobby-back')?.addEventListener('click', () => {
  sfx.ui();
  teardownOnline(true);
  state = 'title';
  showScreen('title');
});
$('btn-quick')?.addEventListener('click', () => {
  sfx.ui(); unlockAudio();
  ensureNet().quickMatch(lobbyMode);
});
$('btn-create-room')?.addEventListener('click', () => {
  sfx.ui(); unlockAudio();
  ensureNet().createRoom(lobbyMode, lobbyMapId);
  window.analytics?.track('room_created', { mode: 'online_' + lobbyMode }); // analytics hook
});
$('btn-join-room')?.addEventListener('click', () => {
  sfx.ui(); unlockAudio();
  const code = $('join-code')?.value || '';
  ensureNet().joinRoom(code);
});
$('btn-cancel-wait')?.addEventListener('click', () => {
  sfx.ui();
  net?.cancelQueue();
  net?.leave();
  $('lobby-waiting')?.classList.add('hidden');
  $('lobby-actions')?.classList.remove('hidden');
  setLobbyStatus('Canceled.');
});
$('btn-copy-link')?.addEventListener('click', async () => {
  const code = $('room-code-display')?.textContent?.trim();
  if (!code || code.includes('·')) return;
  const url = `${location.origin}${location.pathname}?room=${code}`;
  try {
    await navigator.clipboard.writeText(url);
    setLobbyStatus('Link copied!');
  } catch {
    setLobbyStatus(url);
  }
});
$('btn-online-ready')?.addEventListener('click', () => {
  sfx.ui(); unlockAudio();
  const me = onlineRoom?.players?.find((p) => p.id === net?.playerId);
  net?.ready(!(me?.ready));
});
$('btn-online-pick-leave')?.addEventListener('click', () => {
  sfx.ui();
  net?.leave();
  leaveOnlineToLobby();
});
$('display-name')?.addEventListener('change', () => {
  const v = $('display-name').value;
  saveDisplayName(v);
  if (net) net.setName(v);
});
$('join-code')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('btn-join-room')?.click();
});

// Deep link ?room=CODE
try {
  const params = new URLSearchParams(location.search);
  const rc = params.get('room');
  if (rc) {
    pendingRoomCode = rc.toUpperCase().trim();
    // defer open until boot
    setTimeout(() => {
      openOnlineLobby();
    }, 50);
  }
} catch (_) {}


// Idle title backdrop
function bootPreview() {
  terrain = generateTerrain(42);
  players = [];
  state = 'title';
  showScreen('title');
  camera.x = (WORLD.w - W) / 2;
  if (!animId) {
    lastTs = performance.now();
    animId = requestAnimationFrame(loop);
  }
}

initVersionWatcher();
bootPreview();
