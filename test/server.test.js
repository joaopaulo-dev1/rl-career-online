'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createServer, simulate } = require('../server/server.js');
const WebSocket = require(path.join(__dirname, '../server/node_modules/ws'));

// Players as a career save has them.
const roster = [
  { id: 1, name: 'Ace', rating: 90, nation: 'BR' }, { id: 2, name: 'Bolt', rating: 80, nation: 'BR' },
  { id: 3, name: 'Cruz', rating: 75, nation: 'AR' }, { id: 4, name: 'Dex', rating: 70, nation: 'US' },
  { id: 5, name: 'Eon', rating: 65, nation: 'FR' }, { id: 6, name: 'Fox', rating: 60, nation: 'DE' },
  { id: 7, name: 'Gus', rating: 92, nation: 'SA' }, { id: 8, name: 'Hex', rating: 91, nation: 'MA' },
];

let srv;
let base;
test.before(async () => {
  srv = createServer().server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
test.after(() => new Promise((r) => { for (const c of clients) c.terminate(); srv.close(r); }));

const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();

const clients = [];
function client(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws', { headers: { Authorization: `Bearer ${token}` } });
    clients.push(ws);
    const pushes = [];
    const waiters = [];
    let seq = 0;
    const pending = new Map();
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.re !== undefined) { pending.get(m.re)?.(m); pending.delete(m.re); return; }
      pushes.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
      if (m.push === 'hello') resolve(api);
    });
    ws.on('error', reject);
    const api = {
      ws, pushes,
      call: (t, args) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, t, args })); }),
      ok: async (t, args) => { const m = await api.call(t, args); assert.equal(m.ok, true, `${t}: ${m.msg}`); return m.data; },
      waitPush: (pred) => {
        const hit = pushes.find(pred);
        if (hit) { pushes.splice(pushes.indexOf(hit), 1); return Promise.resolve(hit); }
        return new Promise((res) => waiters.push({ pred, res }));
      },
    };
  });
}

const club = (ids, me = ids[0]) => {
  const ps = ids.map((i) => roster.find((p) => p.id === i)).map(({ name, rating, nation }) => ({ name, rating, nation }));
  return { name: 'Time Teste', abbrev: 'tt', colors: ['#112233', '#ffffff'], players: ps, lineup: ps.slice(0, 3).map((p) => p.name), me: roster.find((p) => p.id === me)?.name || 'Ninguem' };
};

const LOGO = 'data:image/png;base64,iVBORw0KGgo=';
let A; let B; let C; let ua; let ub; let uc; let tokA; let tokB; let tokC;

test('register gives unique nick#tag, login checks password', async () => {
  const r1 = await post('/api/register', { nick: 'Breezi', password: 'segredo1' });
  const r2 = await post('/api/register', { nick: 'breezi', password: 'segredo2' });
  assert.ok(r1.ok && r2.ok);
  assert.match(r1.data.user.tag, /^\d{4}$/);
  assert.notEqual(r1.data.user.tag, r2.data.user.tag, 'same nick must get different tags');
  assert.equal((await post('/api/register', { nick: 'a b', password: 'segredo1' })).error, 'bad_nick');
  assert.equal((await post('/api/register', { nick: 'Okay', password: '123' })).error, 'bad_password');
  const h = `${r1.data.user.nick}#${r1.data.user.tag}`;
  assert.equal((await post('/api/login', { handle: h, password: 'errada' })).error, 'bad_login');
  const ok = await post('/api/login', { handle: h.toLowerCase(), password: 'segredo1' });
  assert.equal(ok.data.user.id, r1.data.user.id);
  ua = r1.data.user; tokA = ok.data.token;
  const rb = await post('/api/register', { nick: 'Zen', password: 'segredo3' });
  const rc = await post('/api/register', { nick: 'Intruso', password: 'segredo4' });
  ub = rb.data.user; tokB = rb.data.token; uc = rc.data.user; tokC = rc.data.token;
});

