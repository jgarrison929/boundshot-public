/** Boundshot maps — keep in sync with shared/maps.js */

export const VIEW_H = 720;
export const DEFAULT_W = 1400;
export const FRIENDLY_FIRE_MULT = 0;

export const MAPS = [
  {
    id: 'meadows', name: 'Rolling Meadows', theme: 'classic rolling hills',
    w: 1400, h: 720, windBias: 0,
    sky: ['#6ec6ff', '#a8dffc', '#c8ebff', '#8bc34a'],
    dirt: ['#7ec850', '#5a9e38', '#8b5a2b', '#4a3018'],
    grass: '#4caf50', tuft: '#66bb6a',
    spawnsA: [120, 200, 280], spawnsB: [1280, 1200, 1120],
  },
  {
    id: 'spires', name: 'Twin Spires', theme: 'two tall peaks, valley mid',
    w: 1400, h: 720, windBias: 0,
    sky: ['#7ab8ff', '#b5d4ff', '#d4e8ff', '#6a9e4a'],
    dirt: ['#9ccc65', '#689f38', '#6d4c41', '#3e2723'],
    grass: '#8bc34a', tuft: '#aed581',
    spawnsA: [100, 170, 240], spawnsB: [1300, 1230, 1160],
  },
  {
    id: 'canyon', name: 'Mirage Canyon', theme: 'deep central gorge',
    w: 1500, h: 720, windBias: 0,
    sky: ['#ffb74d', '#ffe0b2', '#fff3e0', '#c4873a'],
    dirt: ['#d4a574', '#b8956a', '#8d6e63', '#5d4037'],
    grass: '#a1887f', tuft: '#bcaaa4',
    spawnsA: [110, 190, 270], spawnsB: [1390, 1310, 1230],
  },
  {
    id: 'flatlands', name: 'Dust Flatlands', theme: 'wide open low hills',
    w: 1400, h: 720, windBias: 0,
    sky: ['#81d4fa', '#b3e5fc', '#e1f5fe', '#c8b560'],
    dirt: ['#cddc39', '#afb42b', '#a1887f', '#6d4c41'],
    grass: '#d4e157', tuft: '#e6ee9c',
    spawnsA: [130, 210, 290], spawnsB: [1270, 1190, 1110],
  },
  {
    id: 'windrift', name: 'Windrift Mesa', theme: 'stepped mesa, steady breeze bias',
    w: 1450, h: 720, windBias: 2,
    sky: ['#4fc3f7', '#81d4fa', '#e0f7fa', '#ffcc80'],
    dirt: ['#ffcc80', '#ffb74d', '#a1887f', '#5d4037'],
    grass: '#ffb74d', tuft: '#ffe0b2',
    spawnsA: [115, 195, 275], spawnsB: [1335, 1255, 1175],
  },
];

export const MODES = [
  { id: '1v1', label: '1v1', players: 2, teamSize: 1 },
  { id: '2v2', label: '2v2', players: 4, teamSize: 2 },
  { id: '3v3', label: '3v3', players: 6, teamSize: 3 },
];

export function getMap(id) {
  return MAPS.find((m) => m.id === id) || MAPS[0];
}

export function getMode(id) {
  return MODES.find((m) => m.id === id) || MODES[0];
}

export function randomMapId(exclude) {
  const pool = exclude ? MAPS.filter((m) => m.id !== exclude) : MAPS;
  return pool[(Math.random() * pool.length) | 0].id;
}

function flatten(h, start, width, soft) {
  const w = h.length;
  const s = Math.max(0, Math.min(w - 1, start | 0));
  const ww = Math.min(width, w - s);
  if (ww <= 0) return;
  let sum = 0;
  for (let i = 0; i < ww; i++) sum += h[s + i];
  const avg = sum / ww;
  for (let i = 0; i < ww; i++) {
    const edge = Math.min(i, ww - 1 - i);
    const t = Math.min(1, edge / Math.max(1, soft));
    h[s + i] = h[s + i] * (1 - t) + avg * t;
  }
}

function smooth(h, passes = 3) {
  const w = h.length;
  for (let pass = 0; pass < passes; pass++) {
    const tmp = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      const a = h[Math.max(0, x - 1)];
      const b = h[x];
      const c = h[Math.min(w - 1, x + 1)];
      tmp[x] = (a + b * 2 + c) / 4;
    }
    h.set(tmp);
  }
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

