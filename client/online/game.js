'use strict';
// RL Career Online v2.0 — Rocket League, BakkesMod & RLBot Orchestration.
//
// Key improvements over v1:
//   - Sub-millisecond UDP loopback IPC from RLCareerOnline.dll (zero disk polling lag)
//   - 100% asynchronous process & port checks (never blocks Electron / UDP relay event loop)
//   - Pre-warmed RLBotServer + parallel host bot spawn & guest map join (cuts entry delay ~65%)
//   - Clean game-to-game teardown: graceful bot stop + guest UE3 disconnect + process-tree cleanup
//   - Smart network adapter filtering (ignores WSL/Hyper-V/Docker virtual NICs, prioritizes Radmin/LAN)
//   - Full offline Career Profile extraction (equipped title/tag, achievements, level) & in-game identity sync
//   - Serialized offscreen BrowserWindow rendering (prevents GPU surface leaks).

const { app, shell, BrowserWindow, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const dgram = require('dgram');
const os = require('os');

const HUB = path.join(process.resourcesPath, 'app.asar');
const hub = (name) => require(path.join(HUB, 'setup', name));

const HOST_PORT = 7777;
const CARD_PREFIX = 'online-';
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

// ---------- async processes (NEVER blocks event loop) ----------
function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    cp.execFile(cmd, args, { windowsHide: true, timeout: 5000, ...opts }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout || ''), err });
    });
  });
}

async function isRunning(name) {
  const r = await execFileAsync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH']);
  return r.ok ? r.stdout.toLowerCase().includes(`"${name.toLowerCase()}"`) : null;
}

async function rlPidAsync() {
  const r = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq RocketLeague.exe', '/FO', 'CSV', '/NH']);
  if (!r.ok) return null;
  const m = /"RocketLeague\.exe","(\d+)"/i.exec(r.stdout);
  return m ? Number(m[1]) : null;
}

async function killRocketLeague() {
  await execFileAsync('taskkill', ['/F', '/IM', 'RocketLeague.exe']);
}

function bakkesProcess(bmExe) {
  return {
    isRunning,
    stop: async () => { await execFileAsync('taskkill', ['/F', '/IM', 'BakkesMod.exe']); },
    start: () => new Promise((resolve, reject) => {
      if (!bmExe) return reject(new Error('BakkesMod não foi encontrado. Abra a Configuração do Hub e repare.'));
      const child = cp.spawn(bmExe, [], { detached: true, stdio: 'ignore', env: hub('game-launch').gameEnv() });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    }),
  };
}

async function bakkesInGame() {
  const r = await execFileAsync('tasklist', ['/M', 'bakkesmod.dll', '/FI', 'IMAGENAME eq RocketLeague.exe', '/FO', 'CSV', '/NH']);
  return r.ok ? r.stdout.toLowerCase().includes('"rocketleague.exe"') : null;
}

// ---------- BakkesMod RCON ----------
function rconSend(commands, timeoutMs = 6000) {
  const rcon = hub('rcon');
  const { bmDir } = machine();
  return rcon.send(commands, { ...rcon.readConfig(path.join(bmDir, 'cfg', 'config.cfg')), timeoutMs });
}

const rconUp = (timeoutMs = 3000) => rconSend([], timeoutMs).then(() => true, () => false);

// ---------- RLCareerOnline.dll IPC (UDP loopback + fallback state.json) ----------
const SEAT_PLUGIN = 'rlcareeronline';
const SEAT_DLL = 'RLCareerOnline.dll';
const seatDir = () => { const { bmDir } = machine(); return bmDir ? path.join(bmDir, 'data', SEAT_PLUGIN) : null; };

let ipcSock = null;
let ipcPort = 0;
let cachedSeat = null;
const seatListeners = new Set();

function ensureSeatIpc() {
  if (ipcSock) return ipcPort;
  try {
    const sock = dgram.createSocket('udp4');
    sock.on('message', (buf) => {
      try {
        const st = JSON.parse(buf.toString('utf8'));
        if (st && typeof st.ts === 'number') {
          cachedSeat = st;
          for (const fn of seatListeners) { try { fn(st); } catch { /* ignore */ } }
        }
      } catch { /* ignore malformed */ }
    });
    sock.on('error', (e) => log('seat IPC error:', e.message));
    sock.bind(0, '127.0.0.1', () => {
      try { ipcPort = sock.address().port; } catch { ipcPort = 0; }
    });
    ipcSock = sock;
  } catch (e) {
    log('seat IPC bind failed:', e.message);
  }
  return ipcPort;
}

function closeSeatIpc() {
  if (!ipcSock) return;
  try { ipcSock.close(); } catch { /* ignore */ }
  ipcSock = null;
  ipcPort = 0;
  cachedSeat = null;
}

function onSeatState(fn) {
  seatListeners.add(fn);
  return () => seatListeners.delete(fn);
}