test('ws rejects bad token', async () => {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws', { headers: { Authorization: 'Bearer nope-nope-nope-nope-nope' } });
  const code = await new Promise((r) => ws.on('unexpected-response', (_q, res) => r(res.statusCode)));
  assert.equal(code, 401);
});

test('friend request, accept, presence', async () => {
  A = await client(tokA); B = await client(tokB); C = await client(tokC);
  assert.equal((await A.call('friends.request', { handle: `${ua.nick}#${ua.tag}` })).error, 'self');
  assert.equal((await A.call('friends.request', { handle: 'Ninguem#0000' })).error, 'not_found');
  const out = await A.ok('friends.request', { handle: `${ub.nick}#${ub.tag}` });
  assert.equal(out[0].status, 'outgoing');
  const p = await B.waitPush((m) => m.push === 'friends' && m.data.some((f) => f.status === 'incoming'));
  assert.equal(p.data[0].userId, ua.id);
  assert.equal((await A.call('friends.respond', { userId: ub.id, accept: true })).error, 'not_found', 'requester cannot accept own request');
  const list = await B.ok('friends.respond', { userId: ua.id, accept: true });
  assert.deepEqual(list.map((f) => [f.status, f.online]), [['friend', true]]);
});

test('club validation: roster size, ratings, lineup, me', async () => {
  assert.equal((await A.call('club.save', { club: club([1, 2]) })).error, 'bad_club', 'at least 3 players');
  assert.equal((await A.call('club.save', { club: club([1, 2, 3, 4, 5, 6]) })).error, 'bad_club', 'at most 5 players');
  const bad = club([1, 2, 3]); bad.players[0].rating = 140;
  assert.equal((await A.call('club.save', { club: bad })).error, 'bad_club', 'rating 1-99');
  const dup = club([1, 2, 3]); dup.players[1].name = 'ace';
  assert.equal((await A.call('club.save', { club: dup })).error, 'bad_club', 'duplicate name');
  assert.equal((await A.call('club.save', { club: { ...club([1, 2, 3]), lineup: ['Ace', 'Bolt'] } })).error, 'bad_club');
  assert.equal((await A.call('club.save', { club: club([1, 2, 3], 6) })).error, 'bad_club');
  const saved = await A.ok('club.save', { club: club([1, 4, 5], 4) });
  assert.equal(saved.abbrev, 'TT');
  assert.deepEqual(saved.players.map((p) => p.id), [1, 2, 3]);
  assert.deepEqual([saved.lineup, saved.me], [[1, 2, 3], 2]);
  assert.equal((await A.call('club.save', { club: { ...club([1, 2, 3]), logo: 'data:image/jpeg;base64,AAAA' } })).error, 'bad_club', 'logo must be a png');
  assert.equal((await A.call('club.save', { club: { ...club([1, 2, 3]), logo: 'data:image/png;base64,' + 'A'.repeat(100 * 1024) } })).error, 'bad_club', 'logo too big');
  const withLogo = await B.ok('club.save', { club: { ...club([2, 3, 6]), logo: LOGO } });
  assert.equal(withLogo.logo, undefined, 'the logo is not echoed back');
  assert.equal(withLogo.hasLogo, true);
  assert.equal((await C.call('club.of', { userId: ua.id })).error, 'forbidden');
  assert.equal((await B.ok('club.of', { userId: ua.id })).name, 'Time Teste');
  assert.equal(await A.ok('club.logo', { userId: ub.id }), LOGO);
  assert.equal((await C.call('club.logo', { userId: ub.id })).error, 'forbidden');
});

test('simulated scrim: invite, accept, same result to both', async () => {
  assert.equal((await C.call('scrim.invite', { userId: ua.id, mode: 'sim', format: 3 })).error, 'forbidden');
  const inv = await A.ok('scrim.invite', { userId: ub.id, mode: 'sim', format: 3 });
  assert.equal(inv.status, 'invited');
  assert.equal((await A.call('scrim.invite', { userId: ub.id, mode: 'sim', format: 3 })).error, 'busy');
  await B.waitPush((m) => m.push === 'scrim' && m.data.id === inv.id && m.data.status === 'invited');
  const done = await B.ok('scrim.respond', { scrimId: inv.id, accept: true });
  assert.equal(done.status, 'done');
  const pa = await A.waitPush((m) => m.push === 'scrim' && m.data.id === inv.id && m.data.status === 'done');
  assert.deepEqual(pa.data.result, done.result);
  assert.notEqual(done.result.hostGoals, done.result.guestGoals);
  assert.equal(done.result.hostLineup[0], 'Dex', 'own player plays first');
});

