'use strict';
// RL Career Online v2.0 — Electron Main Process Orchestrator.
//
// Responsibilities:
//   - Connects to either a Dedicated Authoritative Server (HTTPS/WSS or HTTP/WS) or
//     a local/friend Room Server (embedded copy on port 27870)
//   - Real-time latency measurement (Server RTT, Jitter, Packet Loss, Relay RTT, In-Game Ping)
//   - Exponential backoff auto-reconnect with automatic session & match state recovery
//   - Low-latency Multi-Peer UDP<->WebSocket Relay with TCP_NODELAY & clean timer teardown
//   - Authoritative Match Lifecycle Runner (LOBBY -> PREPARING -> COUNTDOWN -> IN_GAME -> MATCH_END -> NEXT_MATCH)
//     with parallel bot/map preparation, clean game-to-game teardown, and guaranteed cleanup.

const { app, ipcMain, session, safeStorage, webContents } = require('electron');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const { performance } = require('perf_hooks');
const WebSocket = require('ws');
const game = require('./game');
const lobby = require('./lobby/server');
const update = require('./update');

const PRELOAD = path.join(__dirname, 'preload.js');
const LOGO_MAX_CHARS = 96 * 1024;
const DEFAULTS = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();

const ALLOWED_CALLS = new Set([
  'me', 'profile.sync', 'profile.get', 'net.ping', 'net.stats',
  'friends.list', 'friends.request', 'friends.respond', 'friends.remove',
  'club.save', 'club.of', 'club.logo', 'club.invite', 'club.respond', 'club.remove', 'club.leave',
  'scrim.invite', 'scrim.bots', 'scrim.respond', 'scrim.cancel', 'scrim.report', 'scrim.list',
  'room.list', 'room.current', 'room.create', 'room.join', 'room.leave', 'room.team', 'room.ready', 'room.start', 'room.close',
  'room.cancelMatch', 'room.spectate', 'room.unspectate',
  'match.liveList', 'match.joinInfo', 'match.state', 'match.ready', 'match.gameEnd', 'match.cleaned',
  'matchmaking.join', 'matchmaking.leave', 'matchmaking.status',
  'career.get', 'career.create', 'career.join', 'career.leave', 'career.start', 'career.play', 'career.end', 'career.logo',
  'career.roster', 'career.simulate', 'career.simAnswer', 'career.day', 'career.trainSet', 'career.train',
]);

let dir;
let settings = {};
let token = null;
let user = null;
let serverMode = 'room';
let ctl = null;
let ctlReady = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
let pingTimer = null;
let callSeq = 0;
const pending = new Map();
const uiClients = new Set();
let live = null;
let run = null;
let specRun = null;
const stagesOf = new Map();
const matchStates = new Map();
const spectatorsOf = new Map();
const lastStatus = new Map();
const careerIds = new Set();
const signalsOf = new Map();

// Real-time network diagnostics (measured, never invented)
const netDiag = {
  pingMs: null,
  jitterMs: 0,
  lossPct: 0,
  relayRttMs: null,
  inGamePingMs: null,
  transport: 'none', // 'none' | 'direct' | 'relay'
  sentPings: 0,
  lostPings: 0,
  samples: [],
};

const log = (...a) => console.log('[online]', ...a);

// ---------- persistence ----------
function loadSettings() {
  try { settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { settings = {}; }
}
function saveSettings() {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
}

const ROOM_PORT = Number(process.env.RLO_ROOM_PORT) || 27870;
const ownRoom = `http://127.0.0.1:${ROOM_PORT}`;
const defaultDedicated = () => validServerUrl(process.env.RLO_SERVER_URL || DEFAULTS.dedicatedServerUrl || '');
const activeTargetUrl = () => {
  if (settings.joined) return settings.joined;
  if (!settings.useLocalRoom) {
    const ded = defaultDedicated();
    if (ded) return ded;
  }
  return null;
};
const serverUrl = () => activeTargetUrl() || ownRoom;
let room = null;

// Accepts dedicated servers (https://domain[:port] or http://host:port) and local/VPN IPs.
function validServerUrl(raw) {
  let text = String(raw || '').trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) text = `http://${text}`;
  let u;
  try { u = new URL(text); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  if (!u.hostname || u.username || u.password || u.search || u.hash) return null;
  return u.origin;
}

// Accepts either an IPv4 (with optional port, defaulting to 27870) OR a dedicated server URL/hostname.
function roomUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const ipMatch = /^(?:https?:\/\/)?(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{2,5}))?\/?$/.exec(s);
  if (ipMatch) return validServerUrl(`http://${ipMatch[1]}:${ipMatch[2] || ROOM_PORT}`);
  // Hostname / dedicated server URL (e.g. https://rl.example.com or myserver.local:8787)
  if (/^https?:\/\//i.test(s)) return validServerUrl(s);
  const hostMatch = /^([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|localhost)(?::(\d{2,5}))?\/?$/.exec(s);
  if (hostMatch) {
    const port = hostMatch[2] ? `:${hostMatch[2]}` : '';
    const proto = hostMatch[2] && hostMatch[2] !== '443' ? 'http' : (hostMatch[1] === 'localhost' ? 'http' : 'https');
    return validServerUrl(`${proto}://${hostMatch[1]}${port}`);
  }
  return null;
}

const roomAddrs = () => game.localAddrs().map((a) => a.address);

function openRoom() {
  room = { server: null, up: false, error: null };
  try {
    const { server } = lobby.createServer({ dbFile: path.join(dir, 'room.json'), room: true, log: (...a) => log('room:', ...a) });
    room.server = server;
    server.on('error', (e) => {
      room.error = e.code === 'EADDRINUSE' ? `A porta ${ROOM_PORT} já está em uso neste PC (outro Hub aberto?).` : e.message;
      log('room not opened:', e.message);
      emit('state', state());
    });
    server.listen(ROOM_PORT, '0.0.0.0', () => { room.up = true; log('room open on port', ROOM_PORT); if (!activeTargetUrl()) connect(); });
  } catch (e) { room.error = e.message; log('room not opened:', e.message); }
}

function roomPass() {
  const file = path.join(dir, 'room-pass.bin');
  const enc = safeStorage.isEncryptionAvailable();
  try {
    const buf = fs.readFileSync(file);
    return enc ? safeStorage.decryptString(buf) : buf.toString('utf8');
  } catch { /* first time */ }
  const pass = require('crypto').randomBytes(24).toString('base64url');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, enc ? safeStorage.encryptString(pass) : pass);
  return pass;
}

