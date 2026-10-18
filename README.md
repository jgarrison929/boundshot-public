# Boundshot

A browser multiplayer artillery game. Pick a tank, read the wind, set your angle, and time a swinging power
meter to lob shells across destructible terrain. Play against a CPU, hotseat against a friend, or go online
in 1v1, 2v2 or 3v3 matches with private rooms, quick match and in-room rematches.

**Play it live:** https://boundshot-production.up.railway.app

<p>
  <img src="docs/screenshots/title.png" alt="Boundshot title screen" width="420">
  <img src="docs/screenshots/battle.png" alt="Boundshot battle: two tanks on rolling hills with the wind, turn order and weapon HUD" width="420">
</p>

## How it was built

I built Boundshot by directing AI agents (Grok Bots), not by writing the code by hand. I set the goals,
wrote the specs, reviewed the builds and playtests, and decided what shipped. The agents wrote the code,
tests and docs.

## Tech stack

- **Client:** vanilla HTML, CSS and ES modules. The battlefield is drawn on a canvas with a DOM HUD; all art is
  drawn procedurally and all sound is synthesized with the Web Audio API (no image, sound or font files).
- **Server:** Node.js (18+) static server plus a WebSocket lobby and match server built on `ws`. The server is
  authoritative: it runs ballistics, wind, damage, terrain destruction, teams and turn order, and clients send
  only inputs.
- **Shared rules:** physics, maps, tanks, weapons, items and scoring live in `shared/` and are mirrored under
  `public/js/`, so local games and online matches use the same rules.
- **Data:** optional PostgreSQL (`pg`) for first-party, anonymous analytics.
- **Tests:** Node scripts for rules and balance, plus headless-Chrome end-to-end tests with `puppeteer-core`.
- **Hosting:** Railway (`railway.json`, Nixpacks build, `/health` health check). One service handles HTTP and
  WebSocket upgrades.

## Features

- **Modes:** vs CPU (wind-aware AI), hotseat vs a friend, and online 1v1 / 2v2 / 3v3 (Team Azure vs Team Crimson).
- **Turn order by delay:** every action adds delay (heavier shots cost more) and the lowest delay goes next.
  An on-screen ORDER rail shows who is up.
- **Haymaker:** each tank's special third shot. Damaging enemies fills a Haymaker Meter (plus a small trickle
  every turn). At 100 you can fire the Haymaker, which spends the whole meter and adds the most delay.
- **Six tanks** with their own movement, fuel and three weapons each, including a terrain-building walker and a
  short-range spread shooter.
- **Items:** Encore, Patch Kit and Overcharge, once per match each.
- **Combat popups** (CRITICAL, multi-hit, TRICK SHOT), team score and rematch series.
- **Online:** quick match or shareable room codes (`?room=CODE`), reconnect grace period, rematch with the same roster.
- **Touch support:** on-screen pads on phones and tablets.

### Maps

| Id | Name | Notes |
|----|------|-------|
| `meadows` | Rolling Meadows | Classic layered hills |
| `spires` | Twin Spires | Two peaks, mid valley |
| `canyon` | Mirage Canyon | Deep gorge (wider world) |
| `flatlands` | Dust Flatlands | Open low terrain |
| `windrift` | Windrift Mesa | Stepped mesa + slight wind bias |

Quick Match picks a **random** map. Private-room **host** picks the map (thumbnails in lobby).

## Tanks

| Tank     | HP  | Fuel | Move | Unique shot        |
|----------|-----|------|------|--------------------|
| Bulwark  | 900 | 90   | med  | Iron Slug          |
| Zipper   | 650 | 160  | fast | Twin Pop (double)  |
| Crater   | 800 | 70   | slow | Bunker Buster      |
| Ricochet | 750 | 110  | med  | Skip Shot (bounce) |
| Strider  | 760 | 120  | med  | Clod Lob (builds dirt) |
| Wisp     | 680 | 140  | fast | Fan Shot (3-pellet spread) |

