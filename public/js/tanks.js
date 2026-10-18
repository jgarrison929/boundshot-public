/** Tank definitions. */

export const TANKS = [
  {
    id: 'bulwark',
    name: 'Bulwark',
    color: '#4da3ff',
    accent: '#1e5a9e',
    hp: 900,
    fuel: 90,
    moveSpeed: 1.6,
    damage: 320,
    blast: 52,
    weapon: 'shell',
    weaponName: 'Iron Slug',
    desc: 'Sturdy hull. High HP. Slot 1 Iron Slug · 2 Spike Bolt · Haymaker Bastion Break.',
  },
  {
    id: 'scout',
    name: 'Zipper',
    color: '#5dff9a',
    accent: '#1a8a4a',
    hp: 650,
    fuel: 160,
    moveSpeed: 2.6,
    damage: 190,
    blast: 44,
    weapon: 'double',
    weaponName: 'Twin Pop',
    desc: 'Fast & light. Slot 1 Twin Pop · 2 Stagger Pop · Haymaker Cascade Burst.',
  },
  {
    id: 'heavy',
    name: 'Crater',
    color: '#ff6b6b',
    accent: '#a82828',
    hp: 800,
    fuel: 70,
    moveSpeed: 1.2,
    damage: 380,
    blast: 70,
    weapon: 'heavy',
    weaponName: 'Bunker Buster',
    desc: 'Slow bruiser. Slot 1 Bunker Buster · 2 Pit Drill · Haymaker Ground Zero.',
  },
  {
    id: 'bounce',
    name: 'Ricochet',
    color: '#ffb020',
    accent: '#a86a00',
    hp: 750,
    fuel: 110,
    moveSpeed: 2.0,
    damage: 340,
    blast: 50,
    weapon: 'bounce',
    weaponName: 'Skip Shot',
    desc: 'Balanced. Slot 1 Skip Shot · 2 Flat Skip · Haymaker Skip Storm.',
  },
  {
    id: 'walker',
    name: 'Strider',
    shape: 'walker',
    color: '#b48cff',
    accent: '#5b3aa8',
    hp: 760,
    fuel: 120,
    moveSpeed: 1.8,
    damage: 330,
    blast: 46,
    weapon: 'mound',
    weaponName: 'Clod Lob',
    desc: 'Legged builder. Raises dirt. Slot 1 Clod Lob · 2 Rampart · Haymaker Landslide.',
  },
  {
    id: 'hover',
    name: 'Wisp',
    shape: 'hover',
    color: '#4ee6e0',
    accent: '#17807c',
    hp: 680,
    fuel: 140,
    moveSpeed: 2.3,
    damage: 375,
    blast: 30,
    weapon: 'spread',
    weaponName: 'Fan Shot',
    desc: 'Hover pod. Short fan spreads. Slot 1 Fan Shot · 2 Needle Fan · Haymaker Scatter Bloom.',
  },
];

/** v1.12.1: every pickable tank id, straight from TANKS (never hardcode this list). */
export const TANK_IDS = TANKS.map((t) => t.id);

/** Exact id check (getTank() falls back to TANKS[0], so it can't validate). */
export function isTankId(id) {
  return typeof id === 'string' && TANK_IDS.includes(id);
}

export function getTank(id) {
  return TANKS.find((t) => t.id === id) || TANKS[0];
}