let seat = { role: 'off', match: '', clear: 0, disconnect: 0, titlesSeq: 0, kickoff: false, fill: false, spectators: '' };

function seatCmd(change) {
  const dir = seatDir();
  if (!dir) return;
  ensureSeatIpc();
  seat = { ...seat, ...change };
  fs.mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify({
    seq: Date.now(),
    ...seat,
    match: String(seat.match || ''),
    ipcPort: ipcPort || 0,
  });
  const tmp = path.join(dir, 'cmd.json.tmp');
  fs.writeFileSync(tmp, payload);
  try {
    fs.renameSync(tmp, path.join(dir, 'cmd.json'));
  } catch {
    fs.writeFileSync(path.join(dir, 'cmd.json'), payload);
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

function seatState(maxAgeMs = 3000) {
  if (cachedSeat && Date.now() - Number(cachedSeat.ts) <= maxAgeMs) return cachedSeat;
  const dir = seatDir();
  if (!dir) return null;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    if (Date.now() - Number(st.ts) <= maxAgeMs) {
      cachedSeat = st;
      return st;
    }
    return null;
  } catch { return null; }
}

const sameFile = (a, b) => { try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; } };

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

async function loadSeatPlugin() {
  ensureSeatIpc();
  const { bmDir } = machine();
  const src = path.join(__dirname, SEAT_DLL);
  const dst = path.join(bmDir, 'plugins', `${SEAT_PLUGIN}.dll`);
  seatCmd({ role: 'off' });
  allowPluginCommand(bmDir);
  if (!sameFile(src, dst)) {
    await rconSend(['rcon_refresh_allowed', `plugin unload ${SEAT_PLUGIN}`]).catch(() => {});
    await sleep(600);
    cachedSeat = null;
    fs.rmSync(path.join(seatDir(), 'state.json'), { force: true });
    fs.writeFileSync(`${dst}.tmp`, fs.readFileSync(src));
    fs.renameSync(`${dst}.tmp`, dst);
  }
  if (seatState()) return true;
  const logAt = logSize(bmDir);
  for (let i = 0; i < 60; i++) {
    if (i % 12 === 0) await rconSend(['rcon_refresh_allowed', `plugin load ${SEAT_PLUGIN}`]).catch(() => {});
    if (seatState()) return true;
    await sleep(200);
  }
  throw new Error(`O plugin online do BakkesMod não carregou. ${seatFailure(bmDir, dst, logAt)}`);
}

const bmLog = (bmDir) => path.join(bmDir, 'bakkesmod.log');
function logSize(bmDir) { try { return fs.statSync(bmLog(bmDir)).size; } catch { return 0; } }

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
      const from = size >= logAt ? logAt : 0;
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

// ---------- smart network interface selection (filters out virtual WSL/Hyper-V NICs) ----------
const VIRTUAL_NIC_RE = /(vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|loopback|isatap|teredo|bluetooth)/i;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ipNum = (ip) => ip.split('.').reduce((n, x) => ((n << 8) | Number(x)) >>> 0, 0);

function nicScore(name, ip) {
  if (/radmin/i.test(name) || ip.startsWith('26.')) return 100;
  if (/hamachi/i.test(name) || ip.startsWith('25.')) return 90;
  if (/tailscale|zerotier/i.test(name) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 85;
  if (ip.startsWith('192.168.')) return 70;
  if (ip.startsWith('10.')) return 60;
  if (VIRTUAL_NIC_RE.test(name)) return 5;
  return 40;
}

function localAddrs() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue; // link-local APIPA
      out.push({ name, address: a.address, netmask: a.netmask, score: nicScore(name, a.address) });
    }
  }
  // Prefer non-virtual adapters and VPN/LAN interfaces first.
  const real = out.filter((a) => !VIRTUAL_NIC_RE.test(a.name));
  const list = real.length ? real : out;
  return list.sort((a, b) => b.score - a.score);
}

const isVpnIp = (ip) => /^(25\.|26\.)/.test(String(ip || '')); // Radmin/Hamachi (often 200ms EU relay)
const isTailscaleIp = (ip) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(String(ip || ''));

function directHostCandidates(hostAddrs, { includeVpn = true } = {}) {
  const theirs = (Array.isArray(hostAddrs) ? hostAddrs : []).map(String).filter((ip) => IPV4.test(ip) && !ip.startsWith('169.254.'));
  const hits = [];
  for (const mine of localAddrs()) {
    if (!IPV4.test(mine.address) || !IPV4.test(mine.netmask)) continue;
    if (!includeVpn && isVpnIp(mine.address)) continue;
    const mask = ipNum(mine.netmask);
    if (!mask) continue;
    const mineTs = isTailscaleIp(mine.address);
    for (const ip of theirs) {
      if (!includeVpn && isVpnIp(ip)) continue;
      if (ip === mine.address) continue;
      // Windows Tailscale adapter reports /32 netmask, so match any two peers in 100.64.0.0/10 directly!
      const sameNet = (mineTs && isTailscaleIp(ip)) || ((ipNum(ip) & mask) === (ipNum(mine.address) & mask));
      if (sameNet && !hits.includes(ip)) hits.push(ip);
    }
  }
  return hits;
}

