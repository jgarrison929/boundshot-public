/** Lightweight WebAudio SFX + optional chiptune loop.
 *  Original synthesized audio only.
 *  Louder layered hits with a soft compressor so peaks stay clear without harsh clipping.
 */
let ctx = null;
let muted = false;
let musicNodes = null;
let musicTimer = null;
let sfxBus = null;
let musicWanted = false;

function ensure() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  if (ctx && !sfxBus) {
    const comp = ctx.createDynamicsCompressor();
    // Soft ceiling: louder layers, less crackle
    comp.threshold.value = -18;
    comp.knee.value = 12;
    comp.ratio.value = 3.5;
    comp.attack.value = 0.003;
    comp.release.value = 0.18;
    const master = ctx.createGain();
    master.gain.value = 0.85;
    comp.connect(master);
    master.connect(ctx.destination);
    sfxBus = { comp, master };
  }
  return ctx;
}

function out() {
  const c = ensure();
  if (!c || !sfxBus) return null;
  return sfxBus.comp;
}

export function isMuted() { return muted; }

/**
 * Combat-popup cue log (tests): a cue is recorded only when it would actually
 * play, so mute (M / speaker button) silences every new popup sound too.
 */
let cueLog = [];
function cue(name) {
  if (muted) return false;
  cueLog.push(name);
  if (cueLog.length > 40) cueLog.shift();
  return true;
}
export function getCueLog() { return cueLog.slice(); }
export function clearCueLog() { cueLog = []; }

export function setMuted(m) {
  muted = !!m;
  if (muted) stopMusic();
  else if (musicWanted) startMusic();
}

function beep(freq, dur, type = 'square', vol = 0.08, slide = 0, delay = 0) {
  const c = ensure();
  const dest = out();
  if (!c || !dest || muted) return;
  const t0 = c.currentTime + delay;
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = type;
  o.frequency.setValueAtTime(Math.max(20, freq), t0);
  if (slide) {
    o.frequency.exponentialRampToValueAtTime(
      Math.max(40, freq + slide),
      t0 + Math.max(0.02, dur),
    );
  }
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0001, vol), t0 + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g);
  g.connect(dest);
  o.start(t0);
  o.stop(t0 + dur + 0.03);
}

/** Filtered noise; kind: 'boom' | 'crack' | 'whoosh' | 'dirt' */
function noiseBurst(dur = 0.25, vol = 0.12, kind = 'boom', delay = 0) {
  const c = ensure();
  const dest = out();
  if (!c || !dest || muted) return;
  const n = Math.floor(c.sampleRate * dur);
  const buf = c.createBuffer(1, n, c.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const env = 1 - i / n;
    d[i] = (Math.random() * 2 - 1) * env * env;
  }
  const src = c.createBufferSource();
  src.buffer = buf;
  const g = c.createGain();
  const f = c.createBiquadFilter();
  const t0 = c.currentTime + delay;
  if (kind === 'whoosh') {
    f.type = 'bandpass';
    f.frequency.setValueAtTime(1400, t0);
    f.frequency.exponentialRampToValueAtTime(420, t0 + dur);
    f.Q.value = 0.9;
  } else if (kind === 'crack') {
    f.type = 'highpass';
    f.frequency.value = 900;
    f.Q.value = 0.7;
  } else if (kind === 'dirt') {
    f.type = 'lowpass';
    f.frequency.setValueAtTime(520, t0);
    f.frequency.exponentialRampToValueAtTime(180, t0 + dur);
    f.Q.value = 0.5;
  } else {
    // boom
    f.type = 'lowpass';
    f.frequency.setValueAtTime(1100, t0);
    f.frequency.exponentialRampToValueAtTime(280, t0 + dur * 0.85);
    f.Q.value = 0.6;
  }
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0001, vol), t0 + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  src.connect(f);
  f.connect(g);
  g.connect(dest);
  src.start(t0);
  src.stop(t0 + dur + 0.02);
}

