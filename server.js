// Zero-dependency leaderboard server. Each event has its own code/link, its own host, and a lifecycle:
//   live  ->  ended (read-only, viewable)  ->  deleted
// State lives in memory and is saved to data.json.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUBLIC = path.join(__dirname, 'public');

const H = 36e5;
const IDLE_MS = (Number(process.env.IDLE_HOURS) || 6) * H;      // auto-end after this long with no activity
const MAX_MS = (Number(process.env.MAX_HOURS) || 24) * H;       // hard cap on a live event's length
const RETAIN_MS = (Number(process.env.RETAIN_DAYS) || 7) * 24 * H; // ended events stay viewable this long
const SWEEP_MS = Number(process.env.SWEEP_MS) || 60000;
const MAX_EVENTS = 500;

let state = { events: {} };
try {
  const loaded = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (loaded.events) state = loaded;
  else if (loaded.players) { // migrate the old single-event format
    const now = Date.now();
    state.events.legacy = { code: 'legacy', createdAt: now, lastActivity: now, endedAt: null, hostId: loaded.hostId, players: loaded.players, games: loaded.games };
  }
} catch {}

const rid = () => crypto.randomBytes(6).toString('hex');
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike characters
function newCode() {
  for (;;) {
    let c = '';
    for (const b of crypto.randomBytes(6)) c += ALPHABET[b % ALPHABET.length];
    if (!state.events[c]) return c;
  }
}

let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA_FILE, JSON.stringify(state), () => {}), 100);
}

const scoreOf = (ev, pid) => ev.games.reduce((s, g) => s + (g.awards[pid] || 0), 0);

// Public view: never includes tokens.
function view(ev) {
  return {
    code: ev.code,
    hostId: ev.hostId,
    ended: !!ev.endedAt,
    endedAt: ev.endedAt,
    expiresAt: ev.endedAt ? ev.endedAt + RETAIN_MS : null,
    idleHours: IDLE_MS / H,
    players: ev.players.map((p) => ({ id: p.id, name: p.name, score: scoreOf(ev, p.id) })),
    games: ev.games.map((g) => ({ id: g.id, name: g.name, awards: g.awards })),
  };
}

const clients = new Map(); // code -> Set of SSE responses
function broadcast(ev) {
  const msg = `data: ${JSON.stringify(view(ev))}\n\n`;
  for (const c of clients.get(ev.code) || []) c.write(msg);
}
function changed(ev, activity = true) {
  if (activity) ev.lastActivity = Date.now();
  save();
  broadcast(ev);
}

// Lifecycle: end idle/over-long events, delete expired ones.
function sweep(now = Date.now()) {
  let dirty = false;
  for (const ev of Object.values(state.events)) {
    if (!ev.endedAt) {
      const t = Math.min(ev.lastActivity + IDLE_MS, ev.createdAt + MAX_MS);
      if (now >= t) { ev.endedAt = t; dirty = true; broadcast(ev); }
    }
    if (ev.endedAt && now - ev.endedAt >= RETAIN_MS) {
      for (const c of clients.get(ev.code) || []) { c.write('event: gone\ndata: {}\n\n'); c.end(); }
      clients.delete(ev.code);
      delete state.events[ev.code];
      dirty = true;
    }
  }
  if (dirty) save();
}
sweep();
setInterval(sweep, SWEEP_MS).unref();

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