test('simulation is deterministic and favours the stronger side', () => {
  const strong = { players: roster.slice(0, 3), lineup: [1, 2, 3], me: 1 };
  const weak = { players: roster.slice(3, 6), lineup: [4, 5, 6], me: 4 };
  assert.deepEqual(simulate(strong, weak, 3, 42), simulate(strong, weak, 3, 42));
  let wins = 0;
  for (let s = 1; s <= 400; s++) { const r = simulate(strong, weak, 3, s); if (r.hostGoals > r.guestGoals) wins++; }
  assert.ok(wins > 260, `strong side won ${wins}/400`);
});

test('live scrim: relay pipes binary both ways, only to participants, reports settle it', async () => {
  assert.equal((await A.call('scrim.invite', { userId: ub.id, mode: 'live', format: 1 })).error, 'bad_format', 'only 3v3 for now');
  assert.equal((await A.call('scrim.invite', { userId: ub.id, mode: 'live', format: 3, bestOf: 4 })).error, 'bad_series');
  const inv = await A.ok('scrim.invite', { userId: ub.id, mode: 'live', format: 3, bestOf: 1 });
  assert.equal(inv.link.bestOf, 1);
  // Each live invite gets its own random port and password; both players see the same ones.
  assert.ok(inv.link.port >= 20000 && inv.link.port < 40000);
  assert.match(inv.link.password, /^[A-Za-z0-9_-]{12}$/);
  const seen = await B.waitPush((m) => m.push === 'scrim' && m.data.id === inv.id && m.data.status === 'invited');
  assert.deepEqual(seen.data.link, inv.link);
  assert.equal(seen.data.hostClub.logo, undefined, 'logos stay out of scrim lists');
  const relayUrl = `${base.replace('http', 'ws')}/relay?scrim=${inv.id}&key=${inv.link.password}`;
  const open = (tok, url = relayUrl) => new WebSocket(url, { headers: { Authorization: `Bearer ${tok}` } });
  const early = open(tokA);
  assert.equal(await new Promise((r) => early.on('unexpected-response', (_q, res) => r(res.statusCode))), 403, 'no relay before accept');
  const live = await B.ok('scrim.respond', { scrimId: inv.id, accept: true });
  assert.equal(live.status, 'live');
  assert.equal(live.guestClub.hasLogo, true);
  assert.deepEqual(await A.ok('scrim.logos', { scrimId: inv.id }), { host: null, guest: LOGO });
  assert.equal((await C.call('scrim.logos', { scrimId: inv.id })).error, 'not_found');
  const wrongKey = open(tokB, relayUrl.replace(/key=.*/, 'key=errada'));
  assert.equal(await new Promise((r) => wrongKey.on('unexpected-response', (_q, res) => r(res.statusCode))), 403, 'relay needs the password');

  // Each Hub reports where it is in opening the game; both sides see both stages.
  assert.equal((await A.call('scrim.stage', { scrimId: inv.id, stage: 'dancing' })).error, 'bad_stage');
  assert.equal((await C.call('scrim.stage', { scrimId: inv.id, stage: 'ready' })).error, 'not_found');
  await A.ok('scrim.stage', { scrimId: inv.id, stage: 'hosting', msg: 'Partida aberta' });
  const st = await B.waitPush((m) => m.push === 'scrimStage' && m.data.scrimId === inv.id);
  assert.equal(st.data.stages.host.stage, 'hosting');
  await B.ok('scrim.stage', { scrimId: inv.id, stage: 'joining' });
  assert.deepEqual(Object.keys((await A.ok('scrim.list')).find((x) => x.id === inv.id).stages).sort(), ['guest', 'host']);

  const intruder = open(tokC);
  assert.equal(await new Promise((r) => intruder.on('unexpected-response', (_q, res) => r(res.statusCode))), 403);

  const host = open(tokA); const guest = open(tokB);
  clients.push(host, guest);
  const nextBinary = (ws) => new Promise((r) => ws.on('message', function f(d, bin) { if (bin) { ws.off('message', f); r(Buffer.from(d)); } }));
  const peerUp = (ws) => new Promise((r) => ws.on('message', function f(d, bin) { if (!bin && JSON.parse(String(d)).peer) { ws.off('message', f); r(); } }));
  await Promise.all([peerUp(host), peerUp(guest)]);
  const g1 = nextBinary(guest);
  host.send(Buffer.from([1, 2, 3]));
  assert.deepEqual([...(await g1)], [1, 2, 3]);
  const h1 = nextBinary(host);
  guest.send(Buffer.from([9, 8]));
  assert.deepEqual([...(await h1)], [9, 8]);

  assert.equal((await A.call('scrim.report', { scrimId: inv.id, hostGoals: 2, guestGoals: 2 })).error, 'bad_score');
  await A.ok('scrim.report', { scrimId: inv.id, hostGoals: 3, guestGoals: 1 });
  const disputed = await B.ok('scrim.report', { scrimId: inv.id, hostGoals: 1, guestGoals: 3 });
  assert.equal(disputed.status, 'disputed');
  const closed = new Promise((r) => host.on('close', r));
  const done = await B.ok('scrim.report', { scrimId: inv.id, hostGoals: 3, guestGoals: 1 });
  assert.equal(done.status, 'done');
  assert.deepEqual(done.result, { live: true, bestOf: 1, hostWins: 1, guestWins: 0, hostGoals: 3, guestGoals: 1, games: [{ hostGoals: 3, guestGoals: 1 }] });
  await closed; // relay torn down when the scrim ends
  assert.equal(done.stages, null, 'stages cleared when the scrim ends');
  assert.equal((await A.call('scrim.stage', { scrimId: inv.id, stage: 'ready' })).error, 'bad_state');
  const hist = await A.ok('scrim.list');
  assert.equal(hist.filter((s) => s.status === 'done').length, 2);
});

