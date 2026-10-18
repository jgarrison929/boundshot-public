'use strict';

const TANKS = [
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
const TANK_IDS = TANKS.map((t) => t.id);

/** Exact id check (getTank() falls back to TANKS[0], so it can't validate). */
function isTankId(id) {
  return typeof id === 'string' && TANK_IDS.includes(id);
}

function getTank(id) {
  return TANKS.find((t) => t.id === id) || TANKS[0];
}

module.exports = { TANKS, TANK_IDS, isTankId, getTank };