async function api(req, res, url) {
  if (req.method === 'POST' && url.pathname === '/api/events') {
    sweep();
    if (Object.keys(state.events).length >= MAX_EVENTS) return send(res, 503, { error: 'Too many events right now.' });
    const now = Date.now();
    const ev = { code: newCode(), createdAt: now, lastActivity: now, endedAt: null, hostId: null, players: [], games: [] };
    state.events[ev.code] = ev;
    save();
    return send(res, 200, { code: ev.code });
  }

  const m0 = url.pathname.match(/^\/api\/e\/(\w+)(\/.*)?$/);
  if (!m0) return send(res, 404, { error: 'Not found.' });
  sweep();
  const ev = state.events[m0[1]];
  if (!ev) return send(res, 404, { error: 'This leaderboard has expired or does not exist.' });
  const sub = m0[2] || '';
  const route = `${req.method} ${sub}`;

  const token = req.headers['x-token'];
  const me = token ? ev.players.find((p) => p.token === token) : null;
  const isHost = !!me && me.id === ev.hostId;

  if (route === 'GET /events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(view(ev))}\n\n`);
    if (!clients.has(ev.code)) clients.set(ev.code, new Set());
    clients.get(ev.code).add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clients.get(ev.code)?.delete(res); clearInterval(ping); });
    return;
  }
  if (route === 'GET /state') return send(res, 200, view(ev));
  if (route === 'GET /info') return send(res, 200, { joinUrl: `${lanUrl()}/e/${ev.code}/join` });
  if (route === 'GET /me') {
    if (!me) return send(res, 401, { error: 'Not joined.' });
    return send(res, 200, { id: me.id, name: me.name, host: isHost });
  }

  // Everything else changes the event, so it's closed once the event has ended.
  if (req.method !== 'GET' && ev.endedAt) return send(res, 409, { error: 'This event has ended.' });

  if (route === 'POST /join') {
    const n = cleanName((await body(req)).name, 24);
    if (!n) return send(res, 400, { error: 'Enter a name.' });
    const same = ev.players.find((p) => p.name.toLowerCase() === n.toLowerCase());
    if (same && same.manual && !same.token) { // host added this name; the person is claiming it by scanning in
      same.token = rid() + rid();
      changed(ev);
      return send(res, 200, { id: same.id, token: same.token, host: same.id === ev.hostId });
    }
    if (same) return send(res, 409, { error: 'That name is taken.' });
    const p = { id: rid(), name: n, token: rid() + rid() };
    ev.players.push(p);
    if (!ev.hostId) ev.hostId = p.id; // first person in is the host
    changed(ev);
    return send(res, 200, { id: p.id, token: p.token, host: p.id === ev.hostId });
  }

  // Everything below is host-only.
  if (!isHost) return send(res, 403, { error: 'Host only.' });

  if (route === 'POST /games') {
    const n = cleanName((await body(req)).name, 60);
    if (!n) return send(res, 400, { error: 'Enter a game name.' });
    const g = { id: rid(), name: n, awards: {} };
    ev.games.push(g);
    changed(ev);
    return send(res, 200, { id: g.id });
  }

  if (route === 'POST /players') { // host adds someone who doesn't scan in
    const n = cleanName((await body(req)).name, 24);
    if (!n) return send(res, 400, { error: 'Enter a name.' });
    if (ev.players.some((p) => p.name.toLowerCase() === n.toLowerCase())) return send(res, 409, { error: 'That name is already on the board.' });
    ev.players.push({ id: rid(), name: n, manual: true });
    changed(ev);
    return send(res, 200, {});
  }

  if (route === 'POST /end') {
    ev.endedAt = Date.now();
    changed(ev, false);
    return send(res, 200, {});
  }

  let m;
  if ((m = sub.match(/^\/games\/(\w+)$/))) {
    const g = ev.games.find((x) => x.id === m[1]);
    if (!g) return send(res, 404, { error: 'No such game.' });
    if (req.method === 'DELETE') {
      ev.games = ev.games.filter((x) => x !== g);
      changed(ev);
      return send(res, 200, {});
    }
    if (req.method === 'PUT') {
      const b = await body(req);
      if (b.name !== undefined) { const n = cleanName(b.name, 60); if (n) g.name = n; }
      if (b.awards && typeof b.awards === 'object') {
        for (const [pid, pts] of Object.entries(b.awards)) {
          if (!ev.players.some((p) => p.id === pid)) continue;
          if (pts === '' || pts === null) delete g.awards[pid];
          else g.awards[pid] = num(pts);
        }
      }
      changed(ev);
      return send(res, 200, {});
    }
  }

  if ((m = sub.match(/^\/players\/(\w+)$/)) && req.method === 'DELETE') {
    if (m[1] === ev.hostId) return send(res, 400, { error: "Can't remove the host." });
    ev.players = ev.players.filter((p) => p.id !== m[1]);
    for (const g of ev.games) delete g.awards[m[1]];
    changed(ev);
    return send(res, 200, {});
  }

  send(res, 404, { error: 'Not found.' });
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch(() => send(res, 500, { error: 'Server error.' }));
  let p = url.pathname;
  let m;
  if (p === '/') p = '/start.html';
  else if ((m = p.match(/^\/e\/\w+\/?$/))) p = '/index.html';          // TV board
  else if ((m = p.match(/^\/e\/\w+\/join\/?$/))) p = '/join.html';     // phones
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
    console.log(`Start an event: http://localhost:${PORT}/`);
    console.log(`Idle timeout ${IDLE_MS / H}h, max ${MAX_MS / H}h, kept ${RETAIN_MS / 24 / H} days after ending.`);
  });
}
module.exports = server;
