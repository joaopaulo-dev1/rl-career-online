'use strict';
// RL Career Hub — Authoritative Online Server (Dedicated or Embedded Room).
//
// Manages:
//   - Accounts (nick#1234), tokens, friends, presence, real RTT ping diagnostics
//   - Server-validated Career Profiles (nick, rlName, equipped career title/tag, achievements, level)
//   - Online Clubs & Friends-in-Roster (crew/mates)
//   - Centralized Rooms, Matchmaking & Authoritative Match State Machine (match-manager.js)
//   - Scrims (simulated, live 1v1..3v3, vs-bots) & Carreira Online leagues (league.js)
//   - Low-latency UDP<->WebSocket Game Relay (/relay) with TCP_NODELAY, anti-bufferbloat
//     drop protection (64 KB cap), and multi-peer support (host + guest + mates).

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { openStore } = require('./store');
const { createLeague } = require('./league');
const { createMatchManager } = require('./match-manager');

const MIN_PLAYERS = 3;
const MAX_PLAYERS = 5;
const TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;
const NICK_RE = /^[A-Za-z0-9_]{3,16}$/;
const HANDLE_RE = /^([A-Za-z0-9_]{3,16})#(\d{4})$/;
const CLUB_NAME_RE = /^[\p{L}\p{N} ._-]{2,24}$/u;
const ABBREV_RE = /^[A-Z0-9]{2,4}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_PENDING_INVITES = 5;
const SCRIM_FORMATS = [3];
const PLAYER_NAME_RE = /^[^\u0000-\u001f<>]{1,24}$/u;
const NATION_RE = /^[\p{L} .'-]{0,24}$/u;
const LIVE_STAGES = ['launching', 'deciding', 'ready', 'hosting', 'joining', 'started', 'left', 'failed'];
const LOGO_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_LOGO_CHARS = 96 * 1024;
const LINK_PORTS = [20000, 40000];
const SERIES_LENGTHS = [1, 3, 5, 7];
const DEFAULT_BEST_OF = 3;
const SIGNAL_KINDS = ['bots', 'tactic', 'timeout', 'addr', 'ping'];
const MAX_SIGNAL_CHARS = 16 * 1024;
const MAX_MATES = 2;
const MAX_PENDING_MATES = 5;
const MATE_ID_BASE = 1000;
// Canonical career title IDs & text validation (prevents forged/malicious tags while supporting
// every official RL Career Hub title id from engine/titles.js and future seasons).
const TITLE_ID_RE = /^[A-Za-z0-9_]{2,60}$/;
const TITLE_CATALOG_RE = /^(RLCS|RLRS|ESL|Season|SSL|GC|Tournament|Regional|Major|Worlds|Wildcard|Career|Champion|Contender|Challenger|Elite|Finalist|S\d+|Title)[A-Za-z0-9_]*$/i;
const TITLE_TEXT_RE = /^[^\u0000-\u001f<>]{1,48}$/u;
const RL_NAME_RE = /^[^\u0000-\u001f]{1,32}$/u;
const RELAY_MAX_BUFFERED = 64 * 1024; // 64 KB cap: drop stale UDP packets instead of building latency
const MAX_ACHIEVEMENTS = 20;

// ---------- helpers ----------
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return new Promise((res, rej) =>
    crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, key) =>
      e ? rej(e) : res(`s1$${salt.toString('hex')}$${key.toString('hex')}`)));
}

function checkPassword(pw, stored) {
  const [v, saltHex, keyHex] = String(stored).split('$');
  if (v !== 's1') return Promise.resolve(false);
  const want = Buffer.from(keyHex, 'hex');
  return new Promise((res) =>
    crypto.scrypt(pw, Buffer.from(saltHex, 'hex'), want.length, { N: 16384, r: 8, p: 1 }, (e, key) =>
      res(!e && crypto.timingSafeEqual(key, want))));
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(lambda, rand) {
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do { k++; p *= rand(); } while (p > L && k < 30);
  return Math.min(k - 1, 9);
}

function activePlayers(club, format) {
  const byId = new Map(club.players.map((p) => [p.id, p]));
  const order = [club.me, ...club.lineup.filter((id) => id !== club.me), ...club.players.map((p) => p.id)];
  return [...new Set(order)].slice(0, format).map((id) => byId.get(id));
}

function simulate(hostClub, guestClub, format, seed) {
  const rand = rng(seed);
  const teams = [activePlayers(hostClub, format), activePlayers(guestClub, format)];
  const str = teams.map((t) => t.reduce((s, p) => s + p.rating, 0) / t.length);
  const lam = [2.4 * Math.exp((str[0] - str[1]) / 14), 2.4 * Math.exp((str[1] - str[0]) / 14)];
  const goals = [poisson(Math.min(lam[0], 7), rand), poisson(Math.min(lam[1], 7), rand)];
  let overtime = false;
  if (goals[0] === goals[1]) {
    overtime = true;
    const pHost = 1 / (1 + Math.exp(-(str[0] - str[1]) / 8));
    goals[rand() < pHost ? 0 : 1] += 1;
  }
  const scorers = [[], []];
  for (const side of [0, 1]) {
    const w = teams[side].map((p) => p.rating * p.rating);
    const total = w.reduce((a, b) => a + b, 0);
    for (let g = 0; g < goals[side]; g++) {
      let r = rand() * total;
      let i = 0;
      while (r > w[i] && i < w.length - 1) { r -= w[i]; i++; }
      scorers[side].push(teams[side][i].name);
    }
  }
  const win = goals[0] > goals[1] ? 0 : 1;
  const tally = {};
  for (const n of scorers[win]) tally[n] = (tally[n] || 0) + 1;
  const mvp = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0] || teams[win][0].name;
  return {
    live: false, hostGoals: goals[0], guestGoals: goals[1], overtime, mvp,
    hostScorers: scorers[0], guestScorers: scorers[1],
    hostLineup: teams[0].map((p) => p.name), guestLineup: teams[1].map((p) => p.name),
    hostStrength: Math.round(str[0] * 10) / 10, guestStrength: Math.round(str[1] * 10) / 10,
  };
}

class ApiError extends Error {
  constructor(code, msg) { super(msg || code); this.code = code; }
}

