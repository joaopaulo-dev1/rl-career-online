'use strict';
// Main-process side of the online mode: this PC's room (the online server, run in
// the Hub), the sign-in and control socket to the room it is in, career-save import, the UDP<->WebSocket game relay and the live
// scrim run (open the game, host or join, start the match; see game.js). Talks to
// the UI (preload.js) over IPC only.

const { app, ipcMain, session, safeStorage, webContents } = require('electron');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const WebSocket = require('ws');
const game = require('./game');
const lobby = require('./lobby/server');
const update = require('./update');

const PRELOAD = path.join(__dirname, 'preload.js');
const LOGO_MAX_CHARS = 96 * 1024; // the server's limit for a club crest
const DEFAULTS = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();
const ALLOWED_CALLS = new Set([
  'me', 'friends.list', 'friends.request', 'friends.respond', 'friends.remove',
  'club.save', 'club.of', 'club.logo', 'club.invite', 'club.respond', 'club.remove', 'club.leave', 'scrim.invite', 'scrim.bots', 'scrim.respond', 'scrim.cancel', 'scrim.report', 'scrim.list',
  // Carreira Online (the room's league)
  'career.get', 'career.create', 'career.join', 'career.leave', 'career.start', 'career.play', 'career.end', 'career.logo',
  'career.roster', 'career.simulate', 'career.simAnswer', 'career.day', 'career.trainSet', 'career.train',
]);

let dir;
let settings = {};
let token = null; // the sign-in at the room this Hub is in now
let user = null;
let ctl = null;
let ctlReady = false;
let reconnectTimer = null;
let callSeq = 0;
const pending = new Map();
const uiClients = new Set();
let live = null;
let run = null; // the live scrim this PC is opening or playing
const stagesOf = new Map(); // scrimId -> { host, guest } launch stages
const lastStatus = new Map(); // scrimId -> status last seen from the server
const careerIds = new Set(); // the live matches that are Carreira Online games
const signalsOf = new Map(); // scrimId -> the other side's latest { bots, tactic, timeout }

const log = (...a) => console.log('[online]', ...a);

// ---------- persistence ----------
function loadSettings() {
  try { settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')); } catch { settings = {}; }
}
function saveSettings() {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
}
// Every Hub opens its own room (a small copy of the online server, on this PC) as it
// starts. A friend joins it with this PC's address (Radmin VPN or LAN); whoever invites
// to a live scrim hosts the match. The Hub signs in to each room by itself, with the
// nick the player chose and a secret of this install.
const ROOM_PORT = Number(process.env.RLO_ROOM_PORT) || 27870; // RLO_ROOM_PORT: tests run two rooms on one PC
const ownRoom = `http://127.0.0.1:${ROOM_PORT}`;
const serverUrl = () => settings.joined || ownRoom;
let room = null; // this PC's room: { server, up, error }

function validServerUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { return null; }
  const h = u.hostname;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(h)
    || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|25\.|26\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username || u.password || u.search || u.hash) return null;
  return u.origin;
}

// A friend's room from what the player typed: his IP (Radmin VPN or LAN), port optional.
function roomUrl(raw) {
  const m = /^\s*(?:https?:\/\/)?(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{2,5}))?\/?\s*$/.exec(String(raw || ''));
  return m ? validServerUrl(`http://${m[1]}:${m[2] || ROOM_PORT}`) : null;
}

// This PC's addresses a friend can reach, Radmin VPN first.
const roomAddrs = () => game.localAddrs().map((a) => a.address).sort((a, b) => b.startsWith('26.') - a.startsWith('26.'));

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
    // Every network of this PC: friends come by Radmin VPN or by the LAN.
    server.listen(ROOM_PORT, '0.0.0.0', () => { room.up = true; log('room open on port', ROOM_PORT); connect(); });
  } catch (e) { room.error = e.message; log('room not opened:', e.message); }
}

// The secret this install signs in to rooms with (encrypted when Windows allows it).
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

