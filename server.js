'use strict';
// Boundshot — static files + WebSocket multiplayer lobby.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execSync } = require('child_process');
const { WebSocketServer } = require('ws');
const { Lobby } = require('./server/lobby');
const { createAnalytics } = require('./server/analytics');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.join(__dirname, 'public');
const SHARED = path.join(__dirname, 'shared');

function readPkgVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

function resolveCommit() {
  const envKeys = [
    'RAILWAY_GIT_COMMIT_SHA',
    'RAILWAY_GIT_COMMIT',
    'GIT_COMMIT_SHA',
    'COMMIT_SHA',
    'SOURCE_VERSION',
  ];
  for (const k of envKeys) {
    const v = process.env[k];
    if (v && String(v).trim()) return String(v).trim().slice(0, 40);
  }
  try {
    return execSync('git rev-parse HEAD', { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().slice(0, 40);
  } catch {
    return 'unknown';
  }
}

const BUILD_INFO = {
  version: readPkgVersion(),
  commit: resolveCommit(),
  builtAt: new Date().toISOString(),
};
const COMMIT_SHORT = BUILD_INFO.commit === 'unknown' ? 'unknown' : BUILD_INFO.commit.slice(0, 7);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg\+xml)/;

const lobby = new Lobby();
// First-party player analytics (Postgres via DATABASE_URL; see README "Player analytics").
const analytics = createAnalytics({
  databaseUrl: process.env.DATABASE_URL || '',
  statsToken: process.env.STATS_TOKEN || '',
  modes: ['ai', 'local', 'online_1v1', 'online_2v2', 'online_3v3'],
  extraTypes: ['room_created', 'match_started_online'],
  onlineType: 'match_started_online',
});
analytics.init();

function sendText(res, status, body, extra = {}) {
  const buf = Buffer.from(body);
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(buf);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  const buf = Buffer.from(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function safeJoin(root, urlPath) {
  const decoded = decodeURIComponent((urlPath || '/').split('?')[0]);
  const cleaned = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(root, cleaned);
  if (!full.startsWith(root)) return null;
  return full;
}

function serveFile(req, res, filePath) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = TYPES[ext] || 'application/octet-stream';
    const accept = req.headers['accept-encoding'] || '';
    const wantGzip = COMPRESSIBLE.test(type) && accept.includes('gzip');
    const headers = {
      'Content-Type': type,
      'Cache-Control': (ext === '.html' || ext === '.js' || ext === '.css') ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    };
    if (wantGzip) {
      headers['Content-Encoding'] = 'gzip';
      res.writeHead(200, headers);
      fs.createReadStream(filePath).pipe(zlib.createGzip()).pipe(res);
    } else {
      headers['Content-Length'] = st.size;
      res.writeHead(200, headers);
      fs.createReadStream(filePath).pipe(res);
    }
  });
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url.startsWith('/api/') && url !== '/api/version') {
    let full;
    try { full = new URL(req.url, 'http://localhost'); } catch { sendText(res, 400, 'Bad request'); return; }
    if (analytics.handle(req, res, url, full)) return;
  }
  if (req.method === 'GET' && (url === '/health' || url === '/healthz')) {
    const st = lobby.status();
    sendJson(res, 200, {
      ok: true,
      multiplayer: 'ok',
      clients: st.clients,
      rooms: st.rooms,
      queue: st.queue,
      matches: st.matches,
      version: BUILD_INFO.version,
      commit: COMMIT_SHORT,
    });
    return;
  }
  if (req.method === 'GET' && url === '/api/version') {
    sendJson(res, 200, {
      version: BUILD_INFO.version,
      commit: COMMIT_SHORT,
      commitFull: BUILD_INFO.commit,
      builtAt: BUILD_INFO.builtAt,
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method not allowed');
    return;
  }

  // Serve shared physics for parity debugging (optional)
  if (url.startsWith('/shared/')) {
    const target = safeJoin(SHARED, url.slice('/shared'.length));
    if (!target) {
      sendText(res, 400, 'Bad path');
      return;
    }
    serveFile(req, res, target);
    return;
  }

  let target = safeJoin(ROOT, url === '/' ? '/index.html' : url);
  if (!target) {
    sendText(res, 400, 'Bad path');
    return;
  }
  fs.stat(target, (err, st) => {
    if (!err && st.isDirectory()) {
      target = path.join(target, 'index.html');
    }
    if (req.method === 'HEAD') {
      fs.stat(target, (e2, st2) => {
        if (e2 || !st2.isFile()) {
          sendText(res, 404, 'Not found');
          return;
        }
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, {
          'Content-Type': TYPES[ext] || 'application/octet-stream',
          'Content-Length': st2.size,
        });
        res.end();
      });
      return;
    }
    serveFile(req, res, target);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const ip =
    (req.headers['x-forwarded-for'] && String(req.headers['x-forwarded-for']).split(',')[0].trim()) ||
    req.socket.remoteAddress ||
    '0.0.0.0';
  const client = lobby.addClient(ws, ip);
  ws.on('message', (data) => {
    lobby.handle(client, data.toString());
  });
  ws.on('close', () => {
    lobby.removeClient(client.id);
  });
  ws.on('error', () => {
    lobby.removeClient(client.id);
  });
});

server.listen(PORT, () => {
  console.log(`Boundshot listening on :${PORT} (HTTP + WS /ws) v${BUILD_INFO.version} · ${COMMIT_SHORT}`);
});

function shutdown() {
  lobby.shutdown();
  wss.close();
  server.close();
  analytics.close();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