// ---------- core ----------
function createServer({ dbFile = ':memory:', trustProxy = false, room = false, timeouts = {}, log = () => {} } = {}) {
  const store = openStore(dbFile);
  const { q } = store;
  const sockets = new Map(); // userId -> Set<ws>
  const relays = new Map(); // scrimId -> { host, guest, peers: Map<slotId, ws>, slotByUser: Map<uid, slotId>, stats }
  const hits = new Map(); // ip -> [timestamps]
  const stages = new Map(); // scrimId -> { host: {...}, guest: {...}, 'mate:id': {...} }
  const signals = new Map(); // scrimId -> { host: {kind: data}, guest: {...} }
  const telemetry = new Map(); // userId -> { pingMs, jitterMs, lossPct, updatedAt }
  const idempotency = new Map(); // `${uid}:${reqKey}` -> { at, res }

  const now = () => Date.now();
  const pair = (x, y) => (x < y ? [x, y] : [y, x]);
  const handleOf = (u) => `${u.nick}#${u.tag}`;
  const isOnline = (id) => (sockets.get(id)?.size || 0) > 0;
  const areFriends = (x, y) => q.friendRow.get(...pair(x, y))?.status === 'accepted';

  function push(userId, type, data) {
    const list = sockets.get(userId);
    if (!list || !list.size) return;
    const msg = JSON.stringify({ push: type, data });
    for (const ws of list) {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(msg); } catch { /* closing */ }
      }
    }
  }

  function rateLimited(ip, limit = 20, windowMs = 60000) {
    const t = now();
    const arr = (hits.get(ip) || []).filter((x) => t - x < windowMs);
    arr.push(t);
    hits.set(ip, arr);
    return arr.length > limit;
  }

  function issueToken(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    q.insertToken.run(sha256(token), userId, now() + TOKEN_TTL_MS);
    return token;
  }

  function authUser(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const row = q.tokenUser.get(sha256(token), now());
    return row ? q.userById.get(row.user_id) : null;
  }

  // ---------- Career Profile & Title Validation ----------
  function validTitle(t, pname, strict = false) {
    if (t == null) return undefined;
    const str = (x) => (typeof x === 'string' ? x.trim() : '');
    const [id, text, display] = [str(t?.id), str(t?.text), str(t?.display)];
    if (!TITLE_ID_RE.test(id) || !TITLE_TEXT_RE.test(display) || (text && !TITLE_TEXT_RE.test(text))) {
      throw new ApiError('bad_club', `Título inválido para ${pname}.`);
    }
    if (strict && !TITLE_CATALOG_RE.test(id)) {
      throw new ApiError('bad_profile', `ID de título não reconhecido: ${id}.`);
    }
    const color = typeof t?.color === 'string' && COLOR_RE.test(t.color) ? t.color.toLowerCase() : undefined;
    return { id, text, display, ...(color ? { color } : {}) };
  }

  function validateProfile(raw) {
    if (!raw || typeof raw !== 'object') throw new ApiError('bad_profile', 'Perfil inválido.');
    const rlName = typeof raw.rlName === 'string' ? raw.rlName.trim() : '';
    if (rlName && !RL_NAME_RE.test(rlName)) throw new ApiError('bad_profile', 'Nome no Rocket League inválido.');
    const title = raw.title ? validTitle(raw.title, rlName || 'jogador', true) : null;
    const rawAch = Array.isArray(raw.achievements) ? raw.achievements.slice(0, MAX_ACHIEVEMENTS) : [];
    const achievements = [];
    for (const a of rawAch) {
      if (!a || typeof a !== 'object') continue;
      const id = typeof a.id === 'string' ? a.id.trim() : '';
      const label = typeof a.label === 'string' ? a.label.trim() : '';
      if (!TITLE_ID_RE.test(id) || !TITLE_TEXT_RE.test(label)) continue;
      const year = Number.isInteger(Number(a.year)) ? Math.max(2015, Math.min(2099, Number(a.year))) : null;
      const tier = Number.isInteger(Number(a.tier)) ? Math.max(0, Math.min(20, Number(a.tier))) : 0;
      achievements.push({ id, label, ...(year ? { year } : {}), tier });
    }
    const level = Number.isFinite(Number(raw.level)) ? Math.max(1, Math.min(999, Math.round(Number(raw.level)))) : 1;
    const overall = Number.isFinite(Number(raw.overall)) ? Math.max(1, Math.min(99, Math.round(Number(raw.overall)))) : null;
    const saveName = typeof raw.saveName === 'string' ? raw.saveName.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) : '';
    return { rlName, title, achievements, level, overall, saveName };
  }

  function profileView(userId) {
    const stored = q.profileOf.get(userId) || {};
    const club = clubOf(userId);
    const mePlayer = club?.players?.find((p) => p.id === club.me);
    const net = telemetry.get(userId);
    return {
      rlName: stored.rlName || '',
      title: stored.title || mePlayer?.title || null,
      achievements: Array.isArray(stored.achievements) ? stored.achievements : [],
      level: stored.level || 1,
      overall: stored.overall ?? mePlayer?.rating ?? null,
      saveName: stored.saveName || '',
      pingMs: net?.pingMs ?? null,
      jitterMs: net?.jitterMs ?? null,
    };
  }

  async function register({ nick, password }) {
    if (typeof nick !== 'string' || !NICK_RE.test(nick)) throw new ApiError('bad_nick', 'Nick: 3–16 letras, números ou _.');
    if (typeof password !== 'string' || password.length < 6 || password.length > 72) throw new ApiError('bad_password', 'Senha: 6–72 caracteres.');
    const used = new Set(q.tagsForNick.all(nick.toLowerCase()).map((r) => r.tag));
    if (used.size >= 9000) throw new ApiError('nick_full', 'Esse nick está lotado, escolha outro.');
    let tag;
    do { tag = String(crypto.randomInt(1000, 10000)); } while (used.has(tag));
    const pass = await hashPassword(password);
    const { lastInsertRowid } = q.insertUser.run(nick, nick.toLowerCase(), tag, pass, now());
    const user = q.userById.get(Number(lastInsertRowid));
    if (room) {
      for (const o of q.allUsers.all()) {
        if (o.id === user.id) continue;
        const [a, b] = pair(o.id, user.id);
        q.insertFriend.run(a, b, user.id, now());
        q.acceptFriend.run(a, b);
        push(o.id, 'friends', friendsList(o.id));
      }
    }
    return { token: issueToken(user.id), user };
  }

  async function login({ handle, password }) {
    const m = typeof handle === 'string' && HANDLE_RE.exec(handle.trim());
    if (!m || typeof password !== 'string') throw new ApiError('bad_login', 'Nick#tag ou senha incorretos.');
    const u = q.userByHandle.get(m[1].toLowerCase(), m[2]);
    if (!u || !(await checkPassword(password, u.pass))) throw new ApiError('bad_login', 'Nick#tag ou senha incorretos.');
    q.purgeTokens.run(now());
    return { token: issueToken(u.id), user: { id: u.id, nick: u.nick, tag: u.tag } };
  }

  function friendsList(userId) {
    return q.friendsOf.all(userId, userId, userId).map((f) => {
      const online = f.status === 'accepted' ? isOnline(f.uid) : false;
      const prof = f.status === 'accepted' ? profileView(f.uid) : null;
      return {
        userId: f.uid, nick: f.nick, tag: f.tag, handle: handleOf(f),
        status: f.status === 'accepted' ? 'friend' : f.requester === userId ? 'outgoing' : 'incoming',
        online,
        ...(prof ? { rlName: prof.rlName, title: prof.title, level: prof.level, pingMs: online ? prof.pingMs : null } : {}),
      };
    });
  }

  function validateClub(c, mates = []) {
    if (!c || typeof c !== 'object') throw new ApiError('bad_club', 'Clube inválido.');
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if (!CLUB_NAME_RE.test(name)) throw new ApiError('bad_club', 'Nome do clube: 2–24 caracteres.');
    const abbrev = typeof c.abbrev === 'string' ? c.abbrev.trim().toUpperCase() : '';
    if (!ABBREV_RE.test(abbrev)) throw new ApiError('bad_club', 'Sigla: 2–4 letras/números.');
    if (!Array.isArray(c.colors) || c.colors.length !== 2 || !c.colors.every((x) => COLOR_RE.test(x)))
      throw new ApiError('bad_club', 'Cores inválidas.');
    if (!Array.isArray(c.players) || c.players.length < MIN_PLAYERS || c.players.length > MAX_PLAYERS)
      throw new ApiError('bad_club', `Elenco: ${MIN_PLAYERS}–${MAX_PLAYERS} jogadores.`);
    const players = c.players.map((p, i) => {
      const pname = typeof p?.name === 'string' ? p.name.trim() : '';
      const rating = Number(p?.rating);
      const nation = typeof p?.nation === 'string' ? p.nation.trim() : '';
      if (!PLAYER_NAME_RE.test(pname)) throw new ApiError('bad_club', 'Nome de jogador inválido.');
      if (!Number.isInteger(rating) || rating < 1 || rating > 99) throw new ApiError('bad_club', `Nota inválida para ${pname}.`);
      if (!NATION_RE.test(nation)) throw new ApiError('bad_club', `País inválido para ${pname}.`);
      const title = validTitle(p?.title, pname, false);
      return { id: i + 1, name: pname, rating, nation, ...(title ? { title } : {}) };
    });
    const idOf = new Map(players.map((p) => [p.name.toLowerCase(), p.id]));
    if (idOf.size !== players.length) throw new ApiError('bad_club', 'Jogador repetido.');
    const mateOf = new Map(mates.map((m) => [handleOf(m).toLowerCase(), MATE_ID_BASE + m.member]));
    const named = (n) => (typeof n === 'string' ? idOf.get(n.trim().toLowerCase()) : undefined);
    const token = (n) => named(n) ?? (typeof n === 'string' ? mateOf.get(n.trim().toLowerCase()) : undefined);
    const lineup = Array.isArray(c.lineup) ? c.lineup.map(token) : [];
    if (lineup.length !== 3 || lineup.includes(undefined) || new Set(lineup).size !== 3)
      throw new ApiError('bad_club', 'Escolha 3 titulares do elenco.');
    const me = named(c.me);
    if (!me) throw new ApiError('bad_club', 'Escolha qual jogador é você.');
    const out = { name, abbrev, colors: c.colors.map((x) => x.toLowerCase()), players, lineup, me };
    if (c.logo != null) {
      if (typeof c.logo !== 'string' || c.logo.length > MAX_LOGO_CHARS || !LOGO_RE.test(c.logo)) throw new ApiError('bad_club', 'Logo inválida.');
      out.logo = c.logo;
    }
    return out;
  }

  function clubOf(userId) {
    const row = q.clubOf.get(userId);
    return row ? JSON.parse(row.data) : null;
  }

  const acceptedMates = (ownerId) => q.membersOf.all(ownerId).filter((m) => m.status === 'accepted');

  function clubView(userId) {
    const c = clubOf(userId);
    if (!c) return null;
    const humans = acceptedMates(userId).map((m) => {
      const own = clubOf(m.member);
      const p = own?.players.find((x) => x.id === own.me);
      const prof = profileView(m.member);
      const title = p?.title || prof?.title || undefined;
      return {
        id: MATE_ID_BASE + m.member, name: p?.name || m.nick, rating: p?.rating ?? 50, nation: p?.nation || '',
        ...(title ? { title } : {}), human: { userId: m.member, handle: handleOf(m) },
      };
    });
    const players = [...c.players, ...humans];
    const ids = new Set(players.map((p) => p.id));
    const lineup = c.lineup.filter((id) => ids.has(id));
    for (const p of c.players) if (lineup.length < 3 && !lineup.includes(p.id)) lineup.push(p.id);
    return { ...c, players, lineup };
  }

  function starterMates(club) {
    if (!club) return [];
    return activePlayers(club, 3).filter((p) => p?.human).map((p) => p.human.userId);
  }

  function crewOf(userId) {
    const clubName = (id) => clubOf(id)?.name || null;
    const asMember = q.clubsOfMember.all(userId);
    const owned = q.membersOf.all(userId);
    const of = (rows, key) => rows.map((r) => ({ userId: r[key], handle: handleOf(r), club: key === 'owner' ? clubName(r.owner) : null }));
    return {
      invites: of(asMember.filter((r) => r.status === 'pending'), 'owner'),
      memberOf: of(asMember.filter((r) => r.status === 'accepted'), 'owner')[0] || null,
      sent: of(owned.filter((r) => r.status === 'pending'), 'member'),
      mates: of(owned.filter((r) => r.status === 'accepted'), 'member'),
    };
  }

  function pushCrew(...userIds) {
    for (const id of userIds) push(id, 'crew', { club: lean(clubView(id)), crew: crewOf(id) });
  }

  function lean(club) {
    if (!club) return null;
    const { logo, ...rest } = club;
    return { ...rest, hasLogo: !!logo };
  }

  function placeIn(s, viewer) {
    if (viewer === s.host) return { role: 'host', side: 'host' };
    if (viewer === s.guest) return { role: 'guest', side: 'guest' };
    const m = q.matesOf.all(s.id).find((x) => x.user_id === viewer);
    return m ? { role: 'mate', side: m.side } : null;
  }

  function theirSignals(s, viewer) {
    const x = signals.get(s.id)?.[viewer === s.host ? 'guest' : 'host'];
    return x && Object.keys(x).length ? x : null;
  }

  const vsBots = (s) => s.guest === s.host;
  const isCareer = (s) => s.kind === 'career';

  function scrimView(s, viewer, opts = {}) {
    const host = q.userById.get(s.host);
    const guest = q.userById.get(s.guest);
    const hostProf = profileView(s.host);
    const guestProf = profileView(s.guest);
    const place = placeIn(s, viewer);
    const isSpec = opts.spectator || (!place && matchMgr.isSpectator(s.id, viewer));
    const { role, side } = place || (isSpec ? { role: 'spectator', side: 'spectator' } : { role: 'guest', side: 'guest' });
    const sigs = isSpec ? (signals.get(s.id)?.host || null) : theirSignals(s, viewer);
    return {
      id: s.id, mode: s.mode, format: s.format, status: s.status, vsBots: vsBots(s), career: isCareer(s),
      host: { userId: host.id, nick: host.nick, tag: host.tag, handle: handleOf(host), rlName: hostProf.rlName, title: hostProf.title },
      guest: { userId: guest.id, nick: guest.nick, tag: guest.tag, handle: handleOf(guest), rlName: guestProf.rlName, title: guestProf.title },
      role, side,
      mates: q.matesOf.all(s.id).map((m) => ({ userId: m.user_id, handle: handleOf(m), side: m.side })),
      profiles: Object.fromEntries(scrimUsers(s).map((uid) => {
        const u = q.userById.get(uid);
        return [uid, { userId: uid, nick: u?.nick || '', handle: u ? handleOf(u) : '', ...profileView(uid) }];
      })),
      hostClub: lean(s.host_club ? JSON.parse(s.host_club) : null),
      guestClub: lean(s.guest_club ? JSON.parse(s.guest_club) : null),
      link: s.link ? JSON.parse(s.link) : null,
      result: s.result ? JSON.parse(s.result) : null,
      stages: stages.get(s.id) || null,
      matchState: matchMgr.sessionView(matchMgr.sessions.get(s.id)) || null,
      signals: sigs,
      myReport: isSpec ? null : JSON.parse((side === 'host' ? s.host_report : s.guest_report) || 'null'),
      theirReport: isSpec ? null : JSON.parse((side === 'host' ? s.guest_report : s.host_report) || 'null'),
      created: s.created, updated: s.updated,
    };
  }

  const scrimUsers = (s) => [...new Set([s.host, s.guest, ...q.matesOf.all(s.id).map((m) => m.user_id)])];

  function matesFor(club, host, guest) {
    const ids = starterMates(club);
    if (ids.includes(host) || ids.includes(guest)) throw new ApiError('busy', 'Quem joga num elenco não pode ser o adversário dele. Tire ele dos titulares.');
    return ids;
  }

  function closeRelay(id) {
    const r = relays.get(id);
    if (!r) return;
    r.host?.close(1000, 'scrim over');
    r.guest?.close(1000, 'scrim over');
    if (r.peers) for (const ws of r.peers.values()) ws.close(1000, 'scrim over');
    relays.delete(id);
  }

  function notifyScrim(id) {
    const s = q.scrim.get(id);
    if (!s) return;
    if (s.mode === 'live' && s.status === 'live') {
      matchMgr.startSessionForScrim(s);
    }
    for (const uid of scrimUsers(s)) push(uid, 'scrim', scrimView(s, uid));
    if (isCareer(s)) league.scrimChanged(s);
    if (!['live', 'disputed'].includes(s.status)) {
      stages.delete(id);
      signals.delete(id);
      closeRelay(id);
      matchMgr.closeSession(id, s.status === 'done' ? 'FINISHED' : 'CANCELLED');
    }
  }

  const bestOfOf = (s) => (s.link ? JSON.parse(s.link).bestOf : null) || 1;

  function seriesReport(s, { games, hostGoals, guestGoals, hostWins, guestWins }) {
    const bestOf = bestOfOf(s);
    const need = Math.floor(bestOf / 2) + 1;
    const goals = (x) => Number.isInteger(x) && x >= 0 && x <= 50;
    const list = Array.isArray(games) ? games : hostGoals !== undefined && bestOf === 1 ? [{ hostGoals, guestGoals }] : null;
    if (list) {
      if (list.length < 1 || list.length > bestOf) throw new ApiError('bad_score', 'Número de jogos inválido.');
      let hw = 0;
      let gw = 0;
      const clean = list.map((g) => {
        const h = Number(g?.hostGoals);
        const x = Number(g?.guestGoals);
        if (!goals(h) || !goals(x) || h === x) throw new ApiError('bad_score', 'Placar inválido (sem empate).');
        if (hw === need || gw === need) throw new ApiError('bad_score', 'Jogo depois do fim da série.');
        if (h > x) hw++; else gw++;
        return { hostGoals: h, guestGoals: x };
      });
      if (hw !== need && gw !== need) throw new ApiError('bad_score', 'A série ainda não acabou.');
      return bestOf === 1
        ? { hostWins: hw, guestWins: gw, hostGoals: clean[0].hostGoals, guestGoals: clean[0].guestGoals, games: clean }
        : { hostWins: hw, guestWins: gw, hostGoals: hw, guestGoals: gw, games: clean };
    }
    const hw = Number(hostWins);
    const gw = Number(guestWins);
    if (bestOf === 1 || ![hw, gw].every((x) => Number.isInteger(x) && x >= 0) || Math.max(hw, gw) !== need || Math.min(hw, gw) >= need)
      throw new ApiError('bad_score', `Placar da série inválido (MD${bestOf}: quem vence tem ${need}).`);
    return { hostWins: hw, guestWins: gw, hostGoals: hw, guestGoals: gw };
  }
  const reportKey = (r) => (r ? `${r.hostGoals}-${r.guestGoals}` : null);

  function settleSeries(scrimId, games) {
    const s = q.scrim.get(Number(scrimId));
    if (!s || !['live', 'disputed'].includes(s.status)) return;
    try {
      const rep = seriesReport(s, { games });
      const repJson = JSON.stringify(rep);
      const result = JSON.stringify({ live: true, bestOf: bestOfOf(s), ...rep, ...(vsBots(s) ? { vsBots: true } : {}) });
      q.setScrim.run('done', null, result, repJson, repJson, now(), s.id);
      notifyScrim(s.id);
    } catch { /* wait for manual/owner report */ }
  }

  function scrimFor(userId, id, { mates = false } = {}) {
    const s = q.scrim.get(Number(id));
    const place = s && placeIn(s, userId);
    if (!place || (place.role === 'mate' && !mates)) throw new ApiError('not_found', 'Scrim não encontrada.');
    return s;
  }

  function openInvite(host, guest, club, mode, fmt, games, kind = 'scrim') {
    const mates = matesFor(club, host, guest);
    const career = kind === 'career';
    if (q.activeBetween.get(host, guest, guest, host, kind)) throw new ApiError('busy', career ? 'Já existe um jogo da Carreira Online aberto com esse amigo.' : 'Já existe uma scrim aberta com esse amigo.');
    if (q.pendingBy.get(host, kind).n >= MAX_PENDING_INVITES) throw new ApiError('busy', 'Convites demais pendentes.');
    const t = now();
    const link = mode === 'live'
      ? JSON.stringify({ port: crypto.randomInt(LINK_PORTS[0], LINK_PORTS[1]), password: crypto.randomBytes(9).toString('base64url'), bestOf: games })
      : null;
    const { lastInsertRowid } = q.insertScrim.run(host, guest, mode, fmt, JSON.stringify(club), link, t, t, kind);
    const id = Number(lastInsertRowid);
    for (const m of mates) q.insertMate.run(id, m, 'host');
    notifyScrim(id);
    return id;
  }

  function openBotsScrim(host, club, team, games, kind = 'scrim') {
    if (!team || typeof team !== 'object' || !Array.isArray(team.players) || team.players.length !== 3)
      throw new ApiError('bad_club', 'O time de bots precisa de 3 jogadores.');
    const bots = { ...validateClub(team), bots: true };
    const mates = matesFor(club, host, host);
    if (q.activeBetween.get(host, host, host, host, kind)) {
      throw new ApiError('busy', kind === 'career' ? 'Você já tem um jogo da Carreira Online contra bots aberto.' : 'Você já tem uma partida contra bots aberta.');
    }
    const t = now();
    const link = JSON.stringify({ port: 0, password: '', bestOf: games });
    const { lastInsertRowid } = q.insertScrim.run(host, host, 'live', SCRIM_FORMATS[0], JSON.stringify(club), link, t, t, kind);
    const id = Number(lastInsertRowid);
    for (const m of mates) q.insertMate.run(id, m, 'host');
    q.setScrim.run('live', JSON.stringify(bots), null, null, null, t, id);
    notifyScrim(id);
    return id;
  }

  function cancelScrim(id) {
    const s = q.scrim.get(id);
    if (!s || !['invited', 'live', 'disputed'].includes(s.status)) return;
    q.setScrim.run('cancelled', null, null, s.host_report, s.guest_report, now(), s.id);
    notifyScrim(s.id);
  }

  const matchMgr = createMatchManager({
    q, ApiError, now, push, handleOf, isOnline, profileView, clubView, lean,
    openInvite, openBotsScrim, cancelScrim, scrimUsers, settleSeries, scrimView, timeouts,
  });

  const league = createLeague({
    q, ApiError, now, push, handleOf, validateClub, simulate,
    ownClub: (uid) => {
      const c = clubOf(uid);
      if (!c) return null;
      const ids = new Set(c.players.map((p) => p.id));
      const lineup = c.lineup.filter((id) => ids.has(id));
      for (const p of c.players) if (lineup.length < 3 && !lineup.includes(p.id)) lineup.push(p.id);
      return { ...c, lineup };
    },
    checkPlayer: (name, nation) => {
      const n = typeof name === 'string' ? name.trim() : '';
      const c = typeof nation === 'string' ? nation.trim() : '';
      if (n.length < 2 || !PLAYER_NAME_RE.test(n)) throw new ApiError('bad_player', 'Nome do jogador: 2–24 caracteres.');
      if (!NATION_RE.test(c)) throw new ApiError('bad_player', 'País inválido.');
      return { name: n, nation: c };
    },
    checkLogo: (logo) => {
      if (logo == null) return null;
      if (typeof logo !== 'string' || logo.length > MAX_LOGO_CHARS || !LOGO_RE.test(logo)) throw new ApiError('bad_club', 'Logo inválida.');
      return logo;
    },
    openBotsScrim: (host, club, team, games) => openBotsScrim(host, club, team, games, 'career'),
    openLiveInvite: (host, guest, club, games) => openInvite(host, guest, club, 'live', SCRIM_FORMATS[0], games, 'career'),
    cancelScrim,
  });

  // ---- WS commands ----
  const commands = {
    me: (u) => ({ user: u, profile: profileView(u.id), club: lean(clubView(u.id)), crew: crewOf(u.id), room: matchMgr.commands['room.current'](u) }),
    // Server-validated career profile sync (nick, rlName, equipped title/tag, achievements, level).
    'profile.sync': (u, args) => {
      const prev = q.profileOf.get(u.id) || {};
      const clean = validateProfile(args);
      const merged = {
        ...prev,
        ...clean,
        rlName: clean.rlName || prev.rlName || '',
      };
      q.upsertProfile.run(u.id, merged, now());
      setPresence(u.id);
      // Propagate updated identity/title to any active match session.
      for (const sess of matchMgr.sessions.values()) {
        const p = sess.participants.get(u.id);
        if (p) {
          if (merged.rlName) p.rlName = merged.rlName;
          if (merged.title) p.title = merged.title;
          p.achievements = merged.achievements;
          p.level = merged.level;
        }
      }
      return profileView(u.id);
    },
    'profile.get': (u, { userId } = {}) => {
      const id = Number(userId) || u.id;
      const target = q.userById.get(id);
      if (!target) throw new ApiError('not_found', 'Jogador não encontrado.');
      return { user: target, handle: handleOf(target), online: isOnline(id), ...profileView(id) };
    },
    // Real latency measurement RPC (echoes client timestamp immediately + stores measured RTT/jitter).
    'net.ping': (u, { t, rttMs, jitterMs, lossPct } = {}) => {
      if (typeof rttMs === 'number' && Number.isFinite(rttMs)) {
        telemetry.set(u.id, {
          pingMs: Math.max(0, Math.min(9999, Math.round(rttMs))),
          jitterMs: typeof jitterMs === 'number' && Number.isFinite(jitterMs) ? Math.max(0, Math.round(jitterMs)) : 0,
          lossPct: typeof lossPct === 'number' && Number.isFinite(lossPct) ? Math.max(0, Math.min(100, Number(lossPct))) : 0,
          updatedAt: now(),
        });
      }
      return { t: Number(t) || 0, serverTs: now() };
    },
    'net.stats': (u) => {
      const onlineUsers = [...sockets.entries()].filter(([, set]) => set.size > 0).length;
      const relayStats = [...relays.entries()].map(([scrimId, r]) => ({ scrimId, ...(r.stats || {}) }));
      return {
        mode: room ? 'room' : 'dedicated',
        onlineUsers,
        activeRooms: matchMgr.rooms.size,
        activeSessions: matchMgr.sessions.size,
        myNet: telemetry.get(u.id) || null,
        relays: relayStats,
      };
    },
    'friends.list': (u) => friendsList(u.id),
    'friends.request': (u, { handle }) => {
      const m = typeof handle === 'string' && HANDLE_RE.exec(handle.trim());
      if (!m) throw new ApiError('bad_handle', 'Use o formato nick#1234.');
      const t = q.userByHandle.get(m[1].toLowerCase(), m[2]);
      if (!t) throw new ApiError('not_found', 'Jogador não encontrado.');
      if (t.id === u.id) throw new ApiError('self', 'Você não pode adicionar a si mesmo.');
      const [a, b] = pair(u.id, t.id);
      const row = q.friendRow.get(a, b);
      if (row?.status === 'accepted') throw new ApiError('already', 'Vocês já são amigos.');
      if (row && row.requester === u.id) throw new ApiError('already', 'Pedido já enviado.');
      if (row) q.acceptFriend.run(a, b);
      else q.insertFriend.run(a, b, u.id, now());
      push(t.id, 'friends', friendsList(t.id));
      return friendsList(u.id);
    },
    'friends.respond': (u, { userId, accept }) => {
      const [a, b] = pair(u.id, Number(userId));
      const row = q.friendRow.get(a, b);
      if (!row || row.status !== 'pending' || row.requester === u.id) throw new ApiError('not_found', 'Pedido não encontrado.');
      if (accept === true) q.acceptFriend.run(a, b); else q.deleteFriend.run(a, b);
      push(Number(userId), 'friends', friendsList(Number(userId)));
      return friendsList(u.id);
    },
    'friends.remove': (u, { userId }) => {
      const other = Number(userId);
      q.deleteFriend.run(...pair(u.id, other));
      const inClub = q.memberRow.get(u.id, other) || q.memberRow.get(other, u.id);
      q.deleteMember.run(u.id, other);
      q.deleteMember.run(other, u.id);
      if (inClub) pushCrew(u.id, other);
      push(other, 'friends', friendsList(other));
      return friendsList(u.id);
    },
    'club.save': (u, { club }) => {
      const c = validateClub(club, acceptedMates(u.id));
      q.upsertClub.run(u.id, JSON.stringify(c), now());
      // Keep profile's equipped career title in sync with club's "me" player title.
      const mePlayer = c.players.find((p) => p.id === c.me);
      if (mePlayer?.title) {
        const prev = q.profileOf.get(u.id) || {};
        q.upsertProfile.run(u.id, { ...prev, title: mePlayer.title, overall: mePlayer.rating }, now());
      }
      return lean(clubView(u.id));
    },
    'club.invite': (u, { userId }) => {
      const id = Number(userId);
      if (!areFriends(u.id, id)) throw new ApiError('forbidden', 'Só dá pra chamar amigos pro elenco.');
      if (!clubOf(u.id)) throw new ApiError('no_club', 'Monte seu clube primeiro.');
      if (q.memberRow.get(u.id, id)) throw new ApiError('already', 'Esse amigo já foi chamado.');
      const mine = q.membersOf.all(u.id);
      if (mine.filter((m) => m.status === 'accepted').length >= MAX_MATES) throw new ApiError('full', `No máximo ${MAX_MATES} amigos no elenco.`);
      if (mine.filter((m) => m.status === 'pending').length >= MAX_PENDING_MATES) throw new ApiError('busy', 'Convites demais pendentes.');
      if (q.clubsOfMember.all(id).some((m) => m.status === 'accepted')) throw new ApiError('busy', 'Esse amigo já joga em outro elenco.');
      q.insertMember.run(u.id, id, now());
      pushCrew(id);
      return { club: lean(clubView(u.id)), crew: crewOf(u.id) };
    },
    'club.respond': (u, { ownerId, accept }) => {
      const owner = Number(ownerId);
      const row = q.memberRow.get(owner, u.id);
      if (!row || row.status !== 'pending') throw new ApiError('not_found', 'Convite não encontrado.');
      if (accept !== true) {
        q.deleteMember.run(owner, u.id);
      } else {
        if (!areFriends(u.id, owner)) throw new ApiError('forbidden', 'Vocês não são mais amigos.');
        if (q.clubsOfMember.all(u.id).some((m) => m.status === 'accepted')) throw new ApiError('busy', 'Você já joga em outro elenco. Saia dele primeiro.');
        if (acceptedMates(owner).length >= MAX_MATES) throw new ApiError('full', 'O elenco desse amigo já está cheio.');
        q.acceptMember.run(owner, u.id);
        q.dropOtherInvites.run(u.id, owner);
      }
      pushCrew(owner);
      return { club: lean(clubView(u.id)), crew: crewOf(u.id) };
    },
    'club.remove': (u, { userId }) => {
      q.deleteMember.run(u.id, Number(userId));
      pushCrew(Number(userId));
      return { club: lean(clubView(u.id)), crew: crewOf(u.id) };
    },
    'club.leave': (u, { ownerId }) => {
      q.deleteMember.run(Number(ownerId), u.id);
      pushCrew(Number(ownerId));
      return { club: lean(clubView(u.id)), crew: crewOf(u.id) };
    },
    'club.logo': (u, { userId }) => {
      const id = Number(userId);
      if (id !== u.id && !areFriends(u.id, id)) throw new ApiError('forbidden', 'Só amigos.');
      return clubOf(id)?.logo || null;
    },
    'club.of': (u, { userId }) => {
      const id = Number(userId);
      if (id !== u.id && !areFriends(u.id, id)) throw new ApiError('forbidden', 'Só amigos.');
      return lean(clubView(id));
    },
    'scrim.invite': (u, { userId, mode, format, bestOf }) => {
      const guest = Number(userId);
      if (!areFriends(u.id, guest)) throw new ApiError('forbidden', 'Só dá pra convidar amigos.');
      if (!['sim', 'live'].includes(mode)) throw new ApiError('bad_mode', 'Modo inválido.');
      const fmt = Number(format);
      if (!SCRIM_FORMATS.includes(fmt)) throw new ApiError('bad_format', 'Por enquanto as scrims são só 3v3.');
      const games = bestOf === undefined ? DEFAULT_BEST_OF : Number(bestOf);
      if (mode === 'live' && !SERIES_LENGTHS.includes(games)) throw new ApiError('bad_series', 'Série inválida: MD1, MD3, MD5 ou MD7.');
      const club = clubView(u.id);
      if (!club) throw new ApiError('no_club', 'Monte seu clube primeiro.');
      return scrimView(q.scrim.get(openInvite(u.id, guest, club, mode, fmt, games)), u.id);
    },
    'scrim.bots': (u, { team, bestOf }) => {
      const games = bestOf === undefined ? DEFAULT_BEST_OF : Number(bestOf);
      if (!SERIES_LENGTHS.includes(games)) throw new ApiError('bad_series', 'Série inválida: MD1, MD3, MD5 ou MD7.');
      const club = clubView(u.id);
      if (!club) throw new ApiError('no_club', 'Monte seu clube primeiro.');
      return scrimView(q.scrim.get(openBotsScrim(u.id, club, team, games)), u.id);
    },
    'scrim.respond': (u, { scrimId, accept }) => {
      const s = scrimFor(u.id, scrimId);
      if (s.guest !== u.id || s.status !== 'invited') throw new ApiError('bad_state', 'Convite não está aberto.');
      if (accept !== true) {
        q.setScrim.run('declined', null, null, null, null, now(), s.id);
      } else {
        const club = isCareer(s) ? league.clubForScrim(s.id, u.id) : clubView(u.id);
        if (!club) throw new ApiError('no_club', isCareer(s) ? 'Seu clube não está nesse jogo da Carreira Online.' : 'Monte seu clube primeiro.');
        for (const id of matesFor(club, s.host, s.guest)) q.insertMate.run(s.id, id, 'guest');
        if (s.mode === 'sim') {
          const result = simulate(JSON.parse(s.host_club), club, s.format, (s.id * 2654435761 + s.created) >>> 0);
          q.setScrim.run('done', JSON.stringify(club), JSON.stringify(result), null, null, now(), s.id);
        } else {
          q.setScrim.run('live', JSON.stringify(club), null, null, null, now(), s.id);
        }
      }
      notifyScrim(s.id);
      return scrimView(q.scrim.get(s.id), u.id);
    },
    'scrim.cancel': (u, { scrimId }) => {
      const s = scrimFor(u.id, scrimId);
      if (!['invited', 'live', 'disputed'].includes(s.status)) throw new ApiError('bad_state', 'Scrim já encerrada.');
      q.setScrim.run('cancelled', null, null, s.host_report, s.guest_report, now(), s.id);
      notifyScrim(s.id);
      return scrimView(q.scrim.get(s.id), u.id);
    },
    'scrim.report': (u, args) => {
      const s = scrimFor(u.id, args?.scrimId);
      if (!['live', 'disputed'].includes(s.status)) throw new ApiError('bad_state', 'Scrim não está ao vivo.');
      const rep = JSON.stringify(seriesReport(s, args || {}));
      const hostRep = s.host === u.id ? rep : s.host_report;
      const guestRep = s.guest === u.id ? rep : s.guest_report;
      let status = 'live';
      let result = null;
      if (vsBots(s)) {
        status = 'done';
        result = JSON.stringify({ live: true, bestOf: bestOfOf(s), ...JSON.parse(rep), vsBots: true });
      } else if (hostRep && guestRep) {
        const [hr, gr] = [JSON.parse(hostRep), JSON.parse(guestRep)];
        if (reportKey(hr) === reportKey(gr)) {
          status = 'done';
          result = JSON.stringify({ live: true, bestOf: bestOfOf(s), ...hr, games: hr.games || gr.games || null });
        } else status = 'disputed';
      }
      q.setScrim.run(status, null, result, hostRep, guestRep, now(), s.id);
      notifyScrim(s.id);
      return scrimView(q.scrim.get(s.id), u.id);
    },
    'scrim.logos': (u, { scrimId }) => {
      const s = q.scrim.get(Number(scrimId));
      const allowed = s && (placeIn(s, u.id) || matchMgr.isSpectator(s.id, u.id));
      if (!allowed) throw new ApiError('not_found', 'Scrim não encontrada.');
      const logo = (raw) => (raw ? JSON.parse(raw).logo || null : null);
      return { host: logo(s.host_club), guest: logo(s.guest_club) };
    },
    // Preserves previously reported rlName (never wipes it on transient empty reads) and
    // syncs into the authoritative match state machine.
    'scrim.stage': (u, { scrimId, stage, msg, game, name }) => {
      const s = scrimFor(u.id, scrimId, { mates: true });
      if (s.mode !== 'live' || !['live', 'disputed'].includes(s.status)) throw new ApiError('bad_state', 'Scrim não está ao vivo.');
      if (!LIVE_STAGES.includes(stage)) throw new ApiError('bad_stage', 'Etapa inválida.');
      const place = placeIn(s, u.id);
      const key = place.role === 'mate' ? `mate:${u.id}` : place.role;
      const cur = { ...(stages.get(s.id) || {}) };
      const prev = cur[key] || {};
      const n = Number(game);
      const gameNum = Number.isInteger(n) && n >= 1 && n <= 7 ? n : (prev.game || 1);
      const cleanName = typeof name === 'string' && RL_NAME_RE.test(name.trim()) ? name.trim() : null;
      const resolvedName = cleanName || prev.name || profileView(u.id).rlName || undefined;
      cur[key] = {
        stage,
        msg: typeof msg === 'string' ? msg.slice(0, 200) : '',
        game: gameNum,
        at: now(),
        ...(resolvedName ? { name: resolvedName } : {}),
      };
      if (cleanName) {
        const prof = q.profileOf.get(u.id) || {};
        if (prof.rlName !== cleanName) q.upsertProfile.run(u.id, { ...prof, rlName: cleanName }, now());
      }
      if (place.role === 'mate') {
        cur[key].side = place.side;
        cur[key].handle = handleOf(u);
      }
      stages.set(s.id, cur);
      // Mirror into authoritative match session so legacy & new clients stay 100% consistent.
      try {
        matchMgr.updateParticipant(s.id, u.id, {
          game: gameNum,
          stage,
          msg: cur[key].msg,
          rlName: resolvedName,
          gameOpen: ['deciding', 'ready', 'hosting', 'joining', 'started', 'left'].includes(stage),
          ready: ['ready', 'hosting', 'joining', 'started'].includes(stage),
          hosting: stage === 'hosting' || (place.role === 'host' && stage === 'started'),
          seated: stage === 'started' || (place.role === 'host' && stage === 'hosting'),
          loaded: stage === 'started',
        });
      } catch { /* session might be terminal */ }
      const data = { scrimId: s.id, stages: cur };
      const targets = new Set([...scrimUsers(s), ...matchMgr.spectatorsOf(s.id)]);
      for (const uid of targets) push(uid, 'scrimStage', data);
      return data;
    },
    'scrim.signal': (u, { scrimId, kind, data }) => {
      const s = scrimFor(u.id, scrimId);
      if (s.mode !== 'live' || !['live', 'disputed'].includes(s.status)) throw new ApiError('bad_state', 'Scrim não está ao vivo.');
      if (!SIGNAL_KINDS.includes(kind)) throw new ApiError('bad_signal', 'Sinal inválido.');
      const json = JSON.stringify(data ?? null);
      if (json.length > MAX_SIGNAL_CHARS) throw new ApiError('bad_signal', 'Sinal grande demais.');
      const role = s.host === u.id ? 'host' : 'guest';
      const cur = signals.get(s.id) || { host: {}, guest: {} };
      cur[role] = { ...cur[role], [kind]: JSON.parse(json) };
      signals.set(s.id, cur);
      if (kind === 'addr' && role === 'host' && Array.isArray(cur[role].addr?.addrs)) {
        try { matchMgr.updateParticipant(s.id, u.id, { hostAddrs: cur[role].addr.addrs }); } catch { /* ignore */ }
      }
      const to = role === 'host'
        ? [...new Set([...scrimUsers(s).filter((id) => id !== s.host), ...matchMgr.spectatorsOf(s.id)])]
        : [s.host];
      for (const id of to) push(id, 'scrimSignal', { scrimId: s.id, from: role, kind, data: cur[role][kind] });
      return { ok: true };
    },
    'scrim.list': (u) => q.scrimsOf.all(u.id, u.id, u.id).map((s) => scrimView(s, u.id)),
    ...matchMgr.commands,
    ...league.commands,
  };

  // ---- HTTP ----
  function clientIp(req) {
    if (trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
    return req.socket.remoteAddress || '?';
  }

  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (c) => {
        data += c;
        if (data.length > 4096) { reject(new ApiError('too_large')); req.destroy(); }
      });
      req.on('end', () => {
        try { resolve(JSON.parse(data || '{}')); } catch { reject(new ApiError('bad_json')); }
      });
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, {
          ok: true,
          mode: room ? 'room' : 'dedicated',
          version: '2.0.0',
          onlineUsers: [...sockets.entries()].filter(([, set]) => set.size > 0).length,
          rooms: matchMgr.rooms.size,
          uptimeSec: Math.round(process.uptime()),
        });
      }
      if (req.method === 'POST' && (url.pathname === '/api/register' || url.pathname === '/api/login')) {
        if (rateLimited(clientIp(req))) return send(res, 429, { ok: false, error: 'rate_limited', msg: 'Muitas tentativas, espere um minuto.' });
        const body = await readJson(req);
        const out = url.pathname === '/api/register' ? await register(body) : await login(body);
        return send(res, 200, { ok: true, data: out });
      }
      if (req.method === 'POST' && url.pathname === '/api/logout') {
        const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
        q.deleteToken.run(sha256(token));
        return send(res, 200, { ok: true });
      }
      send(res, 404, { ok: false, error: 'not_found' });
    } catch (e) {
      if (e instanceof ApiError) return send(res, 400, { ok: false, error: e.code, msg: e.message });
      log('http error', e);
      send(res, 500, { ok: false, error: 'server', msg: 'Erro no servidor.' });
    }
  });

  // ---- WebSockets: /ws (control) and /relay (low-latency game traffic) ----
  const wssCtl = new WebSocketServer({ noServer: true, maxPayload: MAX_LOGO_CHARS + 16 * 1024, perMessageDeflate: false });
  const wssRelay = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024, perMessageDeflate: false });

  server.on('upgrade', (req, socket, head) => {
    // CRITICAL FOR LATENCY: disable TCP Nagle algorithm immediately on every socket.
    try { socket.setNoDelay(true); socket.setKeepAlive(true, 15000); } catch { /* ignore */ }
    const url = new URL(req.url, 'http://x');
    const user = authUser(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    if (url.pathname === '/ws') return wssCtl.handleUpgrade(req, socket, head, (ws) => onControl(ws, user));
    if (url.pathname === '/relay') {
      const s = q.scrim.get(Number(url.searchParams.get('scrim')));
      const link = s?.link ? JSON.parse(s.link) : null;
      const given = Buffer.from(String(url.searchParams.get('key') || ''));
      const keyOk = !!link && link.password && given.length === Buffer.byteLength(link.password) && crypto.timingSafeEqual(given, Buffer.from(link.password));
      const participant = s && (placeIn(s, user.id) || (matchMgr.isSpectator(s.id, user.id) ? { role: 'spectator', side: 'spectator' } : null));
      if (!s || !['live', 'disputed'].includes(s.status) || !participant || !keyOk) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        return socket.destroy();
      }
      const mux = url.searchParams.get('mux') === '1';
      return wssRelay.handleUpgrade(req, socket, head, (ws) => onRelay(ws, user, s, participant, mux));
    }
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  function setPresence(userId) {
    for (const f of friendsList(userId)) if (f.status === 'friend') push(f.userId, 'friends', friendsList(f.userId));
  }

  function onControl(ws, user) {
    const wasOnline = isOnline(user.id);
    if (!sockets.has(user.id)) sockets.set(user.id, new Set());
    sockets.get(user.id).add(ws);
    if (!wasOnline) {
      setPresence(user.id);
      matchMgr.onUserOnline(user.id);
    }
    let tokens = 120; // generous burst budget for sync + real-time match state transitions
    const refill = setInterval(() => { tokens = 120; }, 1000);
    refill.unref?.();
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', async (raw, isBinary) => {
      let msg;
      try { msg = isBinary ? null : JSON.parse(String(raw)); } catch { msg = null; }
      if (!msg || typeof msg.t !== 'string') return;
      // Fast-path ping and critical match lifecycle transitions never burn rate-limit tokens.
      if (!['net.ping', 'match.ready', 'match.gameEnd', 'match.cleaned'].includes(msg.t) && --tokens < 0) {
        return ws.send(JSON.stringify({ re: msg.id, ok: false, error: 'rate_limited', msg: 'Calma!' }));
      }
      const fn = Object.hasOwn(commands, msg.t) ? commands[msg.t] : null;
      if (!fn) return ws.send(JSON.stringify({ re: msg.id, ok: false, error: 'unknown', msg: 'Comando desconhecido.' }));
      // Optional idempotency guard against duplicate clicks / retried packets.
      const idemKey = typeof msg.reqKey === 'string' && msg.reqKey.length <= 64 ? `${user.id}:${msg.t}:${msg.reqKey}` : null;
      if (idemKey && idempotency.has(idemKey)) {
        const cached = idempotency.get(idemKey);
        return ws.send(JSON.stringify({ re: msg.id, ...cached.res }));
      }
      try {
        const data = await fn(user, msg.args && typeof msg.args === 'object' ? msg.args : {});
        const res = { ok: true, data };
        if (idemKey) idempotency.set(idemKey, { at: now(), res });
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ re: msg.id, ...res }));
      } catch (e) {
        if (!(e instanceof ApiError)) log('ws error', msg.t, e);
        const res = { ok: false, error: e.code || 'server', msg: e instanceof ApiError ? e.message : 'Erro no servidor.' };
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ re: msg.id, ...res }));
      }
    });
    ws.on('close', () => {
      clearInterval(refill);
      const set = sockets.get(user.id);
      set?.delete(ws);
      if (set && set.size === 0) sockets.delete(user.id);
      if (!closing && !isOnline(user.id)) {
        setPresence(user.id);
        matchMgr.onUserOffline(user.id);
      }
    });
    ws.send(JSON.stringify({
      push: 'hello',
      data: {
        user,
        profile: profileView(user.id),
        friends: friendsList(user.id),
        room: matchMgr.commands['room.current'](user),
        liveMatches: matchMgr.listLiveMatches(),
        serverMode: room ? 'room' : 'dedicated',
        serverTs: now(),
      },
    }));
  }

  // Low-latency Game Relay:
  //   - Supports 1v1 raw binary mode (legacy/default: host <-> guest zero overhead)
  //   - Supports multi-peer multiplexed mode (?mux=1: host <-> guest & all mates, 1-byte slot header)
  //   - Anti-bufferbloat drop protection at 64 KB + real ping echo + packet/drop stats.
  function onRelay(ws, user, s, participant, mux) {
    if (!relays.has(s.id)) {
      relays.set(s.id, {
        host: null,
        guest: null,
        hostMux: false,
        peers: new Map(), // slotId (1..255) -> ws
        slotByUser: new Map(), // userId -> slotId
        nextSlot: 1,
        stats: { rx: 0, tx: 0, dropped: 0 },
      });
    }
    const r = relays.get(s.id);
    const isHost = participant.role === 'host';
    let mySlot = 0;

    if (isHost) {
      r.host?.close(4000, 'replaced');
      r.host = ws;
      r.hostMux = mux;
    } else {
      mySlot = r.slotByUser.get(user.id) || r.nextSlot++;
      r.slotByUser.set(user.id, mySlot);
      const prev = r.peers.get(mySlot);
      if (prev && prev !== ws) prev.close(4000, 'replaced');
      r.peers.set(mySlot, ws);
      if (participant.role === 'guest') r.guest = ws;
    }

    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    const announce = () => {
      const peerCount = r.peers.size;
      if (r.host?.readyState === WebSocket.OPEN) {
        r.host.send(JSON.stringify({ peer: peerCount > 0, peers: peerCount, stats: r.stats }));
      }
      for (const [slot, peerWs] of r.peers) {
        if (peerWs.readyState === WebSocket.OPEN) {
          peerWs.send(JSON.stringify({ peer: !!r.host, slot, peers: peerCount }));
        }
      }
    };
    announce();

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        // Handle real-time relay RTT probe: {"ping": clientMs} -> {"pong": clientMs, "serverTs": ...}
        try {
          const j = JSON.parse(String(data));
          if (typeof j.ping === 'number' && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ pong: j.ping, serverTs: now() }));
          }
        } catch { /* ignore */ }
        return;
      }
      r.stats.rx++;
      if (isHost) {
        if (r.hostMux) {
          if (data.length < 2) return;
          const slot = data[0];
          const target = r.peers.get(slot);
          if (target?.readyState === WebSocket.OPEN) {
            if (target.bufferedAmount < RELAY_MAX_BUFFERED) {
              target.send(data.subarray(1), { binary: true });
              r.stats.tx++;
            } else r.stats.dropped++;
          }
        } else {
          const target = r.guest || r.peers.values().next().value;
          if (target?.readyState === WebSocket.OPEN) {
            if (target.bufferedAmount < RELAY_MAX_BUFFERED) {
              target.send(data, { binary: true });
              r.stats.tx++;
            } else r.stats.dropped++;
          }
        }
      } else {
        const hostWs = r.host;
        if (hostWs?.readyState === WebSocket.OPEN) {
          if (hostWs.bufferedAmount < RELAY_MAX_BUFFERED) {
            if (r.hostMux) {
              const framed = Buffer.allocUnsafe(data.length + 1);
              framed[0] = mySlot;
              data.copy(framed, 1);
              hostWs.send(framed, { binary: true });
            } else {
              hostWs.send(data, { binary: true });
            }
            r.stats.tx++;
          } else r.stats.dropped++;
        }
      }
    });

    ws.on('close', () => {
      if (isHost) {
        if (r.host === ws) r.host = null;
      } else {
        if (r.peers.get(mySlot) === ws) r.peers.delete(mySlot);
        if (r.guest === ws) r.guest = null;
      }
      if (!r.host && r.peers.size === 0) relays.delete(s.id);
      else announce();
    });
  }

  // Heartbeat + Match/Session Sweeper
  const heartbeat = setInterval(() => {
    for (const wss of [wssCtl, wssRelay]) {
      for (const ws of wss.clients) {
        if (!ws.isAlive) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch { ws.terminate(); }
      }
    }
    const t = now();
    for (const [ip, arr] of hits) if (!arr.some((x) => t - x < 60000)) hits.delete(ip);
    for (const [k, v] of idempotency) if (t - v.at > 30000) idempotency.delete(k);
    matchMgr.sweep();
  }, 15000);
  heartbeat.unref?.();

  let closing = false;
  server.on('close', () => {
    closing = true;
    clearInterval(heartbeat);
    for (const wss of [wssCtl, wssRelay]) for (const ws of wss.clients) ws.terminate();
    store.close();
  });

  return { server, store, simulate, commands, matchMgr };
}

module.exports = { createServer, simulate };

if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'var');
  const { server } = createServer({
    dbFile: path.join(dataDir, 'online.json'),
    trustProxy: process.env.TRUST_PROXY === '1',
    room: process.env.ROOM_MODE === '1',
    log: (...a) => console.error(...a),
  });
  const port = Number(process.env.PORT) || 8787;
  const host = process.env.HOST || undefined;
  server.listen(port, host, () => console.log(`RL Career Online dedicated server on ${host || '*'}:${port}`));
}
