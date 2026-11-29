'use strict';
// RL Career Online — Authoritative Match State Machine, Rooms & Matchmaking.
//
// Enforces a single authoritative lifecycle for every online match / series:
//   LOBBY -> PREPARING -> COUNTDOWN -> IN_GAME -> MATCH_END -> NEXT_MATCH -> PREPARING ...
//                                                           -> FINISHED | CANCELLED | FAILED
//
// Guarantees:
//   - Only one match can run at a time per room or scrim (mutual exclusion).
//   - Every participant's identity (nick, handle, rlName, career title/tag, team) is
//     server-synced and never wiped by transient empty payloads.
//   - READY STATE barrier ensures all players & bots are prepared before kickoff, with
//     configurable timeouts and disconnect/reconnect grace periods so no room hangs forever.
//   - Clean game-to-game transition barrier (`cleaned`) prevents starting Game N+1 while
//     Game N is still tearing down on any client.

const crypto = require('crypto');

const MATCH_STATES = ['LOBBY', 'PREPARING', 'COUNTDOWN', 'IN_GAME', 'MATCH_END', 'NEXT_MATCH', 'FINISHED', 'CANCELLED', 'FAILED'];
const TERMINAL_STATES = new Set(['FINISHED', 'CANCELLED', 'FAILED']);
const ALLOWED_TRANSITIONS = {
  LOBBY: new Set(['PREPARING', 'CANCELLED', 'FAILED']),
  PREPARING: new Set(['COUNTDOWN', 'IN_GAME', 'CANCELLED', 'FAILED']),
  COUNTDOWN: new Set(['IN_GAME', 'PREPARING', 'CANCELLED', 'FAILED']),
  IN_GAME: new Set(['MATCH_END', 'FINISHED', 'CANCELLED', 'FAILED']),
  MATCH_END: new Set(['NEXT_MATCH', 'FINISHED', 'CANCELLED', 'FAILED']),
  NEXT_MATCH: new Set(['PREPARING', 'FINISHED', 'CANCELLED', 'FAILED']),
  FINISHED: new Set([]),
  CANCELLED: new Set([]),
  FAILED: new Set(['PREPARING', 'CANCELLED']),
};