test('live series: MD3 by default, signals pass between the two Hubs, the series settles it', async () => {
  const inv = await A.ok('scrim.invite', { userId: ub.id, mode: 'live', format: 3 });
  assert.equal(inv.link.bestOf, 3, 'MD3 when the inviter does not choose');
  await B.ok('scrim.respond', { scrimId: inv.id, accept: true });

  // What one Hub tells the other reaches only the other one, and is kept for a reconnect.
  assert.equal((await B.call('scrim.signal', { scrimId: inv.id, kind: 'shell', data: 1 })).error, 'bad_signal');
  assert.equal((await B.call('scrim.signal', { scrimId: inv.id, kind: 'bots', data: 'x'.repeat(20000) })).error, 'bad_signal');
  assert.equal((await C.call('scrim.signal', { scrimId: inv.id, kind: 'tactic', data: {} })).error, 'not_found');
  const bots = { game: 1, list: [{ player: { name: 'b1', rating: 80 } }] };
  await B.ok('scrim.signal', { scrimId: inv.id, kind: 'bots', data: bots });
  const sig = await A.waitPush((m) => m.push === 'scrimSignal' && m.data.scrimId === inv.id);
  assert.deepEqual(sig.data, { scrimId: inv.id, from: 'guest', kind: 'bots', data: bots });
  assert.deepEqual((await A.ok('scrim.list')).find((x) => x.id === inv.id).signals, { bots });
  assert.equal((await B.ok('scrim.list')).find((x) => x.id === inv.id).signals, null, 'a Hub does not get its own signals back');
  const addr = { game: 1, addrs: ['26.1.2.3'] };
  await B.ok('scrim.signal', { scrimId: inv.id, kind: 'addr', data: addr });
  await A.waitPush((m) => m.push === 'scrimSignal' && m.data.kind === 'addr');
  assert.deepEqual((await A.ok('scrim.list')).find((x) => x.id === inv.id).signals, { bots, addr }, 'the host addresses reach the guest for a direct join');
  await new Promise((r) => setTimeout(r, 1000)); // stay under the per-connection message limit
  await A.ok('scrim.stage', { scrimId: inv.id, stage: 'hosting', game: 2 });
  assert.equal((await B.ok('scrim.list')).find((x) => x.id === inv.id).stages.host.game, 2);

  await new Promise((r) => setTimeout(r, 1100)); // each socket gets 30 commands a second
  const call = (who, args) => who.call('scrim.report', { scrimId: inv.id, ...args });
  assert.equal((await call(A, { games: [{ hostGoals: 2, guestGoals: 1 }] })).error, 'bad_score', 'series not over');
  assert.equal((await call(A, { games: [{ hostGoals: 2, guestGoals: 1 }, { hostGoals: 3, guestGoals: 0 }, { hostGoals: 0, guestGoals: 1 }] })).error, 'bad_score', 'game after the end');
  assert.equal((await call(A, { hostGoals: 2, guestGoals: 1 })).error, 'bad_score', 'a single score is not a series');
  assert.equal((await call(A, { hostWins: 3, guestWins: 1 })).error, 'bad_score');
  const games = [{ hostGoals: 2, guestGoals: 1 }, { hostGoals: 0, guestGoals: 4 }, { hostGoals: 5, guestGoals: 2 }];
  assert.equal((await A.ok('scrim.report', { scrimId: inv.id, games })).status, 'live');
  const done = await B.ok('scrim.report', { scrimId: inv.id, hostWins: 2, guestWins: 1 }); // typed in by hand
  assert.equal(done.status, 'done');
  assert.deepEqual(done.result, { live: true, bestOf: 3, hostWins: 2, guestWins: 1, hostGoals: 2, guestGoals: 1, games });
  assert.equal(done.signals, null, 'signals cleared when the scrim ends');
});

