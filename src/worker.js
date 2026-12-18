// Cloudflare Worker: serves the pages and routes API calls to one Durable Object per event.
// Each event has its own code/link, its own host, and a lifecycle:
//   live  ->  ended (read-only, viewable)  ->  deleted
// Lifecycle timing is driven by Durable Object alarms, so nothing needs to be running in between.
import { DurableObject } from 'cloudflare:workers';

const H = 36e5;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike characters
const CODE_RE = /^[a-hjkmnp-z2-9]{6}$/;

const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const newCode = () => [...crypto.getRandomValues(new Uint8Array(6))].map((b) => ALPHABET[b % ALPHABET.length]).join('');
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      if (req.method === 'POST' && url.pathname === '/api/events') {
        // Cap new events per IP address (Workers rate limiting binding, no dashboard rule needed).
        if (env.CREATE_LIMITER) {
          const { success } = await env.CREATE_LIMITER.limit({ key: req.headers.get('cf-connecting-ip') || 'local' });
          if (!success) return json({ error: 'Too many new events from this network. Wait a minute, or resume the one you already started.' }, 429);
        }
        for (let i = 0; i < 5; i++) {
          const code = newCode();
          const owner = hex(16); // lets the device that started it delete it later, even if it never became the host
          if (await env.EVENT.getByName(code).init(code, owner)) return json({ code, owner });
        }
        return json({ error: 'Could not create an event.' }, 503);
      }
      const m = url.pathname.match(/^\/api\/e\/([^/]+)/);
      if (!m || !CODE_RE.test(m[1])) return json({ error: 'This leaderboard has expired or does not exist.' }, 404);
      return env.EVENT.getByName(m[1]).fetch(req);
    }

    let p = url.pathname;
    if (p === '/') p = '/start.html';
    else if (/^\/[a-hjkmnp-z2-9]{6}\/tv\/?$/.test(p)) p = '/index.html'; // TV board: /<code>/tv
    else if (/^\/[a-hjkmnp-z2-9]{6}\/?$/.test(p)) p = '/join.html';      // phones (the QR code): /<code>
    return env.ASSETS.fetch(new Request(new URL(p, url), req));
  },
};

const cleanName = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanText = (s, max) => String(s || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max); // keeps line breaks
const mins = (v) => { const n = Math.round(Number(v)); return v !== null && v !== '' && Number.isFinite(n) && n > 0 ? Math.min(n, 1440) : null; }; // approximate length of a game, in minutes
const ts = (v) => { const n = Number(v); return v !== null && v !== '' && Number.isFinite(n) && n > 0 ? Math.round(n) : null; };
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };

export class LeaderboardEvent extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.IDLE_MS = (Number(env.IDLE_HOURS) || 24) * H;       // auto-end after this long with no activity
    this.MAX_MS = (Number(env.MAX_HOURS) || 72) * H;        // hard cap on a live event's length
    this.EMPTY_MS = (Number(env.EMPTY_MINUTES) || 60) * 60000;  // an event nobody ever joined is dropped after this
    this.RETAIN_MS = (Number(env.RETAIN_DAYS) || 7) * 24 * H; // ended events stay viewable this long
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // keepalive without waking the object
    this.ev = null;
    ctx.blockConcurrencyWhile(async () => { this.ev = (await ctx.storage.get('ev')) || null; });
  }

  async init(code, ownerToken) {
    if (this.ev) return false;
    const now = Date.now();
    this.ev = { code, ownerToken, createdAt: now, lastActivity: now, endedAt: null, hostId: null, players: [], games: [] };
    await this.persist();
    return true;
  }

  // ---- lifecycle
  nextDue() {
    const ev = this.ev;
    if (!ev) return null;
    if (ev.endedAt) return ev.endedAt + this.RETAIN_MS;
    return ev.players.length ? this.idleDeadline() : ev.createdAt + this.EMPTY_MS; // nobody joined yet: delete it, don't archive it
  }
  // Idle clock starts from the last activity, or from the latest scheduled game start if that is later,
  // so an event with games still on the schedule isn't ended early. The overall cap still applies.
  idleDeadline() {
    const ev = this.ev;
    const last = Math.max(ev.lastActivity, ...ev.games.map((g) => (g.startsAt || 0) + (g.startsAt && g.duration ? g.duration * 60000 : 0)));
    return Math.min(last + this.IDLE_MS, ev.createdAt + this.MAX_MS);
  }
  async persist() {
    if (!this.ev) return;
    await this.ctx.storage.put('ev', this.ev);
    await this.ctx.storage.setAlarm(Math.max(this.nextDue(), Date.now() + 1));
  }
  async sweep(now = Date.now()) {
    const ev = this.ev;
    if (!ev) return;
    // Started but nobody ever joined (e.g. an accidental double click): just delete it.
    const abandoned = !ev.endedAt && !ev.players.length && now - ev.createdAt >= this.EMPTY_MS;
    if (!ev.endedAt && ev.players.length) {
      const t = this.idleDeadline();
      if (now >= t) { ev.endedAt = t; await this.persist(); this.broadcast(); }
    }
    if (abandoned || (ev.endedAt && now - ev.endedAt >= this.RETAIN_MS)) {
      await this.destroy();
    }
  }
  // Remove the event entirely and tell anyone watching.
  async destroy() {
    // Tell viewers first: closing sockets after deleteAll() never reaches them.
    // A message goes first because the close frame can lag a couple of seconds.
    for (const ws of this.ctx.getWebSockets()) { try { ws.send('{"gone":true}'); ws.close(4000, 'expired'); } catch {} }
    this.ev = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
  async alarm() {
    await this.sweep();
    if (this.ev) await this.persist();
  }

  // ---- live updates (hibernating WebSockets: the object can sleep between messages)
  view() {
    const ev = this.ev;
    const score = (pid) => ev.games.reduce((s, g) => s + (g.awards[pid] || 0), 0);
    return {
      code: ev.code,
      serverNow: Date.now(), // lets screens correct for a wrong clock when counting down
      hostId: ev.hostId,
      ended: !!ev.endedAt,
      endedAt: ev.endedAt,
      expiresAt: ev.endedAt ? ev.endedAt + this.RETAIN_MS : null,
      idleHours: this.IDLE_MS / H,
      players: ev.players.map((p) => ({ id: p.id, name: p.name, score: score(p.id), claimable: !!(p.manual && !p.token) })),
      games: ev.games.map((g) => ({ id: g.id, name: g.name, awards: g.awards, startsAt: g.startsAt || null, duration: g.duration || null, description: g.description || '', bracket: g.bracket || null })),
    };
  }
  broadcast() {
    if (!this.ev) return;
    const msg = JSON.stringify(this.view());
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(msg); } catch {} }
  }
  openSocket(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    if (this.ctx.getWebSockets().length >= 300) return json({ error: 'Too many viewers.' }, 503);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify(this.view()));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  webSocketMessage() {}
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch {} }
  webSocketError(ws) { try { ws.close(1011); } catch {} }

  async changed(activity = true) {
    if (activity) this.ev.lastActivity = Date.now();
    await this.persist();
    this.broadcast();
  }

  // ---- API
  async fetch(req) {
    await this.sweep();
    const ev = this.ev;
    if (!ev) return json({ error: 'This leaderboard has expired or does not exist.' }, 404);

    const url = new URL(req.url);
    const sub = url.pathname.replace(/^\/api\/e\/[^/]+/, '');
    const route = `${req.method} ${sub}`;
    const token = req.headers.get('x-token');
    const me = token ? ev.players.find((p) => p.token === token) : null;
    const isHost = !!me && me.id === ev.hostId;
    const body = async () => (await req.json().catch(() => ({}))) || {};

    if (route === 'GET /ws') return this.openSocket(req);
    if (route === 'GET /state') return json(this.view());
    if (route === 'GET /info') {
      const base = (this.env.PUBLIC_URL || url.origin).replace(/\/$/, '');
      return json({ joinUrl: `${base}/${ev.code}` });
    }
    if (route === 'GET /me') {
      if (!me) return json({ error: 'Not joined.' }, 401);
      return json({ id: me.id, name: me.name, host: isHost });
    }

    // Delete the whole leaderboard now. Allowed for the host, or for the device that started it.
    // Works on ended events too (to remove results before the week is up).
    if (route === 'DELETE ') {
      const owner = !!token && !!ev.ownerToken && token === ev.ownerToken;
      if (!isHost && !owner) return json({ error: 'Only the host, or the device that started it, can delete it.' }, 403);
      await this.destroy();
      return json({});
    }

    // Everything else changes the event, so it's closed once the event has ended.
    if (req.method !== 'GET' && ev.endedAt) return json({ error: 'This event has ended.' }, 409);

    if (route === 'POST /join') {
      const b = await body();
      if (b.claim) { // "Claim my name": pick someone the host already added
        const mine = ev.players.find((p) => p.id === b.claim);
        if (!mine || !mine.manual || mine.token) return json({ error: 'That name was just claimed. Pick another or enter your own.' }, 409);
        mine.token = hex(16);
        await this.changed();
        return json({ id: mine.id, token: mine.token, host: mine.id === ev.hostId });
      }
      const n = cleanName(b.name, 24);
      if (!n) return json({ error: 'Enter a name.' }, 400);
      const same = ev.players.find((p) => p.name.toLowerCase() === n.toLowerCase());
      if (same && same.manual && !same.token) { // host added this name; the person is claiming it by scanning in
        same.token = hex(16);
        await this.changed();
        return json({ id: same.id, token: same.token, host: same.id === ev.hostId });
      }
      if (same) return json({ error: 'That name is taken.' }, 409);
      const p = { id: hex(6), name: n, token: hex(16) };
      ev.players.push(p);
      if (!ev.hostId) ev.hostId = p.id; // first person in is the host
      await this.changed();
      return json({ id: p.id, token: p.token, host: p.id === ev.hostId });
    }

    // Everything below is host-only.
    if (!isHost) return json({ error: 'Host only.' }, 403);

    if (route === 'POST /games') {
      const b = await body();
      const n = cleanName(b.name, 60);
      if (!n) return json({ error: 'Enter a game name.' }, 400);
      const g = { id: hex(6), name: n, awards: {}, startsAt: ts(b.startsAt), duration: mins(b.duration), description: cleanText(b.description, 300) };
      ev.games.push(g);
      await this.changed();
      return json({ id: g.id });
    }

    if (route === 'POST /games/order') { // drag-and-drop: the new order of game ids
      const b = await body();
      if (!Array.isArray(b.order)) return json({ error: 'Send the new order.' }, 400);
      const byId = new Map(ev.games.map((g) => [g.id, g]));
      const seen = new Set();
      const next = [];
      for (const id of b.order) { const g = byId.get(id); if (g && !seen.has(id)) { seen.add(id); next.push(g); } }
      for (const g of ev.games) if (!seen.has(g.id)) next.push(g); // anything not listed keeps its relative place at the end
      ev.games = next;
      await this.changed();
      return json({});
    }

    let bm;
    if ((bm = sub.match(/^\/games\/(\w+)\/bracket(\/winner)?$/))) { // single-elimination bracket for one game
      const g = ev.games.find((x) => x.id === bm[1]);
      if (!g) return json({ error: 'No such game.' }, 404);
      if (!bm[2] && req.method === 'POST') {
        if (ev.players.length < 2) return json({ error: 'Add at least two players first.' }, 400);
        g.bracket = makeBracket(ev.players.map((p) => p.id));
        await this.changed();
        return json({});
      }
      if (!bm[2] && req.method === 'DELETE') { delete g.bracket; await this.changed(); return json({}); }
      if (bm[2] && req.method === 'POST') {
        const b = await body();
        const match = g.bracket && g.bracket.rounds[b.round] && g.bracket.rounds[b.round][b.match];
        if (!match) return json({ error: 'No such match.' }, 404);
        if (b.winner === null || b.winner === match.w) match.w = null; // tap the winner again to undo
        else if (b.winner && (b.winner === match.a || b.winner === match.b)) match.w = b.winner;
        else return json({ error: 'Pick one of the two players.' }, 400);
        advance(g.bracket);
        await this.changed();
        return json({});
      }
    }

    if (route === 'POST /players') { // host adds someone who doesn't scan in
      const n = cleanName((await body()).name, 24);
      if (!n) return json({ error: 'Enter a name.' }, 400);
      if (ev.players.some((p) => p.name.toLowerCase() === n.toLowerCase())) return json({ error: 'That name is already on the board.' }, 409);
      ev.players.push({ id: hex(6), name: n, manual: true });
      await this.changed();
      return json({});
    }

    if (route === 'POST /end') {
      ev.endedAt = Date.now();
      await this.changed(false);
      return json({});
    }

    let m;
    if ((m = sub.match(/^\/games\/(\w+)$/))) {
      const g = ev.games.find((x) => x.id === m[1]);
      if (!g) return json({ error: 'No such game.' }, 404);
      if (req.method === 'DELETE') {
        ev.games = ev.games.filter((x) => x !== g);
        await this.changed();
        return json({});
      }
      if (req.method === 'PUT') {
        const b = await body();
        if (b.name !== undefined) { const n = cleanName(b.name, 60); if (n) g.name = n; }
        if (b.startsAt !== undefined) g.startsAt = ts(b.startsAt);
        if (b.duration !== undefined) g.duration = mins(b.duration);
        if (b.description !== undefined) g.description = cleanText(b.description, 300);
        if (b.awards && typeof b.awards === 'object') {
          for (const [pid, pts] of Object.entries(b.awards)) {
            if (!ev.players.some((p) => p.id === pid)) continue;
            if (pts === '' || pts === null) delete g.awards[pid];
            else g.awards[pid] = num(pts);
          }
        }
        await this.changed();
        return json({});
      }
    }

    if ((m = sub.match(/^\/players\/(\w+)$/)) && req.method === 'DELETE') {
      if (m[1] === ev.hostId) return json({ error: "Can't remove the host." }, 400);
      ev.players = ev.players.filter((p) => p.id !== m[1]);
      for (const g of ev.games) {
        delete g.awards[m[1]];
        if (g.bracket && g.bracket.rounds.some((r) => r.some((x) => x.a === m[1] || x.b === m[1]))) delete g.bracket; // a bracket can't lose a player midway
      }
      await this.changed();
      return json({});
    }

    return json({ error: 'Not found.' }, 404);
  }
}

// ---- single-elimination brackets
// rounds[0] pairs everyone (random order; the odd ones out get a bye), later rounds fill in from winners.
// A match is { a, b, w }: two player ids and the winner. a/b are null until decided; only round 0 has byes.
function makeBracket(ids) {
  const order = [...ids];
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  let size = 2;
  while (size < order.length) size *= 2;
  const first = [];
  for (let i = 0; i < size / 2; i++) first.push({ a: order[i], b: order[size - 1 - i] || null, w: null });
  const rounds = [first];
  for (let n = size / 4; n >= 1; n /= 2) rounds.push(Array.from({ length: n }, () => ({ a: null, b: null, w: null })));
  const bracket = { rounds };
  advance(bracket);
  return bracket;
}
// Recompute who plays whom from the winners so far. Undoing a result clears everything that depended on it.
function advance(bracket) {
  const { rounds } = bracket;
  rounds[0].forEach((m) => { if (m.b === null) m.w = m.a; });
  for (let r = 1; r < rounds.length; r++) {
    rounds[r].forEach((m, i) => {
      m.a = rounds[r - 1][2 * i].w;
      m.b = rounds[r - 1][2 * i + 1].w;
      if (m.w !== m.a && m.w !== m.b) m.w = null;
    });
  }
}
