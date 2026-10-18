'use strict';
/**
 * P0.2 Feel: left-rail delay / turn-order HUD markup + weapon +cost chips.
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const PORT = 3783;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const ROOT = path.join(__dirname, '..');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), RAILWAY_GIT_COMMIT_SHA: 'railtest1234567890' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ready = false;
    const onData = (buf) => {
      if (!ready && buf.toString().includes('listening')) {
        ready = true;
        resolve(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { if (!ready) reject(new Error(`server exited ${code}`)); });
    setTimeout(() => { if (!ready) reject(new Error('server start timeout')); }, 8000);
  });
}

async function main() {
  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,720'],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 1 });
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle0', timeout: 20000 });
    await wait(300);

    // Rail exists in DOM even before match (hidden with HUD)
    const hasRail = await page.evaluate(() => !!document.getElementById('hud-delay-rail'));
    if (!hasRail) throw new Error('#hud-delay-rail missing from index.html');

    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'bounce', mapId: 'meadows' }));
    await wait(500);

    const info = await page.evaluate(() => {
      const rail = document.getElementById('hud-delay-rail');
      const rows = [...document.querySelectorAll('#hud-delay-rows .delay-rail-row')];
      const order = window.__boundshot.getTurnOrder();
      const chips = [...document.querySelectorAll('#weapon-row .weapon-btn')].map((b) => ({
        text: b.textContent.replace(/\s+/g, ' ').trim(),
        cost: b.querySelector('.wpn-delay-cost')?.textContent || null,
        active: b.classList.contains('active'),
      }));
      const nowRow = rows.find((r) => r.classList.contains('is-now'));
      return {
        hudHidden: document.getElementById('hud')?.classList.contains('hidden') === true,
        railHidden: rail?.classList.contains('hidden') === true,
        rowCount: rows.length,
        rowSlots: rows.map((r) => Number(r.dataset.slot)),
        rowDelays: rows.map((r) => r.querySelector('.delay-num')?.textContent),
        rowNames: rows.map((r) => r.querySelector('.delay-name')?.textContent),
        hasNow: !!nowRow,
        nowLabel: nowRow?.querySelector('.delay-now')?.textContent || null,
        ghost: nowRow?.querySelector('.delay-ghost')?.textContent || null,
        pips: rows.map((r) => r.classList.contains('team-a') || r.classList.contains('team-b')),
        order,
        chips,
        delayCost1: window.__boundshot.delayCost(1),
        delayCost2: window.__boundshot.delayCost(2),
        delayCostHaymaker: window.__boundshot.delayCost('haymaker'),
        current: window.__boundshot.getCurrent(),
        preview: window.__boundshot.getDelayPreview(),
      };
    });

    console.log('delay-rail', JSON.stringify(info, null, 2));

    if (info.hudHidden) throw new Error('HUD still hidden after startAiMatch');
    if (info.rowCount < 2) throw new Error('expected >=2 delay rows, got ' + info.rowCount);
    if (info.order.length !== info.rowCount) {
      throw new Error(`rowCount ${info.rowCount} != turnOrder ${info.order.length}`);
    }
    for (let i = 0; i < info.order.length; i++) {
      if (info.rowSlots[i] !== info.order[i].slot) {
        throw new Error(`row slot mismatch at ${i}: ${info.rowSlots[i]} vs ${info.order[i].slot}`);
      }
      if (Number(info.rowDelays[i]) !== (info.order[i].delay | 0)) {
        throw new Error(`row delay mismatch at ${i}`);
      }
    }
    if (!info.hasNow || info.nowLabel !== 'NOW') throw new Error('current row missing NOW');
    if (!info.ghost || !info.ghost.startsWith('→')) throw new Error('missing delay preview ghost: ' + info.ghost);
    if (!info.pips.every(Boolean)) throw new Error('rows missing team pip class');
    if (info.delayCost1 !== 1000 || info.delayCost2 !== 1300 || info.delayCostHaymaker !== 1600) {
      throw new Error('delayCost constants wrong');
    }
    if (info.chips.length < 3) throw new Error('expected 3 weapon chips');
    const costs = info.chips.map((c) => c.cost);
    if (!costs.includes('+1000') || !costs.includes('+1300') || !costs.includes('+1600')) {
      throw new Error('weapon chips missing +delay costs: ' + JSON.stringify(costs));
    }

    // Select slot 2 → ghost preview should reflect +1300 path
    await page.evaluate(() => window.__boundshot.selectWeapon(2));
    await wait(100);
    const afterSel = await page.evaluate(() => ({
      preview: window.__boundshot.getDelayPreview(),
      ghost: document.querySelector('.delay-rail-row.is-now .delay-ghost')?.textContent || null,
      activeCost: document.querySelector('#weapon-row .weapon-btn.active .wpn-delay-cost')?.textContent || null,
    }));
    console.log('after select 2', afterSel);
    if (afterSel.activeCost !== '+1300') throw new Error('active chip not +1300');
    if (afterSel.preview !== 1300) throw new Error('preview expected 1300 at delay 0, got ' + afterSel.preview);
    if (afterSel.ghost !== '→ 1300') throw new Error('ghost expected → 1300, got ' + afterSel.ghost);

    // Touch / phone viewport: rail still renders turnOrder rows mid-left
    await page.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    try {
      const client = await page.createCDPSession();
      await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    } catch (_) {}
    await page.evaluate(() => window.__boundshot.startAiMatch({ p1: 'bulwark', p2: 'bounce', mapId: 'meadows' }));
    await wait(400);
    await page.evaluate(() => window.__boundshot.refreshTouchUI());
    await wait(200);
    const phone = await page.evaluate(() => {
      const rail = document.getElementById('hud-delay-rail');
      const rows = document.querySelectorAll('#hud-delay-rows .delay-rail-row');
      const pad = document.getElementById('touch-pad');
      const rr = rail?.getBoundingClientRect();
      const pr = pad && !pad.classList.contains('hidden')
        ? document.querySelector('.touch-cluster-left')?.getBoundingClientRect()
        : null;
      return {
        touchUi: document.body.classList.contains('touch-ui'),
        rowCount: rows.length,
        rail: rr ? { top: rr.top, left: rr.left, bottom: rr.bottom, height: rr.height, width: rr.width } : null,
        padTop: pr ? pr.top : null,
        padShown: !!(pad && !pad.classList.contains('hidden')),
        clearOfPads: pr && rr ? rr.bottom <= pr.top + 12 : null,
      };
    });
    console.log('phone rail', phone);
    if (!phone.touchUi) throw new Error('expected touch-ui on phone viewport');
    if (phone.rowCount < 2) throw new Error('phone: delay rows missing');
    if (!phone.rail || phone.rail.height < 10) throw new Error('phone: rail not visible ' + JSON.stringify(phone.rail));
    if (phone.rail.left > 220) throw new Error('phone: rail not mid-left');
    if (phone.padShown && phone.clearOfPads === false) {
      throw new Error('phone: rail overlaps pads ' + JSON.stringify(phone));
    }

    console.log('delay-rail smoke OK');
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