async function signIn() {
  const origin = serverUrl();
  const post = async (kind, body) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 35000);
    let res;
    try {
      res = await fetch(`${origin}/api/${kind}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal,
      });
    } catch {
      throw new Error(activeTargetUrl()
        ? 'Servidor indisponível ou inacessível. Verifique o endereço, a internet ou a VPN (Radmin/LAN).'
        : 'A sua sala local ainda está iniciando.');
    } finally {
      clearTimeout(timer);
    }
    return res.json().catch(() => ({}));
  };
  const known = settings.rooms?.[origin]?.handle;
  const mine = known && known.split('#')[0].toLowerCase() === String(settings.nick).toLowerCase();
  let out = mine ? await post('login', { handle: known, password: roomPass() }) : null;
  if (!out?.ok) out = await post('register', { nick: settings.nick, password: roomPass() });
  if (!out.ok) throw new Error(out.msg || 'Não deu para entrar no servidor.');
  settings.rooms = { ...(settings.rooms || {}), [origin]: { handle: `${out.data.user.nick}#${out.data.user.tag}` } };
  saveSettings();
  token = out.data.token;
  user = out.data.user;
}

function goToRoom(origin) {
  stopRun();
  stopSpectate();
  stopLive();
  if (origin && origin !== ownRoom) {
    settings.joined = origin;
    settings.useLocalRoom = false;
    settings.recent = [origin, ...(settings.recent || []).filter((x) => x !== origin)].slice(0, 6);
  } else {
    settings.joined = null;
    settings.useLocalRoom = true;
  }
  saveSettings();
  token = null;
  user = null;
  lastError = null;
  reconnectAttempt = 0;
  resetNetDiag();
  stagesOf.clear();
  matchStates.clear();
  spectatorsOf.clear();
  lastStatus.clear();
  signalsOf.clear();
  careerIds.clear();
  connect();
  return state();
}

function resetNetDiag() {
  netDiag.pingMs = null;
  netDiag.jitterMs = 0;
  netDiag.lossPct = 0;
  netDiag.relayRttMs = null;
  netDiag.inGamePingMs = null;
  netDiag.transport = 'none';
  netDiag.sentPings = 0;
  netDiag.lostPings = 0;
  netDiag.samples = [];
}

function netView() {
  const ig = game.inGamePing();
  if (ig != null) netDiag.inGamePingMs = ig;
  return {
    pingMs: netDiag.pingMs,
    jitterMs: netDiag.jitterMs,
    lossPct: netDiag.lossPct,
    relayRttMs: netDiag.relayRttMs,
    inGamePingMs: netDiag.inGamePingMs,
    transport: netDiag.transport,
    serverMode,
  };
}

// ---------- club & career profile sync ----------
function clubPayload(club, logo) {
  const own = club.players.filter((p) => !p.human);
  const nameOf = new Map(own.map((p) => [p.id, p.name]));
  const lineup = club.lineup.map((id) => nameOf.get(id)).filter(Boolean);
  for (const p of own) if (lineup.length < 3 && !lineup.includes(p.name)) lineup.push(p.name);
  return {
    name: club.name, abbrev: club.abbrev, colors: club.colors,
    players: own.map(({ name, rating, nation, title }) => ({ name, rating, nation, ...(title ? { title } : {}) })),
    lineup: lineup.slice(0, 3), me: nameOf.get(club.me), ...(logo ? { logo } : {}),
  };
}

function rememberClub(c) {
  if (!c?.players?.length || !c.me) return;
  settings.club = c;
  saveSettings();
}

async function keepClub() {
  const club = await call('club.of', { userId: user.id });
  if (club) {
    const logo = club.hasLogo ? await call('club.logo', { userId: user.id }) : null;
    if (!club.hasLogo || logo) rememberClub(clubPayload(club, logo));
    return club;
  }
  if (!settings.club) return null;
  const saved = await call('club.save', { club: settings.club });
  log('club brought to this server/room');
  emit('refresh');
  return saved;
}

async function syncProfile(club = null) {
  if (!user || !ctlReady) return;
  try {
    const c = club || await call('club.of', { userId: user.id }).catch(() => null);
    const prof = game.careerProfile(c);
    await call('profile.sync', prof);
  } catch (e) {
    log('profile sync:', e.message);
  }
}

// ---------- UI bridge ----------
function emit(type, data) {
  for (const id of uiClients) {
    const wc = webContents.fromId(id);
    if (!wc || wc.isDestroyed()) uiClients.delete(id);
    else wc.send('online:push', { type, data });
  }
}

let lastError = null;
const state = () => ({
  loggedIn: !!settings.nick,
  nick: settings.nick || '',
  user,
  connected: ctlReady,
  reconnecting: !ctlReady && !!settings.nick && reconnectAttempt > 0,
  error: lastError,
  serverMode,
  room: { at: activeTargetUrl(), defaultDedicated: defaultDedicated(), up: !!room?.up, error: room?.error || null, port: ROOM_PORT, addrs: roomAddrs(), recent: settings.recent || [] },
  net: netView(),
  live: liveState(),
  run: runState(),
  spectate: spectateState(),
  update: update.view(),
});

// ---------- real RTT ping monitor ----------
function startPingLoop() {
  stopPingLoop();
  const probe = async () => {
    if (!ctlReady || !ctl) return;
    const t0 = performance.now();
    netDiag.sentPings++;
    try {
      await call('net.ping', {
        t: Math.round(t0),
        rttMs: netDiag.pingMs,
        jitterMs: netDiag.jitterMs,
        lossPct: netDiag.lossPct,
      }, 4000);
      const rtt = Math.max(1, Math.round(performance.now() - t0));
      netDiag.samples.push(rtt);
      if (netDiag.samples.length > 10) netDiag.samples.shift();
      netDiag.pingMs = rtt;
      if (netDiag.samples.length >= 2) {
        let diffSum = 0;
        for (let i = 1; i < netDiag.samples.length; i++) diffSum += Math.abs(netDiag.samples[i] - netDiag.samples[i - 1]);
        netDiag.jitterMs = Math.round(diffSum / (netDiag.samples.length - 1));
      }
    } catch {
      netDiag.lostPings++;
    }
    netDiag.lossPct = netDiag.sentPings > 0 ? Math.round((netDiag.lostPings / netDiag.sentPings) * 1000) / 10 : 0;
    emit('net', netView());
  };
  probe();
  pingTimer = setInterval(probe, 5000);
  pingTimer.unref?.();
}

function stopPingLoop() {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
}

// ---------- control socket with exponential backoff reconnect ----------
function dropSocket(ws) {
  ws.removeAllListeners();
  ws.on('error', () => {});
  try { ws.terminate(); } catch { /* already closed */ }
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  if (!settings.nick) return;
  reconnectAttempt++;
  const base = Math.min(12000, 1000 * Math.pow(1.7, Math.min(reconnectAttempt - 1, 5)));
  const jitter = Math.round(Math.random() * 600);
  reconnectTimer = setTimeout(connect, base + jitter);
}

function connect() {
  clearTimeout(reconnectTimer);
  stopPingLoop();
  if (ctl) { dropSocket(ctl); ctl = null; }
  ctlReady = false;
  if (!settings.nick || (!activeTargetUrl() && !room?.up)) return emit('state', state());
  if (!token) {
    const at = serverUrl();
    signIn().then(() => { lastError = null; connect(); }, (e) => {
      if (serverUrl() !== at) return;
      lastError = e.message;
      emit('state', state());
      scheduleReconnect();
    });
    return;
  }
  const ws = new WebSocket(`${serverUrl().replace(/^http/, 'ws')}/ws`, {
    headers: { Authorization: `Bearer ${token}` },
    perMessageDeflate: false,
  });
  ctl = ws;
  ws.on('open', () => {
    try { ws._socket?.setNoDelay(true); } catch { /* ignore */ }
  });
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.re !== undefined) {
      const p = pending.get(msg.re);
      if (!p) return;
      pending.delete(msg.re);
      clearTimeout(p.timer);
      return msg.ok ? p.resolve(msg.data) : p.reject(Object.assign(new Error(msg.msg || msg.error), { code: msg.error }));
    }
    if (msg.push === 'hello') {
      user = msg.data.user;
      serverMode = msg.data.serverMode || 'room';
      ctlReady = true;
      lastError = null;
      reconnectAttempt = 0;
      emit('state', state());
      emit('friends', msg.data.friends);
      if (msg.data.room !== undefined) emit('room', msg.data.room);
      if (msg.data.liveMatches !== undefined) emit('liveMatches', msg.data.liveMatches);
      startPingLoop();
      call('scrim.list').then((list) => list.forEach(noteScrim)).catch(() => {});
      keepClub().then((c) => syncClub().then(() => syncProfile(c))).catch((e) => log('sync on hello:', e.message));
      return;
    }
    if (msg.push === 'scrim') onScrim(msg.data);
    if (msg.push === 'scrimStage') stagesOf.set(msg.data.scrimId, msg.data.stages);
    if (msg.push === 'matchState') matchStates.set(msg.data.scrimId, msg.data);
    if (msg.push === 'spectators') {
      spectatorsOf.set(msg.data.scrimId, msg.data.spectators || []);
      if (run?.active && run.role === 'host' && run.scrimId === msg.data.scrimId) {
        game.updateSpectators((msg.data.spectators || []).map((x) => x.rlName).filter(Boolean));
      }
    }
    if (msg.push === 'spectateEnd') {
      if (specRun?.active && specRun.scrimId === msg.data.scrimId) {
        stopSpectate('A partida terminou. Voltando ao lobby do Rocket League.');
      }
    }
    if (msg.push === 'scrimSignal') onSignal(msg.data);
    if (msg.push) emit(msg.push, msg.data);
  });
  ws.on('unexpected-response', (req, res) => {
    req.destroy();
    if (res.statusCode === 401) { token = null; user = null; reconnectAttempt = 0; reconnectTimer = setTimeout(connect, 1000); }
    else { lastError = `Servidor respondeu HTTP ${res.statusCode}.`; emit('state', state()); scheduleReconnect(); }
  });
  ws.on('close', () => {
    if (ctl !== ws) return;
    ctlReady = false;
    stopPingLoop();
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('Desconectado do servidor.')); }
    pending.clear();
    emit('state', state());
    if (settings.nick) scheduleReconnect();
  });
  ws.on('error', (e) => log('ws error', e.message));
}