test('friends in the roster: invite, accept, starter, scrim with a mate, leave', async () => {
  const pause = () => new Promise((r) => setTimeout(r, 1100)); // each socket gets 30 commands a second
  const rd = await post('/api/register', { nick: 'Parceiro', password: 'segredo5' });
  const ud = rd.data.user;
  const D = await client(rd.data.token);
  const dh = `${ud.nick}#${ud.tag}`;
  await D.ok('friends.request', { handle: `${ua.nick}#${ua.tag}` });
  await A.ok('friends.respond', { userId: ud.id, accept: true });
  // His own club: the player he plays there (and its career title) is who joins A's.
  const own = club([7, 8, 6], 7);
  own.players[0].title = { id: 'RLCS_2026_Contender', text: 'RLCS 2027 Contender', display: 'RLCS 2027 Contender' };
  await D.ok('club.save', { club: own });
  assert.equal((await D.call('club.save', { club: { ...own, players: [{ ...own.players[0], title: { id: 'x y', display: 'a' } }, ...own.players.slice(1)] } })).error, 'bad_club', 'title id');

  assert.equal((await A.call('club.invite', { userId: uc.id })).error, 'forbidden', 'only friends');
  assert.equal((await A.call('club.save', { club: { ...club([1, 4, 5], 4), lineup: ['Dex', 'Ace', dh] } })).error, 'bad_club', 'not in the roster yet');
  const sent = await A.ok('club.invite', { userId: ud.id });
  assert.deepEqual(sent.crew.sent.map((x) => x.userId), [ud.id]);
  assert.equal((await A.call('club.invite', { userId: ud.id })).error, 'already');
  const inv = await D.waitPush((m) => m.push === 'crew' && m.data.crew.invites.length);
  assert.equal(inv.data.crew.invites[0].userId, ua.id);
  assert.equal(inv.data.crew.invites[0].club, 'Time Teste');
  assert.equal((await A.call('club.respond', { ownerId: ud.id, accept: true })).error, 'not_found', 'only the invited friend answers');
  await D.ok('club.respond', { ownerId: ua.id, accept: true });
  const joined = await A.waitPush((m) => m.push === 'crew' && m.data.crew.mates.length);
  const mate = joined.data.club.players.find((p) => p.human);
  assert.deepEqual(mate, { id: 1000 + ud.id, name: 'Gus', rating: 92, nation: 'SA', title: own.players[0].title, human: { userId: ud.id, handle: dh } });
  assert.ok(!joined.data.club.lineup.includes(mate.id), 'he joins on the bench');
  assert.equal((await D.ok('me')).crew.memberOf.userId, ua.id);

  // A makes him a starter by his nick#tag; a bot goes to the bench.
  await pause();
  const saved = await A.ok('club.save', { club: { ...club([1, 4, 5], 4), lineup: ['Dex', 'Ace', dh] } });
  assert.deepEqual(saved.lineup, [2, 1, 1000 + ud.id]);
  assert.equal((await B.ok('club.of', { userId: ua.id })).players.length, 4, 'friends see him in the club');

  // A live scrim: he plays it on A's side (he sees it, joins, does not decide it).
  const s = await A.ok('scrim.invite', { userId: ub.id, mode: 'live', format: 3, bestOf: 1 });
  assert.deepEqual(s.mates, [{ userId: ud.id, handle: dh, side: 'host' }]);
  const ds = await D.waitPush((m) => m.push === 'scrim' && m.data.id === s.id);
  assert.deepEqual([ds.data.role, ds.data.side], ['mate', 'host']);
  await B.ok('scrim.respond', { scrimId: s.id, accept: true });
  await D.waitPush((m) => m.push === 'scrim' && m.data.id === s.id && m.data.status === 'live');
  assert.equal((await D.call('scrim.respond', { scrimId: s.id, accept: false })).error, 'not_found');
  assert.equal((await D.call('scrim.report', { scrimId: s.id, hostGoals: 1, guestGoals: 0 })).error, 'not_found');
  assert.equal((await D.call('scrim.signal', { scrimId: s.id, kind: 'tactic', data: {} })).error, 'not_found');
  assert.equal((await D.call('scrim.cancel', { scrimId: s.id })).error, 'not_found');
  await D.ok('scrim.stage', { scrimId: s.id, stage: 'ready', name: 'Gus RL' });
  const st = await B.waitPush((m) => m.push === 'scrimStage' && m.data.stages[`mate:${ud.id}`]);
  assert.deepEqual(st.data.stages[`mate:${ud.id}`].name, 'Gus RL');
  assert.equal(st.data.stages[`mate:${ud.id}`].side, 'host');
  await pause();
  await A.ok('scrim.signal', { scrimId: s.id, kind: 'addr', data: { game: 1, addrs: ['26.9.9.9'] } });
  const addr = await D.waitPush((m) => m.push === 'scrimSignal' && m.data.kind === 'addr');
  assert.deepEqual(addr.data.data.addrs, ['26.9.9.9'], 'the mate gets where to join');
  assert.ok((await D.ok('scrim.list')).some((x) => x.id === s.id));
  await A.ok('scrim.cancel', { scrimId: s.id });

  // The guest cannot be in the host's starting three.
  await pause();
  await A.ok('club.invite', { userId: ub.id });
  await B.ok('club.respond', { ownerId: ua.id, accept: true }); // two friends at most: D and B
  await A.ok('club.remove', { userId: ud.id });
  const left = await D.waitPush((m) => m.push === 'crew' && !m.data.crew.memberOf);
  assert.equal(left.data.crew.memberOf, null);
  assert.deepEqual((await A.ok('me')).club.lineup, [2, 1, 3], 'his place goes back to the club');
  await pause();
  await A.ok('club.save', { club: { ...club([1, 4, 5], 4), lineup: ['Dex', 'Ace', `${ub.nick}#${ub.tag}`] } });
  assert.equal((await A.call('scrim.invite', { userId: ub.id, mode: 'sim', format: 3 })).error, 'busy');
  await B.ok('club.leave', { ownerId: ua.id });

  // No longer friends: no longer in the roster.
  await A.ok('club.invite', { userId: ud.id });
  await D.ok('club.respond', { ownerId: ua.id, accept: true });
  await A.ok('friends.remove', { userId: ud.id });
  assert.equal((await A.ok('me')).club.players.some((p) => p.human), false);
  assert.equal((await D.ok('me')).crew.memberOf, null);
});