// Signs in to the room this Hub is in: with the account it made there, or a new one.
async function signIn() {
  const origin = serverUrl();
  const post = async (kind, body) => {
    let res;
    try {
      res = await fetch(`${origin}/api/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch { throw new Error(settings.joined ? 'Não deu para chegar na sala do amigo. Ele está com o Hub aberto e na mesma rede (Radmin VPN ou LAN)?' : 'A sua sala ainda não abriu.'); }
    return res.json().catch(() => ({}));
  };
  const known = settings.rooms?.[origin]?.handle;
  const mine = known && known.split('#')[0].toLowerCase() === String(settings.nick).toLowerCase();
  let out = mine ? await post('login', { handle: known, password: roomPass() }) : null;
  if (!out?.ok) out = await post('register', { nick: settings.nick, password: roomPass() });
  if (!out.ok) throw new Error(out.msg || 'Não deu para entrar na sala.');
  settings.rooms = { ...(settings.rooms || {}), [origin]: { handle: `${out.data.user.nick}#${out.data.user.tag}` } };
  saveSettings();
  token = out.data.token;
  user = out.data.user;
}

// Moves this Hub to another room (a friend's, or null for its own).
function goToRoom(origin) {
  if (run?.active) throw new Error('Tem uma scrim ao vivo rodando: pare ela antes de trocar de sala.');
  stopLive();
  settings.joined = origin && origin !== ownRoom ? origin : null;
  if (settings.joined) settings.recent = [settings.joined, ...(settings.recent || []).filter((x) => x !== settings.joined)].slice(0, 5);
  saveSettings();
  token = null;
  user = null;
  lastError = null;
  // Scrim ids are each room's own.
  stagesOf.clear(); lastStatus.clear(); signalsOf.clear(); careerIds.clear();
  connect();
  return state();
}

// The club goes along to every room: this PC keeps the last one saved. Friends in its
// roster belong to the room they joined in, so they stay out; their places go back to
// the club's own players.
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
    return;
  }
  if (!settings.club) return;
  await call('club.save', { club: settings.club });
  log('club brought to this room');
  emit('refresh');
}

// Once, from the online server used before rooms: the nick and the club.
async function bringOldAccount() {
  if (settings.club || settings.oldChecked) return;
  let oldToken = null;
  try {
    const buf = fs.readFileSync(path.join(dir, 'session.bin'));
    oldToken = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : null;
  } catch { /* none */ }
  const old = settings.serverUrl || DEFAULTS.serverUrl;
  if (!oldToken || !old) { settings.oldChecked = true; saveSettings(); return; }
  await new Promise((resolve) => {
    const ws = new WebSocket(`${old.replace(/^http/, 'ws')}/ws`, { headers: { Authorization: `Bearer ${oldToken}` } });
    const done = () => { clearTimeout(timer); try { ws.terminate(); } catch { /* closed */ } resolve(); };
    const timer = setTimeout(done, 8000);
    let me = null;
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.push === 'hello') {
        me = msg.data.user;
        if (!settings.nick) settings.nick = me.nick;
        return ws.send(JSON.stringify({ id: 1, t: 'club.of', args: { userId: me.id } }));
      }
      if (msg.re === 1) {
        const club = msg.ok ? msg.data : null;
        if (!club) { settings.oldChecked = true; return done(); }
        if (!club.hasLogo) { rememberClub(clubPayload(club, null)); settings.oldChecked = true; return done(); }
        ws.once('message', (raw2) => {
          let m2;
          try { m2 = JSON.parse(String(raw2)); } catch { m2 = null; }
          rememberClub(clubPayload(club, m2?.ok ? m2.data : null));
          settings.oldChecked = true;
          done();
        });
        ws.send(JSON.stringify({ id: 2, t: 'club.logo', args: { userId: me.id } }));
      }
    });
    ws.on('error', done);
    ws.on('close', done);
  });
  saveSettings();
  if (settings.club) log('club and nick brought from the old online server');
}

// ---------- UI bridge ----------
function emit(type, data) {
  for (const id of uiClients) {
    const wc = webContents.fromId(id);
    if (!wc || wc.isDestroyed()) uiClients.delete(id);
    else wc.send('online:push', { type, data });
  }
}
let lastError = null; // why this Hub is not in its room (shown on the page)
const state = () => ({
  loggedIn: !!settings.nick, nick: settings.nick || '', user, connected: ctlReady, error: lastError,
  room: { at: settings.joined || null, up: !!room?.up, error: room?.error || null, port: ROOM_PORT, addrs: roomAddrs(), recent: settings.recent || [] },
  live: liveState(), run: runState(), update: update.view(),
});

// ---------- control socket ----------
// Drops a socket for good. One still connecting (a room that answered 401 leaves it so)
// emits 'error' when terminated: with its listeners gone, that error would take the
// whole Hub down, so a no-op listener stays on it.
function dropSocket(ws) {
  ws.removeAllListeners();
  ws.on('error', () => {});
  try { ws.terminate(); } catch { /* already closed */ }
}

