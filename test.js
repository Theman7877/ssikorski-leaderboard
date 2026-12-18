// End-to-end API + lifecycle test against a local Worker (workerd): npm test
// Starts `wrangler dev` with tiny timeouts so the idle-end and expiry can be observed in seconds.
const { spawn } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 8799;
const base = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-test-'));
const dev = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--persist-to', persist,
  '--var', 'IDLE_HOURS:0.0006', '--var', 'RETAIN_DAYS:0.00006', '--var', 'EMPTY_MINUTES:0.04'], { stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
dev.stdout.on('data', (d) => (log += d));
dev.stderr.on('data', (d) => (log += d));
const stop = () => { dev.kill('SIGTERM'); fs.rmSync(persist, { recursive: true, force: true }); };

const call = async (m, u, b, t) => {
  const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-Token': t || '' }, body: b ? JSON.stringify(b) : undefined });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};

(async () => {
  try {
    for (let i = 0; i < 120; i++) { try { if ((await fetch(base + '/')).ok) break; } catch {} await sleep(500); }

    // pages are served
    assert.equal((await fetch(base + '/')).status, 200, 'home page');
    const { code } = (await call('POST', '/api/events')).j;
    assert(/^[a-z2-9]{6}$/.test(code), 'event code');
    assert((await (await fetch(base + '/' + code + '/tv')).text()).includes('Final results'), 'TV board at /<code>/tv');
    assert((await (await fetch(base + '/' + code)).text()).includes('Just watch'), 'join page');

    const E = '/api/e/' + code;
    const a = (await call('POST', E + '/join', { name: 'Alice' })).j;
    const b = (await call('POST', E + '/join', { name: 'Bob' })).j;
    assert(a.host && !b.host, 'first joiner is host');
    assert.equal((await call('POST', E + '/join', { name: 'alice' })).s, 409);
    assert.equal((await call('POST', E + '/games', { name: 'Trivia' }, b.token)).s, 403);
    assert.equal((await call('POST', E + '/players', { name: 'Zed' }, b.token)).s, 403);

    // live updates over WebSocket
    const ws = new WebSocket(`ws://localhost:${PORT}${E}/ws`);
    const msgs = [];
    ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
    await sleep(500);
    assert.equal(msgs.length, 1, 'initial state pushed');

    // host adds a player without a scan; that person can later claim it
    assert.equal((await call('POST', E + '/players', { name: 'Cara' }, a.token)).s, 200);
    assert.equal((await call('POST', E + '/players', { name: 'cara' }, a.token)).s, 409);
    let s = (await call('GET', E + '/state')).j;
    const cara = s.players.find((p) => p.name === 'Cara');
    assert(cara);

    const g = (await call('POST', E + '/games', { name: 'Trivia' }, a.token)).j;
    await call('PUT', E + '/games/' + g.id, { awards: { [a.id]: '5', [b.id]: 10, [cara.id]: 3 } }, a.token);
    const g2 = (await call('POST', E + '/games', { name: 'Darts' }, a.token)).j;
    await call('PUT', E + '/games/' + g2.id, { awards: { [a.id]: 7 } }, a.token);
    s = (await call('GET', E + '/state')).j;
    assert.equal(s.players.find((p) => p.name === 'Alice').score, 12);
    assert.equal(s.players.find((p) => p.name === 'Cara').score, 3);
    assert(!JSON.stringify(s).includes(a.token), 'no token leak');
    await sleep(300);
    assert.equal(msgs[msgs.length - 1].players.find((p) => p.name === 'Alice').score, 12, 'websocket got live update');
    const claim = (await call('POST', E + '/join', { name: 'Cara' })).j;
    assert.equal(claim.id, cara.id, 'claiming a host-added name keeps its points');
    assert.equal((await call('POST', E + '/join', { name: 'Cara' })).s, 409, 'cannot claim twice');
    // "Claim my name": pick a host-added person from the list
    await call('POST', E + '/players', { name: 'Dan' }, a.token);
    const dan = (await call('GET', E + '/state')).j.players.find((p) => p.name === 'Dan');
    assert.equal(dan.claimable, true, 'host-added names are listed for claiming');
    assert.equal((await call('GET', E + '/state')).j.players.find((p) => p.name === 'Cara').claimable, false, 'claimed names are no longer listed');
    const dc = await call('POST', E + '/join', { claim: dan.id });
    assert.equal(dc.j.id, dan.id, 'claim by id');
    assert.equal((await call('GET', E + '/me', null, dc.j.token)).j.name, 'Dan');
    assert.equal((await call('POST', E + '/join', { claim: dan.id })).s, 409, 'cannot claim twice');
    assert.equal((await call('POST', E + '/join', { claim: a.id })).s, 409, 'cannot claim a player who joined themselves');
    await call('DELETE', E + '/games/' + g2.id, null, a.token);
    assert.equal((await call('GET', E + '/state')).j.players.find((p) => p.name === 'Alice').score, 5);
    assert((await call('GET', E + '/info')).j.joinUrl.endsWith('/' + code));

    // game start times
    const soon = Date.now() + 90 * 60000;
    const gt = (await call('POST', E + '/games', { name: 'Timed', startsAt: soon }, a.token)).j;
    s = (await call('GET', E + '/state')).j;
    assert.equal(s.games.find((x) => x.id === gt.id).startsAt, soon, 'start time stored');
    assert(Math.abs(s.serverNow - Date.now()) < 5000, 'server time included for clock sync');
    assert.equal(s.games.find((x) => x.name === 'Trivia').startsAt, null, 'time is optional');
    await call('PUT', E + '/games/' + gt.id, { startsAt: null }, a.token);
    assert.equal((await call('GET', E + '/state')).j.games.find((x) => x.id === gt.id).startsAt, null, 'time can be cleared');
    await call('PUT', E + '/games/' + gt.id, { startsAt: soon + 60000 }, b.token); // non-host ignored
    assert.equal((await call('GET', E + '/state')).j.games.find((x) => x.id === gt.id).startsAt, null);
    await call('DELETE', E + '/games/' + gt.id, null, a.token);

    // reordering games (numbers follow the order)
    const ra = (await call('POST', E + '/games', { name: 'A' }, a.token)).j.id;
    const rb = (await call('POST', E + '/games', { name: 'B' }, a.token)).j.id;
    const rc = (await call('POST', E + '/games', { name: 'C' }, a.token)).j.id;
    const names = async () => (await call('GET', E + '/state')).j.games.map((x) => x.name).join('');
    assert((await names()).endsWith('ABC'));
    const ids = async () => (await call('GET', E + '/state')).j.games.map((x) => x.id);
    const rest = (await ids()).filter((i) => ![ra, rb, rc].includes(i));
    assert.equal((await call('POST', E + '/games/order', { order: [...rest, rc, ra, rb] }, b.token)).s, 403, 'only the host can reorder');
    assert.equal((await call('POST', E + '/games/order', { order: [...rest, rc, ra, rb] }, a.token)).s, 200);
    assert((await names()).endsWith('CAB'), 'order saved');
    const before = (await ids()).length;
    await call('POST', E + '/games/order', { order: [rb, 'bogus', rb] }, a.token);
    const after = await ids();
    assert.equal(after[0], rb, 'listed game moved first');
    assert.equal(after.length, before, 'bad and repeated ids ignored; no games dropped or duplicated');

    // approximate duration
    const gdur = (await call('POST', E + '/games', { name: 'Timed2', startsAt: soon, duration: '45' }, a.token)).j.id;
    assert.equal((await call('GET', E + '/state')).j.games.find((x) => x.id === gdur).duration, 45, 'duration stored');
    await call('PUT', E + '/games/' + gdur, { duration: 'abc' }, a.token);
    assert.equal((await call('GET', E + '/state')).j.games.find((x) => x.id === gdur).duration, null, 'bad duration clears it');
    // optional description
    const gd = (await call('POST', E + '/games', { name: 'WithDesc', description: '  Meet by the pool  ' }, a.token)).j.id;
    let dg = (await call('GET', E + '/state')).j.games.find((x) => x.id === gd);
    assert.equal(dg.description, 'Meet by the pool', 'description saved and trimmed');
    assert.equal((await call('GET', E + '/state')).j.games.find((x) => x.id === ra).description, '', 'description is optional');
    await call('PUT', E + '/games/' + gd, { description: 'Bring a pen' }, a.token);
    assert.equal((await call('GET', E + '/state')).j.games.find((x) => x.id === gd).description, 'Bring a pen', 'description editable');
    await call('PUT', E + '/games/' + gd, { description: '' }, a.token);
    assert.equal((await call('GET', E + '/state')).j.games.find((x) => x.id === gd).description, '', 'description clearable');
    await call('DELETE', E + '/games/' + gd, null, a.token);
    for (const id of [ra, rb, rc]) await call('DELETE', E + '/games/' + id, null, a.token);

    // deleting: host or the device that started it; nobody else
    const mk = (await call('POST', '/api/events')).j;
    assert(mk.owner, 'creator gets an owner token');
    const mh = (await call('POST', '/api/e/' + mk.code + '/join', { name: 'H' })).j;
    const mp = (await call('POST', '/api/e/' + mk.code + '/join', { name: 'P' })).j;
    assert.equal((await call('DELETE', '/api/e/' + mk.code, null, mp.token)).s, 403, 'players cannot delete');
    assert.equal((await call('DELETE', '/api/e/' + mk.code)).s, 403, 'anonymous cannot delete');
    assert.equal((await call('DELETE', '/api/e/' + mk.code, null, mh.token)).s, 200, 'host can delete');
    assert.equal((await call('GET', '/api/e/' + mk.code + '/state')).s, 404, 'deleted for good');
    const mk2 = (await call('POST', '/api/events')).j;
    await call('POST', '/api/e/' + mk2.code + '/join', { name: 'Someone' });
    const watcher = new WebSocket(`ws://localhost:${PORT}/api/e/${mk2.code}/ws`);
    const seen = [];
    watcher.onmessage = (e) => seen.push(JSON.parse(e.data));
    await sleep(400);
    assert.equal((await call('DELETE', '/api/e/' + mk2.code, null, mk2.owner)).s, 200, 'starter device can delete');
    assert.equal((await call('GET', '/api/e/' + mk2.code + '/state')).s, 404);
    await sleep(500);
    assert(seen.some((m) => m.gone), 'open screens are told right away that it was deleted');
    assert(!JSON.stringify((await call('GET', E + '/state')).j).includes(mk.owner), 'owner token never exposed');

    // single-elimination bracket
    const bg = (await call('POST', E + '/games', { name: 'Bracket game' }, a.token)).j.id;
    const BR = E + '/games/' + bg + '/bracket';
    assert.equal((await call('POST', BR, null, b.token)).s, 403, 'only the host makes brackets');
    for (const n of ['P3', 'P4', 'P5']) await call('POST', E + '/players', { name: n }, a.token);
    assert.equal((await call('POST', BR, null, a.token)).s, 200);
    let st = (await call('GET', E + '/state')).j;
    const np = st.players.length; // not a power of two: expect byes
    let br = st.games.find((x) => x.id === bg).bracket;
    let size = 2; while (size < np) size *= 2;
    assert.equal(br.rounds.length, Math.log2(size), 'right number of rounds');
    assert.equal(br.rounds[0].length, size / 2);
    const inBr = br.rounds[0].flatMap((m) => [m.a, m.b]).filter(Boolean);
    assert.equal(new Set(inBr).size, np, 'every player is in the bracket exactly once');
    assert(br.rounds[0].filter((m) => !m.b).every((m) => m.w === m.a), 'byes advance automatically');
    // play it out: always the first player wins
    for (let r = 0; r < br.rounds.length; r++) {
      st = (await call('GET', E + '/state')).j; br = st.games.find((x) => x.id === bg).bracket;
      for (let i = 0; i < br.rounds[r].length; i++) {
        const m = br.rounds[r][i];
        if (!m.w) assert.equal((await call('POST', BR + '/winner', { round: r, match: i, winner: m.a }, a.token)).s, 200);
      }
    }
    br = (await call('GET', E + '/state')).j.games.find((x) => x.id === bg).bracket;
    const last = br.rounds[br.rounds.length - 1][0];
    assert(last.w, 'there is a champion');
    // undoing an early result clears what depended on it
    // undo the champion's first real match: every later win of theirs has to disappear
    let ur = -1, um = -1;
    for (let r = 0; r < br.rounds.length && ur < 0; r++) br.rounds[r].forEach((m, i) => { if (ur < 0 && m.a && m.b && m.w === last.w) { ur = r; um = i; } });
    await call('POST', BR + '/winner', { round: ur, match: um, winner: last.w }, a.token); // same winner again = undo
    br = (await call('GET', E + '/state')).j.games.find((x) => x.id === bg).bracket;
    assert.equal(br.rounds[ur][um].w, null, 'result undone');
    assert.equal(br.rounds[br.rounds.length - 1][0].w, null, 'later rounds that depended on it are cleared');
    const m0 = um, mr = ur;
    assert.equal((await call('POST', BR + '/winner', { round: mr, match: m0, winner: 'nobody' }, a.token)).s, 400, 'winner must be in the match');
    // removing a player drops the bracket (it can't lose someone midway)
    const victim = (await call('GET', E + '/state')).j.players.find((p) => p.name === 'P5').id;
    await call('DELETE', E + '/players/' + victim, null, a.token);
    assert.equal((await call('GET', E + '/state')).j.games.find((x) => x.id === bg).bracket, null);
    assert.equal((await call('DELETE', BR, null, a.token)).s, 200);

    // events are independent; bad codes 404
    const other = (await call('POST', '/api/events')).j.code;
    await call('POST', '/api/e/' + other + '/join', { name: 'Solo' });
    const empty = (await call('POST', '/api/events')).j.code; // nobody ever joins this one
    assert.equal((await call('GET', '/api/e/' + other + '/state')).j.players.length, 1);
    assert.equal((await call('GET', '/api/e/nope/state')).s, 404);

    // host ends event -> read-only
    assert.equal((await call('POST', E + '/end', null, b.token)).s, 403);
    assert.equal((await call('POST', E + '/end', null, a.token)).s, 200);
    s = (await call('GET', E + '/state')).j;
    assert(s.ended && s.expiresAt > s.endedAt);
    assert.equal((await call('POST', E + '/join', { name: 'Late' })).s, 409);
    assert.equal((await call('POST', E + '/games', { name: 'X' }, a.token)).s, 409);
    assert.equal((await call('GET', E + '/state')).s, 200, 'ended events stay viewable');

    // idle event auto-ends (alarm), then is deleted after retention and sockets are told
    assert(!(await call('GET', '/api/e/' + other + '/state')).j.ended);
    await sleep(3500);
    assert((await call('GET', '/api/e/' + other + '/state')).j.ended, 'idle event ended');
    assert.equal((await call('GET', '/api/e/' + empty + '/state')).s, 404, 'event nobody joined is dropped early');
    await sleep(6000);
    assert.equal((await call('GET', '/api/e/' + other + '/state')).s, 404, 'expired event deleted');
    assert.equal((await call('GET', E + '/state')).s, 404);
    // (Viewers get close code 4000 on expiry; verified in a real browser, Node's WebSocket client doesn't surface it.)
    console.log('all tests passed');
  } catch (e) { console.error(e); console.error(log.slice(-1500)); process.exitCode = 1; }
  stop();
  process.exit();
})();