let clubSync = null;
function syncClub() {
  if (!clubSync) {
    clubSync = (async () => {
      if (!user) return;
      const club = await call('club.of', { userId: user.id });
      const players = club && game.freshPlayers(club);
      if (!players) return;
      const logo = club.hasLogo ? await call('club.logo', { userId: user.id }) : null;
      if (club.hasLogo && !logo) return;
      const tokenOf = new Map(club.players.map((p) => [p.id, p.human ? p.human.handle : p.name]));
      await call('club.save', { club: {
        name: club.name, abbrev: club.abbrev, colors: club.colors,
        players: players.map(({ name, rating, nation, title }) => ({ name, rating, nation, ...(title ? { title } : {}) })),
        lineup: club.lineup.map((id) => tokenOf.get(id)), me: tokenOf.get(club.me), ...(logo ? { logo } : {}),
      } });
      log('club ratings and titles brought up to date from the career');
    })().catch((e) => log('club ratings not updated:', e.message)).finally(() => { clubSync = null; });
  }
  return clubSync;
}

const SYNC_FIRST = new Set(['me', 'scrim.invite', 'scrim.bots', 'scrim.respond', 'room.start', 'matchmaking.join']);
async function uiCall(t, args, reqKey) {
  if (!ALLOWED_CALLS.has(t)) throw new Error('Comando inválido.');
  if (SYNC_FIRST.has(t) && !(t === 'scrim.respond' && careerIds.has(Number(args?.scrimId)))) {
    await syncClub();
    await syncProfile();
  }
  if (t === 'scrim.bots') {
    const { club } = await call('me');
    const pick = args?.teamId !== undefined ? { teamId: args.teamId } : { playerIds: args?.playerIds, name: args?.name, colors: args?.colors };
    pick.ratings = args?.ratings;
    args = { team: game.botTeamClub(club, pick), bestOf: args?.bestOf };
  }
  let crests = null;
  if (t === 'career.join') args = { player: args?.player, club: saveClub(args?.save) };
  if (t === 'career.create') {
    const mine = saveClub(args?.save);
    const club = idClub(mine);
    const strength = (x) => x.players.reduce((a, p) => a + p.rating, 0);
    const count = Math.max(2, Math.min(15, Math.round(Number(args?.count)) || 7));
    const picked = game.botTeams(club).filter((x) => !args?.region || x.region === args.region).sort((a, b) => strength(b) - strength(a)).slice(0, count);
    if (picked.length < 2) throw new Error('Essa região tem poucos times na sua carreira.');
    const teams = picked.map((x) => game.botTeamClub(club, { teamId: x.id }));
    crests = teams.map((x) => x.logo || null);
    args = { name: args?.name, format: args?.format, player: args?.player, club: mine, bots: teams.map(({ logo, ...x }) => x) };
  }
  const out = await call(t, args, 10000, reqKey);
  if (crests) {
    crests.forEach((logo, i) => { if (logo) call('career.botLogo', { key: `b${i + 1}`, logo }).catch((e) => log('bot crest not sent:', e.message)); });
  }
  if (t === 'club.save') {
    if (out) rememberClub(clubPayload(out, args?.club?.logo || settings.club?.logo || null));
    syncClub().then(() => syncProfile(out));
  }
  return out;
}

function call(t, args, timeoutMs = 10000, reqKey = undefined) {
  if (!ctl || !ctlReady) return Promise.reject(new Error('Sem conexão com o servidor online.'));
  const id = ++callSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Servidor demorou para responder.')); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    const frame = { id, t, args: args || {} };
    if (reqKey) frame.reqKey = reqKey;
    ctl.send(JSON.stringify(frame));
  });
}

// ---------- career saves (read-only) ----------
function saveClub(file) {
  const s = careerSaves().find((x) => x.file === file);
  if (!s) throw new Error('Escolha o save da sua carreira (o time dele joga a Carreira Online).');
  const byName = new Map(s.roster.map((p) => [p.name, p]));
  const order = [...new Set([...(s.me ? [s.me] : []), ...s.lineup, ...s.roster.map((p) => p.name)])].filter((n) => byName.has(n)).slice(0, 5);
  if (order.length < 3) throw new Error('Esse save tem menos de 3 jogadores no time.');
  const name = (s.team.replace(/[^\p{L}\p{N} ._-]/gu, ' ').replace(/\s+/g, ' ').trim() || 'Meu time').slice(0, 24).padEnd(2, '.');
  const tag = (x) => String(x || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const abbrev = (tag(s.abbrev) || tag(name) || 'CLB').slice(0, 4).padEnd(2, 'X');
  const hex = (c) => /^#[0-9a-f]{6}$/i.test(c);
  const colors = Array.isArray(s.colors) && s.colors.length >= 2 && s.colors.slice(0, 2).every(hex) ? s.colors.slice(0, 2) : ['#1f6feb', '#ffffff'];
  const me = s.me && order.includes(s.me) ? s.me : order[0];
  const lineup = s.lineup.filter((n) => order.includes(n)).slice(0, 3);
  for (const n of order) if (lineup.length < 3 && !lineup.includes(n)) lineup.push(n);
  const players = order.map((n) => byName.get(n));
  let fresh = null;
  try { fresh = game.freshPlayers(idClub({ players, me, lineup })); } catch (e) { log('save titles not read:', e.message); }
  return {
    name, abbrev, colors, lineup, me,
    players: (fresh || players).map(({ name: n, rating, nation, title }) => ({ name: n, rating, nation, ...(title ? { title } : {}) })),
    ...(s.logo ? { logo: s.logo } : {}),
  };
}

function idClub(c) {
  const players = c.players.map((p, i) => ({ ...p, id: i + 1 }));
  const id = (n) => players.find((p) => p.name === n)?.id;
  return { ...c, players, me: id(c.me), lineup: (c.lineup || []).map(id).filter(Boolean) };
}

function careerSaves() {
  const savesDir = path.join(app.getPath('userData'), 'saves');
  let files = [];
  try { files = fs.readdirSync(savesDir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) {
    try {
      const { name, state: s } = JSON.parse(fs.readFileSync(path.join(savesDir, f), 'utf8'));
      const team = s.teams.find((t) => t.id === s.userTeamId);
      const byId = new Map(s.players.map((p) => [p.id, p]));
      const names = (ids) => (ids || []).map((id) => byId.get(id)?.name).filter(Boolean);
      const roster = (team?.playerIds || []).map((id) => byId.get(id)).filter((p) => p && !p.retired)
        .map((p) => ({ name: p.name, rating: Math.max(1, Math.min(99, Math.round(Number(p.rating) || 50))), nation: p.nation || '' }));
      let logo = null;
      try { logo = game.logoDataUrl(team?.logo, LOGO_MAX_CHARS); } catch (e) { log('crest not read', f, e.message); }
      let mtime = 0;
      try { mtime = fs.statSync(path.join(savesDir, f)).mtimeMs; } catch { /* gone */ }
      out.push({
        file: f, mtime, mode: s.mode === 'player' ? 'player' : 'manager', save: name, team: team?.name || '', abbrev: team?.abbrev || '', colors: team?.colors || [],
        lineup: names(team?.lineup), roster, me: byId.get(s.userPlayerId)?.name || null, logo,
      });
    } catch (e) { log('save read failed', f, e.message); }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// ---------- low-latency multi-peer UDP <-> WebSocket relay ----------
function liveState() {
  return live ? {
    scrimId: live.scrimId, role: live.role, joinPort: live.joinPort,
    relay: live.relay, peer: live.peer, peers: live.peers || 0, rttMs: live.rttMs,
  } : null;
}

function bindUdp(port) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(port, '127.0.0.1', () => { sock.removeListener('error', reject); resolve(sock); });
  });
}

async function startLive({ scrimId, role, link }) {
  if (live && live.scrimId === Number(scrimId)) return liveState();
  stopLive();
  if (!link?.port || !link?.password) throw new Error('Essa scrim não tem porta e senha. Cancele e convide de novo.');
  const isHost = role === 'host';
  const l = {
    scrimId: Number(scrimId),
    role: isHost ? 'host' : role,
    hostPort: game.HOST_PORT,
    key: link.password,
    relay: 'connecting',
    peer: false,
    peers: 0,
    rttMs: null,
    stopped: false,
    rx: 0,
    lastRx: 0,
    retryTimer: null,
    pingTimer: null,
    slotSockets: new Map(), // host mux: slotId -> dgram.Socket (each remote player gets a distinct local source port!)
  };

  if (!isHost) {
    // Guest OR Mate: bind local UDP forwarding port so Rocket League connects to 127.0.0.1:<joinPort>.
    for (let p = link.port; p < link.port + 20 && !l.udp; p++) {
      try { l.udp = await bindUdp(p); l.joinPort = p; } catch { /* port busy */ }
    }
    if (!l.udp) throw new Error(`Nenhuma porta UDP livre entre ${link.port} e ${link.port + 19}.`);
    l.udp.on('message', (msg, rinfo) => {
      l.gameAddr = rinfo;
      if (l.ws?.readyState === WebSocket.OPEN && l.ws.bufferedAmount < 65536) {
        l.ws.send(msg, { binary: true });
      }
    });
    l.udp.on('error', (e) => log('udp error', e.message));
  }

  live = l;
  openRelay(l);
  return liveState();
}

async function getHostSlotSocket(l, slot) {
  let sock = l.slotSockets.get(slot);
  if (sock) return sock;
  sock = await bindUdp(0);
  sock.on('message', (msg) => {
    if (l.stopped || l.ws?.readyState !== WebSocket.OPEN || l.ws.bufferedAmount >= 65536) return;
    const framed = Buffer.allocUnsafe(msg.length + 1);
    framed[0] = slot;
    msg.copy(framed, 1);
    l.ws.send(framed, { binary: true });
  });
  sock.on('error', (e) => log(`host slot ${slot} udp error:`, e.message));
  l.slotSockets.set(slot, sock);
  return sock;
}

function openRelay(l) {
  if (l.stopped) return;
  clearTimeout(l.retryTimer);
  const muxParam = l.role === 'host' ? '&mux=1' : '';
  const ws = new WebSocket(`${serverUrl().replace(/^http/, 'ws')}/relay?scrim=${l.scrimId}&key=${encodeURIComponent(l.key)}${muxParam}`, {
    headers: { Authorization: `Bearer ${token}` },
    perMessageDeflate: false,
  });
  l.ws = ws;
  ws.on('open', () => {
    try { ws._socket?.setNoDelay(true); } catch { /* ignore */ }
    l.relay = 'open';
    emit('live', liveState());
    clearInterval(l.pingTimer);
    l.pingTimer = setInterval(() => {
      if (!l.stopped && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ ping: Date.now() })); } catch { /* ignore */ }
      }
    }, 3000);
    l.pingTimer.unref?.();
  });
  ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      try {
        const j = JSON.parse(String(data));
        if (typeof j.pong === 'number') {
          l.rttMs = Math.max(1, Date.now() - j.pong);
          netDiag.relayRttMs = l.rttMs;
          emit('net', netView());
        }
        if (j.peer !== undefined) {
          l.peer = !!j.peer;
          l.peers = Number(j.peers) || (l.peer ? 1 : 0);
          emit('live', liveState());
        }
      } catch { /* ignore */ }
      return;
    }
    l.rx++;
    l.lastRx = Date.now();
    if (l.role === 'host') {
      if (data.length < 2) return;
      const slot = data[0];
      const payload = data.subarray(1);
      const sock = l.slotSockets.get(slot);
      if (sock) sock.send(payload, l.hostPort, '127.0.0.1');
      else getHostSlotSocket(l, slot).then((s) => { if (!l.stopped) s.send(payload, l.hostPort, '127.0.0.1'); }).catch(() => {});
    } else if (l.gameAddr && l.udp) {
      l.udp.send(data, l.gameAddr.port, l.gameAddr.address);
    }
  });
  ws.on('unexpected-response', (req) => { l.relay = 'refused'; req.destroy(); emit('live', liveState()); });
  ws.on('close', () => {
    clearInterval(l.pingTimer);
    if (l.stopped) return;
    l.peer = false;
    if (l.relay !== 'refused') {
      l.relay = 'reconnecting';
      l.retryTimer = setTimeout(() => openRelay(l), 2000);
    }
    emit('live', liveState());
  });
  ws.on('error', (e) => log('relay error', e.message));
}