test('against bots: the host and his friends against a team of career bots', async () => {
  const pause = () => new Promise((r) => setTimeout(r, 1100));
  // C hosts; A (who also has his own club) plays in C's starting three.
  const [E, F, ue, uf] = [C, A, uc, ua];
  await E.ok('friends.request', { handle: `${uf.nick}#${uf.tag}` });
  await F.ok('friends.respond', { userId: ue.id, accept: true });
  const team = { ...club([1, 2, 3]), name: 'Karmine Corp', abbrev: 'KC' };
  assert.equal((await E.call('scrim.bots', { team, bestOf: 3 })).error, 'no_club');
  await E.ok('club.save', { club: club([1, 4, 5], 4) });
  await E.ok('club.invite', { userId: uf.id });
  await F.ok('club.respond', { ownerId: ue.id, accept: true });
  await pause();
  await E.ok('club.save', { club: { ...club([1, 4, 5], 4), lineup: ['Dex', 'Ace', `${uf.nick}#${uf.tag}`] } });

  assert.equal((await E.call('scrim.bots', { team: { ...team, players: team.players.slice(0, 2) }, bestOf: 3 })).error, 'bad_club');
  assert.equal((await E.call('scrim.bots', { team, bestOf: 4 })).error, 'bad_series');
  // The host sets each bot's overall for this match: kept within 1–99.
  const withRating = (r) => ({ ...team, players: team.players.map((p, i) => (i ? p : { ...p, rating: r })) });
  for (const r of [0, 100, 70.5, 'x']) assert.equal((await E.call('scrim.bots', { team: withRating(r), bestOf: 3 })).error, 'bad_club', `overall ${r}`);
  team.players = withRating(42).players;
  const s = await E.ok('scrim.bots', { team, bestOf: 3 });
  assert.equal(s.guestClub.players[0].rating, 42);
  assert.equal(s.vsBots, true);
  assert.equal(s.status, 'live');
  assert.equal(s.role, 'host');
  assert.equal(s.guestClub.name, 'Karmine Corp');
  assert.equal(s.guestClub.bots, true);
  assert.deepEqual(s.mates.map((m) => [m.userId, m.side]), [[uf.id, 'host']]);
  assert.equal((await E.call('scrim.bots', { team, bestOf: 3 })).error, 'busy', 'one at a time');
  const fs_ = await F.waitPush((m) => m.push === 'scrim' && m.data.id === s.id);
  assert.deepEqual([fs_.data.role, fs_.data.side, fs_.data.vsBots], ['mate', 'host', true]);
  assert.equal(fs_.data.guestClub.players[0].rating, 42, 'the friend sees the overall the host set');
  await E.ok('scrim.signal', { scrimId: s.id, kind: 'addr', data: { game: 1, addrs: ['26.1.1.1'] } });
  await F.waitPush((m) => m.push === 'scrimSignal' && m.data.kind === 'addr');
  assert.equal((await F.call('scrim.report', { scrimId: s.id, games: [{ hostGoals: 1, guestGoals: 0 }] })).error, 'not_found', 'the mate does not report');
  await pause();
  const done = await E.ok('scrim.report', { scrimId: s.id, games: [{ hostGoals: 2, guestGoals: 1 }, { hostGoals: 0, guestGoals: 3 }, { hostGoals: 4, guestGoals: 2 }] });
  assert.equal(done.status, 'done', 'the host alone closes it');
  assert.equal(done.result.vsBots, true);
  assert.equal(done.result.games.length, 3);
});
