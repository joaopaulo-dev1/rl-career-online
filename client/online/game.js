'use strict';
// Rocket League side of a live scrim, done with the Hub's own setup modules (from its
// app.asar) so it behaves like a career match: Rocket League opens without EAC through
// Epic (or Steam), BakkesMod loads into it, and the career plugin's loading-screen card
// covers the game until the match starts.
//
// The match is the career plugin's own exhibition match. On the host's PC it is
// created as a LAN match (UDP 7777), with the host on the blue side, both clubs' names
// and colours, the career score bug, and the result the plugin writes when it ends.
// The bots are the career's own (each player's bot at his rating's strength, following
// his side's tactics button), put in by RLBot as for a career match. The guest joins
// it straight over a network both PCs are on (LAN, Radmin VPN…) or else through the
// online relay, is seated on orange by this patch's seat plugin, and then arms the
// career plugin on his side for the score bug, the tactics, the timeout and the
// result. A series (MD3, MD5, MD7) is played one game at a time, as the Hub plays a
// career series.

const { app, shell, BrowserWindow, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const HUB = path.join(process.resourcesPath, 'app.asar');
const hub = (name) => require(path.join(HUB, 'setup', name));

const HOST_PORT = 7777; // Rocket League's listen port when no PORT= launch option is given
const CARD_PREFIX = 'online-';
// The plugin keys the score bug and the result on a match id. Online scrims use their
// own range, far above the Hub's career fixture ids: one id per game of a series.
const ARM_BASE = 980000000;
const armIdOf = (scrimId, game = 1) => ARM_BASE + Number(scrimId) * 10 + Number(game);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[online game]', ...a);

let cachedPaths = null;
function hubPaths() {
  if (!cachedPaths) {
    cachedPaths = hub('assets').layout({
      repoRoot: HUB, packaged: app.isPackaged, resourcesPath: process.resourcesPath, userData: app.getPath('userData'),
    });
  }
  return cachedPaths;
}

function machine() {
  const d = hub('discover');
  return { rl: d.rocketLeague(null, null), bmDir: d.bakkesModDir(), bmExe: d.bakkesModExe() };
}

// ---------- processes ----------
function isRunning(name) {
  return new Promise((resolve) => {
    cp.execFile('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 }, (e, out) =>
      resolve(e ? null : String(out).toLowerCase().includes(`"${name.toLowerCase()}"`)));
  });
}

function rlPid() {
  try {
    const out = cp.execFileSync('tasklist', ['/FI', 'IMAGENAME eq RocketLeague.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const m = /"RocketLeague\.exe","(\d+)"/i.exec(out);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

function killRocketLeague() {
  try { cp.execFileSync('taskkill', ['/F', '/IM', 'RocketLeague.exe'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }); } catch { /* not running */ }
}

// Same start/stop the Hub uses for BakkesMod (its injector module drives them).
function bakkesProcess(bmExe) {
  return {
    isRunning,
    stop: async () => { cp.execFileSync('taskkill', ['/F', '/IM', 'BakkesMod.exe'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }); },
    start: () => new Promise((resolve, reject) => {
      if (!bmExe) return reject(new Error('BakkesMod não foi encontrado. Abra a Configuração do Hub e repare.'));
      const child = cp.spawn(bmExe, [], { detached: true, stdio: 'ignore', env: hub('game-launch').gameEnv() });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    }),
  };
}

function bakkesInGame() {
  return new Promise((resolve) => {
    cp.execFile('tasklist', ['/M', 'bakkesmod.dll', '/FI', 'IMAGENAME eq RocketLeague.exe', '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 },
      (e, out) => resolve(e ? null : String(out).toLowerCase().includes('"rocketleague.exe"')));
  });
}

// ---------- BakkesMod RCON (only commands on the Hub's allowlist) ----------
function rconSend(commands, timeoutMs = 6000) {
  const rcon = hub('rcon');
  const { bmDir } = machine();
  return rcon.send(commands, { ...rcon.readConfig(path.join(bmDir, 'cfg', 'config.cfg')), timeoutMs });
}

const rconUp = (timeoutMs = 3000) => rconSend([], timeoutMs).then(() => true, () => false);

// ---------- the seat plugin (RLCareerOnline.dll, ours) ----------
// A small BakkesMod plugin of this patch, for what the career plugin cannot do in a
// two-PC match: on the host it keeps the game from adding or swapping bots, takes the
// stand-in bots out before the career bots come in, keeps the guest on orange and
// restarts the kickoff when he is in; on the guest it asks for orange and says which
// side it is on. It is driven by a file (cmd.json) and answers in another
// (state.json), so the RCON allowlist stays as the Hub set it ("plugin load" is a
// BakkesMod default command).
const SEAT_PLUGIN = 'rlcareeronline';
const SEAT_DLL = 'RLCareerOnline.dll';
const seatDir = () => { const { bmDir } = machine(); return bmDir ? path.join(bmDir, 'data', SEAT_PLUGIN) : null; };
let seat = { role: 'off', match: '', clear: 0, kickoff: false, fill: false };

function seatCmd(change) {
  const dir = seatDir();
  if (!dir) return;
  seat = { ...seat, ...change };
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, 'cmd.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify({ seq: Date.now(), ...seat, match: String(seat.match) }));
  fs.renameSync(tmp, path.join(dir, 'cmd.json'));
}

// What the plugin last reported, if it is recent (it writes a few times a second).
function seatState(maxAgeMs = 3000) {
  const dir = seatDir();
  if (!dir) return null;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    return Date.now() - Number(st.ts) <= maxAgeMs ? st : null;
  } catch { return null; }
}

const sameFile = (a, b) => { try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; } };

// The plugin is loaded over RCON with "plugin load". Newer BakkesMod installs leave
// "plugin" out of the RCON allowlist (data/rcon_commands.cfg), which then drops the
// command without a word; it is added there, as the Hub adds its own commands, and
// takes effect with the rcon_refresh_allowed sent before each load.
function allowPluginCommand(bmDir) {
  const file = path.join(bmDir, 'data', 'rcon_commands.cfg');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes('plugin')) return;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${text}${text && !/\r?\n$/.test(text) ? eol : ''}plugin${eol}`);
}

// Puts this patch's plugin into BakkesMod's plugins folder (when it changed) and loads it.
async function loadSeatPlugin() {
  const { bmDir } = machine();
  const src = path.join(__dirname, SEAT_DLL);
  const dst = path.join(bmDir, 'plugins', `${SEAT_PLUGIN}.dll`);
  seatCmd({ role: 'off' });
  allowPluginCommand(bmDir);
  if (!sameFile(src, dst)) {
    // A loaded plugin's DLL is locked: unload it before replacing it.
    await rconSend(['rcon_refresh_allowed', `plugin unload ${SEAT_PLUGIN}`]).catch(() => {});
    await sleep(800);
    // What the unloaded plugin last wrote still looks fresh: only the new one's state counts.
    fs.rmSync(path.join(seatDir(), 'state.json'), { force: true });
    fs.writeFileSync(`${dst}.tmp`, fs.readFileSync(src)); // the source sits in app.asar
    fs.renameSync(`${dst}.tmp`, dst);
  }
  if (seatState()) return true;
  // Right after BakkesMod is injected it may still be loading its own plugins and drop
  // the command, and a slow PC takes a while to run the plugin's first tick: the load
  // is sent again a few times before giving up.
  const logAt = logSize(bmDir);
  for (let i = 0; i < 60; i++) {
    if (i % 16 === 0) await rconSend(['rcon_refresh_allowed', `plugin load ${SEAT_PLUGIN}`]).catch(() => {});
    if (seatState()) return true;
    await sleep(250);
  }
  throw new Error(`O plugin online do BakkesMod não carregou. ${seatFailure(bmDir, dst, logAt)}`);
}

const bmLog = (bmDir) => path.join(bmDir, 'bakkesmod.log');
function logSize(bmDir) { try { return fs.statSync(bmLog(bmDir)).size; } catch { return 0; } }

// Why the plugin did not come up, in words the player can act on: from the DLL in
// BakkesMod's plugins folder, the Visual C++ runtime it needs (built /MD, as BakkesMod's
// SDK requires) and what BakkesMod wrote in its log since the load was sent.
function seatFailure(bmDir, dll, logAt) {
  if (!fs.existsSync(dll)) {
    return `O arquivo ${SEAT_PLUGIN}.dll sumiu da pasta plugins do BakkesMod: o antivírus deve ter apagado. Libere a pasta "${path.join(bmDir, 'plugins')}" no antivírus e tente de novo.`;
  }
  const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const missing = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'].filter((f) => !fs.existsSync(path.join(sys, f)));
  if (missing.length) {
    return `Falta o Visual C++ 2015-2022 (x64) neste PC (${missing.join(', ')}). Instale o "vc_redist.x64.exe" do site da Microsoft, reinicie o Rocket League e tente de novo.`;
  }
  let lines = [];
  try {
    const fd = fs.openSync(bmLog(bmDir), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const from = size >= logAt ? logAt : 0; // a new log since: read it from the start
      const start = Math.max(from, size - 256 * 1024);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      lines = buf.toString('utf8').split(/\r?\n/);
    } finally { fs.closeSync(fd); }
  } catch { /* no log */ }
  const ours = lines.filter((l) => /rlcareeronline/i.test(l));
  if (ours.some((l) => /loaded successfully/i.test(l))) {
    return 'O BakkesMod carregou o plugin, mas ele não respondeu ao Hub. Feche o Rocket League e tente de novo.';
  }
  const why = [...ours, ...lines].find((l) => /fail|error|could not|unable|not found|denied|version/i.test(l) && /plugin|rlcareeronline|load/i.test(l) && !/Function TAGame|Function Engine/.test(l));
  if (why && /126|could not be found|not be found/i.test(why)) {
    return 'Falta uma biblioteca do Visual C++ 2015-2022 (x64). Instale (ou repare) o "vc_redist.x64.exe" do site da Microsoft e tente de novo.';
  }
  if (why && /version|api/i.test(why)) return `O BakkesMod deste PC está desatualizado: abra o BakkesMod, deixe ele atualizar e tente de novo. (${why.replace(/^\[[^\]]*\]\s*/, '').slice(0, 160)})`;
  if (why && /denied|\b5\b/i.test(why)) return 'O Windows ou o antivírus bloqueou o plugin. Libere a pasta plugins do BakkesMod no antivírus e tente de novo.';
  return why ? `O BakkesMod disse: ${why.replace(/^\[[^\]]*\]\s*/, '').slice(0, 180)}` : 'Feche o Rocket League e tente de novo; se continuar, mande o arquivo bakkesmod.log (pasta do BakkesMod) para quem montou o online.';
}

// This PC's IPv4 addresses on its networks (LAN, Radmin VPN, Hamachi…), for a direct join.
function localAddrs() {
  const out = [];
  for (const list of Object.values(require('os').networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push({ address: a.address, netmask: a.netmask });
  }
  return out;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ipNum = (ip) => ip.split('.').reduce((n, x) => ((n << 8) | Number(x)) >>> 0, 0);

// Guest: of the host's addresses, one on a network this PC is on too, or null.
// They come from the other PC, so only well-formed IPv4 addresses are considered.
function directHost(hostAddrs) {
  const theirs = (Array.isArray(hostAddrs) ? hostAddrs : []).map(String).filter((ip) => IPV4.test(ip));
  for (const mine of localAddrs()) {
    if (!IPV4.test(mine.address) || !IPV4.test(mine.netmask)) continue;
    const mask = ipNum(mine.netmask);
    if (!mask) continue;
    const hit = theirs.find((ip) => ip !== mine.address && (ipNum(ip) & mask) === (ipNum(mine.address) & mask));
    if (hit) return hit;
  }
  return null;
}

// ---------- opening the game ----------
// Rocket League and BakkesMod open as for a career match, then the seat plugin loads.
async function prepareGame({ current, status }) {
  if (!await openGame({ current, status })) return false;
  status('Carregando o plugin online…');
  return loadSeatPlugin();
}

async function openGame({ current, status }) {
  const gl = hub('game-launch');
  const { rl, bmDir, bmExe } = machine();
  if (!rl || !rl.exe) throw new Error('Rocket League não foi encontrado. Abra a Configuração do Hub.');
  if (!bmDir || !bmExe) throw new Error('BakkesMod não foi encontrado. Abra a Configuração do Hub e repare.');
  // What the Hub checks before every career match: plugin, autoload, RCON on, command allowlist.
  hub('bakkes').repairDetailed(bmDir, hubPaths().pluginDll, app.getVersion());

  if (await isRunning('RocketLeague.exe')) {
    if (await rconUp()) { status('Rocket League já está aberto com o BakkesMod.'); return true; }
    status('Reabrindo o Rocket League no modo do Hub (sem EAC)…');
    killRocketLeague();
    for (let i = 0; i < 40 && await isRunning('RocketLeague.exe'); i++) await sleep(500);
  }
  if (!current()) return false;

  const ac = await hub('anticheat').waitUntilClosed({
    aborted: () => !current(),
    onWait: () => status('Esperando o Easy Anti-Cheat fechar…'),
    onStuck: () => status('O Easy Anti-Cheat travou. O Windows vai perguntar se o Hub pode fechá-lo: clique em Sim.'),
  });
  if (!current()) return false;
  if (!ac.ok) throw new Error('O Easy Anti-Cheat ainda está aberto. Feche outros jogos que usam ele e tente de novo.');

  const steam = rl.platform === 'steam';
  const bm = bakkesProcess(bmExe);
  const ok = await hub('injector').prepare({ ...bm, current, sleep, deferStart: !steam });
  if (!ok || !current()) return false;

  status(steam ? 'Abrindo o Rocket League…' : 'Abrindo o Rocket League pela Epic…');
  const opened = steam
    ? await gl.launchSteamToMenu({
      exe: rl.exe, current, isRunning, ensureSteam: async () => {},
      spawnGame: (exe, args) => gl.startGameVerbatim(exe, args, { env: gl.steamGameEnv() }),
    })
    : await gl.launchEpicToMenu({
      documents: app.getPath('documents'), expectedExe: rl.exe, sleep, current, isRunning,
      openUri: (u) => shell.openExternal(u), kill: async () => killRocketLeague(),
      spawnGame: (exe, args) => gl.startGameVerbatim(exe, args),
    });
  if (!opened || !current()) return false;
  if (!steam) await bm.start().catch((e) => log('BakkesMod start failed:', e.message));

  status('Rocket League aberto. Esperando o BakkesMod…');
  const t0 = Date.now();
  let reattached = false;
  while (current() && Date.now() - t0 < 120000) {
    if (await rconUp(4000)) return true;
    if (!reattached && Date.now() - t0 > 30000) {
      reattached = true;
      await hub('injector').reattach({ ...bm, isAttached: bakkesInGame, current, sleep }).catch((e) => log('reattach:', e.message));
    }
    await sleep(1000);
  }
  if (!current()) return false;
  throw new Error('O BakkesMod não conectou ao Rocket League. Abra o BakkesMod e tente de novo.');
}

// ---------- club crests ----------
// A career save's crest as a small PNG data URL (at most maxChars), or null. Career
// crests are file names in the Hub's data/logos, or "custom:<id>" for a club made in
// the Hub's editor.
function logoDataUrl(logo, maxChars) {
  if (!logo) return null;
  let file = null;
  if (/^custom:/.test(logo)) {
    try { file = hub('worlds').create(app.getPath('userData')).artFile(logo.slice(7)); } catch { file = null; }
  } else {
    const name = path.basename(String(logo));
    file = [path.join(HUB, 'data', 'logos', name), path.join(HUB, 'renderer', 'logos', name)].find((p) => fs.existsSync(p)) || null;
  }
  if (!file) return null;
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return null;
  for (const h of [256, 192, 128, 96]) {
    const png = (img.getSize().height > h ? img.resize({ height: h, quality: 'best' }) : img).toPNG();
    const url = `data:image/png;base64,${png.toString('base64')}`;
    if (url.length <= maxChars) return url;
  }
  return null;
}

// Each scrim's two crests, as the server hands them out, written to files so the card
// and the score bug can load them.
function writeLogos(scrimId, logos) {
  const dir = path.join(app.getPath('userData'), 'online', 'logos');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true });
  const out = {};
  for (const sideName of ['host', 'guest']) {
    const m = /^data:image\/png;base64,(.+)$/.exec(logos?.[sideName] || '');
    if (!m) continue;
    out[sideName] = path.join(dir, `${Number(scrimId)}-${sideName}.png`);
    fs.writeFileSync(out[sideName], Buffer.from(m[1], 'base64'));
  }
  return out;
}

// ---------- what both screens show ----------
// Starters in the order they play: the one the user controls first, then the others.
function starters(club) {
  const byId = new Map(club.players.map((p) => [p.id, p]));
  return [...new Set([club.me, ...club.lineup])].map((id) => byId.get(id)).filter(Boolean).slice(0, 3);
}

// The starters career bots play: all but the owner and the friends in the roster
// (p.human), who play their own cars. A team of bots (club.bots) has no owner.
const botStarters = (club) => (club.bots ? starters(club) : starters(club).slice(1).filter((p) => !p.human));

// Where this PC's player is in a scrim: his side ('host' = blue, 'guest' = orange), his
// club and the player he plays (the owner's VOCÊ, or a friend's place in the roster).
function seatOf(scrim, userId) {
  const side = scrim.side || scrim.role;
  const club = side === 'host' ? scrim.hostClub : scrim.guestClub;
  const player = scrim.role === 'mate'
    ? club?.players.find((p) => p.human?.userId === userId)
    : club?.players.find((p) => p.id === club.me);
  return { side, club, other: side === 'host' ? scrim.guestClub : scrim.hostClub, player, team: side === 'host' ? 0 : 1 };
}

// One side as the Hub's score bug and card take it.
const side = (club, logoPath, wins) => ({
  name: club.name, abbrev: club.abbrev, logoPath: logoPath || null, crop: null, dark: false, color: club.colors[0], wins: wins || 0,
});

// Blue (host) on the left and orange (guest) on the right, on both PCs: the sides the
// match has. g is the series so far: { game, bestOf, hostWins, guestWins, timeout }.
function matchSpec(scrim, logoPaths, g = {}) {
  const bestOf = g.bestOf || 1;
  return {
    matchId: armIdOf(scrim.id, g.game || 1), game: g.game || 1, style: 'regional',
    header: ['SCRIM ONLINE', bestOf > 1 ? `MD${bestOf}` : '3V3'], bestOf, timeout: !!g.timeout,
    left: side(scrim.hostClub, logoPaths.host, g.hostWins), right: side(scrim.guestClub, logoPaths.guest, g.guestWins),
  };
}

function pluginDir(name) {
  const { bmDir } = machine();
  return bmDir ? path.join(bmDir, 'data', 'rlcareermode', name) : null;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ---------- loading-screen card (drawn in game by the career plugin) ----------
// The Hub's own match card (crests, club names, VS, and in a series the game and the
// wins), with each side's three players under its name and the waiting line at the bottom.
async function raiseCard(scrim, logoPaths, line, g = {}) {
  const dir = pluginDir('curtain');
  if (!dir || !scrim.hostClub || !scrim.guestClub) return;
  const curtain = hub('curtain');
  const bug = hub('scorebug');
  const size = curtain.readSize(dir);
  const spec = matchSpec(scrim, logoPaths, g);
  const px = Math.round((34 * size.h) / 1080);
  // Same columns as the card's club names (stage coordinates, 1920x1080). The player
  // each friend controls shows his online nick#tag; the others are career bots.
  // A career title ("tag") follows the name, small.
  const tag = (p) => (p.title?.display ? ` <span class="rlo-tag">${esc(p.title.display)}</span>` : '');
  const roster = (club, user, left) => `<div class="rlo-roster" style="left:${left}px">${starters(club).map((p) => {
    const nick = p.human?.handle || (p.id === club.me && !club.bots ? user?.handle : null);
    return nick ? `<div class="rlo-me">${esc(nick)}${tag(p)}</div>` : `<div>${esc(p.name)}${tag(p)}</div>`;
  }).join('')}</div>`;
  const html = curtain.cardHtml(spec, size.w, size.h)
    .replace('<div class="vs">', `${roster(scrim.hostClub, scrim.host, 240)}${roster(scrim.guestClub, scrim.guest, 1140)}<div class="vs">`)
    .replace('</body>',
      `<style>.rlo-roster{position:absolute;top:784px;width:540px;text-align:center;color:#cfd0d1;font-size:32px;line-height:44px;
        letter-spacing:1px;text-transform:uppercase;white-space:nowrap;overflow:hidden}
        .rlo-me{color:#fff;text-transform:none}
        .rlo-tag{font-size:20px;letter-spacing:0;color:#e7c46a;text-transform:none}
        .rlo-line{position:absolute;left:0;right:0;bottom:${Math.round(size.h * 0.075)}px;text-align:center;color:#cfd0d1;
        font-family:${bug.FONT};font-weight:700;font-style:italic;font-size:${px}px;letter-spacing:${Math.round(px / 8)}px;text-transform:uppercase}</style>
       <div class="rlo-line">${esc(line)}</div></body>`);

  const set = `${CARD_PREFIX}${scrim.id}-${Date.now().toString(36)}`;
  const out = path.join(dir, set);
  fs.mkdirSync(out, { recursive: true });
  const win = new BrowserWindow({ width: size.w, height: size.h, show: false, frame: false, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true } });
  try {
    const img = await bug.capture(win, html, size.w, size.h, path.join(out, '_render.html'));
    fs.writeFileSync(path.join(out, 'card.png'), img.toPNG());
  } finally {
    win.destroy();
    fs.rmSync(path.join(out, '_render.html'), { force: true });
  }
  // Only our own older cards are removed; the career's stay as they are.
  for (const d of fs.readdirSync(dir)) if (d.startsWith(CARD_PREFIX) && d !== set) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
  curtain.raise({ dir, matchId: `${CARD_PREFIX}${scrim.id}-${spec.game}`, game: spec.game, spec, prev: { set, card: { file: 'card.png', w: size.w, h: size.h } }, seat: 'play' });
}

function lowerCard() {
  const dir = pluginDir('curtain');
  if (!dir) return;
  const curtain = hub('curtain');
  const s = curtain.readState(dir);
  if (s && s.on && String(s.matchId).startsWith(CARD_PREFIX)) curtain.lower(dir);
}

// The career score bug (crests, clock, goals and series wins in game), drawn as the
// Hub draws it for a career match. The plugin shows it for the match id it is armed with.
async function drawScoreBug(scrim, logoPaths, g = {}) {
  const dir = pluginDir('scorebug');
  if (!dir) return;
  let pixelHeight = 0;
  try { pixelHeight = parseInt(fs.readFileSync(path.join(dir, 'size.txt'), 'utf8'), 10) || 0; } catch { /* plugin default */ }
  // The career plugin draws its own side's goals on the left of the score line, so on the
  // guest's PC his club goes on the left (as a career match has the player's club there).
  const spec = matchSpec(scrim, logoPaths, g);
  const mine = (scrim.side || scrim.role) === 'guest' ? { ...spec, left: spec.right, right: spec.left } : spec;
  await hub('scorebug').render({ BrowserWindow, dir, spec: mine, pixelHeight });
}

// ---------- the career bots ----------
// Live scrims play with the bots a career match has: each player's own bot at the
// strength the Hub gives his rating, under the career's difficulty and bot settings.
// The Hub builds them with functions entry.js exposes (botCarFor and what it needs).
// Each Hub sends the data its own two bot players are built from (the players from
// its career save and its settings, plain values only); the host builds all four
// cars from that with its own Hub, so nothing from the other PC is ever run as a
// command or used as a path.
const hubCore = () => { try { return globalThis.__rlCareerOnlineHub?.() || null; } catch { return null; } };
const engine = () => require(path.join(HUB, 'engine', 'league'));
const onlineDir = (...p) => path.join(app.getPath('userData'), 'online', ...p);

// Top-level plain values of an object (numbers, short strings, booleans): what the
// Hub reads from a player or from its settings to pick and pace a bot.
function plain(o) {
  const out = {};
  for (const [k, v] of Object.entries(o && typeof o === 'object' ? o : {})) {
    if (Object.keys(out).length >= 80 || !/^[A-Za-z_]\w{0,39}$/.test(k)) continue;
    if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || v === null) out[k] = v;
    else if (typeof v === 'string' && v.length <= 60) out[k] = v;
  }
  return out;
}
const clampInt = (x, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(x) || 0)));
const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

// This PC's career the club came from. An online club may have its own name and players
// the career does not have, so it is the career whose own player is the club's "me" and
// whose team has the most of the club's players: the Hub's open career if it is one,
// else the newest such save. null when no career has the club's "me".
function clubCareer(club) {
  const me = club?.players?.find((p) => p.id === club.me);
  if (!me) return null;
  const fits = (s) => {
    const team = s?.teams?.find((t) => t.id === s.userTeamId);
    const you = s?.players?.find((p) => p.id === s.userPlayerId);
    if (!team || !you || !sameName(you.name, me.name)) return null;
    const roster = s.players.filter((p) => (team.playerIds || []).includes(p.id) && !p.retired);
    const names = new Set(roster.map((p) => p.name.trim().toLowerCase()));
    const hits = club.players.filter((p) => names.has(p.name.trim().toLowerCase())).length;
    return { state: s, team, roster, hits };
  };
  const open = fits(hubCore()?.state);
  const dir = path.join(app.getPath('userData'), 'saves');
  let best = open ? { ...open, at: Infinity } : null; // the open career wins a tie
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* no saves */ }
  for (const f of files) {
    try {
      const file = path.join(dir, f);
      const hit = fits(JSON.parse(fs.readFileSync(file, 'utf8')).state);
      const at = fs.statSync(file).mtimeMs;
      if (hit && (!best || hit.hits > best.hits || (hit.hits === best.hits && at > best.at))) best = { ...hit, at };
    } catch { /* not a save */ }
  }
  return best;
}

// The club's player in its career, or undefined for one the career does not have.
const careerPlayer = (career, name) => career?.roster.find((x) => sameName(x.name, name));

// A player's career title ("tag"), as the career shows it in game: the one the user
// picked for his own player, the best one for the others. { id, text, display } or null.
const TITLE_ID = /^[A-Za-z0-9_]{1,60}$/;
const tidy = (x) => String(x ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 48);
function careerTitle(career, sp) {
  if (!career || !sp) return null;
  let t = null;
  try {
    t = sp.id === career.state.userPlayerId
      ? require(path.join(HUB, 'engine', 'titles')).chosen(sp, career.state.careerPlus?.selectedTitle)
      : engine().bestTitle(sp);
  } catch (e) { log('title:', e.message); }
  if (!t || !TITLE_ID.test(String(t.id))) return null;
  const display = tidy(t.display || t.text || t.id);
  return display ? { id: String(t.id), text: tidy(t.text), display } : null;
}

// The club's own players (the friends in its roster are the server's) with the ratings
// and titles their career has now: a player who got better in the career is better
// online too. Null when nothing changed or there is no career.
function freshPlayers(club) {
  const career = clubCareer(club);
  if (!career) return null;
  let changed = false;
  const players = club.players.filter((p) => !p.human).map((p) => {
    const sp = careerPlayer(career, p.name);
    const rating = sp ? clampInt(Math.round(Number(sp.rating) || p.rating), 1, 99) : p.rating;
    const title = sp ? careerTitle(career, sp) : p.title || null;
    if (rating !== p.rating || JSON.stringify(title) !== JSON.stringify(p.title || null)) changed = true;
    return { ...p, rating, title };
  });
  return changed ? players : null;
}

// The career plugin's titles file for this match: who wears which title in game. Keys as
// the Hub writes them: "@you" for this PC's player, the name (letters and digits) for
// the others: the bots by player name, the friends' cars by their Rocket League name.
// remotes: [{ name, title }] for the players on the other PCs.
function writeTitles(scrim, userId, remotes = []) {
  const file = pluginDir('titles.txt');
  if (!file) return;
  let keyOf;
  try { keyOf = require(path.join(HUB, 'engine', 'titles')).keyOf; } catch { keyOf = (n) => String(n).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  const line = (key, t) => (key && t && TITLE_ID.test(t.id) ? [key, t.id, tidy(t.text)].join('\t') : null);
  const me = seatOf(scrim, userId).player;
  const lines = [line('@you', me?.title)];
  for (const club of [scrim.hostClub, scrim.guestClub]) for (const p of botStarters(club)) lines.push(line(keyOf(p.name), p.title));
  for (const r of remotes) lines.push(line(keyOf(r.name), r.title));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ["// key\ttitle id\ttext (empty: the game's own)", ...new Set(lines.filter(Boolean)), ''].join('\n'));
}

function careerSettings(career) {
  if (!career) return null;
  const eng = engine();
  return plain({ ...eng.difficultyOf(career.state), botSystem: eng.botSystemOf(career.state)?.id });
}

// What this Hub sends for its two bot players (the starters besides the user), with
// the boost a timeout's talk gave each for this game. The overall is the club's: the
// career's for an Online tab club (kept up to date from the save), the one the owner set
// for his Carreira Online roster.
function careerBotInputs(club, boosts = {}) {
  const career = clubCareer(club);
  const settings = careerSettings(career);
  return botStarters(club).map((p) => {
    const sp = careerPlayer(career, p.name);
    return {
      player: { ...(sp ? plain(sp) : { id: 0, form: 0 }), name: p.name, rating: clampInt(p.rating, 1, 99) },
      settings, boost: clampInt(boosts[p.name], -5, 5),
    };
  });
}

// ---------- against bots ----------
// The career's teams a club can play against: each with its starting three, from the
// career the club came from. The user's own team is left out.
function botTeams(club) {
  const st = clubCareer(club)?.state;
  if (!st) return [];
  const byId = new Map(st.players.map((p) => [p.id, p]));
  return st.teams.filter((t) => t.id !== st.userTeamId).map((t) => {
    const ids = [...new Set([...(t.lineup || []), ...(t.playerIds || [])])];
    const players = ids.map((id) => byId.get(id)).filter((p) => p && !p.retired).slice(0, 3);
    if (players.length < 3) return null;
    return {
      id: t.id, name: t.name, abbrev: t.abbrev, region: t.region,
      players: players.map((p) => ({ name: p.name, rating: clampInt(p.rating, 1, 99) })),
    };
  }).filter(Boolean);
}

// Every career player a custom team can take (not the user's own), best first, with
// the team he plays for.
function botPlayers(club) {
  const st = clubCareer(club)?.state;
  if (!st) return [];
  const teamOf = new Map(st.teams.map((t) => [t.id, t.name]));
  return st.players.filter((p) => !p.retired && p.id !== st.userPlayerId && p.name)
    .map((p) => ({ id: p.id, name: p.name, rating: clampInt(p.rating, 1, 99), team: teamOf.get(p.teamId) || '' }))
    .sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name));
}

// The team as the server takes a club: names and colors it accepts, the three players
// with their ratings, countries and career titles, and the crest. pick is a career
// team ({ teamId }) or a custom one: three career players and a name ({ playerIds, name }).
function botTeamClub(club, pick = {}) {
  const career = clubCareer(club);
  const st = career?.state;
  if (!st) throw new Error('Sua carreira não foi encontrada neste PC.');
  const byId = new Map(st.players.map((p) => [p.id, p]));
  let t = null;
  let chosen;
  if (pick.teamId !== undefined) {
    t = st.teams.find((x) => x.id === Number(pick.teamId));
    if (!t) throw new Error('Time não encontrado na sua carreira.');
    chosen = botTeams(club).find((x) => x.id === t.id)?.players.map((p) => st.players.find((x) => sameName(x.name, p.name) && !x.retired));
    if (!chosen) throw new Error('Esse time não tem 3 jogadores.');
  } else {
    const ids = Array.isArray(pick.playerIds) ? pick.playerIds.map(Number) : [];
    if (ids.length !== 3 || new Set(ids).size !== 3) throw new Error('Escolha 3 jogadores diferentes.');
    const pool = new Set(botPlayers(club).map((p) => p.id));
    chosen = ids.map((id) => (pool.has(id) ? byId.get(id) : null));
    if (chosen.some((p) => !p)) throw new Error('Jogador não encontrado na sua carreira.');
  }
  const name = String(t ? t.name : pick.name || 'Time dos bots').normalize('NFC').replace(/[^\p{L}\p{N} ._-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 24).padEnd(2, '.');
  const abbrev = (String(t?.abbrev || '').toUpperCase().replace(/[^A-Z0-9]/g, '') || name.toUpperCase().replace(/[^A-Z0-9]/g, '')).slice(0, 4).padEnd(2, 'X');
  const color = (c, d) => (/^#[0-9a-fA-F]{6}$/.test(String(c)) ? String(c).toLowerCase() : d);
  const colors = [color(t?.colors?.[0] ?? pick.colors?.[0], '#3a3a3a'), color(t?.colors?.[1] ?? pick.colors?.[1], '#ffffff')];
  // The host may set each bot's overall for this match only (pick.ratings, in pick order);
  // the career save is only read, never written.
  const edited = Array.isArray(pick.ratings) ? pick.ratings : [];
  const players = chosen.map((sp, i) => {
    const nation = /^[\p{L} .'-]{0,24}$/u.test(String(sp.nation || '')) ? String(sp.nation || '') : '';
    const title = careerTitle({ ...career, state: st }, sp);
    const own = edited[i] === undefined || edited[i] === null || edited[i] === '' ? sp.rating : edited[i];
    return { name: String(sp.name).slice(0, 24), rating: clampInt(own, 1, 99), nation, ...(title ? { title } : {}) };
  });
  let logo = null;
  if (t) try { logo = logoDataUrl(t.logo, 96 * 1024); } catch (e) { log('bot team crest not read:', e.message); }
  return { name, abbrev, colors, players, lineup: players.map((p) => p.name), me: players[0].name, ...(logo ? { logo } : {}) };
}

// The host builds the bots' team from his own career: its players as the career has
// them, at the career's top difficulty, with the host's bot system. The overall is the
// one in the team the server keeps (the career's, or what the host set for this match).
function botTeamInputs(team, club) {
  const st = clubCareer(club)?.state;
  const eng = engine();
  const top = eng.DIFFICULTIES[eng.DIFFICULTIES.length - 1];
  const settings = plain({ ...top, botSystem: st ? eng.botSystemOf(st)?.id : undefined });
  return botStarters(team).map((p) => {
    const sp = st?.players.find((x) => sameName(x.name, p.name) && !x.retired);
    return { player: { ...(sp ? plain(sp) : { id: 0, form: 0 }), name: p.name, rating: clampInt(p.rating, 1, 99) }, settings, boost: 0 };
  });
}

// The other Hub's inputs as the host uses them: two entries at most, the names those
// of the club's bot starters (the club the server checked), plain values only.
function checkBotInputs(list, club) {
  const names = botStarters(club);
  return names.map((p, i) => {
    const b = Array.isArray(list) ? list[i] : null;
    const player = { ...plain(b?.player), name: p.name };
    player.rating = clampInt(player.rating ?? p.rating, 1, 99);
    player.form = clampInt(player.form, -20, 20);
    const settings = b?.settings ? plain(b.settings) : null;
    return { player, settings, boost: clampInt(b?.boost, -5, 5) };
  });
}

// The bots read the tactics button from a file: "<seq> <team> <mode>". The host's own
// come from its career plugin's file; the guest's from one the host writes from what the
// guest's Hub sends. On the guest the career plugin ignores the buttons (it takes them
// only in a match its own PC runs), so the online plugin takes them there.
const TACTIC_MODES = ['park', 'ultra_defensive', 'defensive', 'balanced', 'attacking', 'ultra_attacking', 'all_out', 'normal', 'attack', 'defend'];
const guestTacticsFile = () => onlineDir('bots', 'tactics-guest.txt');

// Guest: his side's tactic, as the online plugin has it.
function readTactic() {
  const t = seatState()?.tactic;
  return t && TACTIC_MODES.includes(t.mode) ? { seq: String(t.seq).slice(0, 20), mode: t.mode } : null;
}

function writeGuestTactic(t) {
  if (!t || !TACTIC_MODES.includes(t.mode)) return;
  // Its own rising number, whatever the guest's is: the bots take a line with a new one.
  fs.mkdirSync(onlineDir('bots'), { recursive: true });
  fs.writeFileSync(guestTacticsFile(), `${Date.now()} 1 ${t.mode}\n`);
}

// A car's bot file, copied with one line in front of its start script: the tactics file
// that side's bots follow. The Hub's file stays as it was.
function withTactics(car, file) {
  const toml = fs.readFileSync(car.botToml, 'utf8');
  const m = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(toml);
  if (!m) return car;
  const script = `import os\nos.environ['RLCAREER_TACTICS']=${JSON.stringify(file)}\n${Buffer.from(m[1], 'base64').toString('utf8')}`;
  const out = onlineDir('bots', path.basename(car.botToml));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, toml.replace(m[1], Buffer.from(script, 'utf8').toString('base64')));
  return { ...car, botToml: out };
}

// Host: the four bot cars, built by this Hub as for a career match from both sides'
// inputs ({ host, guest }, see careerBotInputs). Null when the Hub's
// bot functions are not there (a Hub version this patch does not know).
function careerCars(scrim, bots) {
  const H = hubCore();
  if (!H?.botCarFor || !H.paths?.rlbotServer || !H.machine?.python?.exe) return null;
  const mine = clubCareer(scrim.hostClub);
  const ownSettings = careerSettings(mine) || plain({ ...engine().difficultyOf(H.state || {}), botSystem: engine().botSystemOf(H.state || {})?.id });
  const hostTeam = { id: mine?.team.id ?? -1, name: scrim.hostClub.name, colors: scrim.hostClub.colors };
  const guestTeam = { id: -1, name: scrim.guestClub.name, colors: scrim.guestClub.colors };
  const sides = [
    { team: 0, inputs: checkBotInputs(bots.host, scrim.hostClub), teamObj: hostTeam, home: true, tactics: pluginDir('tactics.txt') },
    { team: 1, inputs: checkBotInputs(bots.guest, scrim.guestClub), teamObj: guestTeam, home: false, tactics: guestTacticsFile() },
  ];
  if (!fs.existsSync(guestTacticsFile())) writeGuestTactic({ seq: 0, mode: 'balanced' });
  const cars = [];
  for (const s of sides) {
    s.inputs.forEach((b, seat) => {
      const car = H.botCarFor(b.player, s.team, 0, s.teamObj, s.home, b.settings || ownSettings, seat, b.boost);
      cars.push(withTactics(car, s.tactics));
    });
  }
  return cars;
}

// Puts the cars into the running match with RLBot (start_online.py: the Hub's own
// launcher, spawning into the match instead of restarting it).
async function spawnCareerBots(cars) {
  const H = hubCore();
  const script = onlineDir('start_online.py');
  fs.mkdirSync(onlineDir(), { recursive: true });
  fs.writeFileSync(script, fs.readFileSync(path.join(__dirname, 'start_online.py')));
  const specFile = onlineDir('rlbot_online.json');
  fs.writeFileSync(specFile, JSON.stringify({
    serverPath: H.paths.rlbotServer, launcher: 'NoLaunch', matchLength: 'FiveMinutes', seriesLength: 'Unlimited',
    cars: [{ type: 'human', team: 0 }, ...cars],
  }, null, 1));
  const env = { ...(H.rlbotEnv ? H.rlbotEnv() : process.env), RLO_HUB_RLBOT: path.dirname(H.paths.startMatch) };
  const r = await hub('game-launch').startMatch({
    python: H.machine.python.exe, script, spec: specFile, logFile: onlineDir('rlbot-online.log'), env, timeoutMs: 120000,
  });
  // The launcher's exit says little: the bots may be playing although it failed. The
  // host checks the cars in the match.
  return { ok: !!r?.ok, error: r?.error || 'RLBot' };
}

// ---------- the match ----------
function udpBound(port, pid) {
  try {
    const out = cp.execFileSync('netstat', ['-ano', '-p', 'UDP'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return out.split(/\r?\n/).some((l) => new RegExp(`:${port}\\s.*\\s${pid}\\s*$`).test(l));
  } catch { return false; }
}

// What the plugin says about the match it is in.
function matchState() {
  try { return JSON.parse(fs.readFileSync(pluginDir('match_state.json'), 'utf8')); } catch { return null; }
}

const clean = (s) => String(s).replace(/[";]/g, ' ').trim();

function hue(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => (parseInt(String(hex).slice(i, i + 2), 16) || 0) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return Math.round((h * 60 + 360) % 360);
}

// Level of the stand-in bots from the players' ratings, as close as the plugin's
// three levels get. They play only until the career bots take their cars.
function botLevel(players) {
  const avg = players.reduce((n, p) => n + p.rating, 0) / Math.max(1, players.length);
  return avg >= 85 ? 'allstar' : avg >= 70 ? 'pro' : 'rookie';
}

function killRlbotServer() {
  try { cp.execFileSync('taskkill', ['/F', '/IM', 'RLBotServer.exe'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }); } catch { /* not running */ }
}

// ---------- arenas ----------
// The map of each game, by the RLCS rotation the Hub's career plays a series with (its
// data/arenas.json, the RLCS 2026 pools): the pool of the season's last event, a first
// map picked by the match, the others shuffled, and the decider (Champions Field) kept
// for the last game the series can go to. The same match always gets the same maps.
const ARENA_POOL = 'worlds';
const FALLBACK_ARENA = { name: 'DFH Stadium', when: null, upk: 'Stadium_P', decider: false };
let arenaList = null;
function arenaPool() {
  if (!arenaList) {
    try { arenaList = require(path.join(HUB, 'data', 'arenas.json')).arenas || []; } catch (e) { log('arenas not read:', e.message); arenaList = []; }
  }
  const out = [];
  for (const a of arenaList) {
    for (const v of a.variants || []) {
      if ((v.pools || []).includes(ARENA_POOL) && /^[A-Za-z0-9_]{1,40}$/.test(String(v.upk))) {
        out.push({ name: String(a.name), when: v.when || null, upk: String(v.upk), decider: !!a.decider });
      }
    }
  }
  return out;
}

function seriesArenas(matchId, bestOf) {
  const list = arenaPool();
  if (!list.length) return [FALLBACK_ARENA];
  const id = Number(matchId) | 0;
  const first = list.splice((Math.imul(id, 0x9e3779b1) >>> 0) % list.length, 1)[0];
  let x = (Math.imul(id ^ 0x5bd1e995, 0x85ebca6b) ^ 0x27d4eb2f) >>> 0 || 1;
  const next = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x; };
  for (let i = list.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  const order = [first, ...list];
  const at = order.findIndex((a) => a.decider);
  if (at < 0) return order;
  const [decider] = order.splice(at, 1);
  if (bestOf > 1 && order.length) order.splice(Math.min(bestOf - 1, order.length), 0, decider);
  return order.length ? order : [decider];
}

// Game n (1 to 7) of this live match.
function arenaFor(scrim, n) {
  const list = seriesArenas(scrim.id, Number(scrim.link?.bestOf) || 1);
  return list[(Math.max(1, Number(n) || 1) - 1) % list.length];
}
const arenaName = (a) => `${a.name}${a.when ? ` (${a.when})` : ''}`;

// Waits up to ms for ok(); false when the run stopped or the time ran out.
async function until(ok, ms, current) {
  for (const end = Date.now() + ms; Date.now() < end && current();) {
    if (ok()) return true;
    await sleep(250);
  }
  return false;
}

// Host, one game. The career plugin creates the LAN match (the host on blue, both
// clubs' names and colours, the score bug, the result) and fills it with stand-in
// bots. With the career bots at hand, the seat plugin takes every stand-in out and
// RLBot, started anew for each game, puts the four career bots in, each on his club's
// side: the match then has the host and the four career bots, and orange keeps the
// place the guest takes. The game does not add or swap bots meanwhile (the seat
// plugin turns its autofill off). The host's screen keeps the loading card the whole
// time, and the kickoff and clock restart once the guest is in. Without the Hub's bot
// functions the stand-ins play, and the game's autofill gives the guest a place.
// remote: { blue: the Rocket League names of the friends playing for the host's club
// (seated on blue), humans: how many players join from other PCs (the guest and every
// friend in the two starting threes) }.
async function hostMatch(scrim, game, bots, current, remote = { blue: [], humans: 1 }) {
  const h = starters(scrim.hostClub);
  const g = starters(scrim.guestClub);
  const stand = [...h.slice(1), ...g.slice(1), g[0]];
  const armId = armIdOf(scrim.id, game);
  const teams = [clean(scrim.hostClub.name), clean(scrim.guestClub.name), hue(scrim.hostClub.colors[0]), hue(scrim.guestClub.colors[0])].join(';');
  let cars = null;
  try { cars = careerCars(scrim, bots); } catch (e) { log('career bots not built:', e.message); }
  const ours = (st) => !!st && String(st.matchId) === String(armId) && st.live;

  const before = seatState()?.gen; // a retried game has the same id: only a new match counts
  const isNew = () => { const st = seatState(); return !!st && st.inGame && st.gen !== before; };
  // The seat plugin's file reader is tiny: names with quotes or bars cannot go through it.
  const blue = remote.blue.filter((n) => !/["\\|]/.test(n));
  if (blue.length < remote.blue.length) log('some teammate names cannot be seated on blue:', remote.blue);
  // The game's map, by the RLCS rotation: the seat plugin sets it in the career plugin
  // (its rlcareer_map, which is not on the RCON allowlist) before the match is created.
  const arena = arenaFor(scrim, game);
  seatCmd({ role: 'host', match: armId, kickoff: false, fill: !cars, blue: blue.join('|'), humans: remote.humans, map: arena.upk });
  if (!await until(() => seatState()?.map === arena.upk, 4000, current)) log('map not set by the seat plugin:', arena.upk);
  if (!current()) return null;
  await rconSend(['rcon_refresh_allowed', 'rlcareer_disarm',
    `rlcareer_set_bots "${stand.map((p) => clean(p.name)).join(';')}"`,
    `rlcareer_set_teams "${teams}"`,
    `rlcareer_arm ${armId}`,
    `rlcareer_start_match ${cars ? 'none' : botLevel(stand)}`], 12000);
  // The stand-ins are in once at least four bots are: the host joining blue (3 stand-ins
  // there) makes the game take one of them out, so the match never has six cars.
  const seatBots = () => (seatState()?.players || []).filter((p) => p.bot).length;
  const hostOnBlue = () => (seatState()?.players || []).some((p) => p.local && p.team === 0 && p.car);
  const up = await until(() => {
    const pid = rlPid();
    return !!pid && isNew() && ours(matchState()) && seatBots() >= 4 && udpBound(HOST_PORT, pid);
  }, 90000, current);
  if (!current()) return null;
  if (!up) throw new Error('O Rocket League não abriu a partida para o adversário (porta UDP 7777).');
  if (!cars) return { port: HOST_PORT, career: false };

  const clear = Date.now();
  seatCmd({ clear });
  const empty = await until(() => seatState()?.cleared === clear && ours(matchState()) && seatBots() === 0, 10000, current);
  if (!current()) return null;
  if (!empty) throw new Error('Os bots provisórios não saíram da partida.');
  killRlbotServer(); // a new RLBot server per game: it adds the bots and takes nothing out
  const spawned = await spawnCareerBots(cars);
  const allIn = await until(() => ours(matchState()) && seatBots() === cars.length && hostOnBlue(), 20000, current);
  if (!current()) return null;
  if (!allIn) {
    log('career bots: the match has', seatBots(), `bots instead of ${cars.length}, host on blue:`, hostOnBlue());
    if (cars.length && !seatBots()) throw new Error(`Os bots do elenco não entraram (${spawned.error}).`);
  }
  if (!spawned.ok) log(`the RLBot launcher failed (${spawned.error}), but ${seatBots()} career bot(s) are in the match`);
  return { port: HOST_PORT, career: true };
}

// Host: the clean kickoff (5:00, 0 x 0, the 3, 2, 1) for the match the guest is in. The
// plugin does it once the guest is seated; asked for once his loading card is down, both
// see the countdown with every bot already on the field.
function startKickoff() { seatCmd({ kickoff: true }); }

function kickedOff(scrim, game) {
  const st = seatState();
  return !!st && st.kickoff === String(armIdOf(scrim.id, game));
}

// Host: true once every player from the other PCs is seated on his side with his car.
function guestInMatch(scrim, game) {
  const st = seatState();
  return !!st && st.match === String(armIdOf(scrim.id, game)) && !!st.seated;
}

// Guest (or a friend playing for either club): true once he is on his side (0 blue,
// 1 orange) with his car in the host's match (a new match, not the one he was in when
// he asked to join).
let joinedFrom = null;
function guestSeated(scrim, game, team = 1) {
  const st = seatState();
  return !!st && st.match === String(armIdOf(scrim.id, game)) && st.gen !== joinedFrom && st.myTeam === team && !!st.myCar;
}

// This PC's player name in Rocket League, as the seat plugin reads it ('' if unknown).
const localName = () => String(seatState()?.me || '').slice(0, 32);

// Guest: true once the career plugin follows this game.
function inMatch(scrim, game) {
  const st = matchState();
  return !!st && String(st.matchId) === String(armIdOf(scrim.id, game)) && st.live && st.me;
}

// to: { host, port }, the host's own address on a shared network or this PC's relay port.
function joinCommand(to) {
  const host = IPV4.test(String(to.host)) ? String(to.host) : '127.0.0.1';
  return `unreal_command "start ${host}:${Math.trunc(Number(to.port)) || HOST_PORT}/?Lan?Password="`;
}

// Guest: joins the host's match. The career plugin is armed only once he is on orange
// (armGuest), because it keeps a player on the side he has when it first sees the match.
function joinMatch(scrim, game, to, side = 'orange') {
  joinedFrom = seatState()?.gen;
  seatCmd({ role: 'guest', match: armIdOf(scrim.id, game), kickoff: false, fill: false, side });
  return rconSend(['rcon_refresh_allowed', 'rlcareer_disarm', joinCommand(to)]);
}

const rejoin = (to) => rconSend(['rcon_refresh_allowed', joinCommand(to)]);

// Guest (or a friend in a starting three), seated: the career plugin for this game
// (score bug, result, tactics, timeout), his own club first.
function armGuest(scrim, game, side = 'guest') {
  const [mine, theirs] = side === 'host' ? [scrim.hostClub, scrim.guestClub] : [scrim.guestClub, scrim.hostClub];
  return rconSend(['rcon_refresh_allowed', 'rlcareer_disarm',
    `rlcareer_arm ${armIdOf(scrim.id, game)}`,
    `rlcareer_watch_match "${clean(mine.name)};${clean(theirs.name)}" play`]);
}

// The plugin's result for this game once it is over: goals of this player's team and
// of the other one. Null until then.
function readResult(scrimId, game) {
  const dir = pluginDir('');
  if (!dir) return null;
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, 'last_result.json'), 'utf8'));
    if (String(r.matchId) !== String(armIdOf(scrimId, game))) return null;
    if (!Number.isInteger(r.teamGoals) || !Number.isInteger(r.oppGoals)) return null;
    return { mine: r.teamGoals, theirs: r.oppGoals, abandoned: !!r.abandoned };
  } catch { return null; }
}

// The seat plugin gives the career plugin its own map back once the match is over.
const endMatch = () => {
  try { seatCmd({ role: 'off', match: '', kickoff: false, map: '', ask: 0 }); } catch (e) { log('seat plugin:', e.message); }
  return rconSend(['rcon_refresh_allowed', 'rlcareer_disarm'], 3000).catch(() => {});
};

// ---------- "go into the match now?" ----------
// Online tab scrims: once the game is open, the seat plugin asks in the game whether the
// player goes into the match now. "Nao" leaves him in the menus (to change his car
// preset) with a small button that opens and closes the choice again: "Entrar na
// partida" or "Recusar". The Hub reads the answer from the plugin's state.
// The plugin's file reader and font are plain: no quotes, backslashes or accents.
const plainText = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]|["\\]/g, '').slice(0, 80);
function askJoin(text) {
  const seq = Date.now();
  seatCmd({ ask: seq, askText: plainText(text) });
  return seq;
}
// 'join', 'decline', or null while the player has not chosen.
function joinAnswer(seq) {
  const a = seatState()?.answer;
  return a && Number(a.seq) === seq && ['join', 'decline'].includes(a.choice) ? a.choice : null;
}
const endAsk = () => { try { seatCmd({ ask: 0 }); } catch (e) { log('seat plugin:', e.message); } };

// ---------- timeout ----------
// As in a career series: one per series for each side, called from the plugin's row
// during a game and taken after it. The plugin shows the row from timeout-ok.json and
// writes timeout.json when it is called.
const TIMEOUT_ROW_FILES = ['off.png', 'off-hover.png', 'called.png', 'leave.png', 'layout.json'];

function offerTimeout(scrim, game, allow) {
  const dir = pluginDir('talk');
  if (!dir) return;
  fs.mkdirSync(path.join(dir, 'timeout-row'), { recursive: true });
  for (const f of TIMEOUT_ROW_FILES) {
    const from = path.join(HUB, 'data', 'timeout-row', f);
    const to = path.join(dir, 'timeout-row', f);
    try { if (!fs.existsSync(to) || fs.statSync(to).size !== fs.statSync(from).size) fs.copyFileSync(from, to); } catch (e) { log('timeout row:', e.message); }
  }
  fs.rmSync(path.join(dir, 'timeout.json'), { force: true });
  fs.writeFileSync(path.join(dir, 'timeout-ok.json'), JSON.stringify({ matchId: String(armIdOf(scrim.id, game)), game, allow: !!allow }));
}

// True (once) if this side called its timeout during this game.
function timeoutCalled(scrim, game) {
  const f = pluginDir(path.join('talk', 'timeout.json'));
  try {
    const called = String(JSON.parse(fs.readFileSync(f, 'utf8')).matchId) === String(armIdOf(scrim.id, game));
    if (called) fs.rmSync(f, { force: true });
    return called;
  } catch { return false; }
}

function closeTimeout() {
  const dir = pluginDir('talk');
  if (!dir) return;
  for (const f of ['timeout-ok.json', 'timeout.json']) fs.rmSync(path.join(dir, f), { force: true });
}

// The talk a timeout gives, rolled as the Hub's team talk does for the series as it
// stands, at full voice: per bot player, a boost (or a rattle) for the next game.
function timeoutTalk(club, { played, bestOf, us, them }) {
  const tt = require(path.join(HUB, 'engine', 'team-talk'));
  const eng = engine();
  const career = clubCareer(club);
  const players = botStarters(club).map((p) => {
    const sp = career?.state.players.find((x) => sameName(x.name, p.name)) || {};
    let mood;
    let ego;
    try { mood = eng.moraleStage(sp)?.key; } catch { mood = undefined; }
    try { ego = eng.egoOf(sp); } catch { ego = undefined; }
    return { id: p.name, mood, ego, age: sp.age };
  });
  const sit = tt.situation({ played, bestOf, us, them });
  const out = tt.roll(sit, tt.VOICE_FULL, players, Math.random, tt.TALK_FULL_S);
  return Object.fromEntries(out.map((o) => [o.id, { kind: o.kind, delta: o.delta }]));
}

module.exports = {
  prepareGame, raiseCard, lowerCard, drawScoreBug, writeLogos, logoDataUrl,
  hostMatch, joinMatch, rejoin, armGuest, startKickoff, kickedOff, freshPlayers, readResult, seatOf, writeTitles, starters, localName, endMatch, guestInMatch, guestSeated, inMatch, HOST_PORT,
  localAddrs, directHost, arenaFor, arenaName, askJoin, joinAnswer, endAsk,
  careerBotInputs, botTeams, botPlayers, botTeamClub, botTeamInputs, readTactic, writeGuestTactic, offerTimeout, timeoutCalled, closeTimeout, timeoutTalk,
};