const ROOM_NAME_RE = /^[\p{L}\p{N} ._'-]{2,32}$/u;
const MAX_ROOMS = 64;
const MAX_ROOM_PLAYERS = 6;

function createMatchManager(deps) {
  const {
    q, ApiError, now, push, handleOf, isOnline, profileView, clubView, lean,
    openInvite, openBotsScrim, cancelScrim, scrimUsers, settleSeries,
    timeouts = {},
  } = deps;

  const T = {
    prepareMs: timeouts.prepareMs ?? 3 * 60 * 1000,
    countdownMs: timeouts.countdownMs ?? 25 * 1000,
    disconnectGraceMs: timeouts.disconnectGraceMs ?? 45 * 1000,
    nextMatchMs: timeouts.nextMatchMs ?? 25 * 1000,
    roomIdleMs: timeouts.roomIdleMs ?? 30 * 60 * 1000,
  };

  // Authoritative match sessions: scrimId -> Session
  const sessions = new Map();
  // Centralized rooms: roomId -> Room
  const rooms = new Map();
  // userId -> roomId (a user is in at most one room at a time)
  const userRoom = new Map();
  // Matchmaking queue: userId -> { userId, mode, bestOf, rating, joinedAt }
  const queue = new Map();
  // Room sequence counter
  let roomSeq = 0;

  function genCode() {
    for (let i = 0; i < 20; i++) {
      const code = crypto.randomBytes(3).toString('hex').toUpperCase();
      if (![...rooms.values()].some((r) => r.code === code)) return code;
    }
    return crypto.randomBytes(4).toString('hex').toUpperCase();
  }

  // ---------- Authoritative Match Sessions ----------
  function buildParticipants(s) {
    const map = new Map();
    const add = (uid, role, side) => {
      if (map.has(uid)) return;
      const u = q.userById.get(uid);
      if (!u) return;
      const prof = profileView(uid);
      const club = side === 'host'
        ? (s.host_club ? JSON.parse(s.host_club) : null)
        : (s.guest_club ? JSON.parse(s.guest_club) : null);
      const player = role === 'mate'
        ? club?.players?.find((p) => p.human?.userId === uid)
        : club?.players?.find((p) => p.id === club?.me);
      map.set(uid, {
        userId: uid,
        nick: u.nick,
        tag: u.tag,
        handle: handleOf(u),
        rlName: prof?.rlName || '',
        role,
        side,
        team: side === 'host' ? 0 : 1,
        playerName: player?.name || u.nick,
        title: player?.title || prof?.title || null,
        achievements: prof?.achievements || [],
        level: prof?.level || 1,
        connected: isOnline(uid),
        disconnectedAt: isOnline(uid) ? null : now(),
        // Per-game readiness flags (reset cleanly on every game transition)
        ready: false,
        gameOpen: false,
        botsReady: false,
        hosting: false,
        seated: false,
        loaded: false,
        cleaned: false,
        stage: 'launching',
        msg: '',
        pingMs: prof?.pingMs ?? null,
        updatedAt: now(),
      });
    };
    add(s.host, 'host', 'host');
    if (s.guest !== s.host) add(s.guest, 'guest', 'guest');
    for (const m of q.matesOf.all(s.id)) add(m.user_id, 'mate', m.side);
    return map;
  }

  function ensureSession(s) {
    let sess = sessions.get(s.id);
    if (sess) return sess;
    const bestOf = (s.link ? JSON.parse(s.link).bestOf : null) || 1;
    sess = {
      scrimId: s.id,
      roomId: null,
      vsBots: s.guest === s.host,
      career: s.kind === 'career',
      state: 'LOBBY',
      stateSeq: 1,
      game: 1,
      bestOf,
      need: Math.floor(bestOf / 2) + 1,
      hostWins: 0,
      guestWins: 0,
      games: [],
      gameReports: new Map(), // gameNum -> { host, guest }
      participants: buildParticipants(s),
      spectators: new Map(), // userId -> { userId, nick, tag, handle, rlName, joinedAt }
      botsPrepared: false,
      hostAddrs: [],
      startedAt: null,
      stateChangedAt: now(),
      error: null,
      transitionLock: false,
    };
    sessions.set(s.id, sess);
    return sess;
  }

  function sessionView(sess) {
    if (!sess) return null;
    const participants = [...sess.participants.values()].map((p) => ({
      userId: p.userId,
      nick: p.nick,
      tag: p.tag,
      handle: p.handle,
      rlName: p.rlName,
      role: p.role,
      side: p.side,
      team: p.team,
      playerName: p.playerName,
      title: p.title,
      achievements: p.achievements,
      level: p.level,
      connected: p.connected,
      disconnectedAt: p.disconnectedAt,
      ready: p.ready,
      gameOpen: p.gameOpen,
      botsReady: p.botsReady,
      hosting: p.hosting,
      seated: p.seated,
      loaded: p.loaded,
      cleaned: p.cleaned,
      stage: p.stage,
      msg: p.msg,
      pingMs: p.pingMs,
    }));
    const allReady = participants.length > 0 && participants.every((p) => p.connected && p.ready);
    const allLoaded = participants.length > 0 && participants.every((p) => p.connected && p.seated && p.loaded);
    const allCleaned = participants.length > 0 && participants.every((p) => !p.connected || p.cleaned);
    return {
      scrimId: sess.scrimId,
      roomId: sess.roomId,
      vsBots: sess.vsBots,
      career: sess.career,
      state: sess.state,
      stateSeq: sess.stateSeq,
      game: sess.game,
      bestOf: sess.bestOf,
      need: sess.need,
      hostWins: sess.hostWins,
      guestWins: sess.guestWins,
      games: [...sess.games],
      botsPrepared: sess.botsPrepared,
      hostAddrs: [...sess.hostAddrs],
      allReady,
      allLoaded,
      allCleaned,
      participants,
      spectators: [...(sess.spectators?.values() || [])],
      spectatorCount: sess.spectators?.size || 0,
      startedAt: sess.startedAt,
      stateChangedAt: sess.stateChangedAt,
      error: sess.error,
    };
  }

  function broadcastSession(sess) {
    const view = sessionView(sess);
    for (const uid of sess.participants.keys()) push(uid, 'matchState', view);
    for (const uid of sess.spectators?.keys() || []) push(uid, 'matchState', view);
    if (sess.roomId) {
      const r = rooms.get(sess.roomId);
      if (r) broadcastRoom(r);
    }
  }

  function broadcastSpectators(sess) {
    if (!sess) return;
    const list = [...(sess.spectators?.values() || [])];
    const payload = { scrimId: sess.scrimId, spectators: list };
    for (const uid of sess.participants.keys()) push(uid, 'spectators', payload);
    for (const uid of sess.spectators?.keys() || []) push(uid, 'spectators', payload);
  }

  function isSpectator(scrimId, userId) {
    const sess = sessions.get(Number(scrimId));
    return !!sess?.spectators?.has(userId);
  }

  function spectatorsOf(scrimId) {
    const sess = sessions.get(Number(scrimId));
    return sess?.spectators ? [...sess.spectators.keys()] : [];
  }

  function transition(sess, nextState, opts = {}) {
    if (!MATCH_STATES.includes(nextState)) throw new ApiError('bad_state', `Estado inválido: ${nextState}`);
    if (sess.state === nextState) return false;
    if (!ALLOWED_TRANSITIONS[sess.state]?.has(nextState)) {
      throw new ApiError('bad_state', `Transição inválida: ${sess.state} -> ${nextState}`);
    }
    sess.state = nextState;
    sess.stateSeq++;
    sess.stateChangedAt = now();
    if (opts.error !== undefined) sess.error = opts.error;
    if (nextState === 'PREPARING') {
      sess.error = null;
      sess.botsPrepared = false;
      sess.hostAddrs = [];
      for (const p of sess.participants.values()) {
        p.ready = false;
        p.botsReady = false;
        p.hosting = false;
        p.seated = false;
        p.loaded = false;
        p.cleaned = false;
        p.stage = 'launching';
        p.msg = '';
        p.updatedAt = now();
      }
    } else if (nextState === 'IN_GAME') {
      sess.startedAt = now();
    } else if (nextState === 'NEXT_MATCH') {
      sess.game++;
    } else if (TERMINAL_STATES.has(nextState)) {
      // Release room active-match lock so another match can be played seamlessly.
      if (sess.roomId) {
        const r = rooms.get(sess.roomId);
        if (r && r.activeScrimId === sess.scrimId) {
          r.activeScrimId = null;
          r.status = 'LOBBY';
          for (const m of r.members.values()) m.ready = false;
        }
      }
    }
    broadcastSession(sess);
    return true;
  }

  function startSessionForScrim(s, roomId = null) {
    const sess = ensureSession(s);
    if (roomId) sess.roomId = roomId;
    if (sess.state === 'LOBBY' || sess.state === 'FAILED') {
      transition(sess, 'PREPARING');
    }
    broadcastLiveList();
    return sess;
  }

  function closeSession(scrimId, finalState = 'CANCELLED', error = null) {
    const sess = sessions.get(Number(scrimId));
    if (!sess) return;
    if (!TERMINAL_STATES.has(sess.state)) {
      try { transition(sess, finalState, { error }); } catch { sess.state = finalState; sess.error = error; broadcastSession(sess); }
    }
    for (const uid of sess.spectators?.keys() || []) {
      push(uid, 'spectateEnd', { scrimId: Number(scrimId), state: finalState });
    }
    if (sess.roomId) {
      const r = rooms.get(sess.roomId);
      if (r && r.activeScrimId === Number(scrimId)) {
        r.activeScrimId = null;
        r.status = 'LOBBY';
        for (const m of r.members.values()) m.ready = false;
        broadcastRoom(r);
      }
    }
    sessions.delete(Number(scrimId));
    broadcastLiveList();
    broadcastRoomList();
  }

  // Evaluate automatic barrier progression (PREPARING -> COUNTDOWN -> IN_GAME, NEXT_MATCH -> PREPARING).
  function evaluateBarriers(sess) {
    if (!sess || sess.transitionLock || TERMINAL_STATES.has(sess.state)) return;
    sess.transitionLock = true;
    try {
      const all = [...sess.participants.values()];
      const host = all.find((p) => p.role === 'host');
      if (sess.state === 'PREPARING') {
        const allReady = all.length > 0 && all.every((p) => p.connected && p.ready);
        const allSeatedAndBots = allReady && !!host?.hosting && sess.botsPrepared
          && all.every((p) => p.seated && p.loaded);
        if (allSeatedAndBots) {
          transition(sess, 'COUNTDOWN');
        }
      } else if (sess.state === 'COUNTDOWN') {
        // Once host confirms kickoff started (or all loaded), advance to IN_GAME.
        if (host?.stage === 'started' && all.every((p) => p.connected && p.loaded)) {
          transition(sess, 'IN_GAME');
        }
      } else if (sess.state === 'MATCH_END') {
        const allCleaned = all.every((p) => !p.connected || p.cleaned);
        if (allCleaned) {
          if (Math.max(sess.hostWins, sess.guestWins) >= sess.need) {
            transition(sess, 'FINISHED');
          } else {
            transition(sess, 'NEXT_MATCH');
            transition(sess, 'PREPARING');
          }
        }
      }
    } finally {
      sess.transitionLock = false;
    }
  }

  // Update participant readiness/telemetry from client. Never wipes existing rlName/title.
  function updateParticipant(scrimId, userId, patch = {}) {
    const s = q.scrim.get(Number(scrimId));
    if (!s || !['live', 'disputed'].includes(s.status)) throw new ApiError('bad_state', 'Partida não está ao vivo.');
    const sess = ensureSession(s);
    if (sess.state === 'LOBBY') transition(sess, 'PREPARING');
    const p = sess.participants.get(userId);
    if (!p) throw new ApiError('not_found', 'Você não participa desta partida.');
    // Ignore stale updates from an older game number.
    if (patch.game != null && Number(patch.game) < sess.game) return sessionView(sess);

    p.connected = true;
    p.disconnectedAt = null;
    if (typeof patch.rlName === 'string' && patch.rlName.trim()) p.rlName = patch.rlName.trim().slice(0, 32);
    if (patch.gameOpen !== undefined) p.gameOpen = !!patch.gameOpen;
    if (patch.ready !== undefined) p.ready = !!patch.ready;
    if (patch.botsReady !== undefined) {
      p.botsReady = !!patch.botsReady;
      if (p.role === 'host' && p.botsReady) sess.botsPrepared = true;
    }
    if (patch.hosting !== undefined && p.role === 'host') p.hosting = !!patch.hosting;
    if (patch.seated !== undefined) p.seated = !!patch.seated;
    if (patch.loaded !== undefined) p.loaded = !!patch.loaded;
    if (patch.cleaned !== undefined) p.cleaned = !!patch.cleaned;
    if (typeof patch.stage === 'string') p.stage = patch.stage.slice(0, 32);
    if (typeof patch.msg === 'string') p.msg = patch.msg.slice(0, 200);
    if (typeof patch.pingMs === 'number' && Number.isFinite(patch.pingMs)) p.pingMs = Math.max(0, Math.round(patch.pingMs));
    if (Array.isArray(patch.hostAddrs) && p.role === 'host') {
      sess.hostAddrs = patch.hostAddrs.filter((x) => typeof x === 'string').slice(0, 12);
    }
    p.updatedAt = now();

    // Refresh synced profile title if missing.
    const prof = profileView(userId);
    if (prof?.title && !p.title) p.title = prof.title;
    if (prof?.rlName && !p.rlName) p.rlName = prof.rlName;

    if (patch.stage === 'left') {
      p.seated = false;
      p.loaded = false;
      broadcastSession(sess);
      return sessionView(sess);
    }

    if (patch.stage === 'failed' && !TERMINAL_STATES.has(sess.state)) {
      transition(sess, 'FAILED', { error: p.msg || 'Falha na partida.' });
      return sessionView(sess);
    }

    evaluateBarriers(sess);
    broadcastSession(sess);
    return sessionView(sess);
  }

  // Authoritative per-game completion and series advancement.
  function reportGameEnd(scrimId, userId, { game, hostGoals, guestGoals, abandoned = false }) {
    const s = q.scrim.get(Number(scrimId));
    if (!s || !['live', 'disputed'].includes(s.status)) throw new ApiError('bad_state', 'Partida não está ao vivo.');
    const sess = ensureSession(s);
    const p = sess.participants.get(userId);
    if (!p || p.role === 'mate') throw new ApiError('forbidden', 'Apenas os donos dos clubes enviam o fim do jogo.');
    const gNum = Number(game) || sess.game;
    if (gNum !== sess.game) return sessionView(sess); // idempotent for duplicate gameEnd calls
    const hg = Number(hostGoals);
    const gg = Number(guestGoals);
    if (!Number.isInteger(hg) || !Number.isInteger(gg) || hg < 0 || gg < 0 || hg > 50 || gg > 50) {
      throw new ApiError('bad_score', 'Placar de jogo inválido.');
    }
    if (hg === gg && !abandoned) throw new ApiError('bad_score', 'Placar empatado não encerra jogo.');

    const rep = sess.gameReports.get(gNum) || {};
    rep[p.role] = { hostGoals: hg, guestGoals: gg, abandoned: !!abandoned };
    sess.gameReports.set(gNum, rep);

    const agreed = sess.vsBots
      ? !!rep.host
      : (!!rep.host && !!rep.guest && rep.host.hostGoals === rep.guest.hostGoals && rep.host.guestGoals === rep.guest.guestGoals);

    if (agreed && sess.games.length < gNum) {
      const r = rep.host;
      if (!r.abandoned && r.hostGoals !== r.guestGoals) {
        sess.games.push({ hostGoals: r.hostGoals, guestGoals: r.guestGoals });
        if (r.hostGoals > r.guestGoals) sess.hostWins++; else sess.guestWins++;
      }
      if (sess.state === 'PREPARING' || sess.state === 'COUNTDOWN') {
        transition(sess, 'IN_GAME');
      }
      if (sess.state === 'IN_GAME') {
        transition(sess, 'MATCH_END');
      }
      // If series is finished, settle the scrim automatically on the server.
      if (Math.max(sess.hostWins, sess.guestWins) >= sess.need) {
        if (typeof settleSeries === 'function') {
          settleSeries(s.id, sess.games);
        }
        if (sess.state === 'MATCH_END') transition(sess, 'FINISHED');
      }
    } else {
      broadcastSession(sess);
    }
    return sessionView(sess);
  }

  function markCleaned(scrimId, userId, { game } = {}) {
    const sess = sessions.get(Number(scrimId));
    if (!sess) return null;
    const p = sess.participants.get(userId);
    if (!p) throw new ApiError('not_found', 'Você não participa desta partida.');
    if (game != null && Number(game) !== sess.game) return sessionView(sess);
    p.cleaned = true;
    p.seated = false;
    p.loaded = false;
    p.hosting = false;
    p.botsReady = false;
    p.updatedAt = now();
    evaluateBarriers(sess);
    broadcastSession(sess);
    return sessionView(sess);
  }

  // ---------- Centralized Rooms (Dedicated or Local Server) ----------
  function roomView(r) {
    if (!r) return null;
    const members = [...r.members.values()].map((m) => {
      const u = q.userById.get(m.userId);
      const prof = profileView(m.userId);
      const club = lean(clubView(m.userId));
      return {
        userId: m.userId,
        nick: u?.nick || m.nick,
        tag: u?.tag || m.tag,
        handle: u ? handleOf(u) : m.handle,
        team: m.team,
        ready: m.ready,
        isHost: r.ownerId === m.userId,
        online: isOnline(m.userId),
        pingMs: prof?.pingMs ?? null,
        rlName: prof?.rlName || '',
        title: prof?.title || null,
        achievements: prof?.achievements || [],
        level: prof?.level || 1,
        club: club ? { name: club.name, abbrev: club.abbrev, colors: club.colors } : null,
      };
    });
    const activeMatch = r.activeScrimId ? sessionView(sessions.get(r.activeScrimId)) : null;
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      ownerId: r.ownerId,
      hasPassword: !!r.password,
      mode: r.mode,
      bestOf: r.bestOf,
      maxPlayers: r.maxPlayers,
      status: activeMatch ? activeMatch.state : r.status,
      activeScrimId: r.activeScrimId,
      match: activeMatch,
      members,
      memberCount: members.length,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  function broadcastRoom(r) {
    const v = roomView(r);
    for (const uid of r.members.keys()) push(uid, 'room', v);
  }

  function broadcastRoomList() {
    const list = listRooms();
    for (const u of q.allUsers.all()) if (isOnline(u.id)) push(u.id, 'rooms', list);
  }

  function listLiveMatches() {
    const out = [];
    for (const sess of sessions.values()) {
      if (TERMINAL_STATES.has(sess.state)) continue;
      const s = q.scrim.get(sess.scrimId);
      if (!s || s.mode !== 'live' || !['live', 'disputed'].includes(s.status)) continue;
      const r = sess.roomId ? rooms.get(sess.roomId) : null;
      const host = q.userById.get(s.host);
      const guest = q.userById.get(s.guest);
      const hostClub = s.host_club ? JSON.parse(s.host_club) : null;
      const guestClub = s.guest_club ? JSON.parse(s.guest_club) : null;
      out.push({
        scrimId: s.id,
        roomId: r?.id || null,
        code: r?.code || `S${s.id}`,
        name: r?.name || `${hostClub?.name || host?.nick || 'Host'} vs ${guestClub?.name || guest?.nick || 'Guest'}`,
        hostId: s.host,
        guestId: s.guest,
        hostHandle: host ? handleOf(host) : '',
        guestHandle: s.guest === s.host ? `${guestClub?.name || 'Bots'} (bots)` : (guest ? handleOf(guest) : ''),
        hostClubName: hostClub?.name || '',
        guestClubName: guestClub?.name || '',
        vsBots: s.guest === s.host,
        state: sess.state,
        game: sess.game,
        bestOf: sess.bestOf,
        hostWins: sess.hostWins,
        guestWins: sess.guestWins,
        spectatorCount: sess.spectators?.size || 0,
        hasPassword: !!r?.password,
        participantIds: [...sess.participants.keys()],
      });
    }
    return out.sort((a, b) => b.scrimId - a.scrimId);
  }

  function broadcastLiveList() {
    const list = listLiveMatches();
    for (const u of q.allUsers.all()) if (isOnline(u.id)) push(u.id, 'liveMatches', list);
  }

  function listRooms() {
    return [...rooms.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((r) => {
        const sess = r.activeScrimId ? sessions.get(r.activeScrimId) : null;
        const canSpectate = !!(r.activeScrimId && r.mode === 'live' && sess && !TERMINAL_STATES.has(sess.state));
        return {
          id: r.id,
          code: r.code,
          name: r.name,
          ownerId: r.ownerId,
          ownerHandle: r.members.get(r.ownerId)?.handle || '',
          hasPassword: !!r.password,
          mode: r.mode,
          bestOf: r.bestOf,
          maxPlayers: r.maxPlayers,
          memberCount: r.members.size,
          activeScrimId: r.activeScrimId || null,
          canSpectate,
          spectatorCount: sess?.spectators?.size || 0,
          status: r.activeScrimId ? (sess?.state || 'IN_GAME') : r.status,
        };
      });
  }

  function leaveRoomInternal(uid) {
    const rid = userRoom.get(uid);
    if (!rid) return null;
    userRoom.delete(uid);
    const r = rooms.get(rid);
    if (!r) return null;
    r.members.delete(uid);
    r.updatedAt = now();
    if (r.members.size === 0) {
      if (r.activeScrimId) {
        try { cancelScrim(r.activeScrimId); } catch { /* ignore */ }
        closeSession(r.activeScrimId, 'CANCELLED');
      }
      rooms.delete(rid);
    } else {
      if (r.ownerId === uid) {
        r.ownerId = r.members.keys().next().value;
      }
      broadcastRoom(r);
    }
    push(uid, 'room', null);
    broadcastRoomList();
    return null;
  }

  // ---------- Matchmaking ----------
  function tryMatchmake() {
    const entries = [...queue.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    for (let i = 0; i < entries.length; i++) {
      const a = entries[i];
      if (!queue.has(a.userId) || !isOnline(a.userId)) { queue.delete(a.userId); continue; }
      for (let j = i + 1; j < entries.length; j++) {
        const b = entries[j];
        if (!queue.has(b.userId) || !isOnline(b.userId)) { queue.delete(b.userId); continue; }
        if (a.mode !== b.mode || a.bestOf !== b.bestOf) continue;
        // Match found!
        queue.delete(a.userId);
        queue.delete(b.userId);
        const ua = q.userById.get(a.userId);
        const ub = q.userById.get(b.userId);
        if (!ua || !ub) continue;
        // Ensure both are friends in room/matchmaking context if not already.
        const [x, y] = ua.id < ub.id ? [ua.id, ub.id] : [ub.id, ua.id];
        if (!q.friendRow.get(x, y)) {
          q.insertFriend.run(x, y, ua.id, now());
          q.acceptFriend.run(x, y);
        }
        // Create a dedicated room for the matched pair.
        leaveRoomInternal(ua.id);
        leaveRoomInternal(ub.id);
        const id = ++roomSeq;
        const r = {
          id, code: genCode(), name: `Match ${ua.nick} vs ${ub.nick}`, ownerId: ua.id,
          password: null, mode: a.mode, bestOf: a.bestOf, maxPlayers: 2,
          status: 'LOBBY', activeScrimId: null, createdAt: now(), updatedAt: now(),
          members: new Map([
            [ua.id, { userId: ua.id, nick: ua.nick, tag: ua.tag, handle: handleOf(ua), team: 'blue', ready: true }],
            [ub.id, { userId: ub.id, nick: ub.nick, tag: ub.tag, handle: handleOf(ub), team: 'orange', ready: true }],
          ]),
        };
        rooms.set(id, r);
        userRoom.set(ua.id, id);
        userRoom.set(ub.id, id);
        const payload = { matched: true, room: roomView(r) };
        push(ua.id, 'matchmaking', payload);
        push(ub.id, 'matchmaking', payload);
        broadcastRoom(r);
        broadcastRoomList();
        return;
      }
    }
  }

  // ---------- Presence & Timeout Sweeper ----------
  function onUserOnline(uid) {
    // Re-attach user to active match session and push authoritative snapshot.
    for (const sess of sessions.values()) {
      const p = sess.participants.get(uid);
      if (p) {
        p.connected = true;
        p.disconnectedAt = null;
        p.updatedAt = now();
        const prof = profileView(uid);
        if (prof?.rlName) p.rlName = prof.rlName;
        if (prof?.title) p.title = prof.title;
        broadcastSession(sess);
      }
    }
    const rid = userRoom.get(uid);
    if (rid && rooms.has(rid)) broadcastRoom(rooms.get(rid));
  }

  function onUserOffline(uid) {
    queue.delete(uid);
    for (const sess of sessions.values()) {
      const p = sess.participants.get(uid);
      if (p) {
        p.connected = false;
        p.disconnectedAt = now();
        p.updatedAt = now();
        broadcastSession(sess);
      }
      if (sess.spectators?.delete(uid)) {
        broadcastSpectators(sess);
        broadcastRoomList();
        broadcastLiveList();
      }
    }
    const rid = userRoom.get(uid);
    if (rid && rooms.has(rid)) broadcastRoom(rooms.get(rid));
  }

  function sweep() {
    const t = now();
    for (const sess of [...sessions.values()]) {
      if (TERMINAL_STATES.has(sess.state)) continue;
      // Disconnect grace timeout check.
      for (const p of sess.participants.values()) {
        if (!p.connected && p.disconnectedAt && t - p.disconnectedAt > T.disconnectGraceMs) {
          if (['PREPARING', 'COUNTDOWN'].includes(sess.state)) {
            transition(sess, 'FAILED', { error: `${p.handle} desconectou durante a preparação.` });
            break;
          }
        }
      }
      if (TERMINAL_STATES.has(sess.state)) continue;
      // State timeouts so no room hangs forever waiting for an unresponsive player.
      const elapsed = t - sess.stateChangedAt;
      if (sess.state === 'PREPARING' && elapsed > T.prepareMs) {
        transition(sess, 'FAILED', { error: 'Tempo esgotado aguardando todos os jogadores ficarem prontos.' });
      } else if (sess.state === 'COUNTDOWN' && elapsed > T.countdownMs) {
        transition(sess, 'IN_GAME');
      } else if (sess.state === 'MATCH_END' && elapsed > T.nextMatchMs) {
        // Force advance even if one client didn't send cleaned ACK.
        if (Math.max(sess.hostWins, sess.guestWins) >= sess.need) {
          transition(sess, 'FINISHED');
        } else {
          transition(sess, 'NEXT_MATCH');
          transition(sess, 'PREPARING');
        }
      }
    }
    // Sweep idle empty rooms.
    for (const [rid, r] of rooms) {
      if (!r.activeScrimId && r.members.size === 0) rooms.delete(rid);
      else if (!r.activeScrimId && [...r.members.keys()].every((uid) => !isOnline(uid)) && t - r.updatedAt > T.roomIdleMs) {
        for (const uid of r.members.keys()) if (userRoom.get(uid) === rid) userRoom.delete(uid);
        rooms.delete(rid);
      }
    }
  }

  // ---------- WS Commands ----------
  const commands = {
    // --- Rooms ---
    'room.list': () => listRooms(),
    'room.current': (u) => {
      const rid = userRoom.get(u.id);
      return rid && rooms.has(rid) ? roomView(rooms.get(rid)) : null;
    },
    'room.create': (u, { name, password, mode = 'live', bestOf = 3, maxPlayers = 6 } = {}) => {
      if (rooms.size >= MAX_ROOMS) throw new ApiError('full', 'Limite de salas atingido.');
      const cleanName = typeof name === 'string' && name.trim() ? name.trim() : `Sala de ${u.nick}`;
      if (!ROOM_NAME_RE.test(cleanName)) throw new ApiError('bad_name', 'Nome da sala: 2–32 caracteres.');
      if (!['live', 'sim', 'bots'].includes(mode)) throw new ApiError('bad_mode', 'Modo de sala inválido.');
      const bo = [1, 3, 5, 7].includes(Number(bestOf)) ? Number(bestOf) : 3;
      const maxP = Math.max(2, Math.min(MAX_ROOM_PLAYERS, Number(maxPlayers) || 6));
      leaveRoomInternal(u.id);
      const id = ++roomSeq;
      const r = {
        id, code: genCode(), name: cleanName, ownerId: u.id,
        password: typeof password === 'string' && password.trim() ? password.trim().slice(0, 32) : null,
        mode, bestOf: bo, maxPlayers: maxP,
        status: 'LOBBY', activeScrimId: null, createdAt: now(), updatedAt: now(),
        members: new Map([
          [u.id, { userId: u.id, nick: u.nick, tag: u.tag, handle: handleOf(u), team: 'blue', ready: false }],
        ]),
      };
      rooms.set(id, r);
      userRoom.set(u.id, id);
      broadcastRoom(r);
      broadcastRoomList();
      return roomView(r);
    },
    'room.join': (u, { roomId, code, password } = {}) => {
      const r = roomId != null
        ? rooms.get(Number(roomId))
        : [...rooms.values()].find((x) => x.code === String(code || '').trim().toUpperCase());
      if (!r) throw new ApiError('not_found', 'Sala não encontrada.');
      if (r.members.has(u.id)) return roomView(r);
      if (r.members.size >= r.maxPlayers) throw new ApiError('full', 'A sala está lotada.');
      if (r.password && r.password !== String(password || '')) throw new ApiError('bad_password', 'Senha da sala incorreta.');
      leaveRoomInternal(u.id);
      const blueCount = [...r.members.values()].filter((m) => m.team === 'blue').length;
      const orangeCount = [...r.members.values()].filter((m) => m.team === 'orange').length;
      r.members.set(u.id, {
        userId: u.id, nick: u.nick, tag: u.tag, handle: handleOf(u),
        team: blueCount <= orangeCount ? 'blue' : 'orange', ready: false,
      });
      r.updatedAt = now();
      userRoom.set(u.id, r.id);
      // Auto-friend members inside the same room so club/scrim permissions work seamlessly.
      for (const otherId of r.members.keys()) {
        if (otherId === u.id) continue;
        const [a, b] = u.id < otherId ? [u.id, otherId] : [otherId, u.id];
        if (!q.friendRow.get(a, b)) {
          q.insertFriend.run(a, b, u.id, now());
          q.acceptFriend.run(a, b);
        }
      }
      broadcastRoom(r);
      broadcastRoomList();
      return roomView(r);
    },
    'room.leave': (u) => {
      leaveRoomInternal(u.id);
      return { ok: true };
    },
    'room.team': (u, { team } = {}) => {
      const rid = userRoom.get(u.id);
      const r = rid && rooms.get(rid);
      if (!r) throw new ApiError('not_found', 'Você não está em uma sala.');
      if (r.activeScrimId) throw new ApiError('busy', 'Não é possível trocar de time durante a partida.');
      if (!['blue', 'orange'].includes(team)) throw new ApiError('bad_team', 'Time inválido.');
      const m = r.members.get(u.id);
      m.team = team;
      r.updatedAt = now();
      broadcastRoom(r);
      return roomView(r);
    },
    'room.ready': (u, { ready } = {}) => {
      const rid = userRoom.get(u.id);
      const r = rid && rooms.get(rid);
      if (!r) throw new ApiError('not_found', 'Você não está em uma sala.');
      const m = r.members.get(u.id);
      m.ready = ready === undefined ? !m.ready : !!ready;
      r.updatedAt = now();
      broadcastRoom(r);
      return roomView(r);
    },
    'room.close': (u) => {
      const rid = userRoom.get(u.id);
      const r = rid && rooms.get(rid);
      if (!r) throw new ApiError('not_found', 'Você não está em uma sala.');
      if (r.ownerId !== u.id) throw new ApiError('forbidden', 'Apenas o dono pode fechar a sala.');
      if (r.activeScrimId) {
        try { cancelScrim(r.activeScrimId); } catch { /* ignore */ }
        closeSession(r.activeScrimId, 'CANCELLED');
      }
      const memberIds = [...r.members.keys()];
      rooms.delete(rid);
      for (const uid of memberIds) {
        userRoom.delete(uid);
        push(uid, 'room', null);
      }
      broadcastRoomList();
      return { ok: true };
    },
    'room.start': (u, { bestOf } = {}) => {
      const rid = userRoom.get(u.id);
      const r = rid && rooms.get(rid);
      if (!r) throw new ApiError('not_found', 'Você não está em uma sala.');
      if (r.ownerId !== u.id) throw new ApiError('forbidden', 'Apenas o dono inicia a partida da sala.');
      // Mutual exclusion: never allow two simultaneous matches in the same room.
      if (r.activeScrimId) {
        const cur = sessions.get(r.activeScrimId);
        if (cur && !TERMINAL_STATES.has(cur.state)) {
          throw new ApiError('busy', 'Já existe uma partida em andamento nesta sala.');
        }
      }
      const members = [...r.members.values()];
      const blue = members.filter((m) => m.team === 'blue');
      const orange = members.filter((m) => m.team === 'orange');
      const host = blue[0] || members[0];
      const guest = orange[0] || members.find((m) => m.userId !== host.userId);
      if (!guest) throw new ApiError('need_players', 'A sala precisa de pelo menos 2 jogadores para iniciar.');
      const hostClub = clubView(host.userId);
      const guestClub = clubView(guest.userId);
      if (!hostClub || !guestClub) throw new ApiError('no_club', 'Os jogadores precisam ter um clube salvo.');
      const bo = [1, 3, 5, 7].includes(Number(bestOf)) ? Number(bestOf) : r.bestOf;
      const scrimId = openInvite(host.userId, guest.userId, hostClub, r.mode === 'sim' ? 'sim' : 'live', 3, bo, 'scrim');
      // Attach any additional room players as mates on their chosen teams.
      for (const m of members) {
        if (m.userId === host.userId || m.userId === guest.userId) continue;
        q.insertMate.run(scrimId, m.userId, m.team === 'blue' ? 'host' : 'guest');
      }
      // Immediately activate live match for room start (everyone is already in the room).
      const s = q.scrim.get(scrimId);
      if (r.mode !== 'sim') {
        q.setScrim.run('live', JSON.stringify(guestClub), null, null, null, now(), scrimId);
      }
      r.activeScrimId = scrimId;
      r.status = 'PREPARING';
      r.updatedAt = now();
      const updatedScrim = q.scrim.get(scrimId);
      const sess = startSessionForScrim(updatedScrim, r.id);
      for (const uid of scrimUsers(updatedScrim)) push(uid, 'scrim', deps.scrimView(updatedScrim, uid));
      broadcastRoom(r);
      broadcastRoomList();
      broadcastLiveList();
      return { room: roomView(r), match: sessionView(sess), scrimId };
    },
    'room.cancelMatch': (u) => {
      const rid = userRoom.get(u.id);
      const r = rid && rooms.get(rid);
      if (!r) throw new ApiError('not_found', 'Você não está em uma sala.');
      const activeId = r.activeScrimId;
      if (activeId) {
        try { cancelScrim(activeId); } catch { /* ignore */ }
        closeSession(activeId, 'CANCELLED');
      }
      r.activeScrimId = null;
      r.status = 'LOBBY';
      r.updatedAt = now();
      for (const m of r.members.values()) m.ready = false;
      broadcastRoom(r);
      broadcastRoomList();
      broadcastLiveList();
      return roomView(r);
    },
    'room.spectate': (u, { roomId, code, scrimId, password, rlName } = {}) => {
      let targetScrimId = scrimId != null ? Number(scrimId) : null;
      let targetRoom = null;
      if (roomId != null) {
        targetRoom = rooms.get(Number(roomId));
        if (!targetRoom) throw new ApiError('not_found', 'Sala não encontrada.');
      } else if (typeof code === 'string' && code.trim()) {
        const cleanCode = code.trim().toUpperCase();
        targetRoom = [...rooms.values()].find((x) => x.code === cleanCode) || null;
        if (!targetRoom && /^S(\d+)$/.test(cleanCode)) {
          targetScrimId = Number(cleanCode.slice(1));
        } else if (!targetRoom) {
          throw new ApiError('not_found', 'Sala ou partida não encontrada para este código.');
        }
      }
      if (targetRoom) {
        if (targetRoom.password && !targetRoom.members.has(u.id) && targetRoom.password !== String(password || '')) {
          throw new ApiError('bad_password', 'Senha da sala incorreta.');
        }
        if (!targetRoom.activeScrimId) throw new ApiError('bad_state', 'Essa sala ainda não iniciou uma partida ao vivo.');
        targetScrimId = targetRoom.activeScrimId;
      }
      if (!targetScrimId) throw new ApiError('not_found', 'Informe a sala, código ou partida para assistir.');
      const s = q.scrim.get(targetScrimId);
      if (!s || s.mode !== 'live' || !['live', 'disputed'].includes(s.status)) {
        throw new ApiError('bad_state', 'Esta partida não está ao vivo no momento.');
      }
      const sess = ensureSession(s);
      if (sess.participants.has(u.id)) {
        throw new ApiError('is_participant', 'Você já participa desta partida! Use "Entrar novamente na partida".');
      }
      // Remove user from any other spectate session first
      for (const other of sessions.values()) {
        if (other.scrimId !== s.id && other.spectators?.delete(u.id)) {
          broadcastSpectators(other);
        }
      }
      const cleanRl = typeof rlName === 'string' ? rlName.trim().slice(0, 32) : '';
      const prof = profileView(u.id);
      const resolvedRl = cleanRl || prof?.rlName || '';
      if (cleanRl && prof?.rlName !== cleanRl) {
        const raw = q.profileOf.get(u.id) || {};
        q.upsertProfile.run(u.id, { ...raw, rlName: cleanRl }, now());
      }
      sess.spectators.set(u.id, {
        userId: u.id,
        nick: u.nick,
        tag: u.tag,
        handle: handleOf(u),
        rlName: resolvedRl,
        joinedAt: now(),
      });
      broadcastSpectators(sess);
      broadcastRoomList();
      broadcastLiveList();
      return {
        scrim: deps.scrimView(s, u.id, { spectator: true }),
        hostAddrs: [...sess.hostAddrs],
        game: sess.game,
        matchState: sessionView(sess),
      };
    },
    'room.unspectate': (u, { scrimId } = {}) => {
      for (const sess of sessions.values()) {
        if (scrimId != null && sess.scrimId !== Number(scrimId)) continue;
        if (sess.spectators?.delete(u.id)) {
          broadcastSpectators(sess);
        }
      }
      broadcastRoomList();
      broadcastLiveList();
      return { ok: true };
    },

    // --- Authoritative Match State Commands ---
    'match.liveList': () => listLiveMatches(),
    'match.joinInfo': (u, { scrimId } = {}) => {
      const s = q.scrim.get(Number(scrimId));
      if (!s || s.mode !== 'live' || !['live', 'disputed'].includes(s.status)) {
        throw new ApiError('bad_state', 'Partida não está ao vivo.');
      }
      const sess = ensureSession(s);
      if (!sess.participants.has(u.id) && !sess.spectators.has(u.id)) {
        throw new ApiError('forbidden', 'Sem acesso a esta partida.');
      }
      return {
        scrim: deps.scrimView(s, u.id, { spectator: sess.spectators.has(u.id) }),
        hostAddrs: [...sess.hostAddrs],
        game: sess.game,
        matchState: sessionView(sess),
      };
    },
    'match.state': (u, { scrimId } = {}) => {
      const s = q.scrim.get(Number(scrimId));
      if (!s) throw new ApiError('not_found', 'Partida não encontrada.');
      const sess = sessions.get(s.id);
      if (!sess) return null;
      if (!sess.participants.has(u.id) && !sess.spectators?.has(u.id)) throw new ApiError('forbidden', 'Sem acesso a esta partida.');
      return sessionView(sess);
    },
    'match.ready': (u, args = {}) => updateParticipant(args.scrimId, u.id, {
      game: args.game,
      ready: args.ready !== undefined ? args.ready : true,
      gameOpen: args.gameOpen !== undefined ? args.gameOpen : true,
      botsReady: args.botsReady,
      hosting: args.hosting,
      seated: args.seated,
      loaded: args.loaded,
      rlName: args.rlName,
      stage: args.stage,
      msg: args.msg,
      pingMs: args.pingMs,
      hostAddrs: args.hostAddrs,
    }),
    'match.gameEnd': (u, args = {}) => reportGameEnd(args.scrimId, u.id, args),
    'match.cleaned': (u, args = {}) => markCleaned(args.scrimId, u.id, args),

    // --- Matchmaking ---
    'matchmaking.join': (u, { mode = 'live', bestOf = 3 } = {}) => {
      if (!['live', 'sim'].includes(mode)) throw new ApiError('bad_mode', 'Modo inválido.');
      const bo = [1, 3, 5, 7].includes(Number(bestOf)) ? Number(bestOf) : 3;
      if (!clubView(u.id)) throw new ApiError('no_club', 'Monte seu clube antes de entrar na fila.');
      queue.set(u.id, { userId: u.id, mode, bestOf: bo, joinedAt: now() });
      tryMatchmake();
      return { queued: queue.has(u.id), size: queue.size };
    },
    'matchmaking.leave': (u) => {
      queue.delete(u.id);
      return { queued: false, size: queue.size };
    },
    'matchmaking.status': (u) => ({ queued: queue.has(u.id), size: queue.size }),
  };

  return {
    MATCH_STATES,
    commands,
    sessions,
    rooms,
    ensureSession,
    startSessionForScrim,
    closeSession,
    sessionView,
    updateParticipant,
    isSpectator,
    spectatorsOf,
    listLiveMatches,
    broadcastLiveList,
    onUserOnline,
    onUserOffline,
    sweep,
  };
}

module.exports = { createMatchManager, MATCH_STATES };