function stopLive() {
  if (!live) return;
  live.stopped = true;
  clearTimeout(live.retryTimer);
  clearInterval(live.pingTimer);
  try { live.ws?.removeAllListeners(); live.ws?.on('error', () => {}); live.ws?.close(); } catch { /* ignore */ }
  try { live.udp?.close(); } catch { /* ignore */ }
  for (const sock of live.slotSockets?.values() || []) {
    try { sock.close(); } catch { /* ignore */ }
  }
  live.slotSockets?.clear();
  live = null;
  netDiag.relayRttMs = null;
  if (netDiag.transport === 'relay') netDiag.transport = 'none';
  emit('live', null);
  emit('net', netView());
}

// ---------- live match runner (Authoritative State Machine + Clean Transitions) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DECIDE_MS = 30 * 60000;

function runState() {
  return run ? {
    scrimId: run.scrimId, role: run.role, step: run.step, matchState: run.matchState || 'LOBBY',
    msg: run.msg, error: run.error, active: run.active,
    game: run.game, bestOf: run.bestOf, games: run.games, asking: !!run.ask,
    canRejoin: !!run.canRejoin,
    transport: netDiag.transport,
  } : null;
}

function spectateState() {
  return specRun ? {
    scrimId: specRun.scrimId, active: specRun.active, step: specRun.step,
    msg: specRun.msg, error: specRun.error, game: specRun.game,
    hostName: specRun.hostName, guestName: specRun.guestName,
    transport: netDiag.transport,
  } : null;
}

function buildRemotesForScrim(s, viewerId, isSpectator = false) {
  const out = [];
  const ms = matchStates.get(s.id) || s.matchState || null;
  const stg = stagesOf.get(s.id) || s.stages || {};
  const msByUid = new Map((ms?.participants || []).map((p) => [p.userId, p]));
  const add = (k, uObj, club, isMate, team) => {
    if (!uObj) return;
    const pMs = msByUid.get(uObj.userId);
    const prof = s.profiles?.[uObj.userId];
    const rlName = stg[k]?.name || pMs?.rlName || uObj.rlName || prof?.rlName || '';
    const player = isMate
      ? club?.players?.find((p) => p.human?.userId === uObj.userId)
      : club?.players?.find((p) => p.id === club?.me);
    // Prioritize freshly synced offline career profile title (from Locker), falling back to saved club title.
    const title = prof?.title || pMs?.title || uObj.title || player?.title || null;
    const nick = uObj.nick || uObj.handle || rlName;
    if (rlName || nick) out.push({ name: rlName || nick, nick, handle: uObj.handle, title, team });
  };
  if (isSpectator || s.role !== 'host') add('host', s.host, s.hostClub, false, 0);
  if ((isSpectator || s.role !== 'guest') && !s.vsBots) add('guest', s.guest, s.guestClub, false, 1);
  for (const m of s.mates || []) {
    if (!isSpectator && m.userId === viewerId) continue;
    const club = m.side === 'host' ? s.hostClub : s.guestClub;
    add(`mate:${m.userId}`, m, club, true, m.side === 'host' ? 0 : 1);
  }
  return out;
}

function noteScrim(s) {
  lastStatus.set(s.id, s.status);
  if (s.career) careerIds.add(s.id);
  if (s.stages !== undefined) stagesOf.set(s.id, s.stages || {});
  if (s.matchState) matchStates.set(s.id, s.matchState);
  if (s.signals !== undefined) signalsOf.set(s.id, s.signals || {});
}

function onSignal(d) {
  if (!d || typeof d.kind !== 'string') return;
  signalsOf.set(d.scrimId, { ...(signalsOf.get(d.scrimId) || {}), [d.kind]: d.data });
  if (d.kind === 'tactic' && run?.active && run.scrimId === d.scrimId && run.role === 'host') {
    try { game.writeGuestTactic(d.data); } catch (e) { log('guest tactic:', e.message); }
  }
}

function onScrim(s) {
  const before = lastStatus.get(s.id);
  noteScrim(s);
  if (!['live', 'disputed'].includes(s.status)) {
    if (run && run.scrimId === s.id) stopRun();
    if (live && live.scrimId === s.id) stopLive();
    return;
  }
  const opened = before === 'invited' || ((s.role === 'mate' || s.vsBots) && before === undefined);
  if (s.mode === 'live' && s.status === 'live' && opened && !run?.active) {
    startRun(s).catch((e) => { log('run did not start:', e.message); emit('toast', e.message); });
  }
}

function stopRun(reason) {
  if (!run) return;
  const r = run;
  r.active = false;
  if (reason) r.error = reason;
  netDiag.transport = 'none';
  try { game.lowerCard(); } catch { /* no card up */ }
  try { game.closeTimeout(); } catch { /* ignore */ }
  if (r.armed) { r.armed = false; game.endMatch({ killBots: r.role === 'host', returnToLobby: true }).catch(() => {}); }
  stopLive();
  emit('run', runState());
  emit('net', netView());
}