**Strider** (legged walker) is a terrain-builder: its shells raise a dirt dome
instead of digging a crater (Clod Lob · Rampart = tall cover wall, light damage ·
Haymaker Landslide). Dirt never lands on a tank's own column and ramps gently away
from it, so a mound cannot bury or wall anyone in.
**Wisp** (hover pod) fires a short-range fan: every pellet leaves together,
spread across ±7° (Fan Shot, 3×125) · ±12° (Needle Fan, 5×75) · ±9° (Haymaker Scatter
Bloom, 5×102), so it hits hardest up close.

### Turn order

Every action adds delay to the player who took it, and the player with the lowest delay goes next:
slot 1 shot +1000, slot 2 +1300, Haymaker +1600, PASS or turn timeout +200, Patch Kit or Overcharge +400,
Encore +550. Weapon chips show the cost before you fire.

### Items

| Slot | Item | Effect | Desktop | Touch |
|------|------|--------|---------|-------|
| 1 | **Encore** | Selected weapon fires twice this turn (second volley right after the first, same angle + power). **Second volley deals 60%** damage. **Can't combine with Haymaker** (HUD blocks it, server rejects it) | **F1** or **Q** | `» 2×` |
| 2 | **Patch Kit** | Restore 25% of max HP (capped at max; rejected at full HP) | **F2** or **E** | `✚ +HP` |
| 3 | **Overcharge** | +20% damage on this turn's shot | **F3** or **R** | `⚡ +20%` |

## Controls

| Action | Desktop | Touch (phones and tablets) |
|--------|---------|----------------|
| Move | A / D or ← / → | On-screen **◀ ▶** |
| Angle | W / S or ↑ / ↓ (fine); **Shift** = coarse | On-screen **▲ ▼**, or drag on battlefield |
| Power / Fire | Hold **Space** — power oscillates up/down; release to fire at current power | Hold on-screen **FIRE** (same oscillator) |
| Cancel | **Esc** / **X** / right-click — abort charge (no fire); mid-flight = early detonate | On-screen **CANCEL** |
| Weapon | **1** / **2** / **3** or **H** (Haymaker) | Weapon chips |
| Items | **F1** / **F2** / **F3** (alt **Q** / **E** / **R**) | Item buttons left of **FIRE** |
| Mute | **M** | Speaker button |

Virtual pads appear on coarse pointer, touch devices, or narrow viewports (≤820px). Desktop keyboard stays unchanged; pads hide on fine-pointer wide screens.

Turn timer: ~40 seconds. Wind changes every turn. Power meter ~2.2–2.5s full up/down cycle.

## Run locally

Requires Node.js 18 or newer.

```bash
npm install
npm start          # http://localhost:3000
PORT=8080 npm start
```

- Health check: `GET /health`. Version: `GET /api/version`. WebSocket: `ws://localhost:3000/ws`.
- No database is needed to play. See `.env.example` for the optional settings (`DATABASE_URL` for analytics,
  `STATS_TOKEN` for the stats endpoint, rate limits).
- Open lobbies and matches live in server memory, so a restart clears them.

## Tests

```bash
npm test               # rules, balance, delay/turn order, weapons, wind, and analytics API (no browser needed)
npm run test:browser   # end-to-end UI and multiplayer tests in headless Chrome
```

The browser tests use `puppeteer-core` and expect Chrome at `/usr/bin/google-chrome`; set `CHROME=/path/to/chrome`
to override. Screenshots are written to `/tmp/boundshot-shots`. Each test can also run on its own, for example
`npm run test:modes` or `npm run test:items`.

## Project layout

```
server.js         HTTP server, static files, /health, /api/version, WebSocket upgrade
server/lobby.js   rooms, quick match, ready/pick flow, reconnect, rematch
server/match.js   authoritative match simulation
server/analytics.js  first-party anonymous analytics endpoints
shared/           game rules shared by server and client
public/           client (index.html, style.css, js/)
scripts/          tests
docs/screenshots/ README images
```

## License

MIT. See [LICENSE](LICENSE).