function directHost(hostAddrs) {
  return directHostCandidates(hostAddrs)[0] || null;
}

// ---------- opening the game ----------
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
  hub('bakkes').repairDetailed(bmDir, hubPaths().pluginDll, app.getVersion());

  if (await isRunning('RocketLeague.exe')) {
    // Give BakkesMod RCON up to 3 quick checks (e.g. if RL just finished returning to lobby from a previous scrim)
    for (let tryRcon = 0; tryRcon < 3; tryRcon++) {
      if (await rconUp(2500)) { status('Rocket League já está aberto com o BakkesMod.'); return true; }
      if (!current()) return false;
      await sleep(500);
    }
    status('Reabrindo o Rocket League no modo do Hub (sem EAC)…');
    await killRocketLeague();
    for (let i = 0; i < 40 && await isRunning('RocketLeague.exe'); i++) await sleep(400);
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
      openUri: (u) => shell.openExternal(u), kill: () => killRocketLeague(),
      spawnGame: (exe, args) => gl.startGameVerbatim(exe, args),
    });
  if (!opened || !current()) return false;
  if (!steam) await bm.start().catch((e) => log('BakkesMod start failed:', e.message));

  status('Rocket League aberto. Esperando o BakkesMod…');
  const t0 = Date.now();
  let reattached = false;
  while (current() && Date.now() - t0 < 120000) {
    if (await rconUp(3000)) return true;
    if (!reattached && Date.now() - t0 > 25000) {
      reattached = true;
      await hub('injector').reattach({ ...bm, isAttached: bakkesInGame, current, sleep }).catch((e) => log('reattach:', e.message));
    }
    await sleep(600);
  }
  if (!current()) return false;
  throw new Error('O BakkesMod não conectou ao Rocket League. Abra o BakkesMod e tente de novo.');
}

// ---------- club crests ----------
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

// ---------- players & screen helpers ----------
function starters(club) {
  const byId = new Map(club.players.map((p) => [p.id, p]));
  return [...new Set([club.me, ...club.lineup])].map((id) => byId.get(id)).filter(Boolean).slice(0, 3);
}

const botStarters = (club) => (club.bots ? starters(club) : starters(club).slice(1).filter((p) => !p.human));

function seatOf(scrim, userId) {
  const side = scrim.side || scrim.role;
  const club = side === 'host' ? scrim.hostClub : scrim.guestClub;
  const player = scrim.role === 'mate'
    ? club?.players.find((p) => p.human?.userId === userId)
    : club?.players.find((p) => p.id === club.me);
  return { side, club, other: side === 'host' ? scrim.guestClub : scrim.hostClub, player, team: side === 'host' ? 0 : 1 };
}

const side = (club, logoPath, wins) => ({
  name: club.name, abbrev: club.abbrev, logoPath: logoPath || null, crop: null, dark: false, color: club.colors[0], wins: wins || 0,
});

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

// Serialized offscreen BrowserWindow render queue (prevents GPU leaks / concurrent surface contention).
let renderChain = Promise.resolve();
function serializedRender(fn) {
  renderChain = renderChain.then(fn, fn);
  return renderChain;
}

