// End-to-end API + lifecycle test: node test.js
process.env.DATA_FILE = require('os').tmpdir() + '/lb-test-' + process.pid + '.json';
process.env.IDLE_HOURS = '0.0004';    // 1.44s idle timeout
process.env.RETAIN_DAYS = '0.00004';  // 3.4s retention
process.env.SWEEP_MS = '200';
const assert = require('assert');
const server = require('./server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
server.listen(0, async () => {
  const base = 'http://localhost:' + server.address().port;
  const call = async (m, u, b, t) => {
    const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-Token': t || '' }, body: b ? JSON.stringify(b) : undefined });
    return { s: r.status, j: await r.json() };
  };
  try {
    const { code } = (await call('POST', '/api/events')).j;
    const E = '/api/e/' + code;
    const a = (await call('POST', E + '/join', { name: 'Alice' })).j;
    const b = (await call('POST', E + '/join', { name: 'Bob' })).j;
    assert(a.host && !b.host, 'first joiner is host');
    assert.equal((await call('POST', E + '/join', { name: 'alice' })).s, 409);
    assert.equal((await call('POST', E + '/games', { name: 'Trivia' }, b.token)).s, 403);
    assert.equal((await call('POST', E + '/players', { name: 'Zed' }, b.token)).s, 403);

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
    const claim = (await call('POST', E + '/join', { name: 'Cara' })).j;
    assert.equal(claim.id, cara.id, 'claiming a host-added name keeps its points');
    assert.equal((await call('POST', E + '/join', { name: 'Cara' })).s, 409, 'cannot claim twice');
    await call('DELETE', E + '/games/' + g2.id, null, a.token);
    assert.equal((await call('GET', E + '/state')).j.players.find((p) => p.name === 'Alice').score, 5);
    assert((await call('GET', E + '/info')).j.joinUrl.endsWith('/e/' + code + '/join'));

    // events are independent
    const other = (await call('POST', '/api/events')).j.code;
    assert.equal((await call('GET', '/api/e/' + other + '/state')).j.players.length, 0);

    // host ends event -> read-only
    assert.equal((await call('POST', E + '/end', null, b.token)).s, 403);
    assert.equal((await call('POST', E + '/end', null, a.token)).s, 200);
    s = (await call('GET', E + '/state')).j;
    assert(s.ended && s.expiresAt > s.endedAt);
    assert.equal((await call('POST', E + '/join', { name: 'Late' })).s, 409);
    assert.equal((await call('POST', E + '/games', { name: 'X' }, a.token)).s, 409);
    assert.equal((await call('GET', E + '/state')).s, 200, 'ended events stay viewable');

    // idle event auto-ends, then is deleted after retention
    assert(!(await call('GET', '/api/e/' + other + '/state')).j.ended);
    await sleep(1800);
    assert((await call('GET', '/api/e/' + other + '/state')).j.ended, 'idle event ended');
    await sleep(4000);
    assert.equal((await call('GET', '/api/e/' + other + '/state')).s, 404, 'expired event deleted');
    assert.equal((await call('GET', E + '/state')).s, 404);
    console.log('all tests passed');
  } catch (e) { console.error(e); process.exitCode = 1; }
  server.close(); process.exit();
});