async function startRun(scrimOrId, opts = {}) {
  if (run?.active) throw new Error('Já tem uma partida ao vivo rodando neste PC.');
  stopSpectate();
  let s = typeof scrimOrId === 'object' ? scrimOrId : null;
  if (!s) {
    const list = await call('scrim.list');
    list.forEach(noteScrim);
    s = list.find((x) => x.id === Number(scrimOrId));
  }
  if (!s || s.mode !== 'live' || !['live', 'disputed'].includes(s.status)) throw new Error('Essa scrim não está ao vivo.');
  if (!s.hostClub || !s.guestClub) throw new Error('Os dois precisam ter um clube salvo.');
  const initialGame = Math.max(1, Number(opts.initialGame) || Number(s.matchState?.game) || 1);
  const r = {
    scrimId: s.id, role: s.role, step: 'launching', matchState: opts.rejoin ? 'IN_GAME' : 'PREPARING',
    msg: opts.rejoin ? 'Reconectando à partida em andamento…' : 'Preparando partida…',
    error: null, active: true, armed: false, canRejoin: false,
    rejoinRequested: false, leaveRequested: false,
    rejoinMode: !!opts.rejoin,
    initialHostAddrs: Array.isArray(opts.hostAddrs) ? opts.hostAddrs : (s.matchState?.hostAddrs || []),
    game: initialGame, bestOf: s.link?.bestOf || 1, games: Array.isArray(s.matchState?.games) ? [...s.matchState.games] : [],
  };
  run = r;
  emit('run', runState());
  liveRun(s, r);
  return runState();
}