function connect() {
  clearTimeout(reconnectTimer);
  if (ctl) { dropSocket(ctl); ctl = null; }
  ctlReady = false;
  if (!settings.nick || (!settings.joined && !room?.up)) return emit('state', state());
  if (!token) {
    const at = serverUrl();
    signIn().then(() => { lastError = null; connect(); }, (e) => {
      if (serverUrl() !== at) return;
      lastError = e.message;
      emit('state', state());
      reconnectTimer = setTimeout(connect, 5000);
    });
    return;
  }
  const ws = new WebSocket(serverUrl().replace(/^http/, 'ws') + '/ws', { headers: { Authorization: `Bearer ${token}` } });
  ctl = ws;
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
      ctlReady = true;
      emit('state', state());
      emit('friends', msg.data.friends);
      // Know each scrim's status, so accepting one opened before this start still opens the game.
      call('scrim.list').then((list) => list.forEach(noteScrim)).catch(() => {});
      keepClub().catch((e) => log('club not kept:', e.message)).finally(() => syncClub());
      return;
    }
    if (msg.push === 'scrim') onScrim(msg.data);
    if (msg.push === 'scrimStage') stagesOf.set(msg.data.scrimId, msg.data.stages);
    if (msg.push === 'scrimSignal') onSignal(msg.data);
    if (msg.push) emit(msg.push, msg.data);
  });
  ws.on('unexpected-response', (req, res) => {
    req.destroy();
    if (res.statusCode === 401) { token = null; user = null; reconnectTimer = setTimeout(connect, 1000); }
  });
  ws.on('close', () => {
    if (ctl !== ws) return;
    ctlReady = false;
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('Desconectado do servidor.')); }
    pending.clear();
    emit('state', state());
    if (settings.nick) reconnectTimer = setTimeout(connect, 4000);
  });
  ws.on('error', (e) => log('ws error', e.message));
}

// Commands the UI may send; this process may also send its own (scrim.stage).
// The club's ratings and titles are its career's: a player who got better there is
// better online too (the card, simulated scrims, the live bots), and wears the title
// he has there. Brought up to date when the Hub
// connects, when the UI reads the account, and before a scrim is created or accepted,
// since a scrim keeps the clubs as they were then.
let clubSync = null;
function syncClub() {
  if (!clubSync) {
    clubSync = (async () => {
      if (!user) return;
      const club = await call('club.of', { userId: user.id });
      const players = club && game.freshPlayers(club);
      if (!players) return;
      const logo = club.hasLogo ? await call('club.logo', { userId: user.id }) : null;
      if (club.hasLogo && !logo) return; // never save the club without its crest
      // The lineup names the club's players by name and the friends in it by nick#tag.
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

// A Carreira Online game is played with the club's league roster, so accepting one does
// not touch the Online tab club; signing up takes the team of a career save.
const SYNC_FIRST = new Set(['me', 'scrim.invite', 'scrim.bots', 'scrim.respond']);
async function uiCall(t, args) {
  if (!ALLOWED_CALLS.has(t)) throw new Error('Comando inválido.');
  if (SYNC_FIRST.has(t) && !(t === 'scrim.respond' && careerIds.has(Number(args?.scrimId)))) await syncClub();
  // Against bots the page names a team of the career; this Hub reads it from the save.
  if (t === 'scrim.bots') {
    const { club } = await call('me');
    const pick = args?.teamId !== undefined ? { teamId: args.teamId } : { playerIds: args?.playerIds, name: args?.name, colors: args?.colors };
    pick.ratings = args?.ratings; // the overalls the host set for this match
    args = { team: game.botTeamClub(club, pick), bestOf: args?.bestOf };
  }
  // Carreira Online: the bot clubs are the strongest teams of a region of this Hub's
  // career (read from the save, never written); their crests follow one by one.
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
  const out = await call(t, args);
  if (crests) {
    crests.forEach((logo, i) => { if (logo) call('career.botLogo', { key: `b${i + 1}`, logo }).catch((e) => log('bot crest not sent:', e.message)); });
  }
  if (t === 'club.save') {
    if (out) rememberClub(clubPayload(out, args?.club?.logo || settings.club?.logo || null));
    syncClub(); // a club just imported from a save gets its titles
  }
  return out;
}

function call(t, args) {
  if (!ctl || !ctlReady) return Promise.reject(new Error('Sem conexão com o servidor online.'));
  const id = ++callSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Servidor demorou para responder.')); }, 10000);
    pending.set(id, { resolve, reject, timer });
    ctl.send(JSON.stringify({ id, t, args: args || {} }));
  });
}

// ---------- career saves (read-only) ----------
// The team of a career save as the room takes a club, for the Carreira Online: VOCÊ and
// the starters first, then the bench, up to five; its crest; ratings and titles from the
// career. Names and tags are cut to what the room accepts.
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
// The same club with ids, as the career's lookups (game.js) take a club.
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
  return out.sort((a, b) => b.mtime - a.mtime); // the newest first: the career just played
}

// ---------- live relay (UDP <-> WebSocket) ----------
// Host: the game's LAN listen server runs on 127.0.0.1:7777; one local UDP socket
// stands in for the remote guest. Guest: when the PCs share no network, the game joins
// 127.0.0.1:joinPort, which is a local UDP socket forwarding to the host through the server. joinPort is the
// random port the server picked for this invite (or the next free one), and the
// relay asks for the invite's random password: both come with the scrim, so neither
// player types anything.
function liveState() {
  return live ? { scrimId: live.scrimId, role: live.role, joinPort: live.joinPort, relay: live.relay, peer: live.peer } : null;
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
  const l = {
    scrimId: Number(scrimId), role: role === 'host' ? 'host' : 'guest', hostPort: game.HOST_PORT, key: link.password,
    relay: 'connecting', peer: false, stopped: false, rx: 0, lastRx: 0,
  };
  if (l.role === 'host') {
    l.udp = await bindUdp(0);
    l.udp.on('message', (msg) => { if (l.ws?.readyState === WebSocket.OPEN) l.ws.send(msg, { binary: true }); });
  } else {
    for (let p = link.port; p < link.port + 10 && !l.udp; p++) {
      try { l.udp = await bindUdp(p); l.joinPort = p; } catch { /* port busy */ }
    }
    if (!l.udp) throw new Error(`Nenhuma porta UDP livre entre ${link.port} e ${link.port + 9}.`);
    l.udp.on('message', (msg, rinfo) => {
      l.gameAddr = rinfo;
      if (l.ws?.readyState === WebSocket.OPEN) l.ws.send(msg, { binary: true });
    });
  }
  l.udp.on('error', (e) => log('udp error', e.message));
  live = l;
  openRelay(l);
  return liveState();
}

function openRelay(l) {
  if (l.stopped) return;
  const ws = new WebSocket(`${serverUrl().replace(/^http/, 'ws')}/relay?scrim=${l.scrimId}&key=${encodeURIComponent(l.key)}`, {
    headers: { Authorization: `Bearer ${token}` }, perMessageDeflate: false,
  });
  l.ws = ws;
  ws.on('open', () => { l.relay = 'open'; emit('live', liveState()); });
  ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      try { l.peer = !!JSON.parse(String(data)).peer; } catch { /* ignore */ }
      return emit('live', liveState());
    }
    l.rx++;
    l.lastRx = Date.now();
    if (l.role === 'host') l.udp.send(data, l.hostPort, '127.0.0.1');
    else if (l.gameAddr) l.udp.send(data, l.gameAddr.port, l.gameAddr.address);
  });
  ws.on('unexpected-response', (req) => { l.relay = 'refused'; req.destroy(); emit('live', liveState()); });
  ws.on('close', () => {
    if (l.stopped) return;
    l.peer = false;
    if (l.relay !== 'refused') { l.relay = 'reconnecting'; setTimeout(() => openRelay(l), 3000); }
    emit('live', liveState());
  });
  ws.on('error', (e) => log('relay error', e.message));
}