export function generateMapTerrain(mapId, seed = Date.now()) {
  const map = getMap(mapId);
  const w = map.w || DEFAULT_W;
  const h = new Float32Array(w);
  const rnd = makeRng(seed);
  const base = VIEW_H * 0.62;

  if (map.id === 'spires') {
    for (let x = 0; x < w; x++) {
      const t = x / w;
      const peakL = Math.exp(-Math.pow((t - 0.28) * 7, 2)) * 160;
      const peakR = Math.exp(-Math.pow((t - 0.72) * 7, 2)) * 160;
      const valley = Math.exp(-Math.pow((t - 0.5) * 5, 2)) * -55;
      const n = Math.sin(x * 0.02) * 10 + (rnd() - 0.5) * 3;
      h[x] = base - peakL - peakR + valley + n + 40;
    }
  } else if (map.id === 'canyon') {
    for (let x = 0; x < w; x++) {
      const t = x / w;
      const gorge = Math.exp(-Math.pow((t - 0.5) * 4.2, 2)) * 180;
      const rim = Math.exp(-Math.pow((t - 0.5) * 2.2, 2)) * -25;
      const n1 = Math.sin(x * 0.008) * 28;
      const n2 = Math.sin(x * 0.025) * 12;
      h[x] = base - 30 + gorge + rim + n1 + n2 + (rnd() - 0.5) * 4;
    }
  } else if (map.id === 'flatlands') {
    for (let x = 0; x < w; x++) {
      const n1 = Math.sin(x * 0.004) * 18;
      const n2 = Math.sin(x * 0.014) * 8;
      h[x] = base + 20 + n1 + n2 + (rnd() - 0.5) * 2;
    }
  } else if (map.id === 'windrift') {
    for (let x = 0; x < w; x++) {
      const t = x / w;
      const step = Math.floor(t * 5) * 22;
      const n1 = Math.sin(x * 0.01) * 20;
      const n2 = Math.sin(x * 0.03) * 8;
      h[x] = base - 10 - step + n1 + n2 + (rnd() - 0.5) * 3;
    }
  } else {
    for (let x = 0; x < w; x++) {
      const n1 = Math.sin(x * 0.006 + rnd() * 0.01) * 70;
      const n2 = Math.sin(x * 0.018 + 2) * 35;
      const n3 = Math.sin(x * 0.04) * 12;
      const valley = Math.sin(x * 0.0035) * 40;
      h[x] = base + n1 + n2 + n3 + valley + (rnd() - 0.5) * 4;
    }
  }

  smooth(h, map.id === 'flatlands' ? 4 : 3);
  const padW = 100;
  for (const sx of map.spawnsA) flatten(h, Math.round(sx - padW / 2), padW, 12);
  for (const sx of map.spawnsB) flatten(h, Math.round(sx - padW / 2), padW, 12);
  return { terrain: h, map };
}

export function spawnXForSlot(map, slot, teamSize) {
  const team = slot < teamSize ? 'A' : 'B';
  const idx = team === 'A' ? slot : slot - teamSize;
  const list = team === 'A' ? map.spawnsA : map.spawnsB;
  return list[Math.min(idx, list.length - 1)];
}

export function teamOfSlot(slot, teamSize) {
  return slot < teamSize ? 'A' : 'B';
}

/** Tiny canvas thumbnail for lobby map picker */
export function drawMapThumb(ctx, mapId, w = 96, h = 48) {
  const { terrain, map } = generateMapTerrain(mapId, 42);
  const worldW = terrain.length;
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, map.sky[0]);
  g.addColorStop(0.55, map.sky[2]);
  g.addColorStop(1, map.sky[3]);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.beginPath();
  ctx.moveTo(0, h);
  for (let i = 0; i < w; i++) {
    const x = Math.floor((i / w) * (worldW - 1));
    const y = (terrain[x] / 720) * h;
    if (i === 0) ctx.lineTo(i, y);
    else ctx.lineTo(i, y);
  }
  ctx.lineTo(w, h);
  ctx.closePath();
  const dirt = ctx.createLinearGradient(0, 0, 0, h);
  dirt.addColorStop(0, map.dirt[0]);
  dirt.addColorStop(0.3, map.dirt[2]);
  dirt.addColorStop(1, map.dirt[3]);
  ctx.fillStyle = dirt;
  ctx.fill();
  ctx.strokeStyle = map.grass;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 0; i < w; i++) {
    const x = Math.floor((i / w) * (worldW - 1));
    const y = (terrain[x] / 720) * h;
    if (i === 0) ctx.moveTo(i, y);
    else ctx.lineTo(i, y);
  }
  ctx.stroke();
}