async function liveRun(s, r) {
  const current = () => run === r && r.active;
  const mate = s.role === 'mate';
  const bots = !!s.vsBots;
  const other = s.role === 'host' ? 'guest' : 'host';
  const me = game.seatOf(s, user?.id);
  const myClub = me.club;
  const mateKeys = (s.mates || []).filter((m) => m.userId !== user?.id).map((m) => `mate:${m.userId}`);
  const stageOf = (k) => stagesOf.get(s.id)?.[k] || null;
  const theirs = () => stageOf(other);
  const watched = [...(bots && s.role === 'host' ? [] : [other]), ...(s.role === 'host' ? mateKeys : [])];
  const failedAt = (k) => (stageOf(k)?.stage === 'failed' ? stageOf(k).at : null);
  const oldFailure = Object.fromEntries(watched.map((k) => [k, failedAt(k)]));
  const status = (msg, mState) => {
    if (!current()) return;
    r.msg = msg;
    if (mState) r.matchState = mState;
    emit('run', runState());
  };
  const stage = async (step, msg, n = r.game, extra = {}) => {
    r.step = step;
    r.msg = msg;
    if (extra.matchState) r.matchState = extra.matchState;
    emit('run', runState());
    const rlName = game.localName() || undefined;
    await call('scrim.stage', { scrimId: s.id, stage: step, msg, game: n, name: rlName })
      .catch((e) => log('stage not sent:', e.message));
    await call('match.ready', {
      scrimId: s.id, game: n, stage: step, msg, rlName,
      pingMs: netDiag.pingMs ?? undefined,
      ...extra,
    }).catch(() => {});
  };
  const signal = (kind, data) => call('scrim.signal', { scrimId: s.id, kind, data }).catch((e) => log(`${kind} not sent:`, e.message));
  const quitter = () => watched.map((k) => (failedAt(k) && failedAt(k) !== oldFailure[k] ? stageOf(k) : null)).find(Boolean);

  // Fast 150ms event-friendly wait loop (down from 500ms).
  const waitFor = async (ok, ms, timeoutMsg, tick) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (!current()) throw Object.assign(new Error('stopped'), { stopped: true });
      const q = quitter();
      if (q) throw new Error(`O Hub ${q.handle ? `de ${q.handle}` : mate ? 'do anfitrião' : 'do adversário'} parou: ${q.msg || 'erro'}`);
      if (ok()) return true;
      if (tick) await tick();
      await sleep(150);
    }
    if (timeoutMsg) throw new Error(timeoutMsg);
    return false;
  };
  const stopped = () => { throw Object.assign(new Error('stopped'), { stopped: true }); };
  const at = (k, steps, n) => steps.includes(stageOf(k)?.stage) && (stageOf(k).game || 1) === n;
  const theyAre = (steps, n) => (bots && s.role === 'host') || at(other, steps, n);
  const matesAre = (steps, n) => mateKeys.every((k) => at(k, steps, n));
  const signals = () => signalsOf.get(s.id) || {};

  // Build synchronized remote identities for TAB scoreboard titles (titles.txt).
  const remotes = () => buildRemotesForScrim(s, user?.id, false);
  const syncIdentitiesToGame = () => {
    const list = remotes();
    const localTitle = game.careerProfile(myClub)?.title || null;
    try { game.writeTitles(s, user?.id, list, localTitle); } catch (e) { log('titles:', e.message); }
  };

  // Helper to connect/reconnect Guest or Mate to host's LAN server (direct Radmin/LAN -> 4.5s relay failover).
  const connectToHost = async (n, label, fallbackAddrs = []) => {
    const addr = signals().addr?.game === n ? signals().addr : (fallbackAddrs.length ? { addrs: fallbackAddrs } : null);
    const directList = game.directHostCandidates(addr?.addrs, { includeVpn: true });
    const relayTarget = live?.joinPort ? { host: '127.0.0.1', port: live.joinPort, kind: 'relay' } : null;
    const targets = [
      ...directList.map((ip) => ({ host: ip, port: game.HOST_PORT, kind: 'direct' })),
      ...(relayTarget ? [relayTarget] : []),
    ];
    if (!targets.length) throw new Error('Nenhum caminho de rede disponível para conectar ao anfitrião.');

    // Write TAB career tags BEFORE joining the arena so rlcareermode applies them immediately!
    syncIdentitiesToGame();

    let targetIdx = 0;
    let to = targets[0];
    netDiag.transport = to.kind;
    emit('net', netView());

    const mySideStr = me.team === 0 ? 'blue' : 'orange';
    status(`${label}: entrando em ${game.arenaName(game.arenaFor(s, n))} (${to.kind === 'direct' ? `direto ${to.host}` : 'via relay'})…`, 'PREPARING');
    await game.joinMatch(s, n, to, mySideStr);
    await stage('joining', `${label}: conectando à arena…`, n, { matchState: 'PREPARING' });

    let lastTry = Date.now();
    await waitFor(() => game.guestSeated(s, n, me.team), 3 * 60000, 'Não deu para entrar na partida do anfitrião.', async () => {
      const waitWindow = to.kind === 'direct' ? 4500 : 12000; // fast 4.5s direct->relay failover!
      if (Date.now() - lastTry < waitWindow) return;
      lastTry = Date.now();
      if (targetIdx + 1 < targets.length) {
        targetIdx++;
        to = targets[targetIdx];
        netDiag.transport = to.kind;
        emit('net', netView());
        status(`${label}: alternando conexão (${to.kind === 'direct' ? `direto ${to.host}` : 'via relay de baixa latência'})…`, 'PREPARING');
      }
      await game.rejoin(to).catch((e) => log('rejoin:', e.message));
    });

    syncIdentitiesToGame();
    await game.armGuest(s, n, me.side);
    await waitFor(() => game.inMatch(s, n), 15000, null);
  };

  const games = r.games;
  const wins = () => ({
    hostWins: games.filter((g) => g.hostGoals > g.guestGoals).length,
    guestWins: games.filter((g) => g.guestGoals > g.hostGoals).length,
  });
  const need = Math.floor(r.bestOf / 2) + 1;
  let timeoutUsed = false;
  let boosts = {};

  try {
    await stage('launching', 'Abrindo Rocket League e BakkesMod…', 1, { matchState: 'PREPARING', gameOpen: false, ready: false });
    // Pre-warm RLBotServer on host IN PARALLEL with opening the game so bots are ready immediately!
    const prewarmPromise = s.role === 'host' ? game.prewarmBots().catch(() => false) : Promise.resolve(false);
    const logoPaths = game.writeLogos(s.id, await call('scrim.logos', { scrimId: s.id }).catch(() => null));
    const series = (n) => ({ game: n, bestOf: r.bestOf, ...wins(), timeout: !mate && !timeoutUsed && n < r.bestOf });
    const waiting = bots ? 'Preparando a partida…' : 'Esperando adversário…';
    await game.raiseCard(s, logoPaths, waiting, series(1)).catch((e) => log('card:', e.message));
    if (!await game.prepareGame({ current, status }) || !current()) stopped();
    await syncProfile(); // push freshly read Rocket League localName + career tags

    if (!s.career && !r.rejoinMode) {
      game.lowerCard();
      await stage('deciding', 'Jogo aberto: confirme se deseja entrar na partida agora…', 1, { gameOpen: true, ready: false });
      const rival = bots ? s.guestClub?.name : (s.role === 'host' ? s.guest : s.host).handle;
      const ask = { seq: game.askJoin(`Scrim ao vivo${rival ? ` contra ${rival}` : ''}${r.bestOf > 1 ? ` (MD${r.bestOf})` : ''}`), choice: null };
      r.ask = ask;
      emit('run', runState());
      let choice = null;
      try {
        await waitFor(() => (choice = ask.choice || game.joinAnswer(ask.seq)) !== null, DECIDE_MS, 'Ninguém respondeu se entra na partida.');
      } finally {
        game.endAsk();
        if (r.ask === ask) r.ask = null;
        emit('run', runState());
      }
      if (choice === 'decline') {
        if (mate) await stage('failed', 'Recusou a partida.');
        else await call('scrim.cancel', { scrimId: s.id }).catch((e) => log('scrim not cancelled:', e.message));
        stopRun('Você recusou a partida.');
        stopped();
      }
      status('Entrando na partida…', 'PREPARING');
      await game.raiseCard(s, logoPaths, waiting, series(1)).catch((e) => log('card:', e.message));
    }

    const firstWait = (n) => (n === 1 && !s.career ? DECIDE_MS + 3 * 60000 : 3 * 60000);
    // Start multi-peer relay for non-bot matches (supports host + guest + all mates seamlessly!).
    if (!bots && s.link?.password) await startLive({ scrimId: s.id, role: s.role, link: s.link });
    if (s.role === 'host') {
      game.writeGuestTactic({ seq: Date.now(), mode: 'balanced' });
      await prewarmPromise;
    }

    for (let n = r.game || 1; ; n++) {
      r.game = n;
      r.canRejoin = false;
      r.rejoinRequested = false;
      r.leaveRequested = false;
      r.matchState = 'PREPARING';
      const g = series(n);
      const label = r.bestOf > 1 ? `Jogo ${n} (MD${r.bestOf}, ${g.hostWins} x ${g.guestWins})` : 'Partida';
      if (n > 1 && !r.rejoinMode) await game.raiseCard(s, logoPaths, `Jogo ${n}: ${bots ? 'preparando a partida' : 'preparando jogadores'}…`, g).catch((e) => log('card:', e.message));
      if (s.role === 'guest' && !r.rejoinMode) await signal('bots', { game: n, list: game.careerBotInputs(myClub, boosts) });
      if (!r.rejoinMode) {
        await stage('ready', `${label}: pronto. Aguardando participantes…`, n, { matchState: 'PREPARING', gameOpen: true, ready: true });
      }
      await game.drawScoreBug(s, logoPaths, g).catch((e) => log('score bug:', e.message));
      if (!mate) try { game.offerTimeout(s, n, g.timeout); } catch (e) { log('timeout row:', e.message); }
      if (live) live.rx = 0;

      if (s.role === 'host') {
        await waitFor(() => theyAre(['ready', 'joining', 'started'], n), firstWait(n), 'O jogo do adversário não ficou pronto.');
        await waitFor(() => matesAre(['ready', 'joining', 'started'], n), firstWait(n), 'O jogo de um companheiro de elenco não ficou pronto.');
        const blueMates = (s.mates || []).filter((m) => m.side === 'host');
        const blue = blueMates.map((m) => stageOf(`mate:${m.userId}`)?.name || s.profiles?.[m.userId]?.rlName).filter(Boolean);
        if (blue.length < blueMates.length) throw new Error('O nome no Rocket League de um companheiro de elenco não chegou. Reabra o jogo e tente de novo.');

        const guestBots = bots ? () => game.botTeamInputs(s.guestClub, myClub) : () => (signals().bots?.game === n ? signals().bots.list : null);
        await waitFor(() => !!guestBots(), 12000, null);
        status(`${label}: abrindo ${game.arenaName(game.arenaFor(s, n))} e preparando bots…`, 'PREPARING');
        syncIdentitiesToGame();
        r.armed = true;
        const remotesCount = (bots ? 0 : 1) + (s.mates || []).length;
        const curSpecs = (spectatorsOf.get(s.id) || s.matchState?.spectators || []).map((x) => x.rlName).filter(Boolean);

        // PARALLEL START: as soon as LAN UDP 7777 is bound & stand-ins cleared, broadcast addr + hosting
        // so guest/mates start loading the map WHILE career bots finish spawning!
        const onLanReady = async () => {
          const addrs = game.localAddrs().map((a) => a.address);
          await signal('addr', { game: n, addrs });
          await stage('hosting', `${label}: arena pronta! Conectando jogadores e bots em paralelo…`, n, {
            matchState: 'PREPARING', hosting: true, hostAddrs: addrs,
          });
        };

        const hosted = await game.hostMatch(
          s, n,
          { host: game.careerBotInputs(myClub, boosts), guest: guestBots() },
          current,
          { blue, spectators: curSpecs, humans: remotesCount },
          onLanReady,
        );
        if (!hosted) stopped();
        await call('match.ready', { scrimId: s.id, game: n, botsReady: true, hosting: true, seated: true }).catch(() => {});

        if (remotesCount > 0) {
          status(`${label}: bots em campo! Aguardando jogadores entrarem…`, 'COUNTDOWN');
          await waitFor(() => game.guestInMatch(s, n), 3 * 60000, 'O adversário (ou um companheiro) não conseguiu entrar na partida.');
          syncIdentitiesToGame();
          await waitFor(() => theyAre(['started'], n) && matesAre(['started'], n), 25000, null);
        }
        status(`${label}: iniciando contagem regressiva sincronizada…`, 'COUNTDOWN');
        game.startKickoff();
        await waitFor(() => game.kickedOff(s, n), 5000, null);
      } else {
        // Guest OR Mate: connect via direct LAN/VPN first, with FAST 4.5s failover to low-latency multiplexed relay!
        if (!r.rejoinMode) {
          await waitFor(() => theyAre(['hosting', 'started'], n), firstWait(n), 'O anfitrião não abriu a partida.');
          await waitFor(() => signals().addr?.game === n, 8000, null);
        }
        r.armed = true;
        await connectToHost(n, label, r.initialHostAddrs);
        r.rejoinMode = false;
      }

      game.lowerCard();
      await stage('started', `${label} em andamento.`, n, { matchState: 'IN_GAME', seated: true, loaded: true });

      // Live game loop: supports mid-match quit-to-change-preset + rejoin via "Salas & Fila" for Guest/Mate!
      let res = null;
      let lastTactic = null;
      let called = false;
      const hostMovedOn = () => {
        if (s.role === 'host') return false;
        const ms = matchStates.get(s.id);
        return (theirs()?.game || 1) > n || (ms && (ms.game > n || ['MATCH_END', 'NEXT_MATCH', 'FINISHED'].includes(ms.state)));
      };

      while (current()) {
        let leftAt = 0;
        let leftForPreset = false;
        res = null;
        await waitFor(() => {
          const rRead = game.readResult(s.id, n);
          if (rRead) {
            if (s.role !== 'host' && rRead.abandoned && !hostMovedOn()) {
              leftForPreset = true;
              return true;
            }
            res = rRead;
            return true;
          }
          if (hostMovedOn()) return true;
          if (s.role !== 'host') {
            if (r.leaveRequested) { leftForPreset = true; return true; }
            if (!game.isInGame()) {
              if (!leftAt) leftAt = Date.now();
              else if (Date.now() - leftAt >= 1500) { leftForPreset = true; return true; }
            } else {
              leftAt = 0;
            }
          }
          return false;
        }, 60 * 60000, 'O jogo não terminou em 1 hora.', async () => {
          if (s.role === 'guest') {
            const t = game.readTactic();
            if (t && (t.seq !== lastTactic?.seq || t.mode !== lastTactic?.mode)) { lastTactic = t; await signal('tactic', t); }
          }
          if (!called && g.timeout && game.timeoutCalled(s, n)) {
            called = true;
            status('Timeout pedido: a conversa com o time acontece ao fim deste jogo.');
          }
        });

        if (!leftForPreset) break;

        // Player (Guest/Mate) left the match to change car preset — keep match alive & offer Rejoin!
        if (r.leaveRequested) {
          r.leaveRequested = false;
          await game.disconnectMatch(current).catch(() => {});
        }
        game.clearAbandonedResult(s.id, n);
        r.canRejoin = true;
        r.rejoinRequested = false;
        await stage('left', 'Você saiu para trocar preset. Clique em "Entrar novamente na partida" em Salas & Fila quando estiver pronto.', n, {
          matchState: 'IN_GAME', seated: false, loaded: false,
        });

        await waitFor(() => r.rejoinRequested || hostMovedOn(), 60 * 60000, null);
        if (!current()) stopped();
        r.canRejoin = false;
        if (hostMovedOn()) {
          res = null;
          break;
        }
        r.rejoinRequested = false;
        await syncProfile();
        await connectToHost(n, label, r.initialHostAddrs);
        game.lowerCard();
        await stage('started', `${label} em andamento (reconectado).`, n, { matchState: 'IN_GAME', seated: true, loaded: true });
      }

      if (!res) {
        status(`Fim do jogo ${n}. Preparando próximo jogo…`, 'MATCH_END');
        await game.disconnectMatch(current);
        await call('match.cleaned', { scrimId: s.id, game: n }).catch(() => {});
        continue;
      }

      const hostGoals = me.side === 'host' ? res.mine : res.theirs;
      const guestGoals = me.side === 'host' ? res.theirs : res.mine;
      if (hostGoals === guestGoals) {
        if (mate) {
          status(`O jogo ${n} terminou ${hostGoals} x ${guestGoals}.`, 'MATCH_END');
          await game.disconnectMatch(current);
          await call('match.cleaned', { scrimId: s.id, game: n }).catch(() => {});
          continue;
        }
        throw new Error(`O jogo ${n} terminou empatado (${hostGoals} x ${guestGoals}). Envie o placar manualmente abaixo.`);
      }

      games.push({ hostGoals, guestGoals });
      const w = wins();
      r.matchState = 'MATCH_END';
      emit('run', runState());
      if (!mate) {
        await call('match.gameEnd', { scrimId: s.id, game: n, hostGoals, guestGoals, abandoned: !!res.abandoned }).catch(() => {});
      }

      if (Math.max(w.hostWins, w.guestWins) >= need) break;

      // Timeout team-talk calculation
      boosts = {};
      let talk = '';
      if (called) {
        timeoutUsed = true;
        const mine = s.role === 'host' ? w.hostWins : w.guestWins;
        const them = s.role === 'host' ? w.guestWins : w.hostWins;
        try {
          const out = game.timeoutTalk(myClub, { played: games.length, bestOf: r.bestOf, us: mine, them });
          boosts = Object.fromEntries(Object.entries(out).map(([name, o]) => [name, o.delta]));
          const word = { fired: 'pegou fogo', motivated: 'motivado', rattled: 'abalado', unmoved: 'não mudou' };
          talk = ` Timeout: ${Object.entries(out).map(([name, o]) => `${name} ${word[o.kind] || o.kind}${o.delta ? ` (${o.delta > 0 ? '+' : ''}${o.delta})` : ''}`).join(', ')}.`;
        } catch (e) { log('timeout talk:', e.message); }
      }

      // CLEAN TRANSITION BETWEEN CONSECUTIVE MATCHES (never restarts Rocket League!)
      status(`Fim do jogo ${n}: ${hostGoals} x ${guestGoals} (Série ${w.hostWins} x ${w.guestWins}).${talk} Limpando sessão para o próximo jogo…`, 'MATCH_END');
      await waitFor(() => false, 4500, null);
      if (s.role === 'host') {
        await game.stopCareerBots().catch(() => {});
      } else {
        await game.disconnectMatch(current);
      }
      await call('match.cleaned', { scrimId: s.id, game: n }).catch(() => {});
      r.matchState = 'NEXT_MATCH';
      status(`Preparando jogo ${n + 1}…`, 'NEXT_MATCH');
      await waitFor(() => {
        const ms = matchStates.get(s.id);
        return !ms || ms.game > n || ms.allCleaned || ms.state === 'PREPARING';
      }, 6000, null);
    }

    // Series completed normally -> brief podium pause, then return cleanly to RL main lobby (NO game restart!).
    const w = wins();
    r.matchState = 'FINISHED';
    if (mate) {
      status(`Fim da série: ${w.hostWins} x ${w.guestWins}. Voltando ao lobby do Rocket League…`, 'FINISHED');
    } else {
      status(`Fim da série: ${w.hostWins} x ${w.guestWins}. Enviando placar…`, 'FINISHED');
      await call('scrim.report', { scrimId: s.id, games })
        .then(() => status(`Placar confirmado: ${r.bestOf > 1 ? `série ${w.hostWins} x ${w.guestWins}` : `${games[0].hostGoals} x ${games[0].guestGoals}`}. Voltando ao lobby do jogo…`, 'FINISHED'))
        .catch((e) => status(`Placar não enviado (${e.message}). Envie manualmente abaixo.`, 'FINISHED'));
    }
    await sleep(3500);
  } catch (e) {
    if (e.stopped || run !== r) return;
    log('live run failed:', e.message);
    r.error = e.message;
    r.matchState = 'FAILED';
    await stage('failed', e.message, r.game, { matchState: 'FAILED' });
  } finally {
    // GUARANTEED TEARDOWN: returns Rocket League cleanly to main lobby without closing the game!
    if (run === r) {
      r.active = false;
      r.canRejoin = false;
      netDiag.transport = 'none';
      try { game.lowerCard(); } catch { /* ignore */ }
      if (!mate) try { game.closeTimeout(); } catch { /* ignore */ }
      if (r.armed) {
        r.armed = false;
        await game.endMatch({ killBots: s.role === 'host', returnToLobby: true }).catch(() => {});
      }
      stopLive();
      emit('run', runState());
      emit('net', netView());
    }
  }
}

