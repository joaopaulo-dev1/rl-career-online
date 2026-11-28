'use strict';
// RL Career Hub — Online server.
// Accounts (nick#1234), friends, online clubs (brought over from a career save),
// scrims (simulated or live) and a game-traffic relay so two players can play a
// LAN match through the internet without port forwarding and without touching
// Epic's matchmaking servers. For live scrims it also passes each side's launch
// stage to the other, so the two Hubs can open the game, host, join and start
// the match in step. Each live invite gets its own random port and password, which
// both Hubs use on their own: the port the guest's game connects to locally and the
// key the relay asks for. A live scrim is one game or a series (MD3, MD5, MD7); the
// Hubs also pass each other, through here, what the host needs to build the guest's
// bots and the guest's tactics button.

const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { openStore } = require('./store');
const { createLeague } = require('./league');

const MIN_PLAYERS = 3;
const MAX_PLAYERS = 5;
const TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;
const NICK_RE = /^[A-Za-z0-9_]{3,16}$/;
const HANDLE_RE = /^([A-Za-z0-9_]{3,16})#(\d{4})$/;
const CLUB_NAME_RE = /^[\p{L}\p{N} ._-]{2,24}$/u;
const ABBREV_RE = /^[A-Z0-9]{2,4}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_PENDING_INVITES = 5;
const SCRIM_FORMATS = [3]; // only 3v3 for now
const PLAYER_NAME_RE = /^[^\u0000-\u001f<>]{1,24}$/u;
const NATION_RE = /^[\p{L} .'-]{0,24}$/u;
// Live scrim launch stages, in order. 'deciding': the game is open and the player is
// asked whether he goes into the match now (he may be changing his car preset first).
// 'failed' can come from either side at any time.
const LIVE_STAGES = ['launching', 'deciding', 'ready', 'hosting', 'joining', 'started', 'failed'];
// Club crest, as the Hub exports it from the career save: a small PNG.
const LOGO_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_LOGO_CHARS = 96 * 1024;
const LINK_PORTS = [20000, 40000]; // the guest's local join port is picked in this range
const SERIES_LENGTHS = [1, 3, 5, 7]; // live scrims: games in the series (best of)
const DEFAULT_BEST_OF = 3;
// What one Hub may pass the other during a live scrim (the latest of each kind is kept).
const SIGNAL_KINDS = ['bots', 'tactic', 'timeout', 'addr'];
const MAX_SIGNAL_CHARS = 16 * 1024;
// Friends in a club's roster: they play their own car, on the club's side, when the
// club's owner makes them starters. Their place in the club is the server's, never the
// club the owner's Hub sends.
const MAX_MATES = 2; // a 3v3 starting three: the owner and two more at most
const MAX_PENDING_MATES = 5;
const MATE_ID_BASE = 1000; // a friend's player id in a club: MATE_ID_BASE + his user id
// A career title ("tag") as the player's career shows it, e.g. RLCS 2027 Contender.
const TITLE_ID_RE = /^[A-Za-z0-9_]{1,60}$/;
const TITLE_TEXT_RE = /^[^\u0000-\u001f<>]{1,48}$/u;
const RL_NAME_RE = /^[^\u0000-\u001f]{1,32}$/u;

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

// Deterministic RNG so a simulated scrim is reproducible from its seed.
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

// Players taking part: the user's own player first, then starters, trimmed to format.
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
// room: a Hub's own server (its "sala"): everyone who joins is friends with everyone.
function createServer({ dbFile = ':memory:', trustProxy = false, room = false, log = () => {} } = {}) {
  const store = openStore(dbFile);
  const { q } = store;
  const sockets = new Map(); // userId -> Set<ws>
  const relays = new Map(); // scrimId -> { host, guest }
  const hits = new Map(); // ip -> [timestamps]
  const stages = new Map(); // scrimId -> { host: {stage,msg,game,at}, guest: {...} } (live scrims only)
  const signals = new Map(); // scrimId -> { host: {kind: data}, guest: {...} } (live scrims only)

  const now = () => Date.now();
  const pair = (x, y) => (x < y ? [x, y] : [y, x]);
  const handleOf = (u) => `${u.nick}#${u.tag}`;
  const isOnline = (id) => (sockets.get(id)?.size || 0) > 0;
  const areFriends = (x, y) => q.friendRow.get(...pair(x, y))?.status === 'accepted';

  function push(userId, type, data) {
    const msg = JSON.stringify({ push: type, data });
    for (const ws of sockets.get(userId) || []) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  }

  function rateLimited(ip, limit = 10, windowMs = 60000) {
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
    return q.friendsOf.all(userId, userId, userId).map((f) => ({
      userId: f.uid, nick: f.nick, tag: f.tag, handle: handleOf(f),
      status: f.status === 'accepted' ? 'friend' : f.requester === userId ? 'outgoing' : 'incoming',
      online: f.status === 'accepted' ? isOnline(f.uid) : false,
    }));
  }

  // A player's career title, as his Hub sends it: { id, text, display }, or undefined.
  // id is the game's title, text the career's own wording for it in game (empty: the
  // game's), display how the Hub names it.
  function validTitle(t, pname) {
    if (t == null) return undefined;
    const str = (x) => (typeof x === 'string' ? x.trim() : '');
    const [id, text, display] = [str(t?.id), str(t?.text), str(t?.display)];
    if (!TITLE_ID_RE.test(id) || !TITLE_TEXT_RE.test(display) || (text && !TITLE_TEXT_RE.test(text)))
      throw new ApiError('bad_club', `Título inválido para ${pname}.`);
    return { id, text, display };
  }

  // mates: the friends in this club's roster (accepted on the server); the lineup may
  // name them by their nick#tag.
  function validateClub(c, mates = []) {
    if (!c || typeof c !== 'object') throw new ApiError('bad_club', 'Clube inválido.');
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if (!CLUB_NAME_RE.test(name)) throw new ApiError('bad_club', 'Nome do clube: 2–24 caracteres.');
    const abbrev = typeof c.abbrev === 'string' ? c.abbrev.trim().toUpperCase() : '';
    if (!ABBREV_RE.test(abbrev)) throw new ApiError('bad_club', 'Sigla: 2–4 letras/números.');
    if (!Array.isArray(c.colors) || c.colors.length !== 2 || !c.colors.every((x) => COLOR_RE.test(x)))
      throw new ApiError('bad_club', 'Cores inválidas.');
    // The roster comes from the player's own career save: names and ratings as the save has them.
    if (!Array.isArray(c.players) || c.players.length < MIN_PLAYERS || c.players.length > MAX_PLAYERS)
      throw new ApiError('bad_club', `Elenco: ${MIN_PLAYERS}–${MAX_PLAYERS} jogadores.`);
    const players = c.players.map((p, i) => {
      const pname = typeof p?.name === 'string' ? p.name.trim() : '';
      const rating = Number(p?.rating);
      const nation = typeof p?.nation === 'string' ? p.nation.trim() : '';
      if (!PLAYER_NAME_RE.test(pname)) throw new ApiError('bad_club', 'Nome de jogador inválido.');
      if (!Number.isInteger(rating) || rating < 1 || rating > 99) throw new ApiError('bad_club', `Nota inválida para ${pname}.`);
      if (!NATION_RE.test(nation)) throw new ApiError('bad_club', `País inválido para ${pname}.`);
      const title = validTitle(p?.title, pname);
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
    const me = named(c.me); // the owner plays one of his own career players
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

  // The club as everyone sees it: its career players, then the friends in its roster,
  // each as the player he plays in his own club (name, rating, nation, title). A friend
  // who left drops out of the lineup, and the club's own players fill it again.
  function clubView(userId) {
    const c = clubOf(userId);
    if (!c) return null;
    const humans = acceptedMates(userId).map((m) => {
      const own = clubOf(m.member);
      const p = own?.players.find((x) => x.id === own.me);
      return {
        id: MATE_ID_BASE + m.member, name: p?.name || m.nick, rating: p?.rating ?? 50, nation: p?.nation || '',
        ...(p?.title ? { title: p.title } : {}), human: { userId: m.member, handle: handleOf(m) },
      };
    });
    const players = [...c.players, ...humans];
    const ids = new Set(players.map((p) => p.id));
    const lineup = c.lineup.filter((id) => ids.has(id));
    for (const p of c.players) if (lineup.length < 3 && !lineup.includes(p.id)) lineup.push(p.id);
    return { ...c, players, lineup };
  }

  // The friends among a club's starting three (they play their own car in a live scrim).
  function starterMates(club) {
    if (!club) return [];
    return activePlayers(club, 3).filter((p) => p?.human).map((p) => p.human.userId);
  }

  // A user's place in clubs: invites he got, the club he plays for, invites he sent and
  // the friends in his own club.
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

  // Both sides of a roster change see it at once: the club and the invites.
  function pushCrew(...userIds) {
    for (const id of userIds) push(id, 'crew', { club: lean(clubView(id)), crew: crewOf(id) });
  }

  // Clubs as lists and pushes carry them: the logo stays out (it is fetched once, with
  // club.logo or scrim.logos), only whether there is one.
  function lean(club) {
    if (!club) return null;
    const { logo, ...rest } = club;
    return { ...rest, hasLogo: !!logo };
  }

  // Who this viewer is in the scrim: 'host', 'guest', or 'mate' (a friend playing in a
  // starting three) with the side he plays for; null for anyone else.
  function placeIn(s, viewer) {
    if (viewer === s.host) return { role: 'host', side: 'host' };
    if (viewer === s.guest) return { role: 'guest', side: 'guest' };
    const m = q.matesOf.all(s.id).find((x) => x.user_id === viewer);
    return m ? { role: 'mate', side: m.side } : null;
  }

  // The other side's latest signals, as this viewer gets them. A mate gets the host's
  // (where his match is), whichever side he plays for.
  function theirSignals(s, viewer) {
    const x = signals.get(s.id)?.[viewer === s.host ? 'guest' : 'host'];
    return x && Object.keys(x).length ? x : null;
  }

  // A scrim against bots: the host's club (and the friends in its starting three)
  // against a team of career bots. It has no guest: the host is stored in his place.
  const vsBots = (s) => s.guest === s.host;
  // A Carreira Online game: kept apart from the Online tab's scrims (see store.js).
  const isCareer = (s) => s.kind === 'career';

  function scrimView(s, viewer) {
    const host = q.userById.get(s.host);
    const guest = q.userById.get(s.guest);
    const { role, side } = placeIn(s, viewer) || { role: 'guest', side: 'guest' };
    return {
      id: s.id, mode: s.mode, format: s.format, status: s.status, vsBots: vsBots(s), career: isCareer(s),
      host: { userId: host.id, handle: handleOf(host) }, guest: { userId: guest.id, handle: handleOf(guest) },
      role, side,
      mates: q.matesOf.all(s.id).map((m) => ({ userId: m.user_id, handle: handleOf(m), side: m.side })),
      hostClub: lean(s.host_club ? JSON.parse(s.host_club) : null),
      guestClub: lean(s.guest_club ? JSON.parse(s.guest_club) : null),
      link: s.link ? JSON.parse(s.link) : null,
      result: s.result ? JSON.parse(s.result) : null,
      stages: stages.get(s.id) || null,
      signals: theirSignals(s, viewer),
      myReport: JSON.parse((side === 'host' ? s.host_report : s.guest_report) || 'null'),
      theirReport: JSON.parse((side === 'host' ? s.guest_report : s.host_report) || 'null'),
      created: s.created, updated: s.updated,
    };
  }

  // Everyone the scrim concerns: both owners and the friends in their starting threes.
  const scrimUsers = (s) => [...new Set([s.host, s.guest, ...q.matesOf.all(s.id).map((m) => m.user_id)])];

  // The friends in a club's starting three take part in the scrim (they see it and,
  // live, join the match on their club's side). Neither owner can be one of them.
  function matesFor(club, host, guest) {
    const ids = starterMates(club);
    if (ids.includes(host) || ids.includes(guest)) throw new ApiError('busy', 'Quem joga num elenco não pode ser o adversário dele. Tire ele dos titulares.');
    return ids;
  }

  function notifyScrim(id) {
    const s = q.scrim.get(id);
    for (const uid of scrimUsers(s)) push(uid, 'scrim', scrimView(s, uid));
    if (isCareer(s)) league.scrimChanged(s); // a Carreira Online game takes the result (or another try)
    if (!['live', 'disputed'].includes(s.status)) {
      stages.delete(id);
      signals.delete(id);
      const r = relays.get(id);
      if (r) { r.host?.close(1000, 'scrim over'); r.guest?.close(1000, 'scrim over'); relays.delete(id); }
    }
  }

  const bestOfOf = (s) => (s.link ? JSON.parse(s.link).bestOf : null) || 1;

  // A live scrim's report: the series as this side's Hub saw it. Either each game's
  // score (games: [{hostGoals, guestGoals}], sent by the Hub on its own), or for a
  // one-game scrim its score, or for a series the games won (typed in by hand).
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
  // Two reports agree when they give the same score: goals in a one-game scrim, games
  // won in a series (hostGoals/guestGoals hold the wins there).
  const reportKey = (r) => (r ? `${r.hostGoals}-${r.guestGoals}` : null);

  // The scrim, for one of its two owners; with mates: true, also for a friend in one of
  // the starting threes (he follows it and plays it, he does not decide or report it).
  function scrimFor(userId, id, { mates = false } = {}) {
    const s = q.scrim.get(Number(id));
    const place = s && placeIn(s, userId);
    if (!place || (place.role === 'mate' && !mates)) throw new ApiError('not_found', 'Scrim não encontrada.');
    return s;
  }

  // A scrim invite from host to guest with the host's club as it plays (his online club,
  // or, kind 'career', his club in the Carreira Online). Gives the new scrim's id.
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

  // A live match of the host's club (and the friends in its starting three) against a
  // team of career bots; it starts at once. Gives the new scrim's id.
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

  // Carreira Online: the room's league (league.js). Its games are live matches of their
  // own kind ('career'), apart from the Online tab's scrims.
  const league = createLeague({
    q, ApiError, now, push, handleOf, validateClub, simulate,
    // His own Online tab club without the friends in it (the league's fallback when his
    // Hub sends no save team): a club in the league has one human, its owner.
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
    me: (u) => ({ user: u, club: lean(clubView(u.id)), crew: crewOf(u.id) }),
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
      if (row) q.acceptFriend.run(a, b); // they had already asked us: accept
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
      // No longer friends: no longer in each other's club either.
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
      return lean(clubView(u.id));
    },
    // Friends in the club's roster: the owner invites, the friend accepts and joins the
    // bench; the owner may then make him a starter (club.save's lineup).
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
    // The owner takes a friend out of his roster (or takes back an invite).
    'club.remove': (u, { userId }) => {
      q.deleteMember.run(u.id, Number(userId));
      pushCrew(Number(userId));
      return { club: lean(clubView(u.id)), crew: crewOf(u.id) };
    },
    // The friend leaves the club he plays for.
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
    // Live, against a team of career bots the host picks from his career (sent as a
    // club: name, colors, the three players and their ratings). It starts at once; the
    // friends in the host's starting three play with him.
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
        // A Carreira Online game: the guest plays with his club as it is in the league
        // (its own roster), never his Online tab club.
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
    // Live scrims: each side reports the series (host = blue). Equal reports close it.
    'scrim.report': (u, args) => {
      const s = scrimFor(u.id, args?.scrimId);
      if (!['live', 'disputed'].includes(s.status)) throw new ApiError('bad_state', 'Scrim não está ao vivo.');
      const rep = JSON.stringify(seriesReport(s, args || {}));
      const hostRep = s.host === u.id ? rep : s.host_report;
      const guestRep = s.guest === u.id ? rep : s.guest_report;
      let status = 'live';
      let result = null;
      if (vsBots(s)) {
        // Against bots the host's report closes the series.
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
    // Live scrims: where this side's Hub is in opening the game and the match.
    'scrim.logos': (u, { scrimId }) => {
      const s = scrimFor(u.id, scrimId, { mates: true });
      const logo = (raw) => (raw ? JSON.parse(raw).logo || null : null);
      return { host: logo(s.host_club), guest: logo(s.guest_club) };
    },
    // Each player's name in Rocket League comes along (the host seats a mate on his
    // club's side by it, and each PC puts the career titles on the cars by it). A mate's
    // entry is 'mate:<userId>', with his side.
    'scrim.stage': (u, { scrimId, stage, msg, game, name }) => {
      const s = scrimFor(u.id, scrimId, { mates: true });
      if (s.mode !== 'live' || !['live', 'disputed'].includes(s.status)) throw new ApiError('bad_state', 'Scrim não está ao vivo.');
      if (!LIVE_STAGES.includes(stage)) throw new ApiError('bad_stage', 'Etapa inválida.');
      const place = placeIn(s, u.id);
      const key = place.role === 'mate' ? `mate:${u.id}` : place.role;
      const cur = { ...(stages.get(s.id) || {}) };
      const n = Number(game);
      cur[key] = { stage, msg: typeof msg === 'string' ? msg.slice(0, 200) : '', game: Number.isInteger(n) && n >= 1 && n <= 7 ? n : 1, at: now() };
      if (typeof name === 'string' && RL_NAME_RE.test(name)) cur[key].name = name;
      if (place.role === 'mate') {
        cur[key].side = place.side;
        cur[key].handle = handleOf(u);
      }
      stages.set(s.id, cur);
      const data = { scrimId: s.id, stages: cur };
      for (const uid of scrimUsers(s)) push(uid, 'scrimStage', data);
      return data;
    },
    // Live scrims: something one Hub tells the other (bot data, tactics button, a timeout).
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
      // The host's go to the guest and to the mates (where to join); the guest's to the host.
      const to = role === 'host' ? scrimUsers(s).filter((id) => id !== s.host) : [s.host];
      for (const id of to) push(id, 'scrimSignal', { scrimId: s.id, from: role, kind, data: cur[role][kind] });
      return { ok: true };
    },
    'scrim.list': (u) => q.scrimsOf.all(u.id, u.id, u.id).map((s) => scrimView(s, u.id)),
    ...league.commands, // career.*: the Carreira Online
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
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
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

  // ---- WebSockets: /ws (control) and /relay (game traffic) ----
  const wssCtl = new WebSocketServer({ noServer: true, maxPayload: MAX_LOGO_CHARS + 16 * 1024 }); // room for club.save with a logo
  const wssRelay = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024, perMessageDeflate: false });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const user = authUser(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    if (url.pathname === '/ws') return wssCtl.handleUpgrade(req, socket, head, (ws) => onControl(ws, user));
    if (url.pathname === '/relay') {
      const s = q.scrim.get(Number(url.searchParams.get('scrim')));
      const link = s?.link ? JSON.parse(s.link) : null;
      const given = Buffer.from(String(url.searchParams.get('key') || ''));
      const keyOk = !!link && given.length === Buffer.byteLength(link.password) && crypto.timingSafeEqual(given, Buffer.from(link.password));
      if (!s || !['live', 'disputed'].includes(s.status) || (s.host !== user.id && s.guest !== user.id) || !keyOk) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        return socket.destroy();
      }
      return wssRelay.handleUpgrade(req, socket, head, (ws) => onRelay(ws, user, s));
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
    if (!wasOnline) setPresence(user.id);
    let tokens = 30;
    const refill = setInterval(() => { tokens = 30; }, 1000);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', async (raw, isBinary) => {
      let msg;
      try { msg = isBinary ? null : JSON.parse(String(raw)); } catch { msg = null; }
      if (!msg || typeof msg.t !== 'string') return;
      if (--tokens < 0) return ws.send(JSON.stringify({ re: msg.id, ok: false, error: 'rate_limited', msg: 'Calma!' }));
      const fn = Object.hasOwn(commands, msg.t) ? commands[msg.t] : null;
      if (!fn) return ws.send(JSON.stringify({ re: msg.id, ok: false, error: 'unknown', msg: 'Comando desconhecido.' }));
      try {
        const data = await fn(user, msg.args && typeof msg.args === 'object' ? msg.args : {});
        ws.send(JSON.stringify({ re: msg.id, ok: true, data }));
      } catch (e) {
        if (!(e instanceof ApiError)) log('ws error', msg.t, e);
        ws.send(JSON.stringify({ re: msg.id, ok: false, error: e.code || 'server', msg: e instanceof ApiError ? e.message : 'Erro no servidor.' }));
      }
    });
    ws.on('close', () => {
      clearInterval(refill);
      sockets.get(user.id)?.delete(ws);
      if (!closing && !isOnline(user.id)) setPresence(user.id);
    });
    ws.send(JSON.stringify({ push: 'hello', data: { user, friends: friendsList(user.id) } }));
  }

  function onRelay(ws, user, s) {
    const role = s.host === user.id ? 'host' : 'guest';
    const other = role === 'host' ? 'guest' : 'host';
    if (!relays.has(s.id)) relays.set(s.id, {});
    const r = relays.get(s.id);
    r[role]?.close(4000, 'replaced');
    r[role] = ws;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const announce = () => {
      for (const side of ['host', 'guest']) {
        const peer = r[side];
        if (peer?.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ peer: !!r[side === 'host' ? 'guest' : 'host'] }));
      }
    };
    announce();
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const peer = r[other];
      if (peer?.readyState === WebSocket.OPEN && peer.bufferedAmount < 1 << 20) peer.send(data, { binary: true });
    });
    ws.on('close', () => {
      if (r[role] === ws) delete r[role];
      if (!r.host && !r.guest) relays.delete(s.id);
      else announce();
    });
  }

  const heartbeat = setInterval(() => {
    for (const wss of [wssCtl, wssRelay]) for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
    const t = now();
    for (const [ip, arr] of hits) if (!arr.some((x) => t - x < 60000)) hits.delete(ip);
  }, 30000);
  let closing = false;
  server.on('close', () => {
    closing = true;
    clearInterval(heartbeat);
    for (const wss of [wssCtl, wssRelay]) for (const ws of wss.clients) ws.terminate();
    store.close();
  });

  return { server, store, simulate, commands };
}

module.exports = { createServer, simulate };

if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'var');
  const { server } = createServer({
    dbFile: path.join(dataDir, 'online.json'),
    trustProxy: process.env.TRUST_PROXY === '1', log: (...a) => console.error(...a),
  });
  const port = Number(process.env.PORT) || 8787;
  // HOST limits the server to one network, e.g. the Radmin VPN address; default is every interface.
  const host = process.env.HOST || undefined;
  server.listen(port, host, () => console.log(`RL Career Online server on ${host || '*'}:${port}`));
}
