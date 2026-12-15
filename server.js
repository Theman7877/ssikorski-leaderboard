// Zero-dependency leaderboard server. State lives in memory and is saved to data.json.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUBLIC = path.join(__dirname, 'public');

let state = { hostId: null, players: [], games: [] };
try { state = { ...state, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}

const id = () => crypto.randomBytes(6).toString('hex');
const token = () => crypto.randomBytes(16).toString('hex');
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA_FILE, JSON.stringify(state), () => {}), 100);
}

const scoreOf = (pid) => state.games.reduce((s, g) => s + (g.awards[pid] || 0), 0);

// Public view: never includes tokens.
function view() {
  const players = state.players.map((p) => ({ id: p.id, name: p.name, score: scoreOf(p.id) }));
  return {
    hostId: state.hostId,
    players,
    games: state.games.map((g) => ({ id: g.id, name: g.name, awards: g.awards })),
  };
}

const clients = new Set();
function broadcast() {
  const msg = `data: ${JSON.stringify(view())}\n\n`;
  for (const c of clients) c.write(msg);
}
function changed() { save(); broadcast(); }

function lanUrl() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list) if (i.family === 'IPv4' && !i.internal) return `http://${i.address}:${PORT}`;
  }
  return `http://localhost:${PORT}`;
}

const cleanName = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };

function body(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => { b += d; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}

const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const playerFor = (req) => {
  const t = req.headers['x-token'];
  return t ? state.players.find((p) => p.token === t) : null;
};
const isHost = (req) => { const p = playerFor(req); return !!p && p.id === state.hostId; };

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(view())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clients.delete(res); clearInterval(ping); });
    return;
  }
  if (route === 'GET /api/state') return send(res, 200, view());
  if (route === 'GET /api/info') return send(res, 200, { joinUrl: lanUrl() + '/join.html' });

  if (route === 'POST /api/join') {
    const { name } = await body(req);
    const n = cleanName(name, 24);
    if (!n) return send(res, 400, { error: 'Enter a name.' });
    if (state.players.some((p) => p.name.toLowerCase() === n.toLowerCase()))
      return send(res, 409, { error: 'That name is taken.' });
    const p = { id: id(), name: n, token: token() };
    state.players.push(p);
    if (!state.hostId) state.hostId = p.id; // first person in is the host
    changed();
    return send(res, 200, { id: p.id, token: p.token, host: p.id === state.hostId });
  }

  if (route === 'GET /api/me') {
    const p = playerFor(req);
    if (!p) return send(res, 401, { error: 'Not joined.' });
    return send(res, 200, { id: p.id, name: p.name, host: p.id === state.hostId });
  }

  // Everything below is host-only.
  if (!isHost(req)) return send(res, 403, { error: 'Host only.' });

  if (route === 'POST /api/games') {
    const { name } = await body(req);
    const n = cleanName(name, 60);
    if (!n) return send(res, 400, { error: 'Enter a game name.' });
    const g = { id: id(), name: n, awards: {} };
    state.games.push(g);
    changed();
    return send(res, 200, { id: g.id });
  }

  let m;
  if ((m = url.pathname.match(/^\/api\/games\/(\w+)$/))) {
    const g = state.games.find((x) => x.id === m[1]);
    if (!g) return send(res, 404, { error: 'No such game.' });
    if (req.method === 'DELETE') {
      state.games = state.games.filter((x) => x !== g);
      changed();
      return send(res, 200, {});
    }
    if (req.method === 'PUT') {
      const b = await body(req);
      if (b.name !== undefined) { const n = cleanName(b.name, 60); if (n) g.name = n; }
      if (b.awards && typeof b.awards === 'object') {
        for (const [pid, pts] of Object.entries(b.awards)) {
          if (!state.players.some((p) => p.id === pid)) continue;
          if (pts === '' || pts === null) delete g.awards[pid];
          else g.awards[pid] = num(pts);
        }
      }
      changed();
      return send(res, 200, {});
    }
  }

  if ((m = url.pathname.match(/^\/api\/players\/(\w+)$/)) && req.method === 'DELETE') {
    if (m[1] === state.hostId) return send(res, 400, { error: "Can't remove the host." });
    state.players = state.players.filter((p) => p.id !== m[1]);
    for (const g of state.games) delete g.awards[m[1]];
    changed();
    return send(res, 200, {});
  }

  if (route === 'POST /api/reset') {
    state = { hostId: null, players: [], games: [] };
    changed();
    return send(res, 200, {});
  }

  send(res, 404, { error: 'Not found.' });
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch(() => send(res, 500, { error: 'Server error.' }));
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  if (p === '/join') p = '/join.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`TV board:  http://localhost:${PORT}/`);
    console.log(`Join URL:  ${lanUrl()}/join.html  (shown as a QR code on the TV)`);
  });
}
module.exports = server;