// ---------- Live Spectator Mode ("Assistir partida" / Spec) ----------
function stopSpectate(reason = null) {
  if (!specRun) return;
  const sr = specRun;
  sr.active = false;
  if (reason) sr.msg = reason;
  const id = sr.scrimId;
  netDiag.transport = 'none';
  if (sr.armed) {
    sr.armed = false;
    game.endMatch({ killBots: false, returnToLobby: true }).catch(() => {});
  }
  stopLive();
  if (ctlReady && id) call('room.unspectate', { scrimId: id }).catch(() => {});
  emit('spectate', spectateState());
  emit('net', netView());
}

async function startSpectate({ roomId, code, scrimId, password } = {}) {
  if (run?.active) throw new Error('Você já está jogando uma partida ao vivo neste PC.');
  stopSpectate();
  const sr = {
    scrimId: scrimId ? Number(scrimId) : null,
    active: true,
    armed: false,
    step: 'launching',
    msg: 'Preparando Rocket League para assistir a partida…',
    error: null,
    game: 1,
    hostName: '',
    guestName: '',
  };
  specRun = sr;
  emit('spectate', spectateState());
  const current = () => specRun === sr && sr.active;
  const setStatus = (step, msg) => {
    if (!current()) return;
    sr.step = step;
    sr.msg = msg;
    emit('spectate', spectateState());
  };

  (async () => {
    try {
      const ok = await game.prepareGame({ current, status: (m) => setStatus('launching', m) });
      if (!ok || !current()) return;
      await syncProfile();
      const info = await call('room.spectate', {
        roomId, code, scrimId, password, rlName: game.localName() || undefined,
      });
      if (!current()) return;
      const s = info.scrim;
      sr.scrimId = s.id;
      sr.game = Number(info.game) || 1;
      sr.hostName = s.hostClub?.name || s.host?.handle || 'Azul';
      sr.guestName = s.guestClub?.name || s.guest?.handle || 'Laranja';
      if (info.matchState) matchStates.set(s.id, info.matchState);
      if (s.stages) stagesOf.set(s.id, s.stages);
      if (s.signals) signalsOf.set(s.id, s.signals);

      // Sync TAB titles (offline career tags of all players + bots) BEFORE joining the arena!
      const syncSpecTitles = () => {
        const list = buildRemotesForScrim(s, user?.id, true);
        const localTitle = game.careerProfile(null)?.title || null;
        try { game.writeTitles(s, user?.id, list, localTitle); } catch (e) { log('spec titles:', e.message); }
      };
      syncSpecTitles();

      if (!s.vsBots && s.link?.password) {
        await startLive({ scrimId: s.id, role: 'spectator', link: s.link });
      }

      const joinSpecGame = async (gameNum, fallbackAddrs = []) => {
        const sigAddr = signalsOf.get(s.id)?.addr;
        const addrs = (sigAddr?.game === gameNum && sigAddr.addrs?.length)
          ? sigAddr.addrs
          : (matchStates.get(s.id)?.hostAddrs?.length ? matchStates.get(s.id).hostAddrs : fallbackAddrs);
        const directList = game.directHostCandidates(addrs, { includeVpn: true });
        const relayTarget = live?.joinPort ? { host: '127.0.0.1', port: live.joinPort, kind: 'relay' } : null;
        const targets = [
          ...directList.map((ip) => ({ host: ip, port: game.HOST_PORT, kind: 'direct' })),
          ...(relayTarget ? [relayTarget] : []),
        ];
        if (!targets.length) throw new Error('O anfitrião ainda não abriu a arena. Tente novamente em alguns segundos.');

        syncSpecTitles();
        sr.armed = true;
        let idx = 0;
        let to = targets[0];
        netDiag.transport = to.kind;
        emit('net', netView());
        setStatus('joining', `Entrando no Spec de ${sr.hostName} x ${sr.guestName} (${to.kind === 'direct' ? `direto ${to.host}` : 'via relay'})…`);
        await game.joinSpectate(s, gameNum, to);

        let lastTry = Date.now();
        for (const end = Date.now() + 90000; Date.now() < end && current();) {
          if (game.spectatorSeated(s, gameNum)) break;
          const winMs = to.kind === 'direct' ? 4500 : 12000;
          if (Date.now() - lastTry >= winMs) {
            lastTry = Date.now();
            if (idx + 1 < targets.length) {
              idx++;
              to = targets[idx];
              netDiag.transport = to.kind;
              emit('net', netView());
              setStatus('joining', `Alternando conexão do Spec (${to.kind === 'direct' ? `direto ${to.host}` : 'via relay'})…`);
            }
            await game.rejoin(to).catch(() => {});
          }
          await sleep(150);
        }
        if (!current()) return;
        syncSpecTitles();
        setStatus('watching', `Assistindo ${sr.hostName} x ${sr.guestName} (Jogo ${gameNum}) em modo Espectador.`);
      };

      await joinSpecGame(sr.game, info.hostAddrs || []);

      // Follow multi-game series automatically; exit cleanly if user leaves in RL or series finishes.
      let leftAt = 0;
      while (current()) {
        const ms = matchStates.get(s.id);
        if (ms && ['FINISHED', 'CANCELLED', 'FAILED'].includes(ms.state)) break;
        const sigAddr = signalsOf.get(s.id)?.addr;
        if (sigAddr && sigAddr.game > sr.game) {
          sr.game = sigAddr.game;
          setStatus('switching', `Indo para o Jogo ${sr.game} no modo Espectador…`);
          await game.disconnectMatch(current).catch(() => {});
          if (!current()) break;
          await joinSpecGame(sr.game, sigAddr.addrs || []);
          leftAt = 0;
        } else if (!game.isInGame()) {
          if (!leftAt) leftAt = Date.now();
          else if (Date.now() - leftAt >= 2500) {
            setStatus('left', 'Você saiu do modo Espectador.');
            break;
          }
        } else {
          leftAt = 0;
        }
        await sleep(500);
      }
    } catch (e) {
      if (current()) {
        sr.error = e.message;
        sr.msg = e.message;
        emit('spectate', spectateState());
        emit('toast', e.message);
      }
    } finally {
      if (specRun === sr) {
        stopSpectate(sr.error ? null : (sr.msg || 'Modo Espectador encerrado.'));
      }
    }
  })();

  return spectateState();
}