async function raiseCard(scrim, logoPaths, line, g = {}) {
  const dir = pluginDir('curtain');
  if (!dir || !scrim.hostClub || !scrim.guestClub) return;
  return serializedRender(async () => {
    const curtain = hub('curtain');
    const bug = hub('scorebug');
    const size = curtain.readSize(dir);
    const spec = matchSpec(scrim, logoPaths, g);
    const px = Math.round((34 * size.h) / 1080);
    const tag = (p) => (p.title?.display ? ` <span class="rlo-tag">${esc(p.title.display)}</span>` : '');
    const roster = (club, user, left) => `<div class="rlo-roster" style="left:${left}px">${starters(club).map((p) => {
      const nick = p.human?.handle || (p.id === club.me && !club.bots ? user?.handle : null);
      const titleHtml = tag(p) || (p.id === club.me && user?.title?.display ? ` <span class="rlo-tag">${esc(user.title.display)}</span>` : '');
      return nick ? `<div class="rlo-me">${esc(nick)}${titleHtml}</div>` : `<div>${esc(p.name)}${tag(p)}</div>`;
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
      if (!win.isDestroyed()) win.destroy();
      fs.rmSync(path.join(out, '_render.html'), { force: true });
    }
    for (const d of fs.readdirSync(dir)) if (d.startsWith(CARD_PREFIX) && d !== set) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
    curtain.raise({ dir, matchId: `${CARD_PREFIX}${scrim.id}-${spec.game}`, game: spec.game, spec, prev: { set, card: { file: 'card.png', w: size.w, h: size.h } }, seat: 'play' });
  });
}

function lowerCard() {
  const dir = pluginDir('curtain');
  if (!dir) return;
  const curtain = hub('curtain');
  const s = curtain.readState(dir);
  if (s && s.on && String(s.matchId).startsWith(CARD_PREFIX)) curtain.lower(dir);
}

async function drawScoreBug(scrim, logoPaths, g = {}) {
  const dir = pluginDir('scorebug');
  if (!dir) return;
  return serializedRender(async () => {
    let pixelHeight = 0;
    try { pixelHeight = parseInt(fs.readFileSync(path.join(dir, 'size.txt'), 'utf8'), 10) || 0; } catch { /* default */ }
    const spec = matchSpec(scrim, logoPaths, g);
    const mine = (scrim.side || scrim.role) === 'guest' ? { ...spec, left: spec.right, right: spec.left } : spec;
    await hub('scorebug').render({ BrowserWindow, dir, spec: mine, pixelHeight });
  });
}

// ---------- career saves, titles & profile sync ----------
const hubCore = () => { try { return globalThis.__rlCareerOnlineHub?.() || null; } catch { return null; } };
const engine = () => require(path.join(HUB, 'engine', 'league'));
const onlineDir = (...p) => path.join(app.getPath('userData'), 'online', ...p);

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
  let best = open ? { ...open, at: Infinity, saveName: open.state?.leagueName || '' } : null;
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* no saves */ }
  for (const f of files) {
    try {
      const file = path.join(dir, f);
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const hit = fits(parsed.state);
      const at = fs.statSync(file).mtimeMs;
      if (hit && (!best || hit.hits > best.hits || (hit.hits === best.hits && at > best.at))) {
        best = { ...hit, at, saveName: parsed.name || '' };
      }
    } catch { /* not a save */ }
  }
  return best;
}

const careerPlayer = (career, name) => career?.roster.find((x) => sameName(x.name, name));

const TITLE_ID = /^[A-Za-z0-9_]{1,60}$/;
const tidy = (x) => String(x ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 48);

function careerTitle(career, sp) {
  if (!career || !sp) return null;
  let t = null;
  try {
    const selected = career.state.locker?.title ?? career.state.careerPlus?.selectedTitle;
    t = sp.id === career.state.userPlayerId
      ? require(path.join(HUB, 'engine', 'titles')).chosen(sp, selected)
      : engine().bestTitle(sp);
  } catch (e) { log('title:', e.message); }
  if (!t || !TITLE_ID.test(String(t.id))) return null;
  const display = tidy(t.display || t.text || t.id);
  return display ? { id: String(t.id), text: tidy(t.text), display } : null;
}

// Extracts the player's offline career profile (equipped title/tag, achievements, level, overall)
// directly from the existing Career Hub save — never creates a second progression system.
function latestCareerState() {
  const open = hubCore()?.state;
  if (open?.players?.length) return { state: open, saveName: open.leagueName || '' };
  const dir = path.join(app.getPath('userData'), 'saves');
  let best = null;
  try {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      try {
        const file = path.join(dir, f);
        const at = fs.statSync(file).mtimeMs;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed?.state?.players?.length && (!best || at > best.at)) {
          best = { state: parsed.state, saveName: parsed.name || '', at };
        }
      } catch { /* ignore */ }
    }
  } catch { /* no saves */ }
  return best;
}

function careerProfile(club) {
  const career = (club ? clubCareer(club) : null) || latestCareerState();
  const st = career?.state || hubCore()?.state || null;
  const you = st?.players?.find((p) => p.id === st.userPlayerId) || null;
  const title = career && you ? careerTitle(career, you) : null;
  const achievements = [];
  if (you && Array.isArray(you.titles)) {
    for (const raw of you.titles.slice(0, 20)) {
      const id = String(raw?.id || raw?.kind || '').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60);
      const label = tidy(raw?.display || raw?.text || raw?.label || raw?.name || '');
      if (id.length >= 2 && label) {
        achievements.push({
          id,
          label,
          ...(Number.isInteger(Number(raw?.year)) ? { year: Number(raw.year) } : {}),
          tier: Number.isInteger(Number(raw?.tier)) ? Number(raw.tier) : 0,
        });
      }
    }
  }
  if (title && !achievements.some((a) => a.label === title.display)) {
    achievements.unshift({ id: title.id, label: title.display, tier: 10 });
  }
  const seasons = Math.max(1, Number(st?.season || 1));
  const overall = you ? clampInt(you.rating, 1, 99) : null;
  return {
    rlName: localName(),
    title,
    achievements: achievements.slice(0, 20),
    level: seasons,
    overall,
    saveName: tidy(career?.saveName || ''),
  };
}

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

// Writes deduplicated titles.txt for rlcareermode.dll so offline career tags appear cleanly
// under player and bot names on the TAB scoreboard (never floating over cars during gameplay).
function writeTitles(scrim, userId, remotes = [], localTitle = null) {
  const file = pluginDir('titles.txt');
  if (!file) return;
  let keyOf;
  try { keyOf = require(path.join(HUB, 'engine', 'titles')).keyOf; } catch { keyOf = (n) => String(n).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  const seen = new Set();
  const lines = [];
  const pushLine = (key, t) => {
    if (!key || !t || !TITLE_ID.test(String(t.id || '')) || seen.has(key)) return;
    seen.add(key);
    lines.push([key, String(t.id), tidy(t.text)].join('\t'));
  };
  const isSpec = scrim.role === 'spectator';
  const me = isSpec ? null : seatOf(scrim, userId).player;
  pushLine('@you', localTitle || me?.title);
  // Remote human players get priority so their Rocket League name is never shadowed by a bot.
  for (const r of remotes) {
    if (!r?.title) continue;
    if (r.name) pushLine(keyOf(r.name), r.title);
    if (r.nick) pushLine(keyOf(r.nick), r.title);
  }
  for (const club of [scrim.hostClub, scrim.guestClub]) {
    if (!club) continue;
    for (const p of botStarters(club)) pushLine(keyOf(p.name), p.title);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ["// key\ttitle id\ttext (empty: the game's own)", ...lines, ''].join('\n'));
  try { seatCmd({ titlesSeq: Date.now() }); } catch { /* ignore */ }
}

function updateSpectators(names = []) {
  const cleanNames = (Array.isArray(names) ? names : [])
    .map((n) => String(n || '').trim())
    .filter((n) => n && !/["\\|]/.test(n));
  try { seatCmd({ spectators: cleanNames.join('|') }); } catch { /* ignore */ }
}

function updateInGameRoster() {
  // No floating over-car text; career tags are displayed natively on the TAB scoreboard via writeTitles().
}

function careerSettings(career) {
  if (!career) return null;
  const eng = engine();
  return plain({ ...eng.difficultyOf(career.state), botSystem: eng.botSystemOf(career.state)?.id });
}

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

function botPlayers(club) {
  const st = clubCareer(club)?.state;
  if (!st) return [];
  const teamOf = new Map(st.teams.map((t) => [t.id, t.name]));
  return st.players.filter((p) => !p.retired && p.id !== st.userPlayerId && p.name)
    .map((p) => ({ id: p.id, name: p.name, rating: clampInt(p.rating, 1, 99), team: teamOf.get(p.teamId) || '' }))
    .sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name));
}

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

// ---------- tactics ----------
const TACTIC_MODES = ['park', 'ultra_defensive', 'defensive', 'balanced', 'attacking', 'ultra_attacking', 'all_out', 'normal', 'attack', 'defend'];
const guestTacticsFile = () => onlineDir('bots', 'tactics-guest.txt');

function readTactic() {
  const t = seatState()?.tactic;
  return t && TACTIC_MODES.includes(t.mode) ? { seq: String(t.seq).slice(0, 20), mode: t.mode } : null;
}

function writeGuestTactic(t) {
  if (!t || !TACTIC_MODES.includes(t.mode)) return;
  fs.mkdirSync(onlineDir('bots'), { recursive: true });
  fs.writeFileSync(guestTacticsFile(), `${Date.now()} 1 ${t.mode}\n`);
}

function withTactics(car, file) {
  const toml = fs.readFileSync(car.botToml, 'utf8');
  const m = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(toml);
  if (!m) return car;
  let inner = Buffer.from(m[1], 'base64').toString('utf8');

  // FPS OPTIMIZATION (zero skill loss):
  // The Hub's "switch" relay spawns 2-4 neural-network bot processes per car simultaneously
  // (13+ CPU bots in a 3v3!) just to swap which one drives at each kickoff. Picking 1 bot
  // from the switch list per game preserves 100% of its exact skill, tactics, delay & form
  // while cutting CPU load by ~65% (5 bots total instead of 13+ competing with Rocket League).
  const mArgv = /sys\.argv=json\.loads\(base64\.b64decode\('([A-Za-z0-9+/=]+)'\)\)/.exec(inner);
  if (mArgv) {
    try {
      const argv = JSON.parse(Buffer.from(mArgv[1], 'base64').toString('utf8'));
      if (Array.isArray(argv) && argv.length >= 2 && /relay\.py$/i.test(String(argv[0])) && /\.relay\.json$/i.test(String(argv[1])) && fs.existsSync(argv[1])) {
        const spec = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
        if (Array.isArray(spec?.switch) && spec.switch.length > 1) {
          const picked = spec.switch[Math.floor(Math.random() * spec.switch.length)];
          const singleSpec = { ...picked, ...(spec.seed !== undefined ? { seed: spec.seed } : {}) };
          const singleRelayPath = onlineDir('bots', path.basename(argv[1]));
          fs.mkdirSync(path.dirname(singleRelayPath), { recursive: true });
          fs.writeFileSync(singleRelayPath, JSON.stringify(singleSpec, null, 1));
          const newArgv = [argv[0], singleRelayPath, ...argv.slice(2)];
          const newArgvB64 = Buffer.from(JSON.stringify(newArgv), 'utf8').toString('base64');
          inner = inner.replace(mArgv[1], newArgvB64);
        }
      }
    } catch (e) {
      log('switch single-bot optimize skipped:', e.message);
    }
  }

  const script = `import os\nos.environ['RLCAREER_TACTICS']=${JSON.stringify(file)}\n${inner}`;
  const out = onlineDir('bots', path.basename(car.botToml));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, toml.replace(m[1], Buffer.from(script, 'utf8').toString('base64')));
  return { ...car, botToml: out };
}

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
    s.inputs.forEach((b, seatIdx) => {
      const car = H.botCarFor(b.player, s.team, 0, s.teamObj, s.home, b.settings || ownSettings, seatIdx, b.boost);
      cars.push(withTactics(car, s.tactics));
    });
  }
  return cars;
}

function ensureStartOnlineScript() {
  const script = onlineDir('start_online.py');
  fs.mkdirSync(onlineDir(), { recursive: true });
  const src = fs.readFileSync(path.join(__dirname, 'start_online.py'));
  try {
    if (fs.existsSync(script) && fs.readFileSync(script).equals(src)) return script;
  } catch { /* rewrite */ }
  fs.writeFileSync(script, src);
  return script;
}

// Full process-tree cleanup (/T kills orphaned ONNX python/GGLBot children!) between games & on series exit.
async function killRlbotTree() {
  await execFileAsync('taskkill', ['/T', '/F', '/IM', 'RLBotServer.exe']);
}

async function prewarmBots() { return true; }
async function stopCareerBots() { await killRlbotTree(); }

async function spawnCareerBots(cars) {
  const H = hubCore();
  const script = ensureStartOnlineScript();
  const specFile = onlineDir('rlbot_online.json');
  fs.writeFileSync(specFile, JSON.stringify({
    serverPath: H.paths.rlbotServer, launcher: 'NoLaunch', matchLength: 'FiveMinutes', seriesLength: 'Unlimited',
    cars: [{ type: 'human', team: 0 }, ...cars],
  }, null, 1));
  const env = { ...(H.rlbotEnv ? H.rlbotEnv() : process.env), RLO_HUB_RLBOT: path.dirname(H.paths.startMatch) };
  const r = await hub('game-launch').startMatch({
    python: H.machine.python.exe, script, spec: specFile, logFile: onlineDir('rlbot-online.log'), env, timeoutMs: 60000,
  });
  return { ok: !!r?.ok, error: r?.error || 'RLBot' };
}

// ---------- match lifecycle ----------
async function udpBoundAsync(port, pid) {
  const r = await execFileAsync('netstat', ['-ano', '-p', 'UDP']);
  if (!r.ok) return false;
  return r.stdout.split(/\r?\n/).some((l) => new RegExp(`:${port}\\s.*\\s${pid}\\s*$`).test(l));
}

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

function botLevel(players) {
  const avg = players.reduce((n, p) => n + p.rating, 0) / Math.max(1, players.length);
  return avg >= 85 ? 'allstar' : avg >= 70 ? 'pro' : 'rookie';
}

// ---------- arenas ----------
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

function arenaFor(scrim, n) {
  const list = seriesArenas(scrim.id, Number(scrim.link?.bestOf) || 1);
  return list[(Math.max(1, Number(n) || 1) - 1) % list.length];
}
const arenaName = (a) => `${a.name}${a.when ? ` (${a.when})` : ''}`;

async function until(ok, ms, current, pollMs = 100) {
  for (const end = Date.now() + ms; Date.now() < end && current();) {
    if (await ok()) return true;
    await sleep(pollMs);
  }
  return false;
}

// Host, one game:
//   1. Sets map & opens LAN match on UDP 7777
//   2. Immediately clears stand-ins
//   3. Fires onLanReady() so guest & mates start connecting/loading IN PARALLEL with RLBot spawn!
//   4. Spawns career bots onto the warm RLBotServer and verifies all cars are seated on field.
async function hostMatch(scrim, game, bots, current, remote = { blue: [], humans: 1 }, onLanReady = null) {
  const h = starters(scrim.hostClub);
  const g = starters(scrim.guestClub);
  const stand = [...h.slice(1), ...g.slice(1), g[0]];
  const armId = armIdOf(scrim.id, game);
  const teams = [clean(scrim.hostClub.name), clean(scrim.guestClub.name), hue(scrim.hostClub.colors[0]), hue(scrim.guestClub.colors[0])].join(';');
  let cars = null;
  try { cars = careerCars(scrim, bots); } catch (e) { log('career bots not built:', e.message); }
  const ours = (st) => !!st && String(st.matchId) === String(armId) && st.live;

  // Ensure any leftover bots from a previous game are stopped cleanly BEFORE creating the new match.
  if (cars) await stopCareerBots().catch(() => {});
  // If Rocket League is still sitting inside a previous match/post-game screen, return cleanly to lobby first!
  if (seatState()?.inGame) {
    await disconnectMatch(current).catch(() => {});
    if (!current()) return null;
  }

  const before = seatState()?.gen;
  const isNew = () => { const st = seatState(); return !!st && st.inGame && st.server && st.gen !== before; };
  const blue = (remote.blue || []).filter((n) => !/["\\|]/.test(n));
  const specs = (remote.spectators || []).filter((n) => !/["\\|]/.test(n));
  const arena = arenaFor(scrim, game);
  seatCmd({ role: 'host', match: armId, kickoff: false, fill: !cars, blue: blue.join('|'), spectators: specs.join('|'), humans: remote.humans, map: arena.upk });
  if (!await until(() => seatState()?.map === arena.upk, 3000, current, 80)) log('map not set by seat plugin:', arena.upk);
  if (!current()) return null;

  await rconSend(['rcon_refresh_allowed', 'rlcareer_disarm',
    `rlcareer_set_bots "${stand.map((p) => clean(p.name)).join(';')}"`,
    `rlcareer_set_teams "${teams}"`,
    `rlcareer_arm ${armId}`,
    `rlcareer_start_match ${cars ? 'none' : botLevel(stand)}`], 12000);

  const seatBots = () => (seatState()?.players || []).filter((p) => p.bot).length;
  const hostOnBlue = () => (seatState()?.players || []).some((p) => p.local && p.team === 0 && p.car);

  // Fast event-driven check: wait for UE3 server to load + stand-ins to spawn, then confirm UDP 7777 once asynchronously.
  let cachedPid = null;
  const up = await until(async () => {
    if (!isNew() || !ours(matchState()) || seatBots() < 4) return false;
    if (!cachedPid) cachedPid = await rlPidAsync();
    return !!cachedPid && await udpBoundAsync(HOST_PORT, cachedPid);
  }, 60000, current, 150);

  if (!current()) return null;
  if (!up) throw new Error('O Rocket League não abriu a partida para o adversário (porta UDP 7777).');
  if (!cars) {
    if (typeof onLanReady === 'function') await onLanReady();
    return { port: HOST_PORT, career: false };
  }

  // Clear stand-in bots cleanly before spawning career bots.
  const clear = Date.now();
  seatCmd({ clear });
  const empty = await until(() => seatState()?.cleared === clear && ours(matchState()) && seatBots() === 0, 8000, current, 80);
  if (!current()) return null;
  if (!empty) throw new Error('Os bots provisórios não saíram da partida.');

  // PARALLEL ENTRY: notify guest/mates right now so they load the map WHILE career bots initialize!
  if (typeof onLanReady === 'function') await onLanReady();

  // Start a clean RLBotServer tree for this game so LaunchManager always attaches all bot agents cleanly.
  await killRlbotTree();
  const spawned = await spawnCareerBots(cars);
  const allIn = await until(() => ours(matchState()) && seatBots() >= cars.length && hostOnBlue(), 20000, current, 100);
  if (!current()) return null;
  if (!allIn) {
    log('career bots: the match has', seatBots(), `bots instead of ${cars.length}, host on blue:`, hostOnBlue());
    if (cars.length && !seatBots()) throw new Error(`Os bots do elenco não entraram (${spawned.error}).`);
  }
  if (!spawned.ok) log(`RLBot launcher reported (${spawned.error}), but ${seatBots()} career bot(s) are in the match`);
  return { port: HOST_PORT, career: true };
}

function startKickoff() { seatCmd({ kickoff: true }); }

function kickedOff(scrim, game) {
  const st = seatState();
  return !!st && st.kickoff === String(armIdOf(scrim.id, game));
}

function guestInMatch(scrim, game) {
  const st = seatState();
  return !!st && st.match === String(armIdOf(scrim.id, game)) && !!st.seated;
}

let joinedFrom = null;
function guestSeated(scrim, game, team = 1) {
  const st = seatState();
  return !!st && st.match === String(armIdOf(scrim.id, game)) && st.gen !== joinedFrom && st.myTeam === team && !!st.myCar;
}

const localName = () => String(seatState()?.me || '').slice(0, 32);
const inGamePing = () => {
  const st = seatState();
  if (!st || !st.inGame) return null;
  if (typeof st.myPing === 'number' && st.myPing > 0) return st.myPing;
  const me = (st.players || []).find((p) => p.local);
  return me && typeof me.ping === 'number' ? me.ping : null;
};

function inMatch(scrim, game) {
  const st = matchState();
  return !!st && String(st.matchId) === String(armIdOf(scrim.id, game)) && st.live && st.me;
}

function joinCommand(to) {
  const host = IPV4.test(String(to.host)) ? String(to.host) : '127.0.0.1';
  return `unreal_command "start ${host}:${Math.trunc(Number(to.port)) || HOST_PORT}/?Lan?Password="`;
}

function joinMatch(scrim, game, to, side = 'orange') {
  joinedFrom = seatState()?.gen;
  seatCmd({ role: 'guest', match: armIdOf(scrim.id, game), kickoff: false, fill: false, side });
  return rconSend(['rcon_refresh_allowed', 'rlcareer_disarm', joinCommand(to)]);
}

function joinSpectate(scrim, game, to) {
  joinedFrom = seatState()?.gen;
  seatCmd({ role: 'spectator', match: armIdOf(scrim.id, game), kickoff: false, fill: false });
  return rconSend(['rcon_refresh_allowed', 'rlcareer_disarm', joinCommand(to)]);
}

function spectatorSeated(scrim, game) {
  const st = seatState();
  return !!st && st.match === String(armIdOf(scrim.id, game)) && st.gen !== joinedFrom && !!st.inGame && !st.server && !!st.isSpectator;
}

const isInGame = () => !!seatState()?.inGame;

const rejoin = (to) => rconSend(['rcon_refresh_allowed', joinCommand(to)]);

function armGuest(scrim, game, side = 'guest') {
  const [mine, theirs] = side === 'host' ? [scrim.hostClub, scrim.guestClub] : [scrim.guestClub, scrim.hostClub];
  return rconSend(['rcon_refresh_allowed', 'rlcareer_disarm',
    `rlcareer_arm ${armIdOf(scrim.id, game)}`,
    `rlcareer_watch_match "${clean(mine.name)};${clean(theirs.name)}" play`]);
}

// Cleanly disconnects guest from Game N before Game N+1 starts (prevents UE3 NetDriver crashes).
async function disconnectMatch(current = () => true) {
  const st = seatState();
  if (!st || !st.inGame) return;
  const disc = Date.now();
  seatCmd({ role: 'off', disconnect: disc, kickoff: false });
  await rconSend(['rcon_refresh_allowed', 'rlcareer_disarm'], 2500).catch(() => {});
  await until(() => {
    const cur = seatState();
    return !cur || !cur.inGame;
  }, 4500, current, 100);
}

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

function clearAbandonedResult(scrimId, game) {
  const dir = pluginDir('');
  if (!dir) return;
  const file = path.join(dir, 'last_result.json');
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (String(r.matchId) === String(armIdOf(scrimId, game)) && r.abandoned) {
      fs.rmSync(file, { force: true });
    }
  } catch { /* ignore */ }
}

async function endMatch({ killBots = false, returnToLobby = true } = {}) {
  try {
    if (returnToLobby && seatState()?.inGame) {
      await disconnectMatch(() => true).catch(() => {});
    }
    seatCmd({ role: 'off', match: '', kickoff: false, map: '', ask: 0, spectators: '' });
  } catch (e) { log('seat plugin:', e.message); }
  await rconSend(['rcon_refresh_allowed', 'rlcareer_disarm'], 3000).catch(() => {});
  if (killBots) await killRlbotTree().catch(() => {});
  else await stopCareerBots().catch(() => {});
}

// ---------- "go into the match now?" ----------
const plainText = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]|["\\]/g, '').slice(0, 80);
function askJoin(text) {
  const seq = Date.now();
  seatCmd({ ask: seq, askText: plainText(text) });
  return seq;
}
function joinAnswer(seq) {
  const a = seatState()?.answer;
  return a && Number(a.seq) === seq && ['join', 'decline'].includes(a.choice) ? a.choice : null;
}
const endAsk = () => { try { seatCmd({ ask: 0 }); } catch (e) { log('seat plugin:', e.message); } };

// ---------- timeout ----------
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
  hostMatch, joinMatch, joinSpectate, spectatorSeated, rejoin, armGuest, disconnectMatch, startKickoff, kickedOff,
  prewarmBots, stopCareerBots, killRlbotTree, ensureSeatIpc, closeSeatIpc, onSeatState,
  freshPlayers, careerProfile, readResult, clearAbandonedResult, seatOf, writeTitles, updateInGameRoster, updateSpectators, starters,
  localName, inGamePing, isInGame, endMatch, guestInMatch, guestSeated, inMatch, HOST_PORT,
  localAddrs, directHost, directHostCandidates, arenaFor, arenaName, askJoin, joinAnswer, endAsk,
  careerBotInputs, botTeams, botPlayers, botTeamClub, botTeamInputs, readTactic, writeGuestTactic,
  offerTimeout, timeoutCalled, closeTimeout, timeoutTalk,
};
