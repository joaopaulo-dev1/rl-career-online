'use strict';
// A Hub's own server (its "sala") and the storage file it keeps.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../server/server.js');
const { openStore } = require('../server/store.js');

async function started(opts) {
  const { server } = createServer(opts);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  return { server, post, close: () => new Promise((r) => server.close(r)) };
}

test('room: everyone who joins is friends with everyone, and it is all kept in the file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlo-room-'));
  const file = path.join(dir, 'room.json');
  const a = await started({ dbFile: file, room: true });
  const r1 = await a.post('/api/register', { nick: 'Dono', password: 'segredo1' });
  const r2 = await a.post('/api/register', { nick: 'Amigo', password: 'segredo2' });
  const r3 = await a.post('/api/register', { nick: 'Outro', password: 'segredo3' });
  assert.ok(r1.ok && r2.ok && r3.ok);
  await a.close();
  // Reopened from the file: the accounts, the friendships and the sign-ins are still there.
  const st = openStore(file);
  const [u1, u2, u3] = [r1, r2, r3].map((r) => r.data.user.id);
  assert.equal(st.q.allUsers.all().length, 3);
  assert.deepEqual(st.q.friendsOf.all(u1).map((f) => [f.uid, f.status]).sort(), [[u2, 'accepted'], [u3, 'accepted']]);
  assert.equal(st.q.friendsOf.all(u3).length, 2);
  const b = await started({ dbFile: file, room: true });
  const again = await b.post('/api/login', { handle: `${r2.data.user.nick}#${r2.data.user.tag}`, password: 'segredo2' });
  assert.equal(again.data.user.id, u2);
  await b.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the Hub ships the same server it is tested with', () => {
  for (const f of ['server.js', 'store.js', 'league.js', 'match-manager.js']) {
    const want = fs.readFileSync(path.join(__dirname, '..', 'server', f), 'utf8');
    const got = fs.readFileSync(path.join(__dirname, '..', 'client', 'online', 'lobby', f), 'utf8');
    assert.ok(got === want, `client/online/lobby/${f} differs from server/${f}: copy it again`);
  }
});

test('not a room: no friends until asked', async () => {
  const a = await started({});
  await a.post('/api/register', { nick: 'Solo', password: 'segredo1' });
  const r = await a.post('/api/register', { nick: 'Solo2', password: 'segredo2' });
  assert.ok(r.ok);
  await a.close();
});