export const sfx = {
  ui() { beep(520, 0.07, 'triangle', 0.07); },
  select() {
    beep(660, 0.08, 'square', 0.055);
    beep(880, 0.11, 'square', 0.045, 0, 0.05);
  },
  move() { beep(140, 0.045, 'sawtooth', 0.035); },

  /** Soft charge start chirp */
  charge() {
    beep(260, 0.06, 'triangle', 0.055);
    beep(380, 0.05, 'triangle', 0.04, 0, 0.04);
  },

  /** Rising power-meter ticks — clearer as power climbs */
  chargeTick(power01 = 0.5) {
    const p = Math.max(0, Math.min(1, power01));
    const f = 300 + p * 640;
    const vol = 0.032 + p * 0.028;
    beep(f, 0.032, 'square', vol);
    if (p > 0.85) beep(f * 1.5, 0.022, 'triangle', vol * 0.55, 0, 0.012);
  },

  /** Muzzle blast — punchy thump + grit */
  fire() {
    beep(210, 0.1, 'sawtooth', 0.14, -130);
    beep(95, 0.16, 'sine', 0.12, -40);
    noiseBurst(0.12, 0.11, 'crack');
    noiseBurst(0.18, 0.09, 'boom', 0.02);
  },

  /** Terrain / blast boom — thicker body */
  explode(intensity01 = 1) {
    const i = Math.max(0.45, Math.min(1.35, intensity01));
    noiseBurst(0.28 + i * 0.12, 0.16 * i, 'boom');
    noiseBurst(0.14, 0.1 * i, 'crack', 0.015);
    beep(72, 0.32, 'sine', 0.14 * i, -35);
    beep(110, 0.22, 'sawtooth', 0.09 * i, -55, 0.03);
  },

  /** Direct hit impact */
  hit(heavy = false) {
    const mul = heavy ? 1.25 : 1;
    beep(240, 0.07, 'square', 0.13 * mul);
    beep(130, 0.18, 'sawtooth', 0.11 * mul, -55);
    beep(55, 0.22, 'sine', 0.1 * mul, -20, 0.02);
    if (heavy) noiseBurst(0.12, 0.1, 'crack', 0.01);
  },

  /** Shell whistling past a tank */
  whoosh() {
    noiseBurst(0.22, 0.09, 'whoosh');
    beep(620, 0.14, 'triangle', 0.045, -380);
  },

  /** Optional wind change cue */
  windTick(strength01 = 0.5) {
    const s = Math.max(0.15, Math.min(1, Math.abs(strength01)));
    noiseBurst(0.16 + s * 0.1, 0.045 + s * 0.04, 'whoosh');
    beep(380 + s * 120, 0.1, 'sine', 0.03 + s * 0.02, -80);
  },

  buried() {
    noiseBurst(0.35, 0.12, 'dirt');
    beep(90, 0.28, 'sawtooth', 0.08, -45);
    beep(60, 0.4, 'sine', 0.09, -15, 0.05);
  },

  ko() {
    beep(320, 0.1, 'square', 0.12);
    beep(180, 0.22, 'sawtooth', 0.11, -90, 0.06);
    beep(90, 0.35, 'sine', 0.1, -30, 0.14);
    noiseBurst(0.2, 0.1, 'boom', 0.04);
  },

  win() {
    [523, 659, 784, 1046].forEach((f, i) => {
      setTimeout(() => {
        beep(f, 0.2, 'triangle', 0.11);
        beep(f * 2, 0.12, 'sine', 0.04, 0, 0.02);
      }, i * 115);
    });
  },

  lose() {
    beep(280, 0.22, 'sawtooth', 0.1, -160);
    beep(150, 0.38, 'sawtooth', 0.09, -70, 0.1);
    beep(70, 0.45, 'sine', 0.08, -20, 0.18);
  },

  tick() { beep(900, 0.035, 'square', 0.04); },

  /** Combat popups: CRITICAL!! — bright metallic double ping. */
  critical() {
    if (!cue('critical')) return;
    beep(1320, 0.09, 'square', 0.07);
    beep(1760, 0.14, 'triangle', 0.07, 0, 0.06);
    noiseBurst(0.08, 0.06, 'crack', 0.01);
  },
  /** Combat popups: N HIT!! — quick rising blips, one per hit (capped). */
  multiHit(n = 2) {
    if (!cue('multi')) return;
    const k = Math.max(2, Math.min(5, n | 0));
    for (let i = 0; i < k; i++) beep(620 + i * 140, 0.06, 'square', 0.05, 0, i * 0.055);
  },
  /** Combat popups: TRICK SHOT! — short major-third fanfare. */
  trickShot() {
    if (!cue('good')) return;
    beep(784, 0.1, 'triangle', 0.08, 0, 0.02);
    beep(988, 0.1, 'triangle', 0.075, 0, 0.11);
    beep(1175, 0.18, 'triangle', 0.075, 0, 0.2);
  },
  /** Items lite: rising chime (heal = brighter triad). */
  item(kind = 'buff') {
    const base = kind === 'heal' ? 660 : 520;
    beep(base, 0.08, 'triangle', 0.08);
    beep(base * 1.25, 0.08, 'triangle', 0.07, 0, 0.07);
    beep(base * 1.5, 0.12, 'triangle', 0.07, 0, 0.14);
  },
};

export function startMusic() {
  musicWanted = true;
  const c = ensure();
  if (!c || muted || musicNodes) return;
  const master = c.createGain();
  master.gain.value = 0.032;
  master.connect(c.destination);
  musicNodes = { master };
  const notes = [262, 330, 392, 330, 294, 349, 440, 349];
  let i = 0;
  const step = () => {
    if (!musicNodes || muted) return;
    const f = notes[i % notes.length];
    i++;
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = 'triangle';
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, c.currentTime);
    g.gain.linearRampToValueAtTime(1, c.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.28);
    o.connect(g);
    g.connect(master);
    o.start();
    o.stop(c.currentTime + 0.32);
  };
  step();
  musicTimer = setInterval(step, 320);
}

export function stopMusic() {
  if (musicTimer) { clearInterval(musicTimer); musicTimer = null; }
  if (musicNodes) {
    try { musicNodes.master.disconnect(); } catch (_) {}
    musicNodes = null;
  }
}

export function unlockAudio() { ensure(); }
