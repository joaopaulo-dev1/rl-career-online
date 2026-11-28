'use strict';
// Adds (or removes) the Online mode in an installed RL Career Hub.
//   apply   : back up the original app.asar, then add online/* and point package.json at online/entry.js
//   restore : put the original app.asar back
//   status  : show what is installed
// Run with the Hub's own executable (no Node install needed):
//   set ELECTRON_RUN_AS_NODE=1 && "RL Career Hub.exe" patch.js apply [path\to\app.asar]

// Inside Electron, plain 'fs' treats .asar files as folders; 'original-fs' sees the real file.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const asar = require('./asar');

const MARK = 'rlOnlinePatch';
const PATCH_VERSION = 1;
const ONLINE_FILES = ['entry.js', 'main.js', 'game.js', 'preload.js', 'config.json', 'start_online.py', 'RLCareerOnline.dll',
  // The room every Hub opens: the online server, run inside the Hub.
  'lobby/server.js', 'lobby/store.js', 'lobby/league.js'];

const [, , cmd = 'status', asarArg] = process.argv;
// Run by the Hub's own exe, the Hub is wherever that exe is (any install folder); run by
// plain Node, the default per-user install.
const ownHub = process.versions.electron && /rl career hub\.exe$/i.test(process.execPath)
  ? path.join(path.dirname(process.execPath), 'resources', 'app.asar') : null;
const asarPath = asarArg || ownHub || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'RL Career Hub', 'resources', 'app.asar');
const backupPath = `${asarPath}.original`;

// The Hub exe is a GUI program: its console output is not shown, so results also go to resultado.txt.
const RESULT = path.join(__dirname, 'resultado.txt');
try { fs.writeFileSync(RESULT, ''); } catch { /* read-only folder */ }
const say = (msg) => { console.log(msg); try { fs.appendFileSync(RESULT, msg + '\r\n'); } catch { /* ignore */ } };

const pkgOf = (file) => JSON.parse(asar.readFile(file, 'package.json').toString('utf8'));
const isPatched = (pkg) => !!pkg[MARK];

function hubRunning() {
  if (process.platform !== 'win32' || asarArg) return false;
  try {
    return /RL Career Hub\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq RL Career Hub.exe', '/NH'], { encoding: 'utf8', windowsHide: true }));
  } catch { return false; }
}

// When run via the Hub exe with ELECTRON_RUN_AS_NODE, that process itself is listed; ignore it.
function otherHubRunning() {
  if (!hubRunning()) return false;
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq RL Career Hub.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).filter((l) => l.includes('RL Career Hub.exe') && !l.includes(`"${process.pid}"`)).length > 0;
  } catch { return false; }
}

function apply() {
  if (!fs.existsSync(asarPath)) throw new Error(`app.asar não encontrado em ${asarPath}`);
  if (otherHubRunning()) throw new Error('Feche o RL Career Hub antes de aplicar (inclusive na bandeja do sistema).');
  const current = pkgOf(asarPath);
  let original = asarPath;
  if (isPatched(current)) {
    if (!fs.existsSync(backupPath)) throw new Error('App já modificado, mas o backup app.asar.original sumiu. Reinstale o RL Career Hub e aplique de novo.');
    const orig = pkgOf(backupPath);
    if (orig.version !== current.version) throw new Error(`Backup é da versão ${orig.version}, app é ${current.version}. Reinstale o RL Career Hub e aplique de novo.`);
    original = backupPath;
  } else {
    fs.copyFileSync(asarPath, `${backupPath}.tmp`);
    fs.renameSync(`${backupPath}.tmp`, backupPath);
    say(`Backup criado: ${backupPath}`);
  }
  const base = pkgOf(original);
  if (base.main !== 'bootstrap.js') throw new Error(`Formato inesperado do app (main = ${base.main}). Nada foi alterado.`);
  const files = {};
  for (const f of ONLINE_FILES) files[`online/${f}`] = fs.readFileSync(path.join(__dirname, 'online', f));
  const pkg = { ...base, main: 'online/entry.js', [MARK]: PATCH_VERSION };
  files['package.json'] = Buffer.from(JSON.stringify(pkg, null, 2));

  const tmp = `${asarPath}.tmp`;
  asar.writeWithFiles(original, tmp, files);
  // Verify before swapping in.
  const check = pkgOf(tmp);
  if (check.main !== 'online/entry.js' || asar.readFile(tmp, 'bootstrap.js').length !== asar.readFile(original, 'bootstrap.js').length)
    throw new Error('Verificação do arquivo gerado falhou. Nada foi alterado.');
  fs.renameSync(tmp, asarPath);
  say(`Modo Online aplicado no RL Career Hub ${base.version}.`);
  say('Depois de cada atualização do Hub, rode este instalador de novo.');
}

function restore() {
  if (otherHubRunning()) throw new Error('Feche o RL Career Hub antes de remover.');
  const current = pkgOf(asarPath);
  if (!isPatched(current)) return say('O app já está original. Nada a fazer.');
  if (!fs.existsSync(backupPath)) throw new Error('Backup app.asar.original não encontrado. Reinstale o RL Career Hub para voltar ao original.');
  fs.copyFileSync(backupPath, `${asarPath}.tmp`);
  fs.renameSync(`${asarPath}.tmp`, asarPath);
  say('Modo Online removido. App original restaurado (seus saves não foram tocados).');
}

function status() {
  const current = pkgOf(asarPath);
  say(`RL Career Hub ${current.version}: ${isPatched(current) ? 'com Modo Online' : 'original'}`);
  say(`Backup: ${fs.existsSync(backupPath) ? backupPath : '(nenhum)'}`);
}

try {
  ({ apply, restore, status }[cmd] || (() => { throw new Error('Uso: patch.js apply|restore|status'); }))();
} catch (e) {
  say(`ERRO: ${e.message}`);
  if (e.code === 'EPERM' || e.code === 'EACCES') say('Sem permissão para mudar a pasta do Hub. Clique com o botão direito no .bat e escolha "Executar como administrador".');
  process.exitCode = 1;
}
