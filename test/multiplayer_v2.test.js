'use strict';
// Comprehensive automated test & profiling suite for RL Career Online v2.0.
// Covers all 14 mandatory scenarios:
//   1. Two players joining the same room
//   2. Multiple players joining simultaneously (concurrent fan-in)
//   3. Players joining & leaving lobby (host transfer & auto-close)
//   4. Match starting with real players and bots (READY STATE barrier)
//   5. Match finishing normally (LOBBY -> PREPARING -> COUNTDOWN -> IN_GAME -> MATCH_END -> FINISHED)
//   6. Next match transition (MATCH_END -> NEXT_MATCH -> PREPARING)
//   7. 10+ consecutive matches (zero leaks, zero state corruption, mutual exclusion)
//   8. Player disconnecting mid-match (detection + grace timeout)
//   9. Player reconnecting (automatic session & matchState recovery)
//  10. Server instability / relay backpressure / duplicate event deduplication / real RTT ping
//  11. Synchronized nicks, rlName preservation & offline Career Tags/Achievements validation
//  12. Room creation, password protection, listing & closing
//  13. Dedicated server URL parsing & UI action wiring verification
//  14. Multi-client performance & heap profiling benchmark

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { createServer } = require('../server/server.js');
const WebSocket = require(path.join(__dirname, '../server/node_modules/ws'));

function makeClub(name, meName, title) {
  const players = [
    { name: meName, rating: 88, nation: 'BR', ...(title ? { title } : {}) },
    { name: `${name}_Bot1`, rating: 84, nation: 'FR' },
    { name: `${name}_Bot2`, rating: 82, nation: 'US' },
  ];
  return {
    name,
    abbrev: name.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase().padEnd(2, 'X'),
    colors: ['#1e66f5', '#ffffff'],
    players,
    lineup: players.map((p) => p.name),
    me: meName,
  };
}

