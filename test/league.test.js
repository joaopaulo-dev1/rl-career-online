'use strict';
// Carreira Online: a season in a room, from sign-up to the champion.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createServer } = require('../server/server.js');
const WebSocket = require(path.join(__dirname, '../server/node_modules/ws'));

let srv;
let base;
const clients = [];
test.before(async () => {
  srv = createServer({ room: true }).server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
test.after(() => new Promise((r) => { for (const c of clients) c.terminate(); srv.close(r); }));

const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();

async function user(nick) {
  const r = await post('/api/register', { nick, password: 'segredo1' });
  assert.ok(r.ok, r.msg);
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws', { headers: { Authorization: `Bearer ${r.data.token}` } });
  clients.push(ws);
  const pushes = [];
  const waiters = [];
  const pending = new Map();
  let seq = 0;
  const api = {
    user: r.data.user, handle: `${r.data.user.nick}#${r.data.user.tag}`, pushes,
    call: (t, args) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, t, args })); }),
    ok: async (t, args) => { const m = await api.call(t, args); assert.equal(m.ok, true, `${nick} ${t}: ${m.msg}`); return m.data; },
    err: async (t, args) => { const m = await api.call(t, args); assert.equal(m.ok, false, `${nick} ${t} should fail`); return m.error; },
    waitPush: (pred) => {
      const hit = pushes.find(pred);
      if (hit) { pushes.splice(pushes.indexOf(hit), 1); return Promise.resolve(hit); }
      return new Promise((res) => waiters.push({ pred, res }));
    },
  };
  await new Promise((resolve, reject) => {
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.re !== undefined) { pending.get(m.re)?.(m); pending.delete(m.re); return; }
      pushes.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
      if (m.push === 'hello') resolve();
    });
    ws.on('error', reject);
  });
  return api;
}

const club = (name, abbrev, players, me = players[0][0]) => ({
  name, abbrev, colors: ['#112233', '#ffffff'],
  players: players.map(([n, rating]) => ({ name: n, rating, nation: 'BR' })),
  lineup: players.slice(0, 3).map(([n]) => n), me,
});
const botTeam = (name, abbrev, players) => ({ ...club(name, abbrev, players), bots: true });
const pause = () => new Promise((r) => setTimeout(r, 1100));
const one = (hostWins) => ({ games: [hostWins ? { hostGoals: 3, guestGoals: 1 } : { hostGoals: 0, guestGoals: 2 }] });
// The losses first: the series ends with the winner's last game.
const series = (hostWins, guestWins) => ({ games: [...Array(guestWins)].map(() => ({ hostGoals: 0, guestGoals: 1 })).concat([...Array(hostWins)].map(() => ({ hostGoals: 2, guestGoals: 0 }))) });