/** Draw a cute cartoon tank onto a canvas context at (0,0) facing right (or flip). */
export function drawTankSprite(ctx, tankDef, opts = {}) {
  const {
    facing = 1,
    angleDeg = 45,
    scale = 1,
    hurt = false,
    bodyColor = tankDef.color,
  } = opts;
  ctx.save();
  ctx.scale(facing * scale, scale);
  if (tankDef.shape === 'walker') { drawWalker(ctx, tankDef, angleDeg, hurt ? '#fff' : bodyColor); ctx.restore(); return; }
  if (tankDef.shape === 'hover') { drawHover(ctx, tankDef, angleDeg, hurt ? '#fff' : bodyColor); ctx.restore(); return; }
  // shadow
  ctx.fillStyle = 'rgba(0,0,0,0.25)';
  ctx.beginPath();
  ctx.ellipse(0, 10, 22, 5, 0, 0, Math.PI * 2);
  ctx.fill();
  // tracks
  ctx.fillStyle = '#2a2a32';
  roundRect(ctx, -20, 2, 40, 10, 3);
  ctx.fill();
  ctx.fillStyle = '#555';
  for (let i = -14; i <= 14; i += 7) {
    ctx.beginPath();
    ctx.arc(i, 8, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }
  // body
  const c = hurt ? '#fff' : bodyColor;
  ctx.fillStyle = c;
  roundRect(ctx, -16, -12, 32, 18, 5);
  ctx.fill();
  ctx.fillStyle = tankDef.accent;
  roundRect(ctx, -10, -8, 14, 10, 3);
  ctx.fill();
  // turret
  ctx.fillStyle = c;
  ctx.beginPath();
  ctx.arc(0, -10, 9, 0, Math.PI * 2);
  ctx.fill();
  // barrel
  ctx.save();
  ctx.translate(0, -10);
  ctx.rotate((-angleDeg * Math.PI) / 180);
  ctx.fillStyle = '#333';
  roundRect(ctx, 0, -2.5, 22, 5, 2);
  ctx.fill();
  ctx.fillStyle = '#222';
  ctx.fillRect(18, -3.5, 5, 7);
  ctx.restore();
  // eye / hatch highlight
  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.beginPath();
  ctx.arc(4, -12, 2.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** Slice 5 — Strider: boxy cab on two jointed legs (no tracks). Same footprint (feet at y≈12). */
function drawWalker(ctx, def, angleDeg, c) {
  ctx.fillStyle = 'rgba(0,0,0,0.25)';
  ctx.beginPath();
  ctx.ellipse(0, 12, 20, 4, 0, 0, Math.PI * 2);
  ctx.fill();
  // legs: hip → knee (bent back) → foot
  ctx.strokeStyle = '#2a2a32';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  for (const hx of [-8, 8]) {
    ctx.beginPath();
    ctx.moveTo(hx, -4);
    ctx.lineTo(hx - 7, 3);
    ctx.lineTo(hx + 2, 11);
    ctx.stroke();
    ctx.fillStyle = '#555';
    roundRect(ctx, hx - 3, 9, 10, 4, 2);
    ctx.fill();
  }
  // cab
  ctx.fillStyle = c;
  roundRect(ctx, -14, -20, 28, 17, 4);
  ctx.fill();
  ctx.fillStyle = def.accent;
  ctx.fillRect(-14, -9, 28, 4);
  // dirt hopper on the back
  ctx.fillStyle = '#8a6a3a';
  roundRect(ctx, -18, -24, 10, 9, 2);
  ctx.fill();
  // barrel from the cab front
  ctx.save();
  ctx.translate(4, -14);
  ctx.rotate((-angleDeg * Math.PI) / 180);
  ctx.fillStyle = '#333';
  roundRect(ctx, 0, -3, 20, 6, 2);
  ctx.fill();
  ctx.fillStyle = '#8a6a3a';
  ctx.fillRect(17, -4, 5, 8);
  ctx.restore();
  // visor
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  roundRect(ctx, 3, -18, 8, 4, 2);
  ctx.fill();
}

/** Slice 5 — Wisp: saucer pod floating over a thruster glow (no ground contact). */
function drawHover(ctx, def, angleDeg, c) {
  // thruster glow + gap shadow
  ctx.fillStyle = 'rgba(0,0,0,0.2)';
  ctx.beginPath();
  ctx.ellipse(0, 12, 16, 3, 0, 0, Math.PI * 2);
  ctx.fill();
  const g = ctx.createRadialGradient(0, 6, 1, 0, 6, 12);
  g.addColorStop(0, 'rgba(160,255,250,0.9)');
  g.addColorStop(1, 'rgba(160,255,250,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.ellipse(0, 6, 12, 6, 0, 0, Math.PI * 2);
  ctx.fill();
  // fan barrel (three short prongs) from the dome
  ctx.save();
  ctx.translate(0, -8);
  ctx.rotate((-angleDeg * Math.PI) / 180);
  ctx.fillStyle = '#333';
  roundRect(ctx, 0, -2.5, 16, 5, 2);
  ctx.fill();
  ctx.fillStyle = '#222';
  for (const a of [-0.35, 0, 0.35]) {
    ctx.save();
    ctx.translate(15, 0);
    ctx.rotate(a);
    ctx.fillRect(0, -1.5, 7, 3);
    ctx.restore();
  }
  ctx.restore();
  // saucer rim
  ctx.fillStyle = def.accent;
  ctx.beginPath();
  ctx.ellipse(0, 0, 22, 6, 0, 0, Math.PI * 2);
  ctx.fill();
  // body disc
  ctx.fillStyle = c;
  ctx.beginPath();
  ctx.ellipse(0, -2, 18, 6, 0, 0, Math.PI * 2);
  ctx.fill();
  // dome
  ctx.fillStyle = c;
  ctx.beginPath();
  ctx.arc(0, -6, 9, Math.PI, 0);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.beginPath();
  ctx.arc(3, -9, 3, 0, Math.PI * 2);
  ctx.fill();
  // rim lights
  ctx.fillStyle = '#fff8a0';
  for (const lx of [-14, -5, 5, 14]) {
    ctx.beginPath();
    ctx.arc(lx, 1, 1.4, 0, Math.PI * 2);
    ctx.fill();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