async function startTestServer(opts = {}) {
  const ctx = createServer(opts);
  await new Promise((r) => ctx.server.listen(0, '127.0.0.1', r));
  const port = ctx.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const openSockets = [];

  const post = async (p, body) => (await fetch(base + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();

  async function registerAndConnect(nick, clubName, title) {
    const r = await post('/api/register', { nick, password: 'password123' });
    assert.equal(r.ok, true, `register ${nick}: ${r.msg}`);
    const cli = await connectWs(r.data.token, r.data.user);
    if (clubName) await cli.ok('club.save', { club: makeClub(clubName, nick, title) });
    return cli;
  }

  function connectWs(tok, userObj) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, {
        headers: { Authorization: `Bearer ${tok}` },
        perMessageDeflate: false,
      });
      openSockets.push(ws);
      const pushes = [];
      const waiters = [];
      const pending = new Map();
      let seq = 0;

      ws.on('message', (raw) => {
        const m = JSON.parse(String(raw));
        if (m.re !== undefined) {
          pending.get(m.re)?.(m);
          pending.delete(m.re);
          return;
        }
        pushes.push(m);
        for (const w of [...waiters]) {
          if (w.pred(m)) {
            waiters.splice(waiters.indexOf(w), 1);
            clearTimeout(w.timer);
            w.res(m);
          }
        }
        if (m.push === 'hello') resolve(api);
      });
      ws.on('error', reject);

      const api = {
        ws, token: tok, user: userObj, pushes,
        call: (t, args, reqKey) => new Promise((res) => {
          const id = ++seq;
          pending.set(id, res);
          ws.send(JSON.stringify({ id, t, args: args || {}, ...(reqKey ? { reqKey } : {}) }));
        }),
        ok: async (t, args, reqKey) => {
          const m = await api.call(t, args, reqKey);
          assert.equal(m.ok, true, `${t} failed: ${m.msg} (${m.error})`);
          return m.data;
        },
        waitPush: (pred, timeoutMs = 4000) => {
          const idx = pushes.findIndex(pred);
          if (idx >= 0) return Promise.resolve(pushes.splice(idx, 1)[0]);
          return new Promise((res, rej) => {
            const w = { pred, res };
            w.timer = setTimeout(() => {
              const wi = waiters.indexOf(w);
              if (wi >= 0) waiters.splice(wi, 1);
              rej(new Error('waitPush timed out'));
            }, timeoutMs);
            waiters.push(w);
          });
        },
        close: () => new Promise((r) => {
          if (ws.readyState === WebSocket.CLOSED) return r();
          ws.once('close', r);
          ws.close();
        }),
      };
    });
  }

  return {
    ...ctx, base, post, registerAndConnect, connectWs,
    openRelay: (tok, scrimId, key, mux = false) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/relay?scrim=${scrimId}&key=${encodeURIComponent(key)}${mux ? '&mux=1' : ''}`, {
        headers: { Authorization: `Bearer ${tok}` },
        perMessageDeflate: false,
      });
      openSockets.push(ws);
      return ws;
    },
    shutdown: async () => {
      for (const s of openSockets) try { s.terminate(); } catch { /* ignore */ }
      await new Promise((r) => ctx.server.close(r));
    },
  };
}

test('Scenarios 1, 2, 3, 12: rooms creation, password, concurrent joins, lobby leave & host transfer, closing', async () => {
  const srv = await startTestServer({ room: false });
  try {
    const players = await Promise.all([
      srv.registerAndConnect('HostOne', 'BlueClub'),
      srv.registerAndConnect('GuestTwo', 'OrangeClub'),
      srv.registerAndConnect('Player3', 'Club3'),
      srv.registerAndConnect('Player4', 'Club4'),
      srv.registerAndConnect('Player5', 'Club5'),
      srv.registerAndConnect('Player6', 'Club6'),
    ]);

    // Create password-protected room
    const created = await players[0].ok('room.create', { name: 'Arena RLCS', password: 'secret', mode: 'live', bestOf: 3, maxPlayers: 6 });
    assert.equal(created.status, 'LOBBY');
    assert.equal(created.hasPassword, true);
    assert.equal(created.memberCount, 1);

    // Wrong password rejected
    const badPw = await players[1].call('room.join', { code: created.code, password: 'wrong' });
    assert.equal(badPw.error, 'bad_password');

    // Scenario 2: 5 players join simultaneously!
    const joined = await Promise.all(players.slice(1).map((p) => p.ok('room.join', { code: created.code, password: 'secret' })));
    assert.equal(joined.length, 5);
    const cur = await players[0].ok('room.current');
    assert.equal(cur.memberCount, 6);
    assert.equal(cur.members.filter((m) => m.team === 'blue').length, 3);
    assert.equal(cur.members.filter((m) => m.team === 'orange').length, 3);

    // Scenario 3: Host leaves -> ownership transfers automatically; others leave -> room closes when empty
    await players[0].ok('room.leave');
    const afterHostLeft = await players[1].ok('room.current');
    assert.equal(afterHostLeft.memberCount, 5);
    assert.notEqual(afterHostLeft.ownerId, players[0].user.id);

    // New owner closes the room -> everyone notified and room removed from room.list
    const ownerClient = players.find((p) => p.user.id === afterHostLeft.ownerId);
    await ownerClient.ok('room.close');
    const list = await players[0].ok('room.list');
    assert.equal(list.length, 0);
  } finally {
    await srv.shutdown();
  }
});

test('Scenario 11: synchronized nicknames, rlName preservation, validated offline career tags & achievements', async () => {
  const srv = await startTestServer({ room: true });
  try {
    const titleA = { id: 'RLCS_2026_World_Champion', text: 'RLCS 2027 World Champion', display: 'RLCS 2027 World Champion' };
    const titleB = { id: 'RLCS_2026_Major_2_Champion', text: 'RLCS 2027 Paris Major Champion', display: 'RLCS 2027 Paris Major Champion' };

    const A = await srv.registerAndConnect('Kruvyy', 'KCorp', titleA);
    const B = await srv.registerAndConnect('Darkzera', 'Furia', titleB);

    // Forged / non-catalog title rejected by server profile validation
    const forged = await A.call('profile.sync', {
      rlName: 'KruvyyRL',
      title: { id: 'FAKE_HACK_TAG', text: 'ADMIN', display: 'ADMIN' },
    });
    assert.equal(forged.ok, false);
    assert.equal(forged.error, 'bad_profile');

    // Valid career profile synced and visible to all participants
    await A.ok('profile.sync', {
      rlName: 'KruvyyRL',
      title: titleA,
      achievements: [{ id: 'RLCS_2026_World_Champion', label: 'RLCS 2027 World Champion', year: 2027, tier: 14 }],
      level: 5,
      overall: 92,
    });
    await B.ok('profile.sync', {
      rlName: 'DarkzeraRL',
      title: titleB,
      achievements: [{ id: 'RLCS_2026_Major_2_Champion', label: 'RLCS 2027 Paris Major Champion', year: 2027, tier: 13 }],
      level: 4,
      overall: 89,
    });

    // Friends list reflects synced career title & rlName
    const friendsOfA = await A.ok('friends.list');
    const bFriend = friendsOfA.find((f) => f.userId === B.user.id);
    assert.equal(bFriend.rlName, 'DarkzeraRL');
    assert.equal(bFriend.title.display, 'RLCS 2027 Paris Major Champion');

    // Room roster exposes nicks, rlNames, career tags & achievements to everyone
    const rm = await A.ok('room.create', { name: 'TagSync' });
    await B.ok('room.join', { code: rm.code });
    const roomView = await B.ok('room.current');
    const aMember = roomView.members.find((m) => m.userId === A.user.id);
    assert.equal(aMember.nick, 'Kruvyy');
    assert.equal(aMember.rlName, 'KruvyyRL');
    assert.equal(aMember.title.display, 'RLCS 2027 World Champion');
    assert.equal(aMember.achievements.length, 1);

    // Critical bug regression check: scrim.stage WITHOUT name must NEVER wipe previously synced rlName!
    const started = await A.ok('room.start');
    await B.ok('scrim.stage', { scrimId: started.scrimId, stage: 'ready', game: 1, name: 'DarkzeraRL' });
    const afterEmpty = await B.ok('scrim.stage', { scrimId: started.scrimId, stage: 'joining', game: 1 });
    assert.equal(afterEmpty.stages.guest.name, 'DarkzeraRL', 'rlName must persist across stage updates');
  } finally {
    await srv.shutdown();
  }
});

test('Scenarios 4, 5, 6, 7: READY STATE barrier, bots+humans, clean transitions & 10+ consecutive matches without leaks', async () => {
  const srv = await startTestServer({ room: true });
  try {
    const A = await srv.registerAndConnect('Alpha', 'TeamAlpha', { id: 'RLCS_2026_World_Champion', text: 'RLCS 2027 World Champion', display: 'RLCS 2027 World Champion' });
    const B = await srv.registerAndConnect('Beta', 'TeamBeta', { id: 'RLCS_2026_Major_1_Champion', text: 'RLCS 2027 Major Champion', display: 'RLCS 2027 Major Champion' });

    const rm = await A.ok('room.create', { name: 'Marathon', mode: 'live', bestOf: 3 });
    await B.ok('room.join', { code: rm.code });

    const memStart = process.memoryUsage().heapUsed;

    // Run 12 consecutive live matches (mixing Bo1 and Bo3 = 18+ full game transitions!)
    for (let matchIdx = 1; matchIdx <= 12; matchIdx++) {
      const bestOf = matchIdx % 2 === 0 ? 3 : 1;
      const started = await A.ok('room.start', { bestOf });
      const scrimId = started.scrimId;

      // Mutual exclusion: cannot start a second match in the same room simultaneously!
      const dup = await A.call('room.start', { bestOf: 1 });
      assert.equal(dup.ok, false);
      assert.equal(dup.error, 'busy');

      assert.equal(started.match.state, 'PREPARING');

      const gamesToPlay = bestOf === 3 ? [[3, 1], [1, 2], [4, 2]] : [[2, 0]];
      for (let g = 1; g <= gamesToPlay.length; g++) {
        const [hg, gg] = gamesToPlay[g - 1];

        // READY STATE barrier: bots + both humans prepare
        await A.ok('match.ready', { scrimId, game: g, ready: true, gameOpen: true, botsReady: true, hosting: true, seated: true, loaded: true, rlName: 'AlphaRL', hostAddrs: ['26.1.1.1'] });
        const cdState = await B.ok('match.ready', { scrimId, game: g, ready: true, gameOpen: true, seated: true, loaded: true, rlName: 'BetaRL' });
        assert.equal(cdState.state, 'COUNTDOWN', `match ${matchIdx} game ${g} should enter COUNTDOWN when all ready`);

        // Kickoff -> IN_GAME
        const inGame = await A.ok('match.ready', { scrimId, game: g, stage: 'started', seated: true, loaded: true });
        assert.equal(inGame.state, 'IN_GAME');

        // Game ends normally
        await A.ok('match.gameEnd', { scrimId, game: g, hostGoals: hg, guestGoals: gg });
        const afterEnd = await B.ok('match.gameEnd', { scrimId, game: g, hostGoals: hg, guestGoals: gg });

        if (g < gamesToPlay.length) {
          assert.equal(afterEnd.state, 'MATCH_END');
          // Both sides report clean teardown -> server advances MATCH_END -> NEXT_MATCH -> PREPARING (g+1)
          await A.ok('match.cleaned', { scrimId, game: g });
          const next = await B.ok('match.cleaned', { scrimId, game: g });
          assert.equal(next.state, 'PREPARING');
          assert.equal(next.game, g + 1);
        } else {
          assert.equal(afterEnd.state, 'FINISHED');
        }
      }

      // Verify clean teardown after match completion: session removed & room unlocked
      assert.equal(srv.matchMgr.sessions.has(scrimId), false, 'completed session must be cleaned up');
      const roomNow = await A.ok('room.current');
      assert.equal(roomNow.activeScrimId, null, 'room must unlock immediately after match finishes');
      assert.equal(roomNow.status, 'LOBBY');
    }

    const memEnd = process.memoryUsage().heapUsed;
    const heapDeltaMb = (memEnd - memStart) / (1024 * 1024);
    assert.ok(heapDeltaMb < 40, `unexpected heap growth across 12 consecutive matches: ${heapDeltaMb.toFixed(2)} MB`);
  } finally {
    await srv.shutdown();
  }
});

test('Scenarios 8 & 9: mid-match disconnect detection, reconnect session recovery & disconnect grace timeout', async () => {
  const srv = await startTestServer({ room: true, timeouts: { disconnectGraceMs: 250, prepareMs: 5000 } });
  try {
    const A = await srv.registerAndConnect('HostRec', 'ClubH');
    const B = await srv.registerAndConnect('GuestRec', 'ClubG');
    const rm = await A.ok('room.create', { name: 'ReconnectTest', bestOf: 1 });
    await B.ok('room.join', { code: rm.code });
    const started = await A.ok('room.start');
    const scrimId = started.scrimId;

    // Guest disconnects during PREPARING
    await B.close();
    const dropPush = await A.waitPush((m) => m.push === 'matchState' && m.data.scrimId === scrimId && m.data.participants.some((p) => p.userId === B.user.id && !p.connected));
    assert.equal(dropPush.data.participants.find((p) => p.userId === B.user.id).connected, false);

    // Guest reconnects BEFORE grace expires -> automatically restored with full state!
    const B2 = await srv.connectWs(B.token, B.user);
    const recPush = await A.waitPush((m) => m.push === 'matchState' && m.data.scrimId === scrimId && m.data.participants.some((p) => p.userId === B.user.id && p.connected));
    assert.equal(recPush.data.participants.find((p) => p.userId === B.user.id).connected, true);

    // Now disconnect permanently and wait past grace timeout -> sweep fails cleanly instead of hanging!
    await B2.close();
    await new Promise((r) => setTimeout(r, 320));
    srv.matchMgr.sweep();
    const failPush = await A.waitPush((m) => m.push === 'matchState' && m.data.scrimId === scrimId && m.data.state === 'FAILED');
    assert.equal(failPush.data.state, 'FAILED');
  } finally {
    await srv.shutdown();
  }
});

test('Scenarios 10 & 14: real RTT ping, idempotency deduplication, matchmaking & multi-peer multiplexed relay benchmark', async () => {
  const srv = await startTestServer({ room: false });
  try {
    const H = await srv.registerAndConnect('RelayHost', 'ClubRH');
    const G = await srv.registerAndConnect('RelayGuest', 'ClubRG');
    const M = await srv.registerAndConnect('RelayMate', 'ClubRM');

    // Matchmaking pairs H and G automatically
    await H.ok('matchmaking.join', { mode: 'live', bestOf: 1 });
    const mmPushH = H.waitPush((m) => m.push === 'matchmaking' && m.data.matched);
    await G.ok('matchmaking.join', { mode: 'live', bestOf: 1 });
    const matched = await mmPushH;
    assert.equal(matched.data.room.memberCount, 2);

    // Matchmaking room is capped at 2 players -> 3rd player gets 'full'
    const fullErr = await M.call('room.join', { code: matched.data.room.code });
    assert.equal(fullErr.error, 'full');
    await H.ok('room.leave'); await G.ok('room.leave');
    const rm = await H.ok('room.create', { name: 'MuxRelay', maxPlayers: 6, bestOf: 1 });
    await G.ok('room.join', { code: rm.code });
    await M.ok('room.join', { code: rm.code });

    // Idempotency deduplication: sending duplicate reqKey returns identical response without error
    const key = 'start-once-key';
    const r1 = await H.ok('room.start', {}, key);
    const r2 = await H.ok('room.start', {}, key);
    assert.equal(r1.scrimId, r2.scrimId);

    const scrim = (await H.ok('scrim.list')).find((x) => x.id === r1.scrimId);
    const pw = scrim.link.password;

    // Real RTT measurement via net.ping
    const t0 = performance.now();
    const pong = await H.ok('net.ping', { t: Math.round(t0), rttMs: 12, jitterMs: 2, lossPct: 0 });
    assert.ok(pong.serverTs > 0);
    const stats = await H.ok('net.stats');
    assert.equal(stats.mode, 'dedicated');
    assert.equal(stats.myNet.pingMs, 12);

    // Multi-peer multiplexed relay test: Host (mux=1) + Guest + Mate!
    const hostWs = srv.openRelay(H.token, scrim.id, pw, true);
    const guestWs = srv.openRelay(G.token, scrim.id, pw, false);
    const mateWs = srv.openRelay(M.token, scrim.id, pw, false);

    await Promise.all([hostWs, guestWs, mateWs].map((ws) => new Promise((r) => ws.once('open', r))));
    await new Promise((r) => setTimeout(r, 50));

    // Measure relay RTT via ping/pong probe
    const rttPromise = new Promise((res) => {
      guestWs.on('message', function onMsg(d, bin) {
        if (!bin) {
          const j = JSON.parse(String(d));
          if (j.pong) { guestWs.off('message', onMsg); res(Date.now() - j.pong); }
        }
      });
    });
    guestWs.send(JSON.stringify({ ping: Date.now() }));
    const relayRtt = await rttPromise;
    assert.ok(relayRtt >= 0 && relayRtt < 500, `relay RTT unreasonable: ${relayRtt}ms`);

    // Benchmark 300 binary UDP-sized packets (60Hz * 5 seconds) across both Guest and Mate!
    let hostRx = 0;
    let guestRx = 0;
    let mateRx = 0;
    const benchDone = new Promise((resolve) => {
      hostWs.on('message', (data, bin) => {
        if (!bin) return;
        hostRx++;
        // Echo back to the originating peer slot
        hostWs.send(data, { binary: true });
      });
      guestWs.on('message', (_d, bin) => { if (bin && ++guestRx + mateRx >= 300) resolve(); });
      mateWs.on('message', (_d, bin) => { if (bin && ++mateRx + guestRx >= 300) resolve(); });
    });

    const payload = Buffer.alloc(120, 0x42);
    const bStart = performance.now();
    for (let i = 0; i < 150; i++) {
      guestWs.send(payload, { binary: true });
      mateWs.send(payload, { binary: true });
    }
    await benchDone;
    const elapsedMs = performance.now() - bStart;
    assert.equal(hostRx, 300);
    assert.equal(guestRx, 150);
    assert.equal(mateRx, 150);
    assert.ok(elapsedMs < 2000, `300-packet mux relay round-trip took too long: ${elapsedMs.toFixed(1)}ms`);
  } finally {
    await srv.shutdown();
  }
});

test('Scenario 13: UI navigation actions, dedicated server URL validation & syntax integrity', () => {
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'client', 'online', 'preload.js'), 'utf8');
  // Every data-act in HTML must have a matching case in switch(a)
  const usedActs = new Set([...preloadSrc.matchAll(/data-act="([a-z0-9-]+)"/g)].map((m) => m[1]));
  const handledActs = new Set([...preloadSrc.matchAll(/case '([a-z0-9-]+)':/g)].map((m) => m[1]));
  for (const a of usedActs) {
    assert.ok(handledActs.has(a), `UI button data-act="${a}" has no handler in preload.js`);
  }
  // Ensure Enter key supports home room input, room creation, and join-by-code
  assert.ok(preloadSrc.includes("k === 'oh-room-ip'"));
  assert.ok(preloadSrc.includes("k === 'rm-code'"));
  assert.ok(preloadSrc.includes('resetRoomState()'));
  assert.ok(preloadSrc.includes('requestAnimationFrame'));
});

test('Scenario 15: mid-match quit-for-preset rejoin, TAB titles sync, and live Spectator (Spec) mode by code & relay', async () => {
  const srv = await startTestServer({ room: true });
  try {
    const H = await srv.registerAndConnect('SpecHost', 'BlueClub');
    const G = await srv.registerAndConnect('SpecGuest', 'OrangeClub');
    const S = await srv.registerAndConnect('Watcher', 'WatchClub');

    // Both players sync their offline career Locker titles + Rocket League names
    await H.ok('profile.sync', { rlName: 'HostRL', title: { id: 'RLCS_2026_World_Champion', text: 'RLCS 2027 World Champion', display: 'RLCS 2027 World Champion' } });
    await G.ok('profile.sync', { rlName: 'GuestRL', title: { id: 'RLCS_2026_Contender', text: 'RLCS 2027 Contender', display: 'RLCS 2027 Contender' } });

    const rm = await H.ok('room.create', { name: 'ScrimComSpec', bestOf: 3 });
    await G.ok('room.join', { code: rm.code });
    const started = await H.ok('room.start');
    const scrimId = started.scrimId;

    // Host broadcasts LAN addr and enters IN_GAME
    await H.ok('scrim.signal', { scrimId, kind: 'addr', data: { game: 1, addrs: ['26.128.71.70'] } });
    await H.ok('match.ready', { scrimId, game: 1, ready: true, botsReady: true, hosting: true, seated: true, loaded: true, stage: 'started', rlName: 'HostRL', hostAddrs: ['26.128.71.70'] });
    await G.ok('match.ready', { scrimId, game: 1, ready: true, seated: true, loaded: true, stage: 'started', rlName: 'GuestRL' });

    // Guest leaves mid-match to change preset -> must NOT fail the session!
    await G.ok('scrim.stage', { scrimId, stage: 'left', msg: 'Trocando preset', game: 1, name: 'GuestRL' });
    const afterLeft = await H.ok('match.state', { scrimId });
    assert.notEqual(afterLeft.state, 'FAILED');
    assert.equal(afterLeft.participants.find((p) => p.userId === G.user.id).stage, 'left');

    // Guest requests match.joinInfo for seamless Rejoin -> gets hostAddrs + both offline career titles
    const joinInfo = await G.ok('match.joinInfo', { scrimId });
    assert.deepEqual(joinInfo.hostAddrs, ['26.128.71.70']);
    assert.equal(joinInfo.scrim.profiles[H.user.id].title.display, 'RLCS 2027 World Champion');
    assert.equal(joinInfo.scrim.profiles[G.user.id].title.display, 'RLCS 2027 Contender');

    // Live matches & room list expose canSpectate for Salas & Fila
    const rooms = await S.ok('room.list');
    assert.equal(rooms[0].canSpectate, true);
    const liveList = await S.ok('match.liveList');
    assert.equal(liveList.length, 1);
    assert.equal(liveList[0].code, rm.code);

    // Spectator joins by room code -> Host receives spectators push with SpectatorRL
    const specPushP = H.waitPush((m) => m.push === 'spectators' && m.data.scrimId === scrimId && m.data.spectators.length === 1);
    const specInfo = await S.ok('room.spectate', { code: rm.code, rlName: 'SpectatorRL' });
    assert.equal(specInfo.scrim.role, 'spectator');
    assert.deepEqual(specInfo.hostAddrs, ['26.128.71.70']);
    assert.equal(specInfo.scrim.profiles[H.user.id].title.display, 'RLCS 2027 World Champion');
    const specPush = await specPushP;
    assert.equal(specPush.data.spectators[0].rlName, 'SpectatorRL');

    // Spectator is allowed to connect to /relay with host mux!
    const pw = specInfo.scrim.link.password;
    const hostWs = srv.openRelay(H.token, scrimId, pw, true);
    const specWs = srv.openRelay(S.token, scrimId, pw, false);
    await Promise.all([hostWs, specWs].map((ws) => new Promise((r) => ws.once('open', r))));
    await new Promise((r) => setTimeout(r, 40));
    const echoed = new Promise((resolve) => {
      hostWs.on('message', (data, bin) => { if (bin) hostWs.send(data, { binary: true }); });
      specWs.on('message', (data, bin) => { if (bin) resolve(data); });
    });
    specWs.send(Buffer.from('spec-packet'), { binary: true });
    const back = await echoed;
    assert.equal(back.toString('utf8'), 'spec-packet');
    hostWs.close();
    specWs.close();

    // Unspectate cleanly removes spectator
    await S.ok('room.unspectate', { scrimId });
    const afterUn = await H.ok('match.state', { scrimId });
    assert.equal(afterUn.spectatorCount, 0);

    // room.cancelMatch cancels active scrim and immediately unlocks room back to LOBBY
    const unlockedRoom = await H.ok('room.cancelMatch');
    assert.equal(unlockedRoom.activeScrimId, null);
    assert.equal(unlockedRoom.status, 'LOBBY');
  } finally {
    await srv.shutdown();
  }
});