test('Carreira Online: sign-up, season with retries, playoffs and champion', async () => {
  const dono = await user('Dono');
  const amigo = await user('Amigo');
  const rival = await user('Rival');

  // Dono's Online tab club has Amigo as a starter; the league never puts them together.
  await dono.ok('club.save', { club: club('Dono FC', 'DFC', [['Kruvyy', 70], ['dralii', 95], ['Atow.', 93], ['Reserva', 60]]) });
  await dono.ok('club.invite', { userId: amigo.user.id });
  await amigo.ok('club.respond', { ownerId: dono.user.id, accept: true });
  await pause();
  await dono.ok('club.save', { club: { ...club('Dono FC', 'DFC', [['Kruvyy', 70], ['dralii', 95], ['Atow.', 93], ['Reserva', 60]]), lineup: ['Kruvyy', 'dralii', amigo.handle] } });

  // Each one signs up the team of his career save.
  const saveTeam = {
    dono: club('Geekay Esports', 'GK', [['Kruvyy', 70], ['dralii', 95], ['Atow.', 93], ['Reserva', 60]]),
    amigo: club('Amigo SC', 'ASC', [['Amigo', 75], ['Bot Um', 70], ['Bot Dois', 70]]),
    rival: club('Rival EC', 'REC', [['Rivo', 80], ['Zen', 97], ['Vatira', 90]]),
  };
  const bots = [botTeam('Karmine Corp', 'KC', [['M0nkey M00n', 83], ['bibbaba', 82], ['reyyn', 76]]), botTeam('Team Falcons', 'FLCN', [['Rw9', 93], ['Kiileerrz', 93], ['trk511', 88]])];
  assert.equal(await amigo.err('career.create', { name: 'Liga', format: 'quick', bots }), 'no_club', 'a team is needed');
  assert.equal(await dono.err('career.create', { name: 'L', format: 'quick', bots, club: saveTeam.dono }), 'bad_name');
  assert.equal(await dono.err('career.create', { name: 'Liga dos Amigos', format: 'mega', bots, club: saveTeam.dono }), 'bad_format');
  assert.equal(await dono.err('career.create', { name: 'Liga dos Amigos', format: 'quick', bots: [{ ...bots[0], players: bots[0].players.map((p) => ({ ...p, rating: 120 })) }], club: saveTeam.dono }), 'bad_club');
  assert.equal(await dono.err('career.create', { name: 'Liga dos Amigos', format: 'quick', bots, club: { ...saveTeam.dono, abbrev: '!' } }), 'bad_club', 'the save team is checked like any club');

  // Dono creates it with a new player of his own.
  let L = await dono.ok('career.create', { name: 'Liga dos Amigos', format: 'quick', bots, club: saveTeam.dono, player: { mode: 'new', name: 'Novato', nation: 'Brasil' } });
  assert.equal(L.status, 'signup');
  assert.equal(L.isOwner, true);
  assert.equal(L.clubs.length, 3);
  const mine = L.clubs.find((c) => c.key === L.mine);
  assert.equal(mine.name, 'Geekay Esports', 'the save team');
  assert.deepEqual(mine.humans.map((h) => h.userId), [dono.user.id], 'one person per club: the room is not a team');
  assert.deepEqual(mine.starters.map((p) => [p.name, p.rating]), [['Novato', 60], ['dralii', 95], ['Atow.', 93]]);
  assert.equal((await dono.ok('me')).club.players.find((p) => p.name === 'Kruvyy').rating, 70, 'the online club is not changed');

  // Amigo, in the same room, signs up his own club; then leaves before the season.
  L = await amigo.ok('career.join', { club: saveTeam.amigo, player: { mode: 'save' } });
  assert.equal(L.clubs.find((c) => c.key === L.mine).humans.length, 1);
  assert.notEqual(L.mine, `u${dono.user.id}`);
  await amigo.ok('career.leave');

  // The league roster is the owner's own: overalls and starters, edited only here.
  L = await dono.ok('career.get');
  assert.deepEqual(L.roster.players.filter((p) => p.starter).map((p) => p.name), ['Novato', 'dralii', 'Atow.']);
  assert.equal(await dono.err('career.roster', { ratings: { dralii: 120 } }), 'bad_player');
  assert.equal(await dono.err('career.roster', { ratings: { Zen: 90 } }), 'bad_player', 'only his own players');
  assert.equal(await dono.err('career.roster', { starters: ['Atow.'] }), 'bad_player', 'three starters');
  assert.equal(await amigo.err('career.roster', { ratings: { Amigo: 99 } }), 'not_found', 'not in the league');
  L = await dono.ok('career.roster', { ratings: { Novato: 61, 'Atow.': 94 }, starters: ['Atow.', 'Reserva'] });
  assert.deepEqual(L.clubs.find((c) => c.key === L.mine).starters.map((p) => [p.name, p.rating]), [['Novato', 61], ['Atow.', 94], ['Reserva', 60]]);
  assert.equal(L.roster.players.find((p) => p.name === 'dralii').starter, false);
  const online = (await dono.ok('me')).club;
  assert.equal(online.players.find((p) => p.name === 'Atow.').rating, 93, 'the Online tab club is not changed');
  assert.ok(online.lineup.includes(online.players.find((p) => p.name === 'dralii').id), 'nor its starters');
  assert.equal(await dono.err('career.create', { name: 'Outra', format: 'quick', bots, club: saveTeam.dono }), 'busy', 'one league per room');
  assert.equal(await dono.err('career.join', { club: saveTeam.dono }), 'busy');
  assert.equal(await rival.err('career.start'), 'forbidden');
  const seen = await rival.waitPush((m) => m.push === 'career' && m.data?.clubs.length === 3);
  assert.equal(seen.data.mine, null, 'everyone in the room sees the league');
  assert.equal(await rival.err('career.join', { club: { ...saveTeam.rival, name: 'Geekay Esports' } }), 'busy', 'two clubs of one name');
  L = await rival.ok('career.join', { club: saveTeam.rival, player: { mode: 'save' } });
  assert.equal(L.clubs.length, 4);
  assert.equal(L.clubs.find((c) => c.key === L.mine).starters[0].name, 'Rivo');
  assert.equal(await rival.err('career.day'), 'bad_state', 'no days before the season');
  assert.equal(await dono.err('career.train'), 'bad_state', 'nor training');

  // Four clubs: three rounds of two games, a week apart; day 1 is round 1's.
  L = await dono.ok('career.start');
  assert.equal(L.status, 'season');
  assert.equal(L.rounds, 3);
  assert.equal(L.day, 1);
  assert.deepEqual(L.league.map((r) => r[0].day), [1, 8, 15]);
  assert.equal(await dono.err('career.join', {}), 'bad_state');
  const key = { dono: `u${dono.user.id}`, rival: `u${rival.user.id}` };
  const has = (f, k) => f.home === k || f.away === k;
  const game = (view, round, k) => view?.league?.[round - 1]?.find((f) => has(f, k)) || {};
  // The room takes 30 commands a second: a short wait between days.
  const toDay = async (who, day) => { let v; while ((v = await who.ok('career.get')).day < day) { await who.ok('career.day'); await new Promise((r) => setTimeout(r, 80)); } return v; };

  // Round 1: Dono beats his bots live; Rival cancels his match (it stays for another try).
  let f = game(L, 1, key.dono);
  assert.equal(await rival.err('career.play', { fixtureId: f.id }), 'forbidden');
  assert.equal(await amigo.err('career.play', { fixtureId: f.id }), 'forbidden', 'the club owner starts it');
  L = await dono.ok('career.play', { fixtureId: f.id });
  const s1 = (await dono.waitPush((m) => m.push === 'scrim' && m.data.vsBots && m.data.status === 'live')).data;
  assert.equal(s1.hostClub.players.find((p) => p.id === s1.hostClub.me).name, 'Novato', 'the match uses the league club');
  assert.equal(s1.hostClub.players.find((p) => p.name === 'Atow.').rating, 94, 'with its edited roster');
  assert.equal(s1.career, true, 'a Carreira Online game, apart from the scrims');
  assert.equal((s1.mates || []).length, 0, 'no friend of the Online tab club comes along');
  // The Online tab's own match against bots is not held up by the league's.
  const std = await dono.ok('scrim.bots', { team: bots[1], bestOf: 1 });
  assert.equal(std.career, false);
  assert.equal(std.hostClub.players.find((p) => p.id === std.hostClub.me).name, 'Kruvyy', 'the Online tab club, not the league one');
  await dono.waitPush((m) => m.push === 'scrim' && m.data.id === std.id && m.data.status === 'live');
  await dono.ok('scrim.cancel', { scrimId: std.id });
  assert.equal(await dono.err('career.play', { fixtureId: f.id }), 'bad_state');
  assert.equal(await dono.err('career.simulate', { fixtureId: f.id }), 'bad_state', 'a game being played is not simulated');
  await dono.ok('scrim.report', { scrimId: s1.id, ...one(true) });
  L = (await dono.waitPush((m) => m.push === 'career' && game(m.data, 1, key.dono).status === 'done')).data;
  f = game(L, 1, key.dono);
  assert.equal(f.home === key.dono ? f.homeWins : f.awayWins, 1);

  const fr = game(L, 1, key.rival);
  await rival.ok('career.play', { fixtureId: fr.id });
  const s2 = (await rival.waitPush((m) => m.push === 'scrim' && m.data.vsBots && m.data.status === 'live')).data;
  await rival.ok('scrim.cancel', { scrimId: s2.id });
  L = (await rival.waitPush((m) => m.push === 'career' && game(m.data, 1, key.rival).attempts === 1)).data;
  assert.equal(game(L, 1, key.rival).status, 'pending', 'cancelled: another try');
  assert.deepEqual(L.due, [fr.id], 'today waits for it');
  assert.equal(await rival.err('career.day'), 'bad_state', 'a day with a game to play is not passed');
  assert.equal(await rival.err('career.day', { force: true }), 'forbidden', 'only the creator leaves it for later');
  L = await dono.ok('career.day', { force: true });
  assert.equal(L.day, 2);
  assert.equal(L.round, 2, 'round 1 is over');
  assert.equal(game(L, 1, key.rival).status, 'pending', 'never simulated: still to play');
  assert.equal(game(L, 1, key.rival).left, true);

  await pause();
  // Training: five sessions a week on his own players (himself too), a fraction each.
  assert.equal(await dono.err('career.trainSet', { slot: 5, player: 'Atow.' }), 'bad_player');
  assert.equal(await dono.err('career.trainSet', { slot: 0, player: 'Zen' }), 'bad_player');
  for (const [slot, player] of [[0, 'Atow.'], [1, 'Atow.'], [2, 'Novato']]) L = await dono.ok('career.trainSet', { slot, player });
  assert.deepEqual(L.roster.training.slots, ['Atow.', 'Atow.', 'Novato', null, null]);
  assert.equal(L.roster.training.ready, true);
  L = await dono.ok('career.train');
  const novato = L.roster.players.find((p) => p.name === 'Novato');
  assert.equal(novato.rating, 61);
  assert.ok(novato.progress > 0.05 && novato.progress < 0.1, `a session is a fraction of a point (${novato.progress})`);
  assert.ok(L.roster.players.find((p) => p.name === 'Atow.').progress < novato.progress, 'the better the player, the less he gains');
  assert.equal(L.roster.training.ready, false);
  assert.equal(L.roster.training.daysLeft, 7);
  assert.equal(await dono.err('career.train'), 'bad_state', 'once a week');

  // Round 2 (day 8): Rival plays his retry and his game; Dono simulates his at once
  // (the other club is bots).
  L = await toDay(rival, 8);
  assert.equal(L.round, 2);
  assert.ok(L.roster.players.some((p) => p.name === 'Rivo') && !L.roster.players.some((p) => p.name === 'Novato'), 'each owner sees his own roster');
  await rival.ok('career.play', { fixtureId: fr.id });
  const s3 = (await rival.waitPush((m) => m.push === 'scrim' && m.data.vsBots && m.data.status === 'live' && m.data.id !== s2.id)).data;
  await rival.ok('scrim.report', { scrimId: s3.id, ...one(true) });
  await pause();
  const g2 = game(await rival.ok('career.get'), 2, key.rival);
  await rival.ok('career.play', { fixtureId: g2.id });
  const s4 = (await rival.waitPush((m) => m.push === 'scrim' && m.data.vsBots && m.data.status === 'live' && m.data.id !== s3.id)).data;
  await rival.ok('scrim.report', { scrimId: s4.id, ...one(true) });
  L = await dono.ok('career.simulate', { fixtureId: game(L, 2, key.dono).id });
  assert.equal(game(L, 2, key.dono).status, 'done');
  assert.equal(game(L, 2, key.dono).simulated, true);
  assert.equal((await dono.ok('career.get')).roster.training.ready, false);
  await pause();
  L = await toDay(dono, 15);
  assert.equal(L.roster.training.ready, true, 'a week later');

  // Round 3 (day 15): Dono against Rival. Dono asks to simulate; Rival says no; then
  // Rival declines the live match once (another try) and plays it.
  f = game(L, 3, key.dono);
  assert.ok(has(f, key.rival));
  L = await dono.ok('career.simulate', { fixtureId: f.id });
  assert.equal(game(L, 3, key.dono).simAsk, key.dono, 'a club of people is asked');
  assert.equal(game(L, 3, key.dono).status, 'pending');
  assert.equal(await dono.err('career.simAnswer', { fixtureId: f.id, accept: true }), 'bad_state', 'not by who asked');
  L = await rival.ok('career.simAnswer', { fixtureId: f.id, accept: false });
  assert.equal(game(L, 3, key.dono).simAsk, null);
  assert.equal(await rival.err('career.day'), 'bad_state');
  await pause();
  await dono.ok('career.play', { fixtureId: f.id });
  let inv = (await rival.waitPush((m) => m.push === 'scrim' && m.data.status === 'invited')).data;
  await rival.ok('scrim.respond', { scrimId: inv.id, accept: false });
  L = (await dono.waitPush((m) => m.push === 'career' && game(m.data, 3, key.dono).attempts === 1)).data;
  await pause();
  await dono.ok('career.play', { fixtureId: f.id });
  inv = (await rival.waitPush((m) => m.push === 'scrim' && m.data.status === 'invited' && m.data.id !== inv.id)).data;
  const live = await rival.ok('scrim.respond', { scrimId: inv.id, accept: true });
  assert.equal(live.guestClub.name, 'Rival EC');
  assert.equal(live.hostClub.players.find((p) => p.id === live.hostClub.me).name, 'Novato');
  await dono.ok('scrim.report', { scrimId: inv.id, ...one(false) });
  await rival.ok('scrim.report', { scrimId: inv.id, ...one(false) });
  L = (await dono.waitPush((m) => m.push === 'career' && game(m.data, 3, key.dono).status === 'done')).data;
  assert.equal(L.status, 'season', 'the bot game is played when its day is over');

  // The day is over: the bot game is simulated, the table is set, the playoffs start a
  // week later.
  L = await rival.ok('career.day');
  assert.equal(L.status, 'playoffs');
  const botGame = L.league[2].find((x) => !x.people);
  assert.equal(botGame.status, 'done');
  assert.equal(botGame.simulated, true);
  assert.equal(botGame.homeWins + botGame.awayWins, 1, 'a one-game series');
  assert.equal(L.table[0].key, key.rival, 'Rival won all three');
  assert.equal(L.table[0].wins, 3);
  assert.equal(L.playoffs[0].length, 2, 'semifinals: 1 v 4 and 2 v 3');
  assert.equal(L.playoffs[0][0].bestOf, 3);
  assert.equal(L.playoffs[0][0].day, 23);
  assert.equal(await rival.err('career.play', { fixtureId: L.playoffs[0][0].id }), 'bad_state', 'not before its day');

  // Semifinals (MD3) with people are played on their day; then the final a week later.
  L = await toDay(dono, 23);
  for (const k of [key.dono, key.rival]) {
    const sf = L.playoffs[0].find((x) => has(x, k));
    const who = k === key.dono ? dono : rival;
    const other = sf.home === k ? sf.away : sf.home;
    await pause();
    await who.ok('career.play', { fixtureId: sf.id });
    if (other.startsWith('b')) {
      const s = (await who.waitPush((m) => m.push === 'scrim' && m.data.vsBots && m.data.status === 'live')).data;
      await who.ok('scrim.report', { scrimId: s.id, ...series(2, 1) });
    }
  }
  L = (await dono.waitPush((m) => m.push === 'career' && m.data.playoffs.length === 2)).data;
  const fin = L.playoffs[1][0];
  assert.equal(fin.stage, 'final');
  assert.equal(fin.day, 30);
  assert.deepEqual([fin.home, fin.away].sort(), [key.dono, key.rival].sort());
  L = await toDay(dono, 30);
  await pause();
  const hostSide = fin.home;
  const host = hostSide === key.dono ? dono : rival;
  const guest = host === dono ? rival : dono;
  await host.ok('career.play', { fixtureId: fin.id });
  inv = (await guest.waitPush((m) => m.push === 'scrim' && m.data.status === 'invited' && m.data.role === 'guest' && m.data.id > inv.id)).data;
  await guest.ok('scrim.respond', { scrimId: inv.id, accept: true });
  await host.ok('scrim.report', { scrimId: inv.id, ...series(2, 0) });
  await guest.ok('scrim.report', { scrimId: inv.id, ...series(2, 0) });
  L = (await dono.waitPush((m) => m.push === 'career' && m.data.status === 'done')).data;
  assert.equal(L.champion, hostSide, 'the final\'s winner is the champion');

  // A new league may start once this one is done; only its creator ends it.
  assert.equal(await rival.err('career.end'), 'forbidden');
  assert.equal(await dono.ok('career.end'), null);
  assert.equal(await rival.ok('career.get'), null);
});