function stopLive() {
  if (!live) return;
  live.stopped = true;
  try { live.ws?.close(); } catch { /* ignore */ }
  try { live.udp?.close(); } catch { /* ignore */ }
  live = null;
  emit('live', null);
}

// ---------- live scrim run ----------
// Both Hubs run this when a live scrim is accepted, the way a career match starts:
// open the game and put the loading card up; once both games are open the host's
// career plugin creates the match, the career bots of both rosters take their places
// (the guest's Hub sends what its own bots are built from) and the guest joins it; the
// card comes down when the two games are connected. A series is played one game at a
// time, the way the Hub plays a career series, with each side's timeout giving its bots
// the team talk's boost for the next game. When the series ends, each Hub sends the
// scores the plugin read from the game. Each Hub tells the other, through the server,
// which stage of which game it has reached: launching, ready, hosting (host), joining
// (guest), started, or failed.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// How long a player of an Online tab scrim may take to go into the match (changing his
// car preset first); the others wait that long for him before the first game.
const DECIDE_MS = 30 * 60000;

function runState() {
  return run ? {
    scrimId: run.scrimId, role: run.role, step: run.step, msg: run.msg, error: run.error, active: run.active,
    game: run.game, bestOf: run.bestOf, games: run.games, asking: !!run.ask,
  } : null;
}

function noteScrim(s) {
  lastStatus.set(s.id, s.status);
  if (s.career) careerIds.add(s.id);
  if (s.stages !== undefined) stagesOf.set(s.id, s.stages || {});
  if (s.signals !== undefined) signalsOf.set(s.id, s.signals || {});
}

// What the other Hub said. On the host, the guest's tactics button goes straight to
// the file its bots follow.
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
  // Accepting a live scrim opens the game on both PCs, and on the PCs of the friends in
  // the starting threes (a friend in the guest's three first hears of it then).
  // A match against bots starts as it is made, on the host's PC too.
  const opened = before === 'invited' || ((s.role === 'mate' || s.vsBots) && before === undefined);
  if (s.mode === 'live' && s.status === 'live' && opened && !run?.active) {
    startRun(s).catch((e) => { log('run did not start:', e.message); emit('toast', e.message); });
  }
}

