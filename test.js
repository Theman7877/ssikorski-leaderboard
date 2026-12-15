// End-to-end API test: node test.js
process.env.DATA_FILE = require('os').tmpdir() + '/lb-test-' + process.pid + '.json';
const assert = require('assert');
const server = require('./server');
server.listen(0, async () => {
  const base = 'http://localhost:' + server.address().port;
  const call = async (m, u, b, t) => {
    const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-Token': t || '' }, body: b ? JSON.stringify(b) : undefined });
    return { s: r.status, j: await r.json() };
  };
  try {
    const a = (await call('POST', '/api/join', { name: 'Alice' })).j;
    const b = (await call('POST', '/api/join', { name: 'Bob' })).j;
    assert(a.host && !b.host, 'first joiner is host');
    assert.equal((await call('POST', '/api/join', { name: 'alice' })).s, 409);
    assert.equal((await call('POST', '/api/games', { name: 'Trivia' }, b.token)).s, 403);
    const g = (await call('POST', '/api/games', { name: 'Trivia' }, a.token)).j;
    await call('PUT', '/api/games/' + g.id, { awards: { [a.id]: '5', [b.id]: 10 } }, a.token);
    const g2 = (await call('POST', '/api/games', { name: 'Darts' }, a.token)).j;
    await call('PUT', '/api/games/' + g2.id, { awards: { [a.id]: 7 } }, a.token);
    let s = (await call('GET', '/api/state')).j;
    assert.equal(s.players.find((p) => p.name === 'Alice').score, 12);
    assert.equal(s.players.find((p) => p.name === 'Bob').score, 10);
    assert(!JSON.stringify(s).includes(a.token), 'no token leak');
    await call('DELETE', '/api/games/' + g2.id, null, a.token);
    s = (await call('GET', '/api/state')).j;
    assert.equal(s.players.find((p) => p.name === 'Alice').score, 5);
    assert.equal((await call('GET', '/api/info')).j.joinUrl.endsWith('/join.html'), true);
    console.log('all tests passed');
  } catch (e) { console.error(e); process.exitCode = 1; }
  server.close(); process.exit();
});