test('Carreira Online: a game between two clubs of people is simulated when both say so', async () => {
  const a = await user('Alfa');
  const b = await user('Beta');
  const bots = [botTeam('Karmine Corp', 'KC', [['M0nkey M00n', 83], ['bibbaba', 82], ['reyyn', 76]])];
  await a.ok('career.create', { name: 'Liga Dois', format: 'quick', bots, club: club('Alfa FC', 'AFC', [['Alfa', 80], ['A2', 80], ['A3', 80]]) });
  await b.ok('career.join', { club: club('Beta FC', 'BFC', [['Beta', 80], ['B2', 80], ['B3', 80]]) });
  let L = await a.ok('career.start');
  const all = L.league.flat();
  const ab = all.find((x) => x.people && [x.home, x.away].includes(`u${a.user.id}`) && [x.home, x.away].includes(`u${b.user.id}`));
  L = await a.ok('career.get');
  while (L.day < ab.day) { await a.ok('career.day', { force: true }); L = await a.ok('career.get'); await new Promise((r) => setTimeout(r, 80)); }
  L = await a.ok('career.simulate', { fixtureId: ab.id });
  const asked = await b.waitPush((m) => m.push === 'career' && m.data?.league.flat().find((x) => x.id === ab.id)?.simAsk === `u${a.user.id}`);
  assert.ok(asked, 'the other owner sees the request');
  L = await b.ok('career.simAnswer', { fixtureId: ab.id, accept: true });
  const done = L.league.flat().find((x) => x.id === ab.id);
  assert.equal(done.status, 'done');
  assert.equal(done.simulated, true);
  assert.equal(done.homeWins + done.awayWins, 1);
  await a.ok('career.end');
});