function stopRun(reason) {
  if (!run) return;
  run.active = false;
  if (reason) run.error = reason;
  try { game.lowerCard(); } catch { /* no card up */ }
  if (run.armed) { run.armed = false; game.endMatch(); }
  emit('run', runState());
}

async function startRun(scrimOrId) {
  if (run?.active) throw new Error('Já tem uma partida ao vivo rodando neste PC.');
  let s = typeof scrimOrId === 'object' ? scrimOrId : null;
  if (!s) {
    const list = await call('scrim.list');
    list.forEach(noteScrim);
    s = list.find((x) => x.id === Number(scrimOrId));
  }
  if (!s || s.mode !== 'live' || !['live', 'disputed'].includes(s.status)) throw new Error('Essa scrim não está ao vivo.');
  if (!s.hostClub || !s.guestClub) throw new Error('Os dois precisam ter um clube salvo.');
  const r = {
    scrimId: s.id, role: s.role, step: 'launching', msg: 'Preparando…', error: null, active: true,
    game: 1, bestOf: s.link?.bestOf || 1, games: [],
  };
  run = r;
  emit('run', runState());
  liveRun(s, r); // carries on by itself; progress reaches the UI as 'run' pushes
  return runState();
}

async function liveRun(s, r) {
  const current = () => run === r && r.active;
  // A friend in a starting three ('mate') follows the host, where his match is.
  const mate = s.role === 'mate';
  // Against bots there is no other club owner: the host waits on his friends only.
  const bots = !!s.vsBots;
  const other = s.role === 'host' ? 'guest' : 'host';
  const me = game.seatOf(s, user?.id);
  const myClub = me.club;
  const mateKeys = (s.mates || []).filter((m) => m.userId !== user?.id).map((m) => `mate:${m.userId}`);
  const stageOf = (k) => stagesOf.get(s.id)?.[k] || null;
  const theirs = () => stageOf(other);
  // Whose Hub stopping stops this one: the other side's, and on the host every mate's.
  const watched = [...(bots && s.role === 'host' ? [] : [other]), ...(s.role === 'host' ? mateKeys : [])];
  const failedAt = (k) => (stageOf(k)?.stage === 'failed' ? stageOf(k).at : null);
  const oldFailure = Object.fromEntries(watched.map((k) => [k, failedAt(k)])); // from an earlier try: not this one
  const status = (msg) => { if (current()) { r.msg = msg; emit('run', runState()); } };
  const stage = async (step, msg, n = r.game) => {
    r.step = step;
    r.msg = msg;
    emit('run', runState());
    // The player's name in Rocket League goes along: the host seats a friend on his
    // club's side by it, and each PC puts the career titles on the cars by it.
    await call('scrim.stage', { scrimId: s.id, stage: step, msg, game: n, name: game.localName() || undefined })
      .catch((e) => log('stage not sent:', e.message));
  };
  const signal = (kind, data) => call('scrim.signal', { scrimId: s.id, kind, data }).catch((e) => log(`${kind} not sent:`, e.message));
  const quitter = () => watched.map((k) => (failedAt(k) && failedAt(k) !== oldFailure[k] ? stageOf(k) : null)).find(Boolean);
  // Waits until ok() holds; gives up early if this run ended or a Hub it waits on failed.
  const waitFor = async (ok, ms, timeoutMsg, tick) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (!current()) throw Object.assign(new Error('stopped'), { stopped: true });
      const q = quitter();
      if (q) throw new Error(`O Hub ${q.handle ? `de ${q.handle}` : mate ? 'do anfitrião' : 'do adversário'} parou: ${q.msg || 'erro'}`);
      if (ok()) return true;
      if (tick) await tick();
      await sleep(500);
    }
    if (timeoutMsg) throw new Error(timeoutMsg);
    return false;
  };
  const stopped = () => { throw Object.assign(new Error('stopped'), { stopped: true }); };
  // The other side (and the mates) at this stage of game n.
  const at = (k, steps, n) => steps.includes(stageOf(k)?.stage) && (stageOf(k).game || 1) === n;
  const theyAre = (steps, n) => (bots && s.role === 'host') || at(other, steps, n);
  const matesAre = (steps, n) => mateKeys.every((k) => at(k, steps, n));
  const signals = () => signalsOf.get(s.id) || {};
  // The players on the other PCs with a career title, by their Rocket League names.
  const remotes = () => {
    const out = [];
    const add = (k, p) => { const name = stageOf(k)?.name; if (name && p?.title) out.push({ name, title: p.title }); };
    if (s.role !== 'host') add('host', s.hostClub.players.find((p) => p.id === s.hostClub.me));
    if (s.role !== 'guest') add('guest', s.guestClub.players.find((p) => p.id === s.guestClub.me));
    for (const m of s.mates || []) {
      if (m.userId === user?.id) continue;
      const club = m.side === 'host' ? s.hostClub : s.guestClub;
      add(`mate:${m.userId}`, club.players.find((p) => p.human?.userId === m.userId));
    }
    return out;
  };
  const putTitles = () => { try { game.writeTitles(s, user?.id, remotes()); } catch (e) { log('titles:', e.message); } };

  const games = r.games; // [{ hostGoals, guestGoals }], blue (host) first
  const wins = () => ({
    hostWins: games.filter((g) => g.hostGoals > g.guestGoals).length,
    guestWins: games.filter((g) => g.guestGoals > g.hostGoals).length,
  });
  const need = Math.floor(r.bestOf / 2) + 1;
  let timeoutUsed = false;
  let boosts = {}; // this side's bot players' boosts for the next game, from a timeout

  try {
    await stage('launching', 'Abrindo o Rocket League e o BakkesMod…', 1);
    const logoPaths = game.writeLogos(s.id, await call('scrim.logos', { scrimId: s.id }).catch(() => null));
    // The timeout is the club owner's call: a mate's screen does not offer it.
    const series = (n) => ({ game: n, bestOf: r.bestOf, ...wins(), timeout: !mate && !timeoutUsed && n < r.bestOf });
    const waiting = bots ? 'Preparando a partida…' : 'Esperando adversário…';
    await game.raiseCard(s, logoPaths, waiting, series(1)).catch((e) => log('card:', e.message));
    if (!await game.prepareGame({ current, status }) || !current()) stopped();

    // An Online tab scrim: with the game open, the player says (in the game, or here)
    // whether he goes into the match now. "Não" leaves him in the menus to change his
    // car preset, with a button in the game to go in or turn the match down later.
    // A Carreira Online game goes straight in.
    if (!s.career) {
      game.lowerCard();
      await stage('deciding', 'Jogo aberto: escolhendo se entra na partida agora (pode estar trocando o preset)…', 1);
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
        // Turning it down ends the scrim for everyone; a friend in a starting three only leaves it.
        if (mate) await stage('failed', 'Recusou a partida.');
        else await call('scrim.cancel', { scrimId: s.id }).catch((e) => log('scrim not cancelled:', e.message));
        stopRun('Você recusou a partida.');
        stopped();
      }
      status('Entrando na partida…');
      await game.raiseCard(s, logoPaths, waiting, series(1)).catch((e) => log('card:', e.message));
    }
    // Before the first game of a scrim, the others may still be choosing.
    const firstWait = (n) => (n === 1 && !s.career ? DECIDE_MS + 5 * 60000 : 5 * 60000);
    if (!mate && !bots) await startLive({ scrimId: s.id, role: s.role, link: s.link });
    if (s.role === 'host') game.writeGuestTactic({ seq: Date.now(), mode: 'balanced' });

    for (let n = 1; ; n++) {
      r.game = n;
      const g = series(n);
      const label = r.bestOf > 1 ? `Jogo ${n} (MD${r.bestOf}, ${g.hostWins} x ${g.guestWins})` : 'Partida';
      if (n > 1) await game.raiseCard(s, logoPaths, `Jogo ${n}: ${bots ? 'preparando a partida' : 'esperando adversário'}…`, g).catch((e) => log('card:', e.message));
      // What the host builds this side's bots from, for this game.
      if (s.role === 'guest') await signal('bots', { game: n, list: game.careerBotInputs(myClub, boosts) });
      await stage('ready', `${label}: jogo aberto. Esperando o adversário…`, n);
      await game.drawScoreBug(s, logoPaths, g).catch((e) => log('score bug:', e.message));
      if (!mate) try { game.offerTimeout(s, n, g.timeout); } catch (e) { log('timeout row:', e.message); }
      if (live) live.rx = 0;

      if (s.role === 'host') {
        // The match starts the moment it is created, so it waits for the others' games.
        await waitFor(() => theyAre(['ready', 'joining', 'started'], n), firstWait(n), 'O jogo do adversário não abriu.');
        await waitFor(() => matesAre(['ready', 'joining', 'started'], n), firstWait(n), 'O jogo de um companheiro de elenco não abriu.');
        // The friends playing for this club are seated on blue by their names in the game.
        const blueMates = (s.mates || []).filter((m) => m.side === 'host');
        const blue = blueMates.map((m) => stageOf(`mate:${m.userId}`)?.name).filter(Boolean);
        if (blue.length < blueMates.length) throw new Error('O nome no Rocket League de um companheiro de elenco não chegou. Ele precisa abrir o jogo de novo.');
        const guestBots = bots ? () => game.botTeamInputs(s.guestClub, myClub) : () => (signals().bots?.game === n ? signals().bots.list : null);
        await waitFor(() => !!guestBots(), 15000, null);
        status(`${label}: criando a partida em ${game.arenaName(game.arenaFor(s, n))} com os bots dos dois elencos…`);
        putTitles();
        r.armed = true;
        const hosted = await game.hostMatch(s, n, { host: game.careerBotInputs(myClub, boosts), guest: guestBots() }, current,
          { blue, humans: (bots ? 0 : 1) + (s.mates || []).length });
        if (!hosted) stopped();
        if (!hosted.career) log('career bots unavailable: the stand-in bots play');
        // This PC's addresses, so the guest can join straight when both PCs share a
        // network (LAN, Radmin VPN…): game traffic then skips the relay.
        await signal('addr', { game: n, addrs: game.localAddrs().map((a) => a.address) });
        const remotes = (bots ? 0 : 1) + (s.mates || []).length;
        await stage('hosting', `${label}: partida criada. ${remotes ? 'Esperando os outros entrarem…' : 'Bora!'}`, n);
        if (remotes) await waitFor(() => game.guestInMatch(s, n), 5 * 60000, 'O adversário (ou um companheiro de elenco) não entrou na partida.');
        // The others' loading cards go down once their career plugins follow the match;
        // the kickoff restarts then, so everyone sees the 3, 2, 1 with every bot in.
        await waitFor(() => theyAre(['started'], n) && matesAre(['started'], n), 30000, null);
        game.startKickoff();
        await waitFor(() => game.kickedOff(s, n), 5000, null);
      } else if (s.role === 'guest') {
        await waitFor(() => theyAre(['hosting', 'started'], n), firstWait(n), 'O anfitrião não criou a partida.');
        r.armed = true;
        // Straight to the host's game on a network both PCs are on; else through the relay.
        const addr = signals().addr?.game === n ? signals().addr : null;
        const direct = game.directHost(addr?.addrs);
        const relay = { host: '127.0.0.1', port: live.joinPort };
        let to = direct ? { host: direct, port: game.HOST_PORT } : relay;
        status(`${label}: entrando na partida do anfitrião em ${game.arenaName(game.arenaFor(s, n))}${direct ? ` (direto, ${direct})` : ' (pelo servidor)'}…`);
        await game.joinMatch(s, n, to, 'orange');
        await stage('joining', `${label}: entrando na partida…`, n);
        // Seated on orange by the seat plugins. The guest knocks again now and then if
        // the join did not take, and a direct join that does not get in goes by the relay.
        let lastTry = Date.now();
        await waitFor(() => game.guestSeated(s, n, 1), 5 * 60000, 'Não deu para entrar na partida do anfitrião.', async () => {
          if (Date.now() - lastTry < (to === relay ? 30000 : 25000)) return;
          lastTry = Date.now();
          if (to !== relay) { to = relay; status(`${label}: entrada direta não respondeu; entrando pelo servidor…`); }
          await game.rejoin(to).catch((e) => log('rejoin:', e.message));
        });
        putTitles();
        await game.armGuest(s, n, 'guest');
        await waitFor(() => game.inMatch(s, n), 20000, null);
      } else {
        // A friend in a starting three joins the host's match straight, on his club's side:
        // the server relay carries one guest only, so both PCs need a shared network.
        await waitFor(() => theyAre(['hosting', 'started'], n), firstWait(n), 'O anfitrião não criou a partida.');
        await waitFor(() => signals().addr?.game === n, 15000, null);
        const direct = game.directHost(signals().addr?.game === n ? signals().addr.addrs : null);
        if (!direct) throw new Error('Seu PC e o do anfitrião não estão na mesma rede (Radmin VPN ou LAN). Quem joga no elenco de um amigo entra direto na partida.');
        r.armed = true;
        const to = { host: direct, port: game.HOST_PORT };
        status(`${label}: entrando na partida do anfitrião (direto, ${direct}), no time ${me.team === 0 ? 'azul' : 'laranja'}…`);
        await game.joinMatch(s, n, to, me.team === 0 ? 'blue' : 'orange');
        await stage('joining', `${label}: entrando na partida…`, n);
        let lastTry = Date.now();
        await waitFor(() => game.guestSeated(s, n, me.team), 5 * 60000, 'Não deu para entrar na partida do anfitrião.', async () => {
          if (Date.now() - lastTry < 25000) return;
          lastTry = Date.now();
          await game.rejoin(to).catch((e) => log('rejoin:', e.message));
        });
        putTitles();
        await game.armGuest(s, n, me.side);
        await waitFor(() => game.inMatch(s, n), 20000, null);
      }
      game.lowerCard();
      await stage('started', `${label} em andamento.`, n);

      // During the game the guest's tactics button reaches its bots on the host's PC,
      // and either side may call its timeout. The plugin writes the result at the end.
      // A mate also moves on when the host has (his game may not write a result).
      let res = null;
      let lastTactic = null;
      let called = false;
      const hostMovedOn = () => mate && (theirs()?.game || 1) > n;
      await waitFor(() => (res = game.readResult(s.id, n)) !== null || hostMovedOn(), 60 * 60000, 'O jogo não terminou em 1 hora.', async () => {
        if (s.role === 'guest') {
          const t = game.readTactic();
          if (t && (t.seq !== lastTactic?.seq || t.mode !== lastTactic?.mode)) { lastTactic = t; await signal('tactic', t); }
        }
        if (!called && g.timeout && game.timeoutCalled(s, n)) { called = true; status('Timeout pedido: a conversa com o time é depois deste jogo.'); }
      });
      if (!res) { status(`Fim do jogo ${n}. Próximo jogo em instantes…`); continue; }
      const hostGoals = me.side === 'host' ? res.mine : res.theirs;
      const guestGoals = me.side === 'host' ? res.theirs : res.mine;
      if (hostGoals === guestGoals) {
        if (mate) { status(`O jogo ${n} terminou ${hostGoals} x ${guestGoals} (abandonado?).`); continue; }
        throw new Error(`O jogo ${n} terminou ${hostGoals} x ${guestGoals} (abandonado?). Envie o placar da série aqui embaixo.`);
      }
      games.push({ hostGoals, guestGoals });
      const w = wins();
      emit('run', runState());
      if (Math.max(w.hostWins, w.guestWins) >= need) break;

      // A timeout called in this game: the team talk, as in a career series, gives this
      // side's bot players their boosts for the next game.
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
      status(`Fim do jogo ${n}: ${hostGoals} x ${guestGoals}. Série ${w.hostWins} x ${w.guestWins}.${talk} Próximo jogo em instantes…`);
      await waitFor(() => false, 8000, null); // the end-of-game screen, as between career games
    }
    if (!mate) game.closeTimeout();

    const w = wins();
    // The two club owners send the score; a mate's part ends here.
    if (mate) { status(`Fim da série: ${w.hostWins} x ${w.guestWins}.`); return; }
    status(`Fim da série: ${w.hostWins} x ${w.guestWins}. Enviando o placar…`);
    await call('scrim.report', { scrimId: s.id, games })
      .then(() => status(`Placar enviado: ${r.bestOf > 1 ? `série ${w.hostWins} x ${w.guestWins}` : `${games[0].hostGoals} x ${games[0].guestGoals}`}.`))
      .catch((e) => status(`O placar não foi enviado (${e.message}). Envie aqui embaixo.`));
  } catch (e) {
    if (e.stopped || run !== r) return;
    log('live run failed:', e.message);
    r.active = false;
    r.error = e.message;
    try { game.lowerCard(); } catch { /* no card up */ }
    if (!mate) try { game.closeTimeout(); } catch { /* no row */ }
    if (r.armed) { r.armed = false; game.endMatch(); }
    await stage('failed', e.message);
  }
}