// ---------- IPC wiring ----------
function handle(name, fn) {
  ipcMain.handle(`online:${name}`, async (e, arg) => {
    uiClients.add(e.sender.id);
    try { return { ok: true, data: await fn(arg || {}, e) }; } catch (err) { return { ok: false, msg: err.message || String(err), ...(err.code ? { code: err.code } : {}) }; }
  });
}

function init() {
  const addPreload = (ses) => {
    const list = ses.getPreloads();
    if (!list.includes(PRELOAD)) ses.setPreloads([...list, PRELOAD]);
  };
  app.on('session-created', addPreload);
  app.whenReady().then(() => {
    dir = path.join(app.getPath('userData'), 'online');
    loadSettings();
    addPreload(session.defaultSession);
    game.ensureSeatIpc();
    try { update.init(dir, { onChange: (v) => emit('update', v), log }); } catch (e) { log('updater not started:', e.message); }
    openRoom();
    if (activeTargetUrl()) connect();
  });

  handle('state', () => state());
  handle('net', () => netView());
  handle('reconnect', () => {
    reconnectAttempt = 0;
    lastError = null;
    connect();
    return state();
  });
  handle('update.restart', () => update.restart());
  handle('setNick', ({ nick }) => {
    const n = String(nick || '').trim();
    if (!/^[A-Za-z0-9_]{3,16}$/.test(n)) throw new Error('Nick: 3–16 letras, números ou _.');
    settings.nick = n;
    saveSettings();
    return goToRoom(activeTargetUrl());
  });
  handle('joinRoom', ({ ip }) => {
    const origin = roomUrl(ip);
    if (!origin) throw new Error('Digite um IP (ex: 26.12.34.56) ou URL de servidor dedicado (ex: https://servidor.com).');
    return goToRoom(origin);
  });
  handle('leaveRoom', () => goToRoom(null));
  handle('call', ({ t, args, reqKey }) => uiCall(t, args, reqKey));
  handle('saves', () => careerSaves());
  handle('botTeams', async (arg) => {
    const club = arg?.save ? idClub(saveClub(arg.save)) : (await call('me')).club;
    return { teams: game.botTeams(club), players: game.botPlayers(club) };
  });
  handle('live.run', ({ scrimId }) => startRun(Number(scrimId)));
  handle('live.rejoin', async ({ scrimId }) => {
    const id = Number(scrimId || run?.scrimId);
    if (run?.active && (!id || run.scrimId === id)) {
      if (run.ask) {
        run.ask.choice = 'join';
        return runState();
      }
      if (run.canRejoin) {
        run.rejoinRequested = true;
        return runState();
      }
      return runState();
    }
    if (!id) throw new Error('Nenhuma partida ativa para entrar novamente.');
    const info = await call('match.joinInfo', { scrimId: id });
    return startRun(info.scrim, { rejoin: true, initialGame: info.game, hostAddrs: info.hostAddrs });
  });
  handle('live.leaveForPreset', () => {
    if (!run?.active) throw new Error('Nenhuma partida ativa.');
    if (run.role === 'host') throw new Error('O anfitrião hospeda o servidor da partida — troque o preset antes de iniciar ou entre os jogos.');
    run.leaveRequested = true;
    return runState();
  });
  handle('live.spectate', (args) => startSpectate(args || {}));
  handle('live.unspectate', () => {
    stopSpectate('Você saiu do modo Espectador.');
    return spectateState();
  });
  handle('live.answer', ({ choice }) => {
    if (!run?.active || !run.ask) throw new Error('Nenhuma partida esperando a sua resposta.');
    run.ask.choice = choice === 'decline' ? 'decline' : 'join';
    return runState();
  });
  handle('live.cancel', async () => {
    if (run?.active) {
      const id = run.scrimId;
      stopRun('Parado por você.');
      await call('scrim.stage', { scrimId: id, stage: 'failed', msg: 'O adversário parou a partida.' }).catch(() => {});
    }
    return runState();
  });
  handle('live.forceCancel', async ({ scrimId, cancelRoom = false } = {}) => {
    const id = Number(scrimId || run?.scrimId || specRun?.scrimId || 0);
    const wasHost = run?.role === 'host';
    stopRun('Cancelado por você.');
    stopSpectate('Cancelado por você.');
    stopLive();
    await game.endMatch({ killBots: wasHost, returnToLobby: true }).catch(() => {});
    if (ctlReady) {
      if (id) await call('scrim.cancel', { scrimId: id }).catch(() => {});
      if (cancelRoom) await call('room.cancelMatch').catch(() => {});
    }
    return { run: runState(), spectate: spectateState() };
  });
  app.on('before-quit', () => {
    stopPingLoop();
    stopRun();
    stopSpectate();
    stopLive();
    game.closeSeatIpc();
    try { room?.server?.close(); } catch { /* closed */ }
  });
}

module.exports = { init, validServerUrl, roomUrl };
