'use strict';
// Automatic updates of the Online mode. When the Hub starts (and every few hours) it asks
// the public downloads repo for its newest release. A newer one is downloaded and unpacked
// in the background, and the page offers to restart. On restart a hidden copy of the Hub
// (as Node) runs the new package's `patch.js update`: it waits for this Hub to close,
// applies the new files and opens the Hub again. The Hub's own updates are not touched.

const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const REPO = 'joaopaulo-dev1/rl-career-online-releases';
const ASSET = 'RL-Career-Online-Amigo.zip';
const PKG = 'RL-Career-Online'; // the folder inside the zip
const MAX_BYTES = 50 * 1024 * 1024;
const EVERY_MS = 3 * 3600 * 1000;

const parse = (v) => {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
};
// > 0 when a is newer than b.
const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const versionOf = (configFile) => {
  try { return JSON.parse(fs.readFileSync(configFile, 'utf8')).version || null; } catch { return null; }
};

const CURRENT = versionOf(path.join(__dirname, 'config.json')) || '0.0.0';

let dir; // <userData>/online/update
let onChange = () => {};
let log = () => {};
// ready: the folder of the unpacked new version; done: just updated to this version.
const state = { current: CURRENT, latest: null, ready: null, busy: false, error: null, done: null };
const view = () => ({ current: state.current, latest: state.latest, ready: !!state.ready, busy: state.busy, error: state.error, done: state.done });
const changed = () => { try { onChange(view()); } catch { /* page gone */ } };

const pendingFile = () => path.join(dir, 'pending.json');

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'RL-Career-Online-Updater' }, redirect: 'follow' });
  if (!r.ok) throw new Error(`GitHub respondeu ${r.status}`);
  return r.json();
}

async function download(url, file) {
  const r = await fetch(url, { headers: { 'User-Agent': 'RL-Career-Online-Updater' }, redirect: 'follow' });
  if (!r.ok) throw new Error(`download falhou (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_BYTES || buf.length < 1024) throw new Error('arquivo de atualização com tamanho estranho');
  fs.writeFileSync(`${file}.part`, buf);
  fs.renameSync(`${file}.part`, file);
}

// Windows 10+ ships bsdtar, which unpacks zip and refuses paths outside the target folder.
const unzip = (zip, dest) => new Promise((resolve, reject) => {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  execFile(tar, ['-xf', zip, '-C', dest], { windowsHide: true }, (e) => (e ? reject(new Error(`não deu para extrair (${e.message})`)) : resolve()));
});

async function check() {
  if (state.busy || state.ready) return;
  state.busy = true;
  try {
    // Each release carries a small version.json (release.ps1). It is read through the
    // download link, not GitHub's API, which allows only 60 calls an hour per IP.
    const rel = await getJson(`https://github.com/${REPO}/releases/latest/download/version.json`);
    const latest = parse(rel.version);
    const cur = parse(CURRENT);
    if (!latest) throw new Error(`versão inválida no GitHub: ${rel.version}`);
    state.latest = latest.join('.');
    if (!cur || cmp(latest, cur) <= 0) return;

    const dest = path.join(dir, state.latest);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    const zip = path.join(dest, ASSET);
    log('update: downloading', state.latest);
    await download(`https://github.com/${REPO}/releases/download/v${state.latest}/${ASSET}`, zip);
    await unzip(zip, dest);
    const pkg = path.join(dest, PKG);
    const got = versionOf(path.join(pkg, 'online', 'config.json'));
    if (!fs.existsSync(path.join(pkg, 'patch.js')) || got !== state.latest)
      throw new Error(`o pacote baixado não é a versão ${state.latest} (é ${got || 'desconhecida'})`);
    state.ready = pkg;
    log('update: ready', state.latest);
  } catch (e) {
    // Offline or GitHub down: tried again later, nothing shown.
    log('update check failed:', e.message);
  } finally {
    state.busy = false;
    changed();
  }
}

// Closes the Hub; the new package's patch.js applies itself once it is closed and opens it again.
function restart() {
  if (!state.ready) throw new Error('Nenhuma atualização pronta.');
  const pkg = state.ready;
  fs.writeFileSync(pendingFile(), JSON.stringify({ version: state.latest, pkg, from: CURRENT, at: Date.now() }));
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  spawn(process.execPath, [path.join(pkg, 'patch.js'), 'update'], { cwd: pkg, env, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  log('update: restarting to apply', state.latest);
  setTimeout(() => {
    app.quit();
    setTimeout(() => app.exit(0), 8000); // a Hub that keeps itself open (tray) still closes
  }, 300);
  return view();
}

// After a restart: did the last update go in? Then old downloads are cleared.
function afterRestart() {
  let p = null;
  try { p = JSON.parse(fs.readFileSync(pendingFile(), 'utf8')); } catch { /* none */ }
  if (p) {
    fs.rmSync(pendingFile(), { force: true });
    if (p.version === CURRENT) state.done = CURRENT;
    else {
      let why = '';
      try { why = fs.readFileSync(path.join(p.pkg, 'resultado.txt'), 'utf8').trim().split(/\r?\n/).filter((l) => /ERRO|permiss/i.test(l)).join(' '); } catch { /* no result */ }
      state.error = `A atualização para a versão ${p.version} não foi aplicada.${why ? ` ${why}` : ''}`;
    }
  }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name !== 'pending.json') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  } catch { /* nothing to clear */ }
}

function init(onlineDir, opts = {}) {
  dir = path.join(onlineDir, 'update');
  fs.mkdirSync(dir, { recursive: true });
  onChange = opts.onChange || onChange;
  log = opts.log || log;
  afterRestart();
  if (process.env.RLO_NO_UPDATE) return;
  setTimeout(check, 15 * 1000);
  setInterval(check, EVERY_MS).unref();
}

module.exports = { init, check, restart, view, CURRENT, parse, cmp };