// ---------- wiring ----------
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
    try { update.init(dir, { onChange: (v) => emit('update', v), log }); } catch (e) { log('updater not started:', e.message); }
    bringOldAccount().catch((e) => log('old account not read:', e.message)).finally(() => {
      openRoom();
      if (settings.joined) connect();
    });
  });

  handle('state', () => state());
  handle('update.restart', () => update.restart());
  handle('setNick', ({ nick }) => {
    const n = String(nick || '').trim();
    if (!/^[A-Za-z0-9_]{3,16}$/.test(n)) throw new Error('Nick: 3–16 letras, números ou _.');
    settings.nick = n;
    saveSettings();
    return goToRoom(settings.joined);
  });
  handle('joinRoom', ({ ip }) => {
    const origin = roomUrl(ip);
    if (!origin) throw new Error('Digite o IP do amigo, ex: 26.12.34.56 (o IP dele no Radmin VPN).');
    return goToRoom(origin);
  });
  handle('leaveRoom', () => goToRoom(null));
  handle('call', ({ t, args }) => uiCall(t, args));
  handle('saves', () => careerSaves());
  // The career teams to play against: of the save the page picked (Carreira Online), else
  // of the Online tab club's career.
  handle('botTeams', async (arg) => {
    const club = arg?.save ? idClub(saveClub(arg.save)) : (await call('me')).club;
    return { teams: game.botTeams(club), players: game.botPlayers(club) };
  });
  handle('live.run', ({ scrimId }) => startRun(Number(scrimId)));
  // The same choice as the game's "Entrar na partida" / "Recusar", from the Hub.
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
  app.on('before-quit', () => { stopRun(); stopLive(); try { room?.server?.close(); } catch { /* closed */ } });
}

module.exports = { init, validServerUrl, roomUrl };
