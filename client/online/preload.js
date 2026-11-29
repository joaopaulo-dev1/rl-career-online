'use strict';
// Online mode UI for RL Career Hub. Runs as an extra preload in the isolated
// world, so it never touches the app's own scripts or globals. It adds an
// "Online" tab to the hub's own nav bar and renders its page inside the hub's
// content area using the hub's own CSS classes, plus a friends icon in the
// top-right corner. All of its DOM nodes are marked "rlo-".

const { ipcRenderer } = require('electron');

if (/\/renderer\/index\.html$/.test(location.pathname)) {
  window.addEventListener('DOMContentLoaded', () => {
    try { start(); } catch (e) { console.error('[online] ui failed', e); }
  });
}

function start() {
  const api = async (name, arg) => {
    const r = await ipcRenderer.invoke(`online:${name}`, arg);
    if (!r.ok) throw Object.assign(new Error(r.msg), { code: r.code });
    return r.data;
  };
  const call = (t, args, reqKey) => api('call', { t, args, ...(reqKey ? { reqKey } : {}) });
  // A room whose host has an older patch has no Carreira Online: say so instead of failing on create.
  const getCareer = () => call('career.get').then((c) => { st.careerOld = false; return c; },
    (e) => { st.careerOld = e?.code === 'unknown'; return null; });
  const getRooms = () => call('room.list').catch(() => []);
  const getLiveMatches = () => call('match.liveList').catch(() => []);
  const getCurrentRoom = () => call('room.current').catch(() => null);

  const st = {
    loggedIn: false, nick: '', user: null, profile: null, connected: false, reconnecting: false, error: null,
    serverMode: 'room', live: null, run: null, spectate: null,
    net: { pingMs: null, jitterMs: 0, lossPct: 0, relayRttMs: null, inGamePingMs: null, transport: 'none', serverMode: 'room' },
    room: { at: null, up: false, error: null, port: 0, addrs: [], recent: [] },
    activeRoom: null, roomList: [], liveMatches: [], matchmaking: { queued: false, size: 0 },
    rmForm: { name: '', password: '', mode: 'live', bestOf: '3', maxPlayers: '6', code: '' },
    mmForm: { mode: 'live', bestOf: '3' },
    friends: [], club: null, scrims: [], saves: null,
    crew: { invites: [], memberOf: null, sent: [], mates: [] }, benchTab: 'bench',
    tab: false, panel: false, view: 'home',
    oh: { mode: 'friend', friend: null, live: true, bo: 3 },
    tabKind: 'online',
    career: undefined,
    cf: { name: 'Liga dos Amigos', format: 'shortened', region: '', count: '7', pmode: 'save', pname: '', pnation: '', save: '' },
    ccView: 'table', ccGames: 'now', ccLogos: {}, ccMyLogo: undefined,
    ccRoster: false, ccTrainPick: null, ccBig: false, ccTeams: null,
    newCareer: null,
    draft: null, inviteFor: null, viewClub: null, busy: false,
    botTeams: null,
    bots: { kind: 'team', teamId: '', players: ['', '', ''], name: 'Time dos Sonhos', c1: '#ff7a00', c2: '#ffffff', bo: '3', ratings: {} },
  };

  function resetRoomState() {
    st.friends = [];
    st.club = null;
    st.profile = null;
    st.scrims = [];
    st.crew = { invites: [], memberOf: null, sent: [], mates: [] };
    st.career = undefined;
    st.activeRoom = null;
    st.roomList = [];
    st.liveMatches = [];
    st.spectate = null;
    st.matchmaking = { queued: false, size: 0 };
    st.draft = null;
    st.inviteFor = null;
    st.viewClub = null;
    st.ccRoster = false;
    st.ccBig = false;
    st.ccLogos = {};
    st.ccMyLogo = undefined;
    st.botTeams = null;
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const handle = (u) => (u ? `${u.nick}#${u.tag}` : '');
  const initials = (n) => esc(String(n).replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase());
  // Player photo from the hub's own art (players/<name>.jpg); initials if there is none.
  const face = (name, cls) => `<div class="chat-face ${cls} has-photo"><img src="players/${encodeURIComponent(name)}.jpg" alt=""><span>${initials(name)}</span></div>`;

  // ---------- persistent nodes ----------
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);
  const page = el('div', 'rlo-page');
  const dock = el('div', 'rlo-dock');
  const panel = el('aside', 'rlo-panel');
  const modal = el('div', 'rlo-modal');
  const toastEl = el('div', 'rlo-toast');
  document.body.append(dock, panel, modal, toastEl);
  function el(tag, id) { const e = document.createElement(tag); e.id = id; return e; }

  for (const root of [page, panel, modal, dock]) {
    // Keep typing inside the online UI from triggering the hub's own shortcuts.
    for (const ev of ['keydown', 'keyup', 'keypress']) root.addEventListener(ev, (e) => e.stopPropagation());
    root.addEventListener('click', onClick);
    root.addEventListener('input', onInput);
    // A bot's overall is clamped when its field is left.
    root.addEventListener('change', (e) => { if (/^(bots-r[0-2]|ccr-\d+)$/.test(e.target.dataset?.key || '')) onInput(e); });
    root.addEventListener('keydown', onEnter);
    root.addEventListener('error', (e) => { // missing player photo: fall back to initials
      if (e.target.tagName === 'IMG' && e.target.parentNode?.classList.contains('chat-face')) {
        e.target.parentNode.classList.remove('has-photo');
        e.target.remove();
      }
    }, true);
  }

  let toastTimer;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3500);
  }

  // Per-action in-flight locks (prevents duplicate clicks without freezing unrelated UI buttons).
  const inflight = new Set();
  const isBusy = (key) => (key ? inflight.has(key) : inflight.size > 0);
  async function run(fn, key = 'default') {
    if (inflight.has(key)) return;
    inflight.add(key);
    st.busy = inflight.size > 0;
    render();
    try { await fn(); } catch (e) { toast(e.message || String(e)); } finally {
      inflight.delete(key);
      st.busy = inflight.size > 0;
      render();
    }
  }

  // Close open modals/panel cleanly on Escape key.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (st.viewClub || st.ccBig || st.panel) {
      st.viewClub = null;
      st.ccBig = false;
      st.panel = false;
      render();
    }
  });

  // ---------- hub nav integration ----------
  // The hub re-renders #app freely, so the tab and page are re-attached after each render.
  function syncNav() {
    const nav = document.querySelector('#app .nav');
    const content = document.querySelector('#app .content');
    if (!nav || !content) return;
    const tabBtn = (kind) => {
      let b = nav.querySelector(`[data-rlo-tab="${kind}"]`);
      if (!b) {
        b = document.createElement('button');
        b.dataset.rloTab = kind;
        b.addEventListener('click', (e) => { e.stopPropagation(); openTab(kind); });
        nav.appendChild(b);
      }
      return b;
    };
    const btns = { online: tabBtn('online'), career: tabBtn('career') };
    const badge = (n) => (n ? ` <span class="nav-badge">${n}</span>` : '');
    const labels = { online: `Online${badge(scrimBadge())}`, career: `Carreira Online${badge(careerMine(st.career).filter(careerPlayable).length + careerInvites().length)}` };
    for (const [kind, b] of Object.entries(btns)) {
      if (b.innerHTML !== labels[kind]) b.innerHTML = labels[kind];
      const on = st.tab && st.tabKind === kind;
      if (b.classList.contains('active') !== on) b.classList.toggle('active', on);
    }
    if (st.tab) {
      for (const b of nav.querySelectorAll('button.active')) if (!b.dataset.rloTab) b.classList.remove('active');
      if (!content.classList.contains('rlo-on')) content.classList.add('rlo-on');
      if (page.parentNode !== content) content.appendChild(page);
    } else {
      if (content.classList.contains('rlo-on')) content.classList.remove('rlo-on');
      if (page.parentNode) page.remove();
    }
  }
  let navQueued = false;
  new MutationObserver((records) => {
    // Ignore mutations inside our own #rlo-page so UI re-renders never trigger a feedback loop!
    if (records.every((r) => page.contains(r.target))) return;
    if (navQueued) return;
    navQueued = true;
    queueMicrotask(() => { navQueued = false; syncNav(); });
  }).observe(document.getElementById('app') || document.body, { childList: true, subtree: true });

  // The Hub slides a tab's page in from the side it comes from (its vslide classes).
  function slide(back = false) {
    page.classList.remove('vslide', 'vslide-back');
    void page.offsetWidth;
    page.classList.add(back ? 'vslide-back' : 'vslide');
  }
  function openTab(kind = 'online') {
    const was = st.tab ? st.tabKind : null;
    st.tab = true;
    st.tabKind = kind === 'career' ? 'career' : 'online';
    if (was !== st.tabKind) setTimeout(() => slide(was === 'career'), 0);
    if (st.tabKind === 'career' && st.connected) getCareer().then((c) => { st.career = c; render(); });
    st.panel = false;
    api('saves').then((saves) => { st.saves = saves; if (st.tab) render(); }).catch(() => { st.saves = st.saves || []; render(); });
    render();
    setTimeout(() => { const c = document.querySelector('#app .content'); if (c) c.scrollTop = 0; }, 30);
  }

  // ---------- a new offline career, then the online one ----------
  // On the Hub's save screen, picking a manager or player career shows a note on the left
  // that this is the offline career. When the Hub has made it (a new save on disk and
  // its tabs back), the Carreira Online tab opens to make the online one.
  const offlineNote = el('div', 'rlo-offline-note');
  offlineNote.hidden = true;
  document.body.append(offlineNote);
  function showOfflineNote() {
    const n = st.newCareer;
    offlineNote.hidden = !n;
    if (!n) return;
    offlineNote.innerHTML = `<div class="rlo-on-k">Carreira offline</div><div class="rlo-on-v">${n.mode === 'player' ? 'Carreira de jogador' : 'Carreira de técnico'}</div>
      <div class="rlo-on-sub">${n.started ? 'Criando a carreira…' : 'Monte a sua carreira offline. Quando terminar, a Carreira Online abre para você criar a sua.'}</div>`;
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('#app [data-action]');
    if (!b) return;
    const a = b.dataset.action;
    // pre-new opens a manager career straight away when the Hub has no player career.
    if (a === 'pre-mode' || a === 'pre-new') st.newCareer = { mode: b.dataset.mode === 'player' ? 'player' : 'manager', started: false };
    else if (a === 'pre-pick' && !st.newCareer) st.newCareer = { mode: 'manager', started: false };
    else if (a === 'pre-start' && st.newCareer) Object.assign(st.newCareer, { started: true, at: Date.now() });
    else if (['pre-open', 'pre-pick-save', 'pre-door'].includes(a)) st.newCareer = null;
    else return;
    showOfflineNote();
    if (st.newCareer?.started) waitNewCareer(st.newCareer);
  }, true);
  async function waitNewCareer(n) {
    // The Hub's tabs come back once the career is open; its save may reach the disk a
    // little later, so that is waited for a few seconds more (else the newest is used).
    let opened = 0;
    for (let i = 0; i < 90 && st.newCareer === n; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (!document.querySelector('#app .nav')) continue;
      let saves;
      try { saves = await api('saves'); } catch { continue; }
      const fresh = saves.find((x) => x.mtime >= n.at - 2000);
      if (!fresh && ++opened < 8) continue;
      st.newCareer = null;
      showOfflineNote();
      st.saves = saves;
      st.cf.save = fresh?.file || ''; // the career just made ('' = the newest)
      openTab('career');
      toast('Carreira offline criada! Agora monte a sua Carreira Online.');
      return;
    }
    if (st.newCareer === n) { st.newCareer = null; showOfflineNote(); }
  }
  // ---------- automatic update of the Online mode ----------
  // A newer version downloaded in the background: a card offers to restart the Hub into it.
  const updEl = el('div', 'rlo-update');
  updEl.hidden = true;
  document.body.append(updEl);
  let updLater = false;
  function showUpdate(u) {
    if (!u) return;
    if (u.done && !updEl.dataset.doneShown) { updEl.dataset.doneShown = '1'; toast(`Online atualizado para a versão ${u.done}!`); }
    if (u.error && !updEl.dataset.errShown) { updEl.dataset.errShown = '1'; toast(u.error); }
    updEl.hidden = !u.ready || updLater;
    if (updEl.hidden) return;
    updEl.innerHTML = `<div class="rlo-on-k">Atualização do Online</div><div class="rlo-on-v">Versão ${esc(u.latest)} pronta</div>
      <div class="rlo-on-sub">O Hub fecha, atualiza sozinho e abre de novo. Seus saves não são tocados.</div>
      <div class="rlo-upd-btns"><button class="btn primary" data-upd="restart">Reiniciar e atualizar</button><button class="btn" data-upd="later">Depois</button></div>`;
  }
  updEl.addEventListener('click', (e) => {
    const a = e.target.closest('[data-upd]')?.dataset.upd;
    if (a === 'later') { updLater = true; updEl.hidden = true; }
    if (a === 'restart') {
      updEl.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      api('update.restart').then(() => toast('Fechando o Hub para atualizar…'), (err) => { toast(err.message); updEl.querySelectorAll('button').forEach((b) => { b.disabled = false; }); });
    }
  });

  // Any of the hub's own tab buttons closes the online page.
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('#app [data-action="tab"]');
    if (!b || !st.tab) return;
    st.tab = false;
    syncNav();
    b.classList.add('active');
  }, true);

  // ---------- data ----------
  async function refreshAll() {
    if (!st.connected) return;
    const [me, scrims, friends, career, roomList, curRoom, liveMatches] = await Promise.all([
      call('me'), call('scrim.list'), call('friends.list'), getCareer(), getRooms(), getCurrentRoom(), getLiveMatches(),
    ]);
    st.career = career;
    st.club = me.club;
    st.profile = me.profile || st.profile;
    if (me.crew) st.crew = me.crew;
    st.scrims = scrims;
    st.friends = friends;
    st.roomList = Array.isArray(roomList) ? roomList : [];
    st.liveMatches = Array.isArray(liveMatches) ? liveMatches : [];
    st.activeRoom = curRoom || me.room || null;
    render();
  }

  function upsertScrim(s) {
    const i = st.scrims.findIndex((x) => x.id === s.id);
    if (i >= 0) st.scrims[i] = s; else st.scrims.unshift(s);
    if (['declined', 'cancelled'].includes(s.status)) st.scrims = st.scrims.filter((x) => x.id !== s.id);
  }

  ipcRenderer.on('online:push', (_e, { type, data }) => {
    if (type === 'update') {
      showUpdate(data);
    } else if (type === 'state') {
      const was = st.connected;
      Object.assign(st, data);
      if (data.connected && !was) refreshAll().catch((e) => toast(e.message));
    } else if (type === 'net') {
      st.net = data || st.net;
    } else if (type === 'refresh') {
      refreshAll().catch((e) => toast(e.message));
    } else if (type === 'room') {
      st.activeRoom = data;
    } else if (type === 'rooms') {
      st.roomList = Array.isArray(data) ? data : [];
    } else if (type === 'liveMatches') {
      st.liveMatches = Array.isArray(data) ? data : [];
    } else if (type === 'spectate') {
      st.spectate = data;
    } else if (type === 'matchmaking') {
      st.matchmaking = { queued: false, size: 0 };
      if (data?.room) {
        st.activeRoom = data.room;
        st.view = 'rooms';
        toast(`Partida encontrada! Sala ${data.room.name} pronta.`);
      }
    } else if (type === 'matchState') {
      const s = st.scrims.find((x) => x.id === data.scrimId);
      if (s) s.matchState = data;
      if (st.activeRoom && st.activeRoom.activeScrimId === data.scrimId) st.activeRoom.match = data;
    } else if (type === 'friends') {
      const before = new Set(st.friends.filter((f) => f.status === 'incoming').map((f) => f.userId));
      st.friends = data;
      const fresh = data.find((f) => f.status === 'incoming' && !before.has(f.userId));
      if (fresh) toast(`Pedido de amizade de ${fresh.handle}`);
    } else if (type === 'crew') {
      const before = new Set(st.crew.invites.map((x) => x.userId));
      const fresh = data.crew.invites.find((x) => !before.has(x.userId));
      if (fresh) toast(`${fresh.handle} te chamou pro elenco${fresh.club ? ` do ${fresh.club}` : ''}!`);
      st.crew = data.crew;
      st.club = data.club;
      mergeDraft();
    } else if (type === 'scrim') {
      const old = st.scrims.find((x) => x.id === data.id);
      upsertScrim(data);
      const what = data.career ? 'um jogo da Carreira Online' : 'uma scrim';
      if (!old && data.status === 'invited' && data.role === 'guest') toast(`${data.host.handle} te chamou para ${what}!`);
      if (!old && data.role === 'mate') toast(`Você está escalado no elenco de ${(data.side === 'host' ? data.host : data.guest).handle} para ${what}!`);
      if (data.status === 'done' && old?.status !== 'done') toast(`${data.career ? 'Jogo da Carreira Online' : 'Scrim'} finalizado: ${scoreLine(data)}`);
      if (data.status === 'disputed' && old?.status !== 'disputed') toast('Placares diferentes. Confiram e enviem de novo.');
      if (data.mode === 'live' && data.status === 'live' && old?.status === 'invited') {
        toast(`${data.career ? 'Jogo da Carreira Online aceito' : 'Scrim ao vivo aceita'}! Preparando Rocket League…`);
        if (data.career) st.tabKind = 'career'; else st.view = 'scrims';
      }
    } else if (type === 'scrimStage') {
      const s = st.scrims.find((x) => x.id === data.scrimId);
      if (s) s.stages = data.stages;
    } else if (type === 'live') {
      st.live = data;
    } else if (type === 'run') {
      st.run = data;
    } else if (type === 'career') {
      const old = st.career;
      st.career = data;
      const mine = careerMine(data).filter(careerPlayable).length;
      if (mine && careerMine(old).filter(careerPlayable).length < mine) toast('Carreira Online: você tem jogo para jogar!');
      const asked = careerMine(data).find((x) => x.simAsk && x.simAsk !== data.mine && !careerMine(old).some((y) => y.id === x.id && y.simAsk === x.simAsk));
      if (asked) toast(`Carreira Online: ${careerClub(data, asked.simAsk)?.name || 'o outro clube'} quer simular o jogo de vocês.`);
      if (data?.status === 'done' && old?.status !== 'done') toast(`Carreira Online: ${careerClub(data, data.champion)?.name || ''} é campeão!`);
    } else if (type === 'toast') toast(data);
    render();
  });

  // ---------- rendering ----------
  const ICON_FRIENDS = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6"/><path d="M22 11h-6"/></svg>';

  const scoreLine = (s) => (s.result ? `${s.hostClub?.abbrev || 'AZUL'} ${s.result.hostGoals} x ${s.result.guestGoals} ${s.guestClub?.abbrev || 'LARANJA'}` : '');
  // The Online tab's scrims and the Carreira Online's games are kept apart.
  const onlineScrims = () => st.scrims.filter((s) => !s.career);
  const careerScrims = () => st.scrims.filter((s) => s.career);
  const careerInvites = () => careerScrims().filter((s) => s.status === 'invited' && s.role === 'guest');
  const scrimBadge = () => onlineScrims().filter((s) => s.status === 'invited' && s.role === 'guest').length;
  const friendBadge = () => st.friends.filter((f) => f.status === 'incoming').length;

  // Re-render a container without losing focus, typed text, or scroll position.
  const lastHtml = new WeakMap();
  function paint(root, html) {
    if (lastHtml.get(root) === html) return;
    lastHtml.set(root, html);
    const scrollTop = root.scrollTop;
    const active = document.activeElement;
    const focusKey = active && root.contains(active) ? active.dataset.key : null;
    const sel = focusKey && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    const kept = new Map();
    for (const e of root.querySelectorAll('[data-key]')) {
      if (!/^(search|c-|bots-r|ccr-|rm-|mm-)/.test(e.dataset.key)) kept.set(e.dataset.key, e.value);
    }
    root.innerHTML = html;
    root.scrollTop = scrollTop;
    for (const [k, v] of kept) { const e = root.querySelector(`[data-key="${k}"]`); if (e && !e.disabled) e.value = v; }
    if (focusKey) {
      const e = root.querySelector(`[data-key="${focusKey}"]`);
      if (e) { e.focus(); if (sel !== null) try { e.setSelectionRange(sel, sel); } catch { /* not text */ } }
    }
  }

  // Coalesced RAF rendering: prevents DOM thrashing when multiple pushes arrive in one tick.
  let rafPending = false;
  function renderNow() {
    rafPending = false;
    const fb = friendBadge();
    paint(dock, `<button class="rlo-friends-btn ${st.panel ? 'on' : ''}" data-act="toggle-panel" title="Amigos">${ICON_FRIENDS}${fb ? `<span class="nav-badge">${fb}</span>` : ''}</button>`);
    panel.hidden = !st.panel;
    if (st.panel) paint(panel, panelHtml());
    const big = st.ccBig && st.career && st.tab && st.tabKind === 'career' && !st.viewClub;
    modal.hidden = !st.viewClub && !big;
    if (st.viewClub) paint(modal, `<div class="card rlo-modal-card">${clubCard(st.viewClub.club, st.viewClub.handle)}</div>`);
    else if (big) paint(modal, careerBigHtml(st.career));
    if (st.tab) paint(page, st.tabKind === 'career' ? careerPageHtml() : pageHtml());
    syncNav();
  }
  function render() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(renderNow);
  }

  function pingBadgeHtml() {
    const n = st.net || {};
    const ms = n.inGamePingMs ?? n.relayRttMs ?? n.pingMs;
    if (ms == null) return '<span class="rlo-net-pill">Conectando…</span>';
    const cls = ms <= 45 ? 'good' : ms <= 95 ? 'mid' : 'bad';
    const mode = n.transport === 'direct' ? ' · Direto' : n.transport === 'relay' ? ' · Relay' : n.serverMode === 'dedicated' ? ' · Dedicado' : '';
    const extra = n.jitterMs ? ` · ±${n.jitterMs}ms` : '';
    return `<span class="rlo-net-pill ${cls}" title="Ping: ${ms}ms · Jitter: ${n.jitterMs || 0}ms · Perda: ${n.lossPct || 0}%">${ms}ms${extra}${mode}</span>`;
  }

  // ----- page frame (same structure as the hub's own screens) -----
  function pageHtml() {
    if (!st.loggedIn) return `<div class="doc-page">${authCard()}</div>`;
    if (!st.connected) return `<div class="doc-page"><div class="card doc-card"><div class="card-h">Modo online<span class="card-meta">${st.reconnecting ? 'Reconectando…' : 'Desconectado'}</span></div><div class="card-b">
      <p class="doc-intro ${st.error ? 'rlo-warn' : ''}">${st.error ? esc(st.error) : st.room.at ? 'Conectando ao servidor/sala…' : 'Abrindo a sua sala…'}</p>
      <div class="doc-actions">
        <button class="btn primary" data-act="reconnect">Tentar reconectar agora</button>
        ${st.room.at ? '<button class="btn ghost" data-act="leave-room">Voltar para minha sala local</button>' : ''}
        <button class="btn ghost" data-act="live-force-cancel"${isBusy('cancel-all') ? ' disabled' : ''}>Cancelar scrim / Destravar</button>
      </div>
      ${roomSection(true)}</div></div></div>`;
    const done = onlineScrims().filter((s) => s.status === 'done');
    const wins = done.filter(won).length;
    const online = st.friends.filter((f) => f.status === 'friend' && f.online).length;
    const myTag = st.profile?.title?.display ? ` <span class="rlo-tag">[${esc(st.profile.title.display)}]</span>` : '';
    const tab = (v, label, n) => `<button class="ptab ${st.view === v ? 'active' : ''}" data-act="view" data-view="${v}">${label}${n ? ` <span class="nav-badge">${n}</span>` : ''}</button>`;
    const roomBadge = st.activeRoom ? 1 : (st.roomList?.length || 0);
    const tabs = `${tab('home', 'Início', scrimBadge())}${tab('rooms', 'Salas & Fila', roomBadge)}${tab('club', 'Meu clube')}${tab('scrims', 'Scrims')}${tab('account', 'Servidor')}`;
    if (st.view === 'home' || !['rooms', 'club', 'scrims', 'account'].includes(st.view)) {
      return `<div class="rlo-oh"><div class="rlo-oh-top"><div class="panel-titles"><div class="panel-title">Modo Online ${pingBadgeHtml()}</div>
          <div class="panel-sub"><span class="stat-bit"><b>${esc(handle(st.user))}</b>${myTag}</span><i class="stat-dot"></i>
            <span class="stat-bit"><b>${wins}V ${done.length - wins}D</b> Scrims</span><i class="stat-dot"></i>
            <span class="stat-bit"><b>${online}</b> Online</span></div></div>
          <div class="ptabs">${tabs}</div></div>${homeHtml()}</div>`;
    }
    let body;
    if (st.view === 'rooms') body = roomsHtml();
    else if (st.view === 'scrims') body = scrimsHtml();
    else if (st.view === 'account') body = accountBody();
    else body = clubHtml();
    return `<div class="fifa-screen">
      <div class="fifa-main"><div class="panel">
        <div class="panel-head"><div class="panel-titles">
          <div class="panel-title">Modo Online ${pingBadgeHtml()}</div>
          <div class="panel-sub"><span class="stat-bit"><b>${esc(handle(st.user))}</b>${myTag}</span><i class="stat-dot"></i>
            <span class="stat-bit"><b>${st.club ? esc(st.club.name) : '—'}</b> Clube</span><i class="stat-dot"></i>
            <span class="stat-bit"><b>${wins}V ${done.length - wins}D</b> Scrims</span><i class="stat-dot"></i>
            <span class="stat-bit"><b>${online}</b> Online</span></div>
        </div></div>
        <div class="panel-body">
          <div class="ptabs">${tabs}</div>
          ${body}
        </div>
      </div></div>
      <div class="fifa-tiles">${sideCards()}</div>
    </div>`;
  }

  // ----- Centralized Rooms & Matchmaking Lobby -----
  function rejoinBannerHtml() {
    const myLive = st.scrims.find((s) => s.mode === 'live' && ['live', 'disputed'].includes(s.status));
    const r = myLive && st.run?.scrimId === myLive.id ? st.run : st.run;
    if (!myLive && !r?.active) return '';
    const canRejoin = !!myLive && (!r?.active || r.canRejoin || r.asking);
    const title = myLive ? `${myLive.hostClub?.name || 'Azul'} x ${myLive.guestClub?.name || 'Laranja'}` : 'Partida ativa';
    const msg = r?.canRejoin
      ? 'Você saiu da partida para trocar preset. Quando terminar na garagem, clique abaixo para voltar direto sem reiniciar o jogo.'
      : r?.asking
        ? 'A partida está esperando você confirmar a entrada (aproveite para trocar preset e clique quando estiver pronto).'
        : canRejoin
          ? 'Você tem uma partida ao vivo em andamento. Clique abaixo para reconectar direto ou cancelar se bugou.'
          : (r?.msg || 'Partida ao vivo em andamento. Se travar ou bugar, clique em Cancelar scrim.');
    return `<section class="doc-section rlo-ask">
      <h2 class="doc-section-title">Partida em andamento · ${esc(title)}</h2>
      <p class="doc-intro">${esc(msg)}</p>
      <div class="doc-actions">
        ${canRejoin ? `<button class="btn primary" data-act="live-rejoin" data-id="${myLive.id}"${isBusy('live-rejoin') ? ' disabled' : ''}>Entrar novamente na partida</button>` : ''}
        <button class="btn ghost" data-act="live-force-cancel" data-id="${myLive?.id || r?.scrimId || ''}"${isBusy('cancel-all') ? ' disabled' : ''}>Cancelar scrim / Destravar</button>
        <button class="btn ghost" data-act="view" data-view="scrims">Ver detalhes da scrim</button>
      </div>
    </section>`;
  }

  function spectateBannerHtml() {
    const sp = st.spectate;
    if (!sp?.active) return '';
    return `<section class="doc-section rlo-ask">
      <h2 class="doc-section-title">Modo Espectador (Spec) · ${esc(sp.hostName || 'Azul')} x ${esc(sp.guestName || 'Laranja')}</h2>
      <p class="doc-intro">${esc(sp.msg || 'Assistindo partida em modo Espectador…')}</p>
      <div class="doc-actions">
        <button class="btn ghost" data-act="spectate-stop"${isBusy('spectate') ? ' disabled' : ''}>Sair do Spec</button>
      </div>
    </section>`;
  }

  function roomsHtml() {
    const r = st.activeRoom;
    const mm = st.matchmaking || { queued: false, size: 0 };
    const mf = st.mmForm;
    const rf = st.rmForm;
    const banners = `${rejoinBannerHtml()}${spectateBannerHtml()}`;
    const mmCard = `<section class="doc-section"><h2 class="doc-section-title">Matchmaking Rápido</h2>
      <p class="doc-intro">Entre na fila para encontrar um adversário automaticamente no servidor conectado.</p>
      <div class="rlo-idrow">
        <label class="field"><span>Modo</span><select data-key="mm-mode"><option value="live"${mf.mode === 'live' ? ' selected' : ''}>Ao vivo (Rocket League)</option><option value="sim"${mf.mode === 'sim' ? ' selected' : ''}>Simulada</option></select></label>
        <label class="field"><span>Série</span><select data-key="mm-bo">${[1, 3, 5, 7].map((n) => `<option value="${n}"${String(mf.bestOf) === String(n) ? ' selected' : ''}>${n === 1 ? 'Jogo único' : `MD${n}`}</option>`).join('')}</select></label>
        ${mm.queued
          ? `<button class="btn ghost" data-act="mm-leave">Sair da fila (${mm.size} na fila)</button>`
          : `<button class="btn primary" data-act="mm-join"${!st.club || isBusy('mm') ? ' disabled' : ''}>Procurar partida</button>`}
      </div>${!st.club ? '<p class="doc-intro rlo-warn">Monte seu clube antes de entrar na fila.</p>' : ''}</section>`;

    if (r) {
      const isOwner = r.ownerId === st.user?.id;
      const me = (r.members || []).find((m) => m.userId === st.user?.id);
      const stateLabel = {
        LOBBY: 'No Lobby', PREPARING: 'Preparando jogadores e bots…', COUNTDOWN: 'Contagem regressiva',
        IN_GAME: 'Em jogo', MATCH_END: 'Fim do jogo', NEXT_MATCH: 'Próximo jogo', FINISHED: 'Finalizada',
      }[r.status] || r.status;
      const myScrim = r.activeScrimId ? st.scrims.find((s) => s.id === r.activeScrimId) : null;
      const canSpecRoom = !!(r.activeScrimId && r.mode === 'live' && !myScrim && !['FINISHED', 'CANCELLED', 'FAILED'].includes(r.status));
      const memberRow = (m) => `<div class="offer-row">
        <span class="rlo-status ${m.online ? 'on' : ''}"></span>
        <div class="offer-text">
          <div class="offer-name">${esc(m.handle)}${m.isHost ? ' <span class="scout-tag">Host</span>' : ''}${m.rlName && m.rlName !== m.nick ? ` <small>(${esc(m.rlName)})</small>` : ''}</div>
          <div class="offer-sub">${m.title?.display ? `<span class="rlo-tag">${esc(m.title.display)}</span> · ` : ''}${m.club ? `${esc(m.club.name)} · ` : ''}${m.team === 'blue' ? 'Azul' : 'Laranja'}${m.pingMs != null ? ` · ${m.pingMs}ms` : ''}</div>
        </div>
        <div class="offer-act"><span class="scout-tag">${m.ready ? 'Pronto' : 'Aguardando'}</span></div>
      </div>`;
      return `<div class="rlo-pane">
        ${banners}
        <section class="doc-section">
          <h2 class="doc-section-title">Lobby: ${esc(r.name)} <span class="scout-tag">Código ${esc(r.code)}</span> <span class="scout-tag">${esc(stateLabel)}</span></h2>
          <p class="doc-intro">Modo: <b>${r.mode === 'sim' ? 'Simulada' : 'Ao vivo'}</b> · Série: <b>MD${r.bestOf}</b> · Jogadores: <b>${r.memberCount}/${r.maxPlayers}</b>
            <button class="btn ghost rlo-sm" data-act="copy-code" data-code="${esc(r.code)}">Copiar código</button></p>
          <div class="doc-actions">
            <button class="btn ${me?.team === 'blue' ? 'primary' : 'ghost'} rlo-sm" data-act="room-team" data-v="blue">Time Azul</button>
            <button class="btn ${me?.team === 'orange' ? 'primary' : 'ghost'} rlo-sm" data-act="room-team" data-v="orange">Time Laranja</button>
            <button class="btn ${me?.ready ? 'primary' : ''}" data-act="room-ready">${me?.ready ? '✓ Pronto' : 'Marcar Pronto'}</button>
            ${isOwner ? `<button class="btn primary" data-act="room-start"${r.memberCount < 2 || r.activeScrimId || isBusy('room-start') ? ' disabled' : ''}>Iniciar Partida</button>` : ''}
            ${r.activeScrimId || (r.status && r.status !== 'LOBBY') ? `<button class="btn ghost" data-act="room-cancel-match"${isBusy('cancel-all') ? ' disabled' : ''}>Cancelar partida / Destravar sala</button>` : ''}
            ${canSpecRoom ? `<button class="btn primary" data-act="room-spectate-id" data-id="${r.id}"${isBusy('spectate') ? ' disabled' : ''}>Assistir partida (Spec)</button>` : ''}
            <button class="btn ghost" data-act="room-leave">Sair da sala</button>
            ${isOwner ? '<button class="btn ghost" data-act="room-close">Fechar sala</button>' : ''}
          </div>
          <div class="bench-head">Jogadores na sala (${r.members.length})</div>
          ${r.members.map(memberRow).join('')}
        </section>
      </div>`;
    }

    const list = st.roomList || [];
    const lives = st.liveMatches || [];
    const myId = st.user?.id;
    return `<div class="rlo-pane">
      ${banners}
      ${mmCard}
      <section class="doc-section"><h2 class="doc-section-title">Criar Sala</h2>
        <div class="rlo-idrow">
          <label class="field"><span>Nome da sala</span><input data-key="rm-name" id="rlo-rm-name" value="${esc(rf.name)}" placeholder="Ex: Scrim RLCS" maxlength="32" /></label>
          <label class="field rlo-num"><span>Senha (opcional)</span><input data-key="rm-password" id="rlo-rm-pass" value="${esc(rf.password)}" maxlength="32" /></label>
          <label class="field rlo-num"><span>Série</span><select data-key="rm-bestOf">${[1, 3, 5, 7].map((n) => `<option value="${n}"${String(rf.bestOf) === String(n) ? ' selected' : ''}>MD${n}</option>`).join('')}</select></label>
          <button class="btn primary" data-act="room-create"${isBusy('room-create') ? ' disabled' : ''}>Criar Sala</button>
        </div>
      </section>
      <section class="doc-section"><h2 class="doc-section-title">Entrar ou Assistir por Código</h2>
        <div class="rlo-addrow">
          <label class="field"><span>Código da sala ou partida</span><input data-key="rm-code" id="rlo-rm-code" value="${esc(rf.code)}" placeholder="Ex: A1B2C3 ou S12" maxlength="12" /></label>
          <button class="btn primary" data-act="room-join-code"${isBusy('room-join') ? ' disabled' : ''}>Entrar</button>
          <button class="btn" data-act="room-spectate-code"${isBusy('spectate') ? ' disabled' : ''}>Assistir partida (Spec)</button>
        </div>
      </section>
      <section class="doc-section"><h2 class="doc-section-title">Partidas ao Vivo (${lives.length}) <button class="btn ghost rlo-sm" data-act="room-refresh">Atualizar</button></h2>
        ${lives.length ? lives.map((m) => {
          const isMine = (m.participantIds || []).includes(myId);
          return `<div class="offer-row">
            <div class="offer-text"><div class="offer-name">${esc(m.hostClubName || m.hostHandle)} x ${esc(m.guestClubName || m.guestHandle)} <small>[${esc(m.code)}]</small>${m.hasPassword ? ' 🔒' : ''}</div>
              <div class="offer-sub">Jogo ${m.game} · MD${m.bestOf} (${m.hostWins}-${m.guestWins}) · ${esc(m.state)}${m.spectatorCount ? ` · ${m.spectatorCount} assistindo` : ''}</div></div>
            <div class="offer-act">${isMine
              ? `<button class="btn primary rlo-sm" data-act="live-rejoin" data-id="${m.scrimId}"${isBusy('live-rejoin') ? ' disabled' : ''}>Entrar novamente</button>
                 <button class="btn ghost rlo-sm" data-act="live-force-cancel" data-id="${m.scrimId}"${isBusy('cancel-all') ? ' disabled' : ''}>Cancelar scrim</button>`
              : `<button class="btn primary rlo-sm" data-act="scrim-spectate" data-id="${m.scrimId}"${isBusy('spectate') ? ' disabled' : ''}>Assistir partida</button>`}</div>
          </div>`;
        }).join('') : '<p class="doc-intro">Nenhuma partida ao vivo acontecendo agora.</p>'}
      </section>
      <section class="doc-section"><h2 class="doc-section-title">Salas Abertas (${list.length}) <button class="btn ghost rlo-sm" data-act="room-refresh">Atualizar</button></h2>
        ${list.length ? list.map((x) => `<div class="offer-row">
          <div class="offer-text"><div class="offer-name">${esc(x.name)} <small>[${esc(x.code)}]</small>${x.hasPassword ? ' 🔒' : ''}</div>
            <div class="offer-sub">Host: ${esc(x.ownerHandle)} · MD${x.bestOf} · ${x.memberCount}/${x.maxPlayers} · ${esc(x.status)}${x.spectatorCount ? ` · ${x.spectatorCount} spec` : ''}</div></div>
          <div class="offer-act">
            ${x.canSpectate ? `<button class="btn rlo-sm" data-act="room-spectate-id" data-id="${x.id}"${isBusy('spectate') ? ' disabled' : ''}>Assistir partida</button>` : ''}
            <button class="btn primary rlo-sm" data-act="room-join-id" data-id="${x.id}"${x.memberCount >= x.maxPlayers ? ' disabled' : ''}>Entrar</button>
          </div>
        </div>`).join('') : '<p class="doc-intro">Nenhuma sala aberta no servidor agora. Crie uma acima!</p>'}
      </section>
    </div>`;
  }

  // ----- Início: everything at hand in one screen, as the Hub's own home -----
  const OH_ICON = {
    friend: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="3.5"/><circle cx="17" cy="9" r="2.8"/><path d="M2 20c0-3.5 2.7-6 6-6s6 2.5 6 6"/><path d="M14.5 14.6c.8-.4 1.6-.6 2.5-.6 2.8 0 5 2.1 5 5"/></svg>',
    bots: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4"/><circle cx="12" cy="3.5" r="1"/><circle cx="9" cy="13" r="1.4"/><circle cx="15" cy="13" r="1.4"/><path d="M9.5 16.5h5"/></svg>',
    career: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H5a3 3 0 0 0 3 4"/><path d="M16 6h3a3 3 0 0 1-3 4"/><path d="M12 13v4"/><path d="M8 20h8"/></svg>',
  };
  const friendsSorted = () => st.friends.filter((f) => f.status === 'friend').sort((a, b) => b.online - a.online || a.handle.localeCompare(b.handle));
  const roomIp = () => (st.room.at ? st.room.at.replace(/^https?:\/\//, '') : st.room.addrs[0] || '');

  function homeHtml() {
    const open = onlineScrims().filter((s) => ['invited', 'live', 'disputed'].includes(s.status));
    const crew = crewInvitesHtml();
    const now = open.length || crew ? `<div class="rlo-oh-now">${open.map(scrimHtml).join('')}${crew ? `<div class="card"><div class="card-b">${crew}</div></div>` : ''}</div>` : '';
    return `${now}${st.club ? '' : homeStartHtml()}<div class="grid-home rlo-oh-grid"><div class="home-left">${homePlayHtml()}<div class="home-pair">${homeClubHtml()}${homeRoomHtml()}</div></div>
      <div class="home-right">${homeFriendsHtml()}${homeLastHtml()}</div></div>`;
  }

  // Three steps for the first time: a club, a friend in the room, a game.
  function homeStartHtml() {
    const step = (n, done, title, sub, btn) => `<div class="rlo-oh-step${done ? ' done' : ''}"><div class="rlo-oh-num">${done ? '&#10003;' : n}</div>
      <div class="rlo-oh-stext"><div class="rlo-oh-stitle">${title}</div><div class="rlo-oh-ssub">${sub}</div></div>${btn || ''}</div>`;
    const ip = roomIp();
    return `<div class="card fifa rlo-oh-start"><div class="card-h">Comece aqui<span class="card-meta">3 passos</span></div><div class="card-b"><div class="rlo-oh-steps">
      ${step(1, !!st.club, 'Monte o seu clube', 'Importe o time de um save do modo carreira.', '<button class="btn primary rlo-sm" data-act="view" data-view="club">Montar clube</button>')}
      ${step(2, friendsSorted().length > 0, 'Chame um amigo', ip ? `Passe o seu IP: <b>${esc(ip)}</b>` : 'Passe o seu IP do Radmin VPN.', ip ? `<button class="btn ghost rlo-sm" data-act="copy-ip" data-ip="${esc(ip)}">Copiar IP</button>` : '')}
      ${step(3, false, 'Jogue', 'Scrim contra o amigo ou contra bots, no card Jogar.')}
    </div></div></div>`;
  }

  function homePlayHtml() {
    const o = st.oh;
    const mode = (k, title, sub) => `<div class="rlo-oh-mode clickable${o.mode === k ? ' on' : ''}" data-act="oh-mode" data-v="${k}" role="button" tabindex="0">
      <div class="rlo-oh-ico">${OH_ICON[k]}</div><div class="rlo-oh-mt">${title}</div><div class="rlo-oh-md">${sub}</div></div>`;
    const chip = (on, act, v, label, extra = '') => `<button type="button" class="rlo-oh-chip${on ? ' on' : ''}" data-act="${act}" data-v="${v}"${extra}>${label}</button>`;
    let body;
    if (o.mode === 'friend') {
      const fr = friendsSorted();
      const pick = fr.find((f) => f.userId === o.friend) || fr.find((f) => f.online) || null;
      body = !fr.length
        ? `<div class="rlo-oh-empty">Ninguém na sala ainda. ${roomIp() ? `Passe o seu IP <b>${esc(roomIp())}</b> para um amigo entrar.` : ''}</div>`
        : `<div class="rlo-oh-row"><span class="rlo-oh-k">Amigo</span><div class="rlo-oh-chips">${fr.slice(0, 8).map((f) => chip(pick?.userId === f.userId, 'oh-friend', f.userId, `<span class="rlo-status ${f.online ? 'on' : ''}"></span>${esc(f.handle)}`)).join('')}</div></div>
          <div class="rlo-oh-row"><span class="rlo-oh-k">Como</span><div class="rlo-oh-chips">${chip(o.live, 'oh-live', '1', 'Ao vivo no Rocket League')}${chip(!o.live, 'oh-live', '0', 'Simulada (na hora)')}</div></div>
          ${o.live ? `<div class="rlo-oh-row"><span class="rlo-oh-k">Série</span><div class="rlo-oh-chips">${[3, 5, 7].map((n) => chip(o.bo === n, 'oh-bo', n, `MD${n}`)).join('')}</div></div>` : ''}
          <div class="rlo-oh-go"><button class="btn primary" data-act="oh-send" data-id="${pick?.userId ?? ''}"${!pick || !st.club || st.busy ? ' disabled' : ''}>${pick ? `Convidar ${esc(pick.handle)}` : 'Escolha um amigo'}</button>
            ${!st.club ? '<span class="rlo-oh-hint">Monte o seu clube antes.</span>' : pick && !pick.online ? '<span class="rlo-oh-hint">Está offline: ele vê o convite quando abrir o Hub.</span>' : ''}</div>`;
    } else if (o.mode === 'bots') {
      if (st.club && !st.botTeams) setTimeout(loadBotTeams, 0);
      const teams = st.botTeams?.teams || [];
      const b = st.bots;
      const busy = onlineScrims().some((x) => x.vsBots && ['live', 'disputed'].includes(x.status));
      body = !st.club ? '<div class="rlo-oh-empty">Monte o seu clube antes: os bots jogam contra o seu elenco.</div>'
        : st.botTeams === 'loading' || !st.botTeams ? '<div class="rlo-oh-empty">Lendo os times da sua carreira…</div>'
        : st.botTeams.error ? `<div class="rlo-oh-empty rlo-warn">${esc(st.botTeams.error)}</div>`
        : !teams.length ? '<div class="rlo-oh-empty">Nenhum time da carreira encontrado neste PC.</div>'
        : `<div class="rlo-oh-row"><span class="rlo-oh-k">Time</span><select class="pre-select rlo-oh-select" data-key="bots-team">${botTeamOptions()}</select></div>
          <div class="rlo-oh-row"><span class="rlo-oh-k">Série</span><div class="rlo-oh-chips">${[1, 3, 5, 7].map((n) => chip(String(b.bo) === String(n), 'oh-bots-bo', n, n === 1 ? 'Jogo único' : `MD${n}`)).join('')}</div></div>
          <div class="rlo-oh-go"><button class="btn primary" data-act="oh-bots-start"${st.busy || busy ? ' disabled' : ''}>Jogar contra bots</button>
            <button class="btn ghost rlo-sm" data-act="view" data-view="scrims">Time personalizado e overall</button>
            ${busy ? '<span class="rlo-oh-hint">Você já tem uma partida contra bots aberta.</span>' : ''}</div>`;
    } else {
      const L = st.career;
      body = `<div class="rlo-oh-empty">${L?.mine ? `Você está na liga <b>${esc(L.name)}</b>${L.day ? `, dia ${L.day}` : ''}.` : 'Uma temporada de liga com os amigos, cada um com o time do seu save.'}</div>
        <div class="rlo-oh-go"><button class="btn primary" data-act="open-career">Abrir a Carreira Online</button></div>`;
    }
    return `<div class="card fifa rlo-oh-play"><div class="card-h">Jogar<span class="card-meta">3v3 com o seu clube</span></div><div class="card-b">
      <div class="rlo-oh-modes">${mode('friend', 'Contra um amigo', 'Scrim ao vivo ou simulada')}${mode('bots', 'Contra bots', 'Um time da sua carreira')}${mode('career', 'Carreira Online', 'Liga com os amigos')}</div>
      <div class="rlo-oh-form">${body}</div></div></div>`;
  }

  function homeClubHtml() {
    const c = st.club;
    if (!c) {
      return `<div class="card fifa rlo-oh-club clickable" data-act="view" data-view="club" role="button" tabindex="0"><div class="card-h">Meu clube</div>
        <div class="card-b"><div class="rlo-oh-empty">Você ainda não tem clube online.</div><div class="rlo-oh-go"><span class="btn primary">Montar clube</span></div></div></div>`;
    }
    const byId = new Map(c.players.map((p) => [p.id, p]));
    const three = [...new Set([c.me, ...c.lineup])].slice(0, 3).map((id) => byId.get(id)).filter(Boolean);
    const avg = Math.round(three.reduce((a, p) => a + p.rating, 0) / Math.max(1, three.length));
    const logo = myClubLogo();
    const badge = logo ? `<div class="crest logo"><img src="${esc(logo)}" alt=""></div>` : `<div class="crest" style="background:${esc(c.colors[0])};color:${esc(c.colors[1])}">${esc(c.abbrev)}</div>`;
    return `<div class="card fifa rlo-oh-club clickable" data-act="view" data-view="club" role="button" tabindex="0" title="Editar o clube">
      <div class="card-h">Meu clube<span class="card-meta">Editar</span></div><div class="card-b">
        <div class="rlo-oh-ctop">${badge}<div><div class="rlo-oh-cname">${esc(c.name)}</div><div class="rlo-oh-csub">${esc(c.abbrev)} &middot; Geral ${avg}</div></div></div>
        <div class="rlo-oh-three">${three.map((p) => `<div class="rlo-oh-pl">${face(p.name, 'rlo-oh-face')}<div class="rlo-oh-pn">${esc(p.name)}</div>
          <span class="rating-badge small${p.id === c.me ? ' you' : ''}">${p.id === c.me ? 'EU' : p.rating}</span></div>`).join('')}</div></div></div>`;
  }

  function homeRoomHtml() {
    const r = st.room;
    const ip = r.addrs[0] || '';
    const recent = r.recent.filter((x) => x !== r.at).slice(0, 3);
    const top = r.at
      ? `<div class="rlo-oh-k">Você está na sala de</div><div class="rlo-oh-ip">${esc(roomIp())}</div>
         <button class="btn ghost rlo-sm" data-act="leave-room"${st.busy ? ' disabled' : ''}>Voltar para a minha sala</button>`
      : r.error ? `<div class="rlo-oh-empty rlo-warn">Sua sala não abriu: ${esc(r.error)}</div>`
      : !r.up ? '<div class="rlo-oh-empty">Abrindo a sua sala…</div>'
      : `<div class="rlo-oh-k">Seu IP (passe para o amigo)</div><div class="rlo-oh-ip">${esc(ip || 'sem rede')}</div>
         ${ip ? `<button class="btn ghost rlo-sm" data-act="copy-ip" data-ip="${esc(ip)}">Copiar IP</button>` : ''}`;
    return `<div class="card fifa rlo-oh-room"><div class="card-h">Sala<span class="card-meta">${r.at ? 'De um amigo' : r.up ? 'Aberta' : ''}</span></div><div class="card-b">
      <div class="rlo-oh-roomtop">${top}</div>
      <div class="rlo-oh-k">Entrar na sala de um amigo</div>
      <div class="rlo-oh-join"><input data-key="oh-room-ip" id="rlo-oh-room-ip" placeholder="URL do servidor ou IP, ex: https://..." maxlength="120" />
        <button class="btn primary rlo-sm" data-act="join-room" data-src="rlo-oh-room-ip"${st.busy ? ' disabled' : ''}>Entrar</button></div>
      ${recent.length ? `<div class="rlo-oh-chips">${recent.map((x) => { const v = x.replace(/^https?:\/\//, ''); return `<button type="button" class="rlo-oh-chip" data-act="join-room" data-ip="${esc(v)}">${esc(v)}</button>`; }).join('')}</div>` : ''}
    </div></div>`;
  }

  function homeFriendsHtml() {
    const fr = friendsSorted();
    const asks = st.friends.filter((f) => f.status === 'incoming').length;
    return `<div class="card fifa rlo-oh-friends"><div class="card-h">Amigos<span class="card-meta">${fr.filter((f) => f.online).length} online</span></div><div class="card-b">
      ${asks ? `<button class="btn primary rlo-sm rlo-oh-asks" data-act="toggle-panel">${asks} pedido${asks > 1 ? 's' : ''} de amizade</button>` : ''}
      <div class="rlo-oh-join"><input data-key="oh-friend-add" id="rlo-oh-friend-add" placeholder="Adicionar amigo, ex: Nome#1234" maxlength="25" />
        <button class="btn primary rlo-sm" data-act="friend-add" data-src="rlo-oh-friend-add"${isBusy('friend-add') ? ' disabled' : ''}>Adicionar</button></div>
      ${fr.length ? fr.slice(0, 10).map((f) => `<div class="rlo-oh-fr"><span class="rlo-status ${f.online ? 'on' : ''}"></span>
        <div class="rlo-oh-fname">${esc(f.handle)}${f.title?.display ? ` <span class="rlo-tag">${esc(f.title.display)}</span>` : ''}<small>${f.online ? `online${f.pingMs != null ? ` · ${f.pingMs}ms` : ''}` : 'offline'}</small></div>
        <button class="btn ghost rlo-sm" data-act="friend-club" data-id="${f.userId}" data-handle="${esc(f.handle)}">Clube</button>
        <button class="btn primary rlo-sm" data-act="oh-invite" data-id="${f.userId}">Scrim</button></div>`).join('')
        : '<div class="rlo-oh-empty">Adicione seus amigos pelo nick#tag acima (ex.: <b>' + esc(handle(st.user)) + '</b>).</div>'}
      <div class="rlo-oh-go"><button class="btn ghost rlo-sm" data-act="toggle-panel">Todos os amigos</button></div></div></div>`;
  }

  function homeLastHtml() {
    const last = onlineScrims().filter((s) => s.status === 'done').slice(0, 5);
    return `<div class="card fifa rlo-oh-last clickable" data-act="view" data-view="scrims" role="button" tabindex="0" title="Ver todas as scrims">
      <div class="card-h">Últimas scrims<span class="card-meta">Ver todas</span></div><div class="card-b">
      ${last.length ? last.map((s) => `<div class="rlo-oh-res"><span class="rlo-wl ${won(s) ? 'win' : 'loss'}">${won(s) ? 'V' : 'D'}</span>
        <div class="rlo-oh-fname">${esc(opponent(s).handle)}<small>${s.result.live ? 'Ao vivo' : 'Simulada'}${seriesTag(s)}</small></div>
        <b class="rlo-oh-score">${s.result.hostGoals} x ${s.result.guestGoals}</b></div>`).join('') : '<div class="rlo-oh-empty">Sem resultados ainda.</div>'}</div></div>`;
  }

  function sideCards() {
    const fr = st.friends.filter((f) => f.status === 'friend').sort((a, b) => b.online - a.online || a.handle.localeCompare(b.handle));
    const last = onlineScrims().filter((s) => s.status === 'done').slice(0, 5);
    return `<div class="card">
        <div class="card-h">Amigos<span class="card-meta">${fr.filter((f) => f.online).length} online</span></div>
        <div class="card-b">${fr.length ? fr.slice(0, 8).map((f) => `
          <div class="offer-row"><span class="rlo-status ${f.online ? 'on' : ''}"></span>
            <div class="offer-text"><div class="offer-name">${esc(f.handle)}${f.title?.display ? ` <span class="rlo-tag">${esc(f.title.display)}</span>` : ''}</div><div class="offer-sub">${f.online ? `online${f.pingMs != null ? ` · ${f.pingMs}ms` : ''}` : 'offline'}</div></div>
            <div class="offer-act"><button class="btn primary rlo-sm" data-act="invite-open" data-id="${f.userId}">Scrim</button></div></div>
          ${st.inviteFor === f.userId ? inviteHtml(f) : ''}`).join('')
          : '<p class="doc-intro">Nenhum amigo ainda.</p>'}
          <div class="doc-actions"><button class="btn ghost" data-act="toggle-panel">Adicionar amigos</button></div></div></div>
      <div class="card" style="margin-top:18px;">
        <div class="card-h">Últimas scrims</div>
        <div class="card-b">${last.length ? last.map((s) => `<div class="offer-row">
          <span class="rlo-wl ${won(s) ? 'win' : 'loss'}">${won(s) ? 'V' : 'D'}</span>
          <div class="offer-text"><div class="offer-name">${esc(opponent(s).handle)}</div><div class="offer-sub">${s.result.live ? 'Ao vivo' : 'Simulada'} · 3v3${seriesTag(s)}</div></div>
          <div class="offer-fee">${s.result.hostGoals} x ${s.result.guestGoals}</div></div>`).join('') : '<p class="doc-intro">Sem resultados ainda.</p>'}</div></div>`;
  }

  const sideOf = (s) => s.side || s.role; // a mate plays for one of the two clubs
  const won = (s) => (sideOf(s) === 'host') === (s.result.hostGoals > s.result.guestGoals);
  const bestOfOf = (s) => s.result?.bestOf || s.link?.bestOf || 1;
  const seriesTag = (s) => (bestOfOf(s) > 1 ? ` · MD${bestOfOf(s)}` : '');
  const gamesLine = (r) => (r?.games?.length > 1 ? ` · jogos ${r.games.map((g) => `${g.hostGoals}-${g.guestGoals}`).join(', ')}` : '');
  const opponent = (s) => (s.vsBots ? { handle: `${s.guestClub?.name || 'Time'} (bots)` } : sideOf(s) === 'host' ? s.guest : s.host);

  // The nick, once: the Hub signs in to every room with it on its own.
  function authCard() {
    return `<div class="card doc-card rlo-auth">
      <div class="card-h">Modo online</div>
      <div class="card-b">
        <p class="doc-intro">Escolha um nick. Ao abrir, o Hub já abre a sua sala online neste PC: os amigos entram nela pelo seu IP do Radmin VPN (ou da rede local) e quem convida para uma scrim hospeda a partida. Não precisa de servidor nem de senha.</p>
        <label class="field"><span>Nick</span><input data-key="nick" id="rlo-nick" value="${esc(st.nick)}" placeholder="3–16 letras, números ou _" maxlength="16" /></label>
        <div class="doc-actions"><button class="btn primary" data-act="set-nick" ${st.busy ? 'disabled' : ''}>Entrar</button></div>
      </div></div>`;
  }

  // Where this Hub is: its own room (with the address to pass on) or a friend's.
  function roomSection(compact = false) {
    const r = st.room;
    const addr = r.addrs[0] ? `${r.addrs[0]}` : '';
    const own = r.error ? `<p class="doc-intro rlo-warn">Sua sala não abriu: ${esc(r.error)}</p>`
      : !r.up ? '<p class="doc-intro">Abrindo a sua sala…</p>'
      : `<p class="doc-intro">Sua sala está aberta neste PC. Passe este IP para os amigos entrarem: <b>${esc(addr || 'sem rede')}</b>
          ${addr ? `<button class="btn ghost rlo-sm" data-act="copy-ip" data-ip="${esc(addr)}">Copiar</button>` : ''}</p>
        ${r.addrs.length > 1 ? `<p class="doc-intro">Outros IPs deste PC: ${r.addrs.slice(1).map(esc).join(', ')}</p>` : ''}`;
    const recent = r.recent.filter((x) => x !== r.at);
    return `<section class="doc-section"><h2 class="doc-section-title">Servidor Dedicado / Sala Online</h2>
      ${r.at ? `<p class="doc-intro">Conectado em: <b>${esc(r.at.replace(/^https?:\/\//, ''))}</b> (${st.serverMode === 'dedicated' ? 'Servidor Dedicado' : 'Sala'}).</p>
        ${compact ? '' : '<div class="doc-actions"><button class="btn" data-act="leave-room">Voltar para minha sala local</button><button class="btn ghost" data-act="reconnect">Reconectar</button></div>'}` : `${own}${r.defaultDedicated ? `<div class="doc-actions"><button class="btn primary rlo-sm" data-act="join-room" data-ip="${esc(r.defaultDedicated)}">Conectar ao Servidor Dedicado padrão</button></div>` : ''}`}
      <div class="rlo-addrow"><label class="field"><span>Conectar a servidor dedicado (URL/domínio) ou sala (IP)</span><input data-key="room-ip" id="rlo-room-ip" placeholder="Ex: https://meu-servidor.com ou 26.12.34.56" maxlength="120" /></label>
        <button class="btn primary" data-act="join-room" ${isBusy('room-connect') ? 'disabled' : ''}>Conectar</button></div>
      ${recent.length ? `<div class="doc-actions">${recent.map((x) => `<button class="btn ghost rlo-sm" data-act="join-room" data-ip="${esc(x.replace(/^https?:\/\//, ''))}">${esc(x.replace(/^https?:\/\//, ''))}</button>`).join('')}</div>` : ''}
      <p class="doc-intro">Aceita tanto um <b>Servidor Dedicado</b> (<code>https://...</code> ou <code>ip:8787</code>) quanto a <b>sala de um amigo</b> via Radmin VPN ou LAN.</p>
    </section>`;
  }

  function accountBody() {
    const n = st.net || {};
    return `<div class="rlo-pane">
      <section class="doc-section"><h2 class="doc-section-title">${esc(handle(st.user)) || esc(st.nick)}${st.profile?.title?.display ? ` <span class="rlo-tag">[${esc(st.profile.title.display)}]</span>` : ''}</h2>
        <p class="doc-intro">Identidade sincronizada pelo servidor${st.profile?.rlName ? ` · Nome no Rocket League: <b>${esc(st.profile.rlName)}</b>` : ''}. Para trocar de nick:</p>
        <div class="rlo-addrow"><label class="field"><span>Nick</span><input data-key="nick" id="rlo-nick" value="${esc(st.nick)}" maxlength="16" /></label>
          <button class="btn" data-act="set-nick" ${isBusy('set-nick') ? 'disabled' : ''}>Trocar</button></div></section>
      <section class="doc-section"><h2 class="doc-section-title">Diagnóstico de Rede (Tempo Real)</h2>
        <div class="rlo-diag">
          <div><span>Servidor</span><b>${st.serverMode === 'dedicated' ? 'Dedicado' : 'Sala Local'}</b></div>
          <div><span>Ping Servidor</span><b>${n.pingMs != null ? `${n.pingMs} ms` : '—'}</b></div>
          <div><span>Jitter</span><b>${n.jitterMs != null ? `${n.jitterMs} ms` : '—'}</b></div>
          <div><span>Perda</span><b>${n.lossPct != null ? `${n.lossPct}%` : '0%'}</b></div>
          <div><span>Relay RTT</span><b>${n.relayRttMs != null ? `${n.relayRttMs} ms` : '—'}</b></div>
          <div><span>Ping In-Game</span><b>${n.inGamePingMs != null ? `${n.inGamePingMs} ms` : '—'}</b></div>
          <div><span>Transporte</span><b>${n.transport === 'direct' ? 'Direto UDP' : n.transport === 'relay' ? 'Relay Low-Latency' : 'Em espera'}</b></div>
        </div>
      </section>
      ${roomSection()}</div>`;
  }

  // ----- friends panel (top-right icon) -----
  function panelHtml() {
    let body;
    if (!st.loggedIn) body = '<p class="doc-intro">Escolha seu nick no modo online para jogar com amigos.</p><div class="doc-actions"><button class="btn primary" data-act="open-tab">Abrir o modo online</button></div>';
    else if (!st.connected) body = `<p class="doc-intro">${st.error ? esc(st.error) : 'Conectando à sala…'}</p>${roomSection()}`;
    else {
      const inc = st.friends.filter((f) => f.status === 'incoming');
      const out = st.friends.filter((f) => f.status === 'outgoing');
      const fr = st.friends.filter((f) => f.status === 'friend').sort((a, b) => b.online - a.online || a.handle.localeCompare(b.handle));
      const row = (f, sub, acts) => `<div class="offer-row"><span class="rlo-status ${f.online ? 'on' : ''}"></span>
        <div class="offer-text"><div class="offer-name">${esc(f.handle)}${f.title?.display ? ` <span class="rlo-tag">${esc(f.title.display)}</span>` : ''}</div><div class="offer-sub">${sub}</div></div><div class="offer-act">${acts}</div></div>`;
      body = `
        <p class="doc-intro">Você: <b>${esc(handle(st.user))}</b> <button class="btn ghost rlo-sm" data-act="copy-handle">Copiar</button></p>
        <div class="rlo-addrow"><label class="field"><span>Adicionar amigo (nick#1234)</span><input data-key="panel-friend-add" id="rlo-panel-friend-add" placeholder="Ex: Amigo#1234" maxlength="25" /></label>
          <button class="btn primary" data-act="friend-add" data-src="rlo-panel-friend-add"${isBusy('friend-add') ? ' disabled' : ''}>Enviar</button></div>
        ${inc.length ? `<div class="bench-head">Pedidos recebidos</div>${inc.map((f) => row(f, 'quer ser seu amigo',
          `<button class="btn primary rlo-sm" data-act="friend-accept" data-id="${f.userId}">Aceitar</button><button class="btn ghost rlo-sm" data-act="friend-decline" data-id="${f.userId}">Recusar</button>`)).join('')}` : ''}
        <div class="bench-head">Amigos (${fr.length})</div>
        ${fr.length ? fr.map((f) => row(f, f.online ? `online${f.pingMs != null ? ` · ${f.pingMs}ms` : ''}` : 'offline',
          `<button class="btn primary rlo-sm" data-act="invite-open" data-id="${f.userId}">Scrim</button>
           <button class="btn rlo-sm" data-act="friend-club" data-id="${f.userId}" data-handle="${esc(f.handle)}">Clube</button>
           <button class="btn ghost rlo-sm" data-act="friend-remove" data-id="${f.userId}" title="Remover amigo">✕</button>`)
          + (st.inviteFor === f.userId ? inviteHtml(f) : '')).join('') : '<p class="doc-intro">Nenhum amigo ainda. Digite o nick#tag do amigo acima e clique em Enviar!</p>'}
        ${out.length ? `<div class="bench-head">Pedidos enviados</div>${out.map((f) => row(f, 'aguardando resposta',
          `<button class="btn ghost rlo-sm" data-act="friend-remove" data-id="${f.userId}">Cancelar</button>`)).join('')}` : ''}
        ${roomSection()}`;
    }
    return `<div class="card"><div class="card-h">Amigos<button class="btn ghost rlo-sm rlo-x" data-act="toggle-panel" title="Fechar">✕</button></div><div class="card-b">${body}</div></div>`;
  }

  function inviteHtml(f) {
    return `<div class="rlo-invite">
      <label class="field"><span>Scrim 3v3 contra ${esc(f.handle)}</span><select data-key="inv-mode" id="rlo-inv-mode">
        <option value="sim">Simulada (resultado pelos elencos)</option>
        <option value="live">Ao vivo (jogar no Rocket League)</option></select></label>
      <label class="field"><span>Série (ao vivo)</span><select data-key="inv-bo" id="rlo-inv-bo">
        <option value="3">MD3 (melhor de 3)</option><option value="5">MD5 (melhor de 5)</option><option value="7">MD7 (melhor de 7)</option></select></label>
      ${st.club ? '' : '<p class="doc-intro rlo-warn">Monte seu clube antes de convidar.</p>'}
      <div class="doc-actions"><button class="btn primary" data-act="invite-send" data-id="${f.userId}" ${st.busy || !st.club ? 'disabled' : ''}>Convidar</button>
        <button class="btn ghost" data-act="invite-open" data-id="${f.userId}">Cancelar</button></div>
    </div>`;
  }

  // ----- club builder -----
  // The online club is the career club: its roster comes from a save (names and
  // ratings as the save has them). Here the player only picks 3 starters, which one
  // is VOCÊ, the name, abbreviation and colours. The crest comes from the save too.
  function ensureDraft() {
    if (st.draft) return st.draft;
    const c = st.club;
    const keyOfId = (id) => { const p = c.players.find((x) => x.id === id); return p && pkey(p); };
    const d = c
      ? { name: c.name, abbrev: c.abbrev, colors: [...c.colors], players: c.players.map(draftPlayer),
        lineup: c.lineup.map(keyOfId).filter(Boolean), me: keyOfId(c.me), logo: null }
      : { name: '', abbrev: '', colors: ['#1e3664', '#ffffff'], players: [], lineup: [], me: null, logo: null };
    st.draft = d;
    // Saved clubs come without their crest (it is heavy); it is fetched once for the editor.
    if (c?.hasLogo && st.user) {
      call('club.logo', { userId: st.user.id }).then((logo) => { if (st.draft === d && !d.logo) { d.logo = logo; render(); } }).catch(() => {});
    }
    return d;
  }

  // A player in the editor: the club's own players by name, the friends in the roster
  // (p.human, kept by the server) by nick#tag.
  const pkey = (p) => (p.human ? p.human.handle : p.name);
  const draftPlayer = ({ name, rating, nation, title, human }) => ({ name, rating, nation, ...(title ? { title } : {}), ...(human ? { human } : {}) });

  // The roster's friends changed (one joined or left): the editor follows, keeping
  // what is being edited.
  function mergeDraft() {
    const d = st.draft;
    if (!d) return;
    if (!st.club) { st.draft = null; return; }
    d.players = [...d.players.filter((p) => !p.human), ...st.club.players.filter((p) => p.human).map(draftPlayer)];
    const keys = new Set(d.players.map(pkey));
    d.lineup = d.lineup.filter((k) => keys.has(k));
  }

  const tagLine = (p) => (p.title?.display ? `<div class="pc-sub rlo-tag">${esc(p.title.display)}</div>` : '');

  const crest = (logo, abbrev) => (logo ? `<img class="rlo-crest" src="${esc(logo)}" alt="" />` : `<span class="rlo-crest rlo-crest-none">${esc(abbrev || '?')}</span>`);

  function pcard(p, d) {
    const k = pkey(p);
    const starter = d.lineup.includes(k);
    const me = d.me === k;
    const key = esc(k);
    const who = p.human ? `<div class="pc-sub rlo-human">${esc(p.human.handle)} · amigo</div>` : '';
    return `<div class="pcard rlo-pcard ${starter ? 'on-pitch' : 'on-bench'}">
      <div class="pc-top"><span class="pc-rating ${me ? 'you' : ''}">${me ? 'VOCÊ' : p.rating}</span></div>
      <div class="pc-body">${face(p.name, 'pc-face')}
        <div class="pc-lines"><div class="pc-name">${esc(p.name)}</div>${who}${tagLine(p)}<div class="pc-sub">${esc(p.nation)} · ${p.rating}</div><div class="pc-sub">${starter ? 'Titular' : 'Reserva'}</div></div></div>
      <div class="rlo-pc-acts">
        <button class="btn rlo-sm ${starter ? 'primary' : ''}" data-act="toggle-starter" data-name="${key}">${starter ? 'Titular' : 'Reserva'}</button>
        ${p.human
          ? `<button class="btn ghost rlo-sm" data-act="mate-remove" data-id="${p.human.userId}" title="Tirar ${esc(p.human.handle)} do elenco">✕</button>`
          : `<button class="btn rlo-sm ${me ? 'primary' : ''}" data-act="set-me" data-name="${key}" title="Você joga com este jogador">Eu</button>
        <button class="btn ghost rlo-sm" data-act="remove-player" data-name="${key}" title="Deixar fora do clube online">✕</button>`}</div>
    </div>`;
  }

  // The "Amigos" tab beside the bench: each friend, to call into the roster. Once he
  // accepts he sits on the bench and can be made a starter (he plays his own car).
  function crewFriendsHtml() {
    const fr = st.friends.filter((f) => f.status === 'friend').sort((a, b) => b.online - a.online || a.handle.localeCompare(b.handle));
    const inRoster = new Set(st.crew.mates.map((m) => m.userId));
    const asked = new Set(st.crew.sent.map((m) => m.userId));
    const full = st.crew.mates.length >= 2;
    const rows = fr.map((f) => {
      const act = inRoster.has(f.userId)
        ? `<span class="scout-tag">No elenco</span><button class="btn ghost rlo-sm" data-act="mate-remove" data-id="${f.userId}" title="Tirar do elenco">✕</button>`
        : asked.has(f.userId)
          ? `<span class="doc-intro">Convite enviado</span><button class="btn ghost rlo-sm" data-act="mate-remove" data-id="${f.userId}">Cancelar</button>`
          : `<button class="btn primary rlo-sm" data-act="mate-invite" data-id="${f.userId}" ${full || !st.club || st.busy ? 'disabled' : ''}>Convidar pro elenco</button>`;
      return `<div class="offer-row"><span class="rlo-status ${f.online ? 'on' : ''}"></span>
        <div class="offer-text"><div class="offer-name">${esc(f.handle)}</div><div class="offer-sub">${f.online ? 'online' : 'offline'}</div></div>
        <div class="offer-act">${act}</div></div>`;
    }).join('');
    return `<div class="rlo-crew">${rows || '<p class="doc-intro">Nenhum amigo ainda. Adicione pelo ícone de amigos (canto superior direito).</p>'}
      <p class="doc-intro">Quem aceita entra como reserva. Faça ele titular e ele joga as scrims ao vivo junto com você, com o carro dele, no lugar de um bot (até 2 amigos). Para jogar ao vivo, o PC dele precisa estar na mesma rede do anfitrião da partida (Radmin VPN ou LAN).</p></div>`;
  }

  // Invites to play in a friend's roster, and the roster this player plays in.
  function crewInvitesHtml() {
    const inv = st.crew.invites;
    const m = st.crew.memberOf;
    if (!inv.length && !m) return '';
    return `<section class="doc-section"><h2 class="doc-section-title">Elenco de amigo</h2>
      ${m ? `<div class="offer-row rlo-wide"><div class="offer-text"><div class="offer-name">Você joga no elenco de ${esc(m.handle)}${m.club ? ` (${esc(m.club)})` : ''}</div>
          <div class="offer-sub">Quando ele te escala como titular, você entra nas scrims ao vivo dele, no time dele.</div></div>
          <div class="offer-act"><button class="btn ghost rlo-sm" data-act="mate-leave" data-id="${m.userId}">Sair do elenco</button></div></div>` : ''}
      ${inv.map((x) => `<div class="offer-row rlo-wide"><div class="offer-text"><div class="offer-name">${esc(x.handle)} te chamou pro elenco${x.club ? ` do ${esc(x.club)}` : ''}</div>
          <div class="offer-sub">Você entra como reserva, com o jogador do seu clube online.</div></div>
          <div class="offer-act"><button class="btn primary rlo-sm" data-act="mate-accept" data-id="${x.userId}" ${m ? 'disabled title="Saia do elenco atual primeiro"' : ''}>Aceitar</button>
          <button class="btn ghost rlo-sm" data-act="mate-decline" data-id="${x.userId}">Recusar</button></div></div>`).join('')}
    </section>`;
  }

  function clubHtml() {
    const d = ensureDraft();
    const starters = d.players.filter((p) => d.lineup.includes(pkey(p)));
    const bench = d.players.filter((p) => !d.lineup.includes(pkey(p)));
    const own = d.players.filter((p) => !p.human).length;
    const btab = (v, label, n) => `<button class="ptab ${st.benchTab === v ? 'active' : ''}" data-act="bench-tab" data-view="${v}">${label}${n ? ` <span class="nav-badge">${n}</span>` : ''}</button>`;
    const lower = st.benchTab === 'friends'
      ? crewFriendsHtml()
      : bench.length ? `<div class="rlo-cards">${bench.map((p) => pcard(p, d)).join('')}</div>` : '<p class="doc-intro">Ninguém no banco.</p>';
    const savesOpts = (st.saves || []).map((s, i) => `<option value="${i}">${esc(s.save)}: ${esc(s.team)}</option>`).join('');
    const importer = st.saves === null
      ? '<div class="doc-actions"><button class="btn primary" data-act="load-saves">Ler meus saves</button></div>'
      : st.saves.length ? `<div class="rlo-idrow"><label class="field"><span>Save</span><select data-key="save-pick" id="rlo-save-pick">${savesOpts}</select></label>
          <button class="btn primary" data-act="import-save">Importar clube</button><button class="btn ghost" data-act="load-saves" title="Reler a pasta de saves">Atualizar</button></div>`
        : '<p class="doc-intro">Nenhum save do modo carreira encontrado.</p><div class="doc-actions"><button class="btn ghost" data-act="load-saves">Atualizar saves</button></div>';
    return `<div class="rlo-club">
      <div class="rlo-pane">
        <section class="doc-section"><h2 class="doc-section-title">Identidade do clube</h2>
          <div class="rlo-idrow">
            ${crest(d.logo, d.abbrev)}
            <label class="field"><span>Nome</span><input data-key="c-name" id="rlo-c-name" maxlength="24" value="${esc(d.name)}" placeholder="Nome do clube" /></label>
            <label class="field rlo-abbr"><span>Sigla</span><input data-key="c-abbrev" id="rlo-c-abbrev" maxlength="4" value="${esc(d.abbrev)}" placeholder="ABC" /></label>
            <label class="field rlo-color"><span>Cor 1</span><input type="color" data-key="c-c1" value="${esc(d.colors[0])}" /></label>
            <label class="field rlo-color"><span>Cor 2</span><input type="color" data-key="c-c2" value="${esc(d.colors[1])}" /></label>
          </div></section>
        ${crewInvitesHtml()}
        <section class="doc-section"><h2 class="doc-section-title">Elenco ${own}/5${st.crew.mates.length ? ` + ${st.crew.mates.length} amigo${st.crew.mates.length > 1 ? 's' : ''}` : ''} · 3 titulares</h2>
          ${d.players.length ? `<div class="bench-head">Titulares</div>
            <div class="rlo-cards">${starters.map((p) => pcard(p, d)).join('') || '<p class="doc-intro">Escolha 3 titulares.</p>'}</div>
            <div class="ptabs rlo-bench-tabs">${btab('bench', `Reservas (${bench.length})`)}${btab('friends', 'Amigos', st.crew.mates.length)}</div>
            ${lower}
            <p class="doc-intro">VOCÊ = o jogador que você controla nas scrims ao vivo. Os outros titulares entram como bots; um amigo titular joga com o carro dele.</p>
            <div class="doc-actions"><button class="btn primary" data-act="save-club" ${st.busy ? 'disabled' : ''}>Salvar clube</button></div>`
          : '<p class="doc-intro">Importe o elenco do seu clube do modo carreira para montar o clube online.</p>'}
        </section>
      </div>
      <div class="rlo-pane">
        <section class="doc-section"><h2 class="doc-section-title">Importar do modo carreira</h2>
          <p class="doc-intro">O clube online usa o elenco do seu save: os mesmos jogadores e as mesmas notas. Importe de novo quando o elenco mudar na carreira.</p>
          ${importer}
        </section>
      </div></div>`;
  }

  function clubCard(c, title) {
    if (!c) return `<div class="card-h">${esc(title)}<button class="btn ghost rlo-sm rlo-x" data-act="close-club">✕</button></div><div class="card-b"><p class="doc-intro">Ainda não montou um clube.</p></div>`;
    return `<div class="card-h"><span class="rlo-sw" style="background:${esc(c.colors[0])}"></span><span class="rlo-sw" style="background:${esc(c.colors[1])}"></span>
        ${esc(c.name)}<span class="card-meta">${esc(c.abbrev)} · ${esc(title)}</span><button class="btn ghost rlo-sm rlo-x" data-act="close-club">✕</button></div>
      <div class="card-b">${c.players.map((p) => `<div class="offer-row">${face(p.name, 'offer-face')}
        <div class="offer-text"><div class="offer-name">${esc(p.name)}${p.id === c.me ? ' · DONO' : ''}${p.human ? ` · ${esc(p.human.handle)}` : ''}</div>
          ${p.title?.display ? `<div class="offer-sub rlo-tag">${esc(p.title.display)}</div>` : ''}
          <div class="offer-sub">${c.lineup.includes(p.id) || p.id === c.me ? 'Titular' : 'Reserva'} · ${esc(p.nation)}</div></div>
        <div class="offer-rating"><span class="rating-badge">${p.rating}</span></div></div>`).join('')}</div>`;
  }

  // ----- scrims -----
  // Against bots: the user (and the friends among his starters) against a team of his
  // career, its players career bots at the top difficulty.
  const REGIONS = { eu: 'Europa', na: 'América do Norte', sam: 'América do Sul', mena: 'Oriente Médio e Norte da África', oce: 'Oceania', apac: 'Ásia-Pacífico', ssa: 'África Subsaariana' };
  function loadBotTeams() {
    if (st.botTeams) return;
    st.botTeams = 'loading';
    api('botTeams').then((data) => { st.botTeams = data; }, (e) => { st.botTeams = { error: e.message }; }).then(render);
  }
  // The career teams by region, as <option>s, the picked one selected.
  function botTeamOptions() {
    const teams = st.botTeams?.teams || [];
    const regions = [...new Set(teams.map((t) => t.region))];
    return regions.map((r) => `<optgroup label="${esc(REGIONS[r] || r.toUpperCase())}">${teams.filter((t) => t.region === r)
      .map((t) => `<option value="${t.id}"${String(st.bots.teamId) === String(t.id) ? ' selected' : ''}>${esc(t.name)} · ${t.players.map((p) => esc(p.name)).join(', ')}</option>`).join('')}</optgroup>`).join('');
  }
  // The three bots the current pick names, each { name, rating } with the career's overall.
  function botChoice() {
    const b = st.bots;
    if (b.kind === 'custom') {
      const pool = new Map((st.botTeams?.players || []).map((p) => [String(p.id), p]));
      const three = b.players.map((id) => pool.get(String(id)));
      return three.every(Boolean) ? three : [];
    }
    const teams = st.botTeams?.teams || [];
    return (teams.find((t) => String(t.id) === String(b.teamId)) || teams[0])?.players || [];
  }
  const ratingKey = (name) => String(name).toLowerCase();
  const ratingOf = (p) => st.bots.ratings[ratingKey(p.name)] ?? p.rating;
  const clampRating = (v) => Math.min(99, Math.max(1, Math.round(Number(v)) || 1));

  // Overall of each bot for this match: only the host who creates it sets them; the
  // career save is not changed.
  function ratingsHtml() {
    const three = botChoice();
    if (three.length !== 3) return '';
    const edited = three.some((p) => ratingOf(p) !== p.rating);
    return `<div class="rlo-bots-ratings"><span class="rlo-bots-rtitle">Overall dos bots (só nesta partida online)</span>
      ${three.map((p, i) => `<label class="field"><span>${esc(p.name)} <small>(carreira: ${p.rating})</small></span>
        <input type="number" min="1" max="99" step="1" data-key="bots-r${i}" data-name="${esc(p.name)}" value="${ratingOf(p)}" /></label>`).join('')}
      ${edited ? '<div class="doc-actions"><button class="btn ghost rlo-sm" data-act="bots-reset">Voltar aos da carreira</button></div>' : ''}</div>`;
  }

  function botsHtml() {
    if (!st.club) return '';
    if (!st.botTeams) setTimeout(loadBotTeams, 0);
    const teams = st.botTeams?.teams || [];
    const pool = st.botTeams?.players || [];
    const pick = st.bots;
    const friends = (st.club.players || []).filter((p) => p.human && [...new Set([st.club.me, ...st.club.lineup])].slice(0, 3).includes(p.id));
    const sel = (v, x) => (String(v) === String(x) ? ' selected' : '');
    const teamOptions = botTeamOptions();
    const playerOptions = (i) => `<option value="">Escolha o jogador ${i + 1}</option>${pool.map((p) =>
      `<option value="${p.id}"${sel(pick.players[i], p.id)}>${esc(p.name)} · ${p.rating}${p.team ? ` · ${esc(p.team)}` : ' · sem time'}</option>`).join('')}`;
    const busy = onlineScrims().some((x) => x.vsBots && ['live', 'disputed'].includes(x.status));
    const custom = pick.kind === 'custom';
    const chosen = pick.players.filter(Boolean);
    const ready = custom ? chosen.length === 3 && new Set(chosen).size === 3 && pick.name.trim().length >= 2 : teams.length > 0;
    const note = st.botTeams === 'loading' || !st.botTeams ? '<p class="doc-intro">Lendo os times da sua carreira…</p>'
      : st.botTeams.error ? `<p class="doc-intro rlo-warn">${esc(st.botTeams.error)}</p>`
      : !pool.length ? '<p class="doc-intro rlo-warn">Nenhum time encontrado: o clube online precisa vir de um save da carreira neste PC.</p>' : '';
    const kindBtn = (k, label) => `<button class="btn rlo-sm ${pick.kind === k ? 'primary' : 'ghost'}" data-act="bots-kind" data-kind="${k}">${label}</button>`;
    const form = custom ? `
      <label class="field"><span>Nome do time</span><input data-key="bots-name" value="${esc(pick.name)}" maxlength="24" /></label>
      <div class="rlo-bots-colors"><label class="field"><span>Cor 1</span><input type="color" data-key="bots-c1" value="${esc(pick.c1)}" /></label>
        <label class="field"><span>Cor 2</span><input type="color" data-key="bots-c2" value="${esc(pick.c2)}" /></label></div>
      ${[0, 1, 2].map((i) => `<label class="field"><span>Bot ${i + 1}</span><select data-key="bots-p${i}">${playerOptions(i)}</select></label>`).join('')}
      ${chosen.length === 3 && new Set(chosen).size < 3 ? '<p class="doc-intro rlo-warn">Escolha 3 jogadores diferentes.</p>' : ''}`
      : `<label class="field"><span>Time</span><select data-key="bots-team">${teamOptions}</select></label>`;
    return `<section class="doc-section"><h2 class="doc-section-title">Contra bots</h2>
      <p class="doc-intro">Você${friends.length ? ` e ${friends.map((p) => esc(p.human.handle)).join(' e ')}` : ''} contra três bots do modo carreira na dificuldade máxima (Ultimate), cada um com a nota dele: um time da carreira ou um time que você monta com quaisquer jogadores (Zen, yANXNZ…). Para jogar em três humanos, ponha dois amigos do elenco como titulares (aba Amigos, em Meu clube); eles entram direto na sua partida (Radmin VPN ou LAN).</p>
      ${note}
      ${pool.length ? `<div class="doc-actions">${kindBtn('team', 'Time da carreira')}${kindBtn('custom', 'Time personalizado')}</div>
      ${form}
      ${ratingsHtml()}
      <label class="field"><span>Série</span><select data-key="bots-bo">
        <option value="1"${sel(pick.bo, 1)}>Partida única</option><option value="3"${sel(pick.bo, 3)}>MD3 (melhor de 3)</option><option value="5"${sel(pick.bo, 5)}>MD5 (melhor de 5)</option><option value="7"${sel(pick.bo, 7)}>MD7 (melhor de 7)</option></select></label>
      <div class="doc-actions"><button class="btn primary" data-act="bots-start" ${st.busy || busy || !ready ? 'disabled' : ''}>Jogar contra bots</button></div>
      ${busy ? '<p class="doc-intro">Você já tem uma partida contra bots aberta (veja em Abertas).</p>' : ''}` : ''}
    </section>`;
  }

  function scrimsHtml() {
    const open = onlineScrims().filter((s) => ['invited', 'live', 'disputed'].includes(s.status));
    const done = onlineScrims().filter((s) => s.status === 'done');
    return `<div class="rlo-pane">
      <p class="doc-intro">Scrims 3v3 contra amigos, com o elenco do seu clube online. Convide pelo ícone de amigos (canto superior direito) ou pela lista ao lado.</p>
      ${botsHtml()}
      <section class="doc-section"><h2 class="doc-section-title">Abertas</h2>${open.length ? open.map(scrimHtml).join('') : '<p class="doc-intro">Nenhuma scrim aberta.</p>'}</section>
      <section class="doc-section"><h2 class="doc-section-title">Histórico</h2>${done.length ? done.map(resultHtml).join('') : '<p class="doc-intro">Sem resultados ainda.</p>'}</section>
    </div>`;
  }

  function vs(s) {
    const side = (club, u) => (club ? `${esc(club.name)} <small>(${club.bots ? 'bots' : esc(u.handle)})</small>` : esc(u.handle));
    return `<b>${side(s.hostClub, s.host)}</b> vs <b>${side(s.guestClub, s.guest)}</b>`;
  }

  // Each side's starting three, with synchronized human nicknames & offline career titles ("tags").
  function lineups(s) {
    const three = (club, owner) => {
      if (!club) return '';
      const byId = new Map(club.players.map((p) => [p.id, p]));
      const ids = [...new Set([club.me, ...club.lineup])].slice(0, 3);
      return ids.map((id) => byId.get(id)).filter(Boolean).map((p) => {
        const isOwner = !club.bots && p.id === club.me && owner;
        const humanLabel = p.human ? p.human.handle : (isOwner ? owner.handle : null);
        const title = p.title?.display || (isOwner ? owner.title?.display : null);
        return `<span class="rlo-lp">${esc(p.name)}${club.bots ? ` <small>${Number(p.rating) || ''}</small>` : ''}${humanLabel ? ` <small class="rlo-human">(${esc(humanLabel)})</small>` : ''}${title ? ` <span class="rlo-tag">${esc(title)}</span>` : ''}</span>`;
      }).join('');
    };
    return `<div class="rlo-lineups"><div>${three(s.hostClub, s.host)}</div><div>${three(s.guestClub, s.guest)}</div></div>`;
  }

  // ---------- Carreira Online ----------
  const careerClub = (L, key) => L?.clubs.find((c) => c.key === key) || null;
  const careerFixtures = (L) => (L ? [...L.league.flat(), ...L.playoffs.flat()] : []);
  // This user's club's games (all of them), and whether one can be started now.
  const careerMine = (L) => (L?.mine ? careerFixtures(L).filter((x) => x.home === L.mine || x.away === L.mine) : []);
  function careerPlayable(x) {
    const L = st.career;
    if (!L || !L.myOwn || x.status !== 'pending' || !x.people || x.day > L.day) return false;
    if (L.status === 'season') return x.stage === 'league';
    if (L.status === 'playoffs') return L.playoffs[L.playoffs.length - 1].some((y) => y.id === x.id);
    return false;
  }
  const FORMAT_INFO = {
    quick: 'Rápido: liga em jogo único, semifinal e final MD3.',
    shortened: 'Atual: liga MD3, semifinal MD5 e final MD7.',
    authentic: 'Autêntico: liga MD5, semifinal e final MD7.',
  };
  const FORMAT_SHORT = { quick: 'Rápido', shortened: 'Atual', authentic: 'Autêntico' };
  // Series lengths per format (league, semifinal, final), as the room server plays them.
  const FORMAT_SERIES = { quick: [1, 3, 3], shortened: [3, 5, 7], authentic: [5, 7, 7] };
  const STAGE_NAME = { league: 'Liga', semi: 'Semifinal', final: 'Final' };
  const BOT_COUNTS = [3, 5, 7, 9, 11, 15];
  const md = (n) => (Number(n) === 1 ? 'jogo único' : `MD${n}`);
  const roomName = () => (st.room?.at ? st.room.at.replace(/^https?:\/\//, '') : '');

  // A club's crest the way the Hub draws one: its real crest (fetched once per league),
  // else the hexagon in its colours with its tag.
  const isImg = (u) => typeof u === 'string' && /^data:image\//.test(u);
  function ccLogo(L, c) {
    const k = `${L.id}:${c.key}`;
    if (!(k in st.ccLogos)) {
      st.ccLogos[k] = null;
      if (c.hasLogo) call('career.logo', { key: c.key }).then((logo) => { if (isImg(logo)) { st.ccLogos[k] = logo; render(); } }).catch(() => {});
    }
    return st.ccLogos[k];
  }
  function ccCrest(L, c, size = '') {
    if (!c) return `<div class="crest crest-tbd ${size}"><span class="tbd-q">?</span></div>`;
    const logo = L ? ccLogo(L, c) : null;
    return logo ? `<div class="crest logo ${size}"><img src="${esc(logo)}" alt="${esc(c.abbrev)}"></div>`
      : `<div class="crest ${size}" style="background:${esc(c.colors?.[0] || '#2a3342')};color:${esc(c.colors?.[1] || '#fff')}">${esc(c.abbrev)}</div>`;
  }
  // The user's own online club crest (before joining a league).
  function myClubLogo() {
    if (st.ccMyLogo === undefined && st.club?.hasLogo && st.user) {
      st.ccMyLogo = null;
      call('club.logo', { userId: st.user.id }).then((logo) => { if (isImg(logo)) { st.ccMyLogo = logo; render(); } }).catch(() => {});
    }
    return st.ccMyLogo || null;
  }
  // Five stars from the starting three's overall, in halves, like the club pick of a new career.
  function ccStars(avg) {
    const v = Math.max(0.5, Math.min(5, Math.round(((avg - 45) / 50) * 10) / 2));
    return `<div class="pre-stars">${[1, 2, 3, 4, 5].map((i) => `<span class="pre-star ${v >= i ? 'on' : v >= i - 0.5 ? 'half' : ''}">&#9733;</span>`).join('')}</div>`;
  }
  const chip = (on, act, data, label, disabled = false) => `<button class="pick-league-chip${on ? ' on' : ''}" data-act="${act}" ${data} aria-pressed="${on}"${disabled ? ' disabled' : ''}>${label}</button>`;

  // The career saves (newest first) and the one whose team the user takes into the league.
  const ccSaves = () => (Array.isArray(st.saves) ? st.saves : []);
  const ccSave = () => ccSaves().find((x) => x.file === st.cf.save) || ccSaves()[0] || null;
  // The save's team as main.js sends it to the room: VOCÊ and the starters first, up to five.
  function saveTeam(sv) {
    const byName = new Map(sv.roster.map((p) => [p.name, p]));
    const order = [...new Set([...(sv.me ? [sv.me] : []), ...sv.lineup, ...sv.roster.map((p) => p.name)])].filter((n) => byName.has(n)).slice(0, 5);
    const players = order.map((n, i) => ({ ...byName.get(n), id: i + 1 }));
    const id = (n) => players.find((p) => p.name === n)?.id;
    const lineup = sv.lineup.map(id).filter(Boolean).slice(0, 3);
    for (const p of players) if (lineup.length < 3 && !lineup.includes(p.id)) lineup.push(p.id);
    return {
      name: sv.team || sv.save, abbrev: sv.abbrev || String(sv.team || '').slice(0, 3).toUpperCase(),
      colors: sv.colors?.length >= 2 ? sv.colors : ['#1f6feb', '#ffffff'], players, lineup, me: id(sv.me) || players[0]?.id, logo: isImg(sv.logo) ? sv.logo : null,
    };
  }
  // The career teams of that save (the bots of a new league), read once per save.
  function loadCcTeams(sv) {
    if (st.ccTeams?.file === sv.file) return;
    st.ccTeams = { file: sv.file, data: 'loading' };
    const mine = (d) => { if (st.ccTeams?.file === sv.file) st.ccTeams.data = d; };
    api('botTeams', { save: sv.file }).then(mine, (e) => mine({ error: e.message })).then(render);
  }
  const ccTeamList = () => (Array.isArray(st.ccTeams?.data?.teams) && st.ccTeams.file === ccSave()?.file ? st.ccTeams.data.teams : []);

  // The player the user takes into the league: his career player or a new one.
  const careerPlayerArg = () => (st.cf.pmode === 'new' ? { mode: 'new', name: st.cf.pname.trim(), nation: st.cf.pnation.trim() } : { mode: 'save' });
  const ccRegion = (regions) => (regions.includes(st.cf.region) ? st.cf.region : regions.includes('sam') ? 'sam' : regions[0] || '');
  // The bot clubs career.create would take: the region's strongest, as main.js picks them.
  const ccRivals = (teams, region, count) => teams.filter((t) => t.region === region)
    .map((t) => ({ ...t, s: t.players.reduce((a, p) => a + p.rating, 0) })).sort((a, b) => b.s - a.s).slice(0, count);

  // Creating a league, or entering one: the club pick of a new career - region and club on
  // the left, the league in the middle, the starting three on the right.
  function careerPickHtml(L) {
    const join = !!L;
    const cf = st.cf;
    const save = ccSave();
    if (!join && save) setTimeout(() => loadCcTeams(save), 0);
    const bt = st.ccTeams?.file === save?.file ? st.ccTeams.data : null;
    const teams = ccTeamList();
    const regions = [...new Set(teams.map((t) => t.region))];
    const region = ccRegion(regions);
    const inRegion = teams.filter((t) => t.region === region).length;
    const count = Math.min(Number(cf.count) || 7, inRegion || Number(cf.count) || 7);
    const rivals = join ? [] : ccRivals(teams, region, count);
    const club = saveTeam(save);
    const byId = new Map(club.players.map((p) => [p.id, p]));
    const starters = [...new Set([club.me, ...club.lineup])].slice(0, 3).map((id) => byId.get(id)).filter(Boolean)
      .map((p) => (p.id === club.me && cf.pmode === 'new' ? { name: cf.pname.trim() || 'Jogador novo', rating: 60, nation: cf.pnation.trim(), fresh: true } : p));
    const avg = starters.reduce((a, p) => a + (Number(p.rating) || 0), 0) / Math.max(1, starters.length);
    const me = byId.get(club.me);
    const logo = club.logo;
    const fmt = join ? L.format.id : cf.format;
    const series = FORMAT_SERIES[fmt] || FORMAT_SERIES.shortened;
    const arrow = (dir, step, label) => `<button class="pick-arrow ${dir}" data-act="cf-region" data-step="${step}" aria-label="${label}">${dir === 'l' ? '&#9664;' : '&#9654;'}</button>`;
    const man = (p) => `<div class="pre-man">${face(p.name, 'pre-man-face')}<div class="pre-man-name">${esc(p.name)}</div>
      <div class="pre-man-age">Overall ${Number(p.rating) || '–'}${p.fresh ? ' · novo' : ''}</div><div class="pre-man-nat">${p.human ? esc(p.human.handle) : esc(p.nation || '')}</div></div>`;
    const names = join ? L.clubs.map((c) => c.name) : rivals.map((t) => t.name);
    const where = roomName()
      ? `Na sala do amigo <b>${esc(roomName())}</b>: ela anda quando o Hub dele está aberto.${join ? '' : ' Para ficar com você, volte para a sua sala (aba Online, Sala) antes de criar.'}`
      : join ? `Na sala de <b>${esc(L.owner.handle)}</b>, que criou a liga.` : 'Na <b>sua sala</b>: os amigos entram nela (aba Online, Sala) e se inscrevem aqui. Ela anda quando o seu Hub está aberto.';
    const loading = !join && (bt === 'loading' || !bt);
    const error = !join && bt?.error;
    const blocked = st.busy || (!join && !rivals.length) || (cf.pmode === 'new' && cf.pname.trim().length < 2);
    return `<div class="pre pick rlo-cc-pick">
      <div class="pick-left">
        <div class="pick-region">
          ${join ? '' : arrow('l', -1, 'Região anterior')}
          <div class="pick-region-k">${join ? 'Carreira Online' : 'Bots da região'}</div>
          <div class="rlo-cc-region">${join ? esc(L.name) : loading ? 'Lendo…' : esc(REGIONS[region] || region.toUpperCase() || '—')}</div>
          ${join ? '' : arrow('r', 1, 'Próxima região')}
        </div>
        <div class="pick-club">
          ${logo ? `<img class="pick-crest" src="${esc(logo)}" alt="">` : `<div class="crest pick-hex" style="background:${esc(club.colors?.[0] || '#2a3342')};color:${esc(club.colors?.[1] || '#fff')}">${esc(club.abbrev)}</div>`}
          <div class="pick-club-name">${esc(club.name)}</div>
          ${ccStars(avg)}
          <div class="rlo-cc-save"><div class="pick-league-k">Time do save</div>
            <select class="pre-select rlo-cc-input" data-key="cf-save">${ccSaves().map((x) => `<option value="${esc(x.file)}"${x.file === save.file ? ' selected' : ''}>${esc(x.save)} · ${esc(x.team)} (${x.mode === 'player' ? 'jogador' : 'técnico'})</option>`).join('')}</select></div>
        </div>
        <div class="pick-league">
          <div class="pick-league-k">Séries</div>
          <div class="rlo-cc-chips">${join ? chip(true, 'noop', '', esc(FORMAT_SHORT[fmt]))
            : Object.keys(FORMAT_SERIES).map((k) => chip(cf.format === k, 'cf-set', `data-k="format" data-v="${k}"`, esc(FORMAT_SHORT[k]))).join('')}</div>
        </div>
      </div>
      <div class="pick-mid">
        <div class="pick-h">${join ? 'Inscrever<br>o seu clube' : 'Sua Carreira<br>Online'}</div>
        <div class="pre-exp"><div class="pre-exp-k">Nome da liga</div>
          ${join ? `<div class="rlo-cc-note"><b>${esc(L.name)}</b>, criada por ${esc(L.owner.handle)}</div>` : `<input class="pre-select rlo-cc-input" data-key="cf-name" value="${esc(cf.name)}" maxlength="32" />`}</div>
        ${join ? '' : `<div class="pre-exp"><div class="pre-exp-k">Times de bots</div>
          <div class="rlo-cc-chips">${BOT_COUNTS.map((n) => chip(String(cf.count) === String(n), 'cf-set', `data-k="count" data-v="${n}"`, n, inRegion > 0 && n > inRegion)).join('')}</div></div>`}
        <div class="pre-exp"><div class="pre-exp-k">${join ? `Clubes inscritos (${L.clubs.length})` : 'Rivais de bots'}</div>
          <div class="rlo-cc-note">${error ? `<span class="rlo-warn">${esc(error)}</span>` : names.length ? names.map(esc).join(' · ') : loading ? 'Lendo os times da sua carreira…' : 'Nenhum time nesta região.'}</div></div>
        <div class="pre-exp"><div class="pre-exp-k">Séries</div>
          <div class="pre-exp-v high"><span class="pre-exp-n">${series[0]}</span>Liga ${md(series[0])}</div>
          <div class="pre-exp-v mid"><span class="pre-exp-n">${series[1]}</span>Semifinal ${md(series[1])}</div>
          <div class="pre-exp-v low"><span class="pre-exp-n">${series[2]}</span>Final ${md(series[2])}</div></div>
        <div class="pre-exp"><div class="pre-exp-k">Onde fica</div><div class="rlo-cc-note">${where}</div></div>
      </div>
      <div class="pick-right">
        <div class="pick-squad">
          <div class="pick-club-title">${esc(club.name)}</div>
          <div class="pick-squad-k">Seus titulares</div>
          <div class="pick-lineup">${starters.map(man).join('')}</div>
          <div class="rlo-cc-chips center">${chip(cf.pmode !== 'new', 'cf-pmode', 'data-mode="save"', `Meu jogador da carreira${me ? ` (${esc(me.name)}, ${Number(me.rating) || ''})` : ''}`)}${chip(cf.pmode === 'new', 'cf-pmode', 'data-mode="new"', 'Criar um novo')}</div>
          ${cf.pmode === 'new' ? `<div class="rlo-cc-newp"><input class="pre-select" data-key="cf-pname" value="${esc(cf.pname)}" maxlength="24" placeholder="Nome do jogador" />
            <input class="pre-select" data-key="cf-pnation" value="${esc(cf.pnation)}" maxlength="24" placeholder="País (ex: Brasil)" /></div>
            <div class="rlo-cc-note">Um jogador novo começa com overall 60, como numa carreira nova.</div>` : ''}
        </div>
        <div class="pick-money">
          <div class="pick-money-one"><div class="pick-money-k">Clubes</div><div class="pick-money-v">${join ? L.clubs.length + 1 : rivals.length + 1}</div></div>
          <div class="pick-coin">VS</div>
          <div class="pick-money-one"><div class="pick-money-k">Rodadas</div><div class="pick-money-v">${Math.max(1, (join ? L.clubs.length + 1 : rivals.length + 1) - 1 + ((join ? L.clubs.length + 1 : rivals.length + 1) % 2))}</div></div>
        </div>
      </div>
      <div class="pick-foot">
        <button class="btn ghost" data-act="open-tab">Aba Online</button>
        <span class="rlo-cc-foot">Todo mundo joga contra todo mundo; os ${(join ? L.clubs.length + 1 : rivals.length + 1) >= 4 ? 'quatro' : 'dois'} melhores vão para os playoffs.</span>
        <button class="btn primary" data-act="${join ? 'career-join' : 'career-create'}"${blocked ? ' disabled' : ''}>${join ? `Inscrever ${esc(club.name)}` : 'Criar a Carreira Online'}</button>
      </div>
    </div>`;
  }

  // What a game needs from this user now: its result, a button, or who it waits for.
  function careerFxAction(L, x) {
    const mine = x.home === L.mine || x.away === L.mine;
    const scrim = x.scrimId ? st.scrims.find((s) => s.id === x.scrimId) : null;
    if (x.status === 'done') return `<span class="rlo-cc-done">${x.homeWins} x ${x.awayWins}${x.simulated ? ' · simulado' : ''}</span>`;
    if (x.status === 'live') {
      if (scrim?.status === 'invited' && scrim.role === 'guest') return `<button class="btn sm primary" data-act="scrim-accept" data-id="${scrim.id}">Aceitar e jogar</button><button class="btn sm ghost" data-act="scrim-decline" data-id="${scrim.id}">Agora não</button>`;
      if (scrim?.status === 'invited') return '<span>Esperando o adversário aceitar…</span>';
      return `<span>Em andamento</span>${mine && scrim ? `<button class="btn sm ghost" data-act="career-watch" data-id="${scrim.id}">Ver partida</button>` : ''}`;
    }
    if (mine && careerPlayable(x)) {
      const other = careerClub(L, x.home === L.mine ? x.away : x.home);
      if (x.simAsk && x.simAsk !== L.mine) {
        return `<span>${esc(other?.name)} quer simular</span><button class="btn sm primary" data-act="cc-sim-yes" data-id="${x.id}">Simular</button><button class="btn sm ghost" data-act="cc-sim-no" data-id="${x.id}">Não, jogar</button>`;
      }
      const sim = x.simAsk === L.mine ? '<span>Esperando o outro clube aceitar simular…</span>'
        : `<button class="btn sm ghost" data-act="cc-sim" data-id="${x.id}" title="${other?.kind === 'bot' ? 'Simula agora, pelas notas' : 'O dono do outro clube precisa aceitar'}">Simular</button>`;
      return `<button class="btn sm primary" data-act="career-play" data-id="${x.id}">Jogar</button>${sim}`;
    }
    if (mine && !L.myOwn && x.people) return '<span>O dono do clube começa</span>';
    if (x.status === 'pending' && x.day > L.day) return `<span>Dia ${x.day}</span>`;
    return `<span>${x.people ? 'A jogar' : 'Simulado no fim do dia'}</span>`;
  }
  const fxTag = (x) => `${x.day ? `Dia ${x.day} · ` : ''}${STAGE_NAME[x.stage]}${x.stage === 'league' ? ` · Rodada ${x.round}` : ''} · ${md(x.bestOf)}${x.attempts && x.status !== 'done' ? ` · ${x.attempts + 1}ª tentativa` : ''}`;

  // One game as the Hub's bracket draws a match: two bars, the score boxes, then its state.
  function careerMatchHtml(L, x, letter) {
    const done = x.status === 'done';
    const side = (key, cls, wins, won) => {
      const c = careerClub(L, key);
      return `<div class="brk-side ${cls}${key && key === L.mine ? ' mine' : ''}${won ? ' won' : ''}${c ? '' : ' tbd'}"><span class="brk-crest">${ccCrest(L, c, 'small')}</span>
        <span class="brk-name">${c ? esc(c.name) : 'A definir'}</span><span class="brk-score">${done || x.status === 'live' ? wins : '–'}</span></div>`;
    };
    return `<div class="rlo-cc-m"><div class="brk-match"><div class="brk-letter">${esc(letter)}</div><div class="brk-sides">
      ${side(x.home, 'one', x.homeWins, done && x.homeWins > x.awayWins)}${side(x.away, 'two', x.awayWins, done && x.awayWins > x.homeWins)}</div></div>
      <div class="rlo-cc-m-foot"><span>${esc(fxTag(x))}</span><span class="rlo-cc-m-act">${careerFxAction(L, x)}</span></div></div>`;
  }

  function careerTableHtml(L, big = false) {
    if (!L.table.length) return `<div class="notif-empty">A tabela aparece quando a temporada começar. ${L.clubs.length} clube(s) inscrito(s).</div>`;
    const spots = L.clubs.length >= 4 ? 4 : 2;
    const sign = (n) => (n > 0 ? `+${n}` : `${n}`);
    return `<div class="wct-list rlo-cc-table${big ? ' big' : ''}"><div class="wct-row rlo-cc-trow head"><span>#</span><span></span><span>Clube</span><span>J</span><span>V</span><span>D</span>${big ? '<span>Jogos</span>' : ''}<span>Saldo</span></div>
      ${L.table.map((r, i) => { const c = careerClub(L, r.key); return `<div class="wct-row rlo-cc-trow${r.key === L.mine ? ' me' : ''}${i < spots ? ' up' : ''}">
        <span class="wct-rank">${i + 1}</span>${ccCrest(L, c, 'small')}<span class="wct-nation">${esc(c.name)}${c.kind === 'human' ? ` <small>${c.humans.map((h) => esc(h.handle)).join(', ')}</small>` : ''}</span>
        <span>${r.played}</span><span class="wct-pts">${r.wins}</span><span>${r.losses}</span>${big ? `<span>${r.gamesWon}-${r.gamesLost}</span>` : ''}<span>${sign(r.gamesWon - r.gamesLost)}</span></div>`; }).join('')}</div>
      <div class="rlo-cc-legend">Os ${spots} primeiros vão para os playoffs. Desempate: vitórias, saldo de jogos, jogos vencidos.</div>`;
  }

  // The standings enlarged, in a window over the page, with the same tabs.
  function careerBigHtml(L) {
    const views = { table: ['Tabela', (x) => careerTableHtml(x, true)], playoffs: ['Playoffs', careerPlayoffsHtml], rounds: ['Rodadas', careerRoundsHtml], clubs: ['Clubes', careerClubsHtml] };
    const sv = views[st.ccView] ? st.ccView : 'table';
    return `<div class="card fifa rlo-modal-card rlo-cc-bigcard"><div class="card-h">Classificação · ${esc(L.name)}<span class="card-meta">${L.status === 'signup' ? '' : `Dia ${L.day}`}</span>
        <button class="btn ghost rlo-sm rlo-x" data-act="cc-big-close">✕</button></div>
      <div class="ptabs">${Object.entries(views).map(([k, [label]]) => `<button type="button" class="ptab${sv === k ? ' active' : ''}" data-act="cc-view" data-v="${k}">${label}</button>`).join('')}</div>
      <div class="card-b">${views[sv][1](L)}</div></div>`;
  }

  function careerPlayoffsHtml(L) {
    if (!L.playoffs.length) {
      const left = L.status === 'signup' ? 'depois da temporada' : L.leagueLeft ? `quando os ${L.leagueLeft} jogo(s) da liga que faltam acabarem` : 'logo';
      return `<div class="notif-empty">Os playoffs começam ${left}: ${L.clubs.length >= 4 ? 'semifinais 1º x 4º e 2º x 3º, depois a final' : 'final entre os dois primeiros'}.</div>`;
    }
    const champ = L.champion ? careerClub(L, L.champion) : null;
    const col = (title, body) => `<div class="rlo-cc-col"><div class="rlo-cc-col-h">${title}</div>${body}</div>`;
    return `<div class="rlo-cc-brk"><div class="gfx-title">Playoffs</div><div class="gfx-event">${esc(L.name)}</div>
      <div class="rlo-cc-brk-cols">${L.playoffs.map((r) => col(STAGE_NAME[r[0].stage] === 'Semifinal' ? 'Semifinais' : 'Grande final', r.map((x, i) => careerMatchHtml(L, x, `${STAGE_NAME[x.stage]} ${r.length > 1 ? i + 1 : ''}`)).join(''))).join('')}
      ${col('Campeão', `<div class="rlo-cc-champ-slot">${ccCrest(L, champ, 'big')}<div class="nm-name">${champ ? esc(champ.name) : 'A definir'}</div></div>`)}</div></div>`;
  }

  function careerClubsHtml(L) {
    return `<div class="rlo-cc-clubs">${L.clubs.map((c) => `<div class="rlo-cc-club${c.key === L.mine ? ' mine' : ''}">${ccCrest(L, c)}
      <div><div class="rlo-cc-club-name">${esc(c.name)}</div><div class="msg-date">${c.kind === 'bot' ? 'Bots' : c.humans.map((h) => esc(h.handle)).join(', ')}</div>
      <ul>${c.starters.map((p) => `<li>${esc(p.name)} <b>${p.human ? esc(p.human) : p.rating}</b>${p.title?.display ? ` <span class="rlo-tag">${esc(p.title.display)}</span>` : ''}</li>`).join('')}</ul></div></div>`).join('')}</div>`;
  }

  function careerRoundsHtml(L) {
    if (!L.league.length) return '<div class="notif-empty">O calendário sai quando a temporada começar.</div>';
    return `<div class="rlo-cc-rounds">${L.league.map((r, i) => `<div class="rlo-cc-col${i + 1 === L.round && L.status === 'season' ? ' now' : ''}"><div class="rlo-cc-col-h">Rodada ${i + 1}</div>
      ${r.map((x, j) => careerMatchHtml(L, x, `Jogo ${j + 1}`)).join('')}</div>`).join('')}</div>`;
  }

  // The league once the user is in it: the Hub's home screen - the rounds where the days
  // are, this club's games and its next one, and the standings with their tabs.
  function careerHomeHtml(L) {
    const owner = L.isOwner;
    const mine = careerMine(L);
    const champion = L.champion ? careerClub(L, L.champion) : null;
    const opp = (x) => careerClub(L, x.home === L.mine ? x.away : x.home);
    const won = (x) => (x.home === L.mine ? x.homeWins > x.awayWins : x.awayWins > x.homeWins);

    // The days of the Advance card: today and the four after it, with this club's games.
    let days;
    if (L.status === 'signup') {
      days = L.clubs.slice(0, 5).map((c, i) => `<div class="adv-day${c.key === L.mine ? ' today' : ''}"><div class="adv-dow">${c.kind === 'bot' ? 'Bots' : 'Clube'}</div>
        <div class="adv-num">${i + 1}</div><div class="adv-vs">${ccCrest(L, c)}</div></div>`);
      if (L.clubs.length > 5) days[4] = `<div class="adv-day"><div class="adv-dow">E mais</div><div class="adv-num">+${L.clubs.length - 4}</div><div class="adv-vs empty"></div></div>`;
    } else {
      days = [0, 1, 2, 3, 4].map((i) => {
        const d = L.day + i;
        const x = mine.find((y) => y.day === d) || (i === 0 ? mine.find((y) => y.status !== 'done' && y.day < d && careerPlayable(y)) : null);
        const res = x && x.status === 'done' ? `<span class="rlo-cc-res ${won(x) ? 'w' : 'l'}">${won(x) ? 'V' : 'D'} ${Math.max(x.homeWins, x.awayWins)}-${Math.min(x.homeWins, x.awayWins)}</span>` : '';
        return `<div class="adv-day${i === 0 ? ' today' : ''}${x ? ' match' : ''}"><div class="adv-dow">${i === 0 ? 'Hoje' : 'Dia'}</div><div class="adv-num">${d}</div>
          <div class="adv-vs${x ? '' : ' empty'}">${x ? ccCrest(L, opp(x)) : ''}${res}</div></div>`;
      });
    }
    const stage = L.status === 'signup' ? 'Inscrições abertas' : L.status === 'season' ? (L.round <= L.rounds ? `Rodada ${L.round} de ${L.rounds}` : 'Fim da liga') : L.status === 'playoffs' ? 'Playoffs' : 'Temporada encerrada';
    const canDay = ['season', 'playoffs'].includes(L.status) && L.myOwn;
    const adv = `<div class="card fifa adv-card rlo-cc-adv${canDay ? ' clickable' : ''}"${canDay ? ' data-act="cc-day" role="button" tabindex="0" title="Avançar um dia"' : ''}>
      <div class="card-h">${canDay ? 'Avançar' : esc(stage)}<span class="card-meta">${L.status === 'signup' ? `${esc(L.name)} · ${esc(FORMAT_SHORT[L.format.id])}` : `Dia ${L.day} · ${esc(stage)}`}</span></div>
      <div class="card-b"><div class="adv-week">${days.join('')}</div>
        ${canDay && L.due?.length ? '<div class="rlo-cc-legend">Hoje tem jogo com gente: jogue ou simule para passar o dia.</div>' : ''}</div></div>`;

    // This club's games, with their tabs, like the inbox card.
    const lists = {
      now: mine.filter((x) => careerPlayable(x) || x.status === 'live'),
      retry: mine.filter((x) => x.attempts && x.status !== 'done'),
      all: mine,
    };
    const gv = lists[st.ccGames] ? st.ccGames : 'now';
    const ptab = (v, label, act, cur) => `<button type="button" class="ptab${cur === v ? ' active' : ''}" data-act="${act}" data-v="${v}">${label}</button>`;
    const games = `<div class="card fifa rlo-cc-gamescard"><div class="card-h">Seus jogos<span class="card-meta">${lists.now.length ? `${lists.now.length} para agora` : ''}</span></div>
      <div class="ptabs">${ptab('now', 'Agora', 'cc-games', gv)}${ptab('retry', 'Outra tentativa', 'cc-games', gv)}${ptab('all', 'Todos', 'cc-games', gv)}</div>
      <div class="card-b"><div class="rlo-cc-games">${lists[gv].length ? lists[gv].map((x) => `<div class="msg compact rlo-cc-msg${careerPlayable(x) || x.status === 'live' ? ' unread' : ''}">
        <div class="msg-date">${esc(fxTag(x))}</div><div class="msg-title">${esc(careerClub(L, x.home)?.name)} x ${esc(careerClub(L, x.away)?.name)}</div>
        <div class="rlo-cc-msg-act">${careerFxAction(L, x)}</div></div>`).join('')
        : `<div class="notif-empty">${L.status === 'signup' ? 'Os jogos saem quando a temporada começar.' : gv === 'now' ? (L.status === 'done' ? 'A temporada acabou.' : 'Nenhum jogo seu para agora. Esperando os outros jogos da rodada.') : 'Nada aqui.'}</div>`}</div>
        ${L.myOwn ? '' : '<div class="rlo-cc-legend">Quem começa os jogos é o dono do clube; você entra na partida dele.</div>'}
        ${L.roster ? '<button class="btn ghost rlo-cc-wide" data-act="cc-roster">Editar elenco</button>' : ''}</div></div>`;

    // The next game, as the Season tab's match tile; the champion once it is over.
    const next = lists.now[0] || mine.find((x) => x.status !== 'done') || null;
    const nm = champion
      ? `<div class="nm-big rlo-cc-champ"><div class="nm-round">Campeão</div><div class="nm-date">${esc(L.name)}</div>
          <div class="nm-teams"><div class="nm-side">${ccCrest(L, champion, 'big')}<div class="nm-name">${esc(champion.name)}</div></div></div></div>`
      : `<div class="nm-big"><div class="nm-round">Próximo jogo</div><div class="nm-date">${next ? esc(fxTag(next)) : L.status === 'signup' ? 'Esperando a temporada começar' : 'Aguardando a próxima rodada'}</div>
          <div class="nm-teams"><div class="nm-side">${ccCrest(L, careerClub(L, next ? next.home : L.mine), 'big')}<div class="nm-name">${esc(careerClub(L, next ? next.home : L.mine)?.name || '')}</div></div>
          <div class="nm-v">V</div><div class="nm-side">${ccCrest(L, next ? careerClub(L, next.away) : null, 'big')}<div class="nm-name">${next ? esc(careerClub(L, next.away)?.name) : 'Por decidir'}</div></div></div>
          ${next ? `<div class="rlo-cc-nm-act">${careerFxAction(L, next)}</div>` : ''}</div>`;
    const match = `<div class="card fifa rlo-cc-next"><div class="card-h">Partidos</div><div class="card-b">${nm}</div></div>`;

    // Standings, with the Hub's tabs.
    const views = { table: [esc(L.name), careerTableHtml], playoffs: ['Playoffs', careerPlayoffsHtml], rounds: ['Rodadas', careerRoundsHtml], clubs: ['Clubes', careerClubsHtml] };
    const sv = views[st.ccView] ? st.ccView : 'table';
    const stand = `<div class="card fifa stand-card rlo-cc-stand"><div class="card-h clickable" data-act="cc-big" role="button" tabindex="0" title="Ver a classificação maior">Classificação<span class="card-meta">Ampliar ↗</span></div>
      <div class="ptabs">${Object.entries(views).map(([k, [label]]) => ptab(k, label, 'cc-view', sv)).join('')}</div>
      <div class="card-b">${views[sv][1](L)}</div></div>`;

    // The league itself, and what its owner can do.
    const canForce = owner && L.status === 'season' && L.due?.length > 0;
    const facts = [
      `Criada por <b>${esc(L.owner.handle)}</b>${roomName() ? `, na sala <b>${esc(roomName())}</b>` : owner ? ', na sua sala' : ''}.`,
      esc(FORMAT_INFO[L.format.id]),
      L.status === 'signup' ? (owner ? `${L.clubs.length < 3 ? 'A liga precisa de pelo menos 3 clubes. ' : ''}Depois de começar, ninguém mais entra.` : 'Quem criou a liga começa a temporada quando todos tiverem entrado.') : '',
      ['season', 'playoffs'].includes(L.status) ? 'Uma rodada por semana. Clique em <b>Avançar</b> para passar o dia; um dia com jogo de gente só passa depois de jogado ou simulado. Simular contra bots é na hora; contra outro clube de gente, o dono dele precisa aceitar.' : '',
      canForce ? 'Você criou a liga: pode avançar deixando os jogos de hoje para outra tentativa (antes dos playoffs).' : '',
      L.status === 'season' && L.round > L.rounds && L.leagueLeft ? `Faltam ${L.leagueLeft} jogo(s) da liga para começar os playoffs.` : '',
    ].filter(Boolean);
    const buttons = [
      owner && L.status === 'signup' ? `<button class="btn primary" data-act="career-start"${L.clubs.length < 3 || st.busy ? ' disabled' : ''}>Começar a temporada</button>` : '',
      !owner && L.status === 'signup' && L.mine ? '<button class="btn ghost" data-act="career-leave">Sair da liga</button>' : '',
      canForce ? `<button class="btn ghost" data-act="cc-day-force"${st.busy ? ' disabled' : ''}>Avançar deixando os jogos de hoje para depois</button>` : '',
      owner ? `<button class="btn ghost" data-act="career-end">${L.status === 'done' ? 'Começar outra Carreira Online' : 'Encerrar a Carreira Online'}</button>` : '',
    ].filter(Boolean);
    const league = `<div class="card fifa rlo-cc-league"><div class="card-h">Liga<span class="card-meta">${L.clubs.length} clubes</span></div>
      <div class="card-b">${facts.map((f) => `<p class="rlo-cc-fact">${f}</p>`).join('')}${buttons.length ? `<div class="rlo-cc-buttons">${buttons.join('')}</div>` : ''}</div></div>`;

    // This club's games being played now, followed here and never in the Online tab.
    const live = careerScrims().filter((s) => ['live', 'disputed'].includes(s.status)).map(scrimHtml).join('');
    return `${live ? `<div class="rlo-cc-live">${live}</div>` : ''}<div class="grid-home rlo-cc-home"><div class="home-left">${adv}<div class="home-pair">${games}${match}</div></div>
      <div class="home-right">${stand}${league}</div></div>`;
  }

  // Editar elenco: the club's league roster (a copy of the save's team made at sign-up),
  // drawn as the career's own Elenco screen: the pitch with the three starters and the
  // bench beside it (drag to swap), the squad list (overall), and the week's training.
  // Each change is saved at once; it never touches the Online tab club or the save.
  const tier = (r) => (r >= 75 ? '' : r >= 65 ? 'silver' : 'bronze');
  const PITCH_CHROME = '<div class="pitch-half"></div><div class="pitch-d"></div><div class="pitch-box"></div><div class="pitch-six"></div><div class="pitch-spot"></div><div class="pitch-goal own"></div><div class="pitch-corner left"></div><div class="pitch-corner right"></div>';
  const HEX_ADD = '<svg viewBox="0 0 100 108" aria-hidden="true"><path d="M50 2 96 28v52L50 106 4 80V28z" fill="none" stroke="currentColor" stroke-width="5"/><circle cx="45" cy="42" r="13" fill="currentColor"/><path d="M22 78c0-13 10-22 23-22s23 9 23 22z" fill="currentColor"/><circle cx="72" cy="70" r="15" fill="currentColor"/><path d="M72 62v16M64 70h16" stroke="var(--bg, #111)" stroke-width="5"/></svg>';
  function ccPcard(p, i, cls) {
    const drag = !p.human && !p.me ? ` draggable="true" title="Arraste para trocar"` : '';
    const top = p.me ? '<span class="pc-rating you">VOCÊ</span>' : p.human ? '<span class="pc-rating">AMIGO</span>' : `<span class="pc-rating ${tier(p.rating)}">${p.rating}</span>`;
    return `<div class="pcard ${cls}" data-ccr-i="${i}"${drag}>
      <div class="pc-top">${top}</div>
      <div class="pc-body">${face(p.name, 'pc-face')}
        <div class="pc-lines"><div class="pc-name">${esc(p.name)}</div><div class="pc-sub">${esc(p.nation || '—')} &middot; ${p.rating}</div>
        ${p.title?.display ? `<div class="pc-sub pc-style">${esc(p.title.display)}</div>` : ''}</div></div></div>`;
  }
  function careerRosterHtml(L) {
    const players = L.roster.players;
    const me = L.clubs.find((c) => c.key === L.mine);
    const idx = (p) => players.indexOf(p);
    const view = ['list', 'train'].includes(st.ccRoster) ? st.ccRoster : 'pitch';
    const starters = [...players.filter((p) => p.starter && p.me), ...players.filter((p) => p.starter && !p.me)];
    const bench = players.filter((p) => !p.starter);
    const top3 = [...players].map((p) => p.rating).sort((a, b) => b - a).slice(0, 3);
    const ovr = Math.round(top3.reduce((a, r) => a + r, 0) / Math.max(1, top3.length));
    const t = L.roster.training;
    const filled = t.slots.filter(Boolean).length;
    let body;
    if (view === 'pitch') {
      const slots = [['diag-l', starters[0]], ['diag-r', starters[1]], ['back', starters[2]]].map(([k, p]) => `<div class="slot ${k}" data-slot="${k}">${p ? ccPcard(p, idx(p), 'on-pitch') : '<div class="pcard empty">Ninguém</div>'}</div>`).join('');
      body = `<div class="squad-pitch"><div class="bench-col"><div class="bench-head">Reservas</div>
          <div class="bench-list">${bench.length ? bench.map((p) => ccPcard(p, idx(p), 'on-bench')).join('') : '<div class="bench-empty">Sem reservas.</div>'}</div>
          ${bench.length ? '<div class="bench-hint">Arraste para o campo para trocar</div>' : ''}</div>
        <div class="pitch-wrap"><div class="pitch">${PITCH_CHROME}${slots}</div></div></div>`;
    } else if (view === 'list') {
      body = `<table class="std squad-table"><thead><tr><th class="l">Overall</th><th class="l">Jogador</th><th class="l">País</th><th class="l">Treino</th><th style="text-align:right;">Função</th></tr></thead><tbody>
        ${players.map((p, i) => `<tr class="squad-row">
          <td class="l">${p.human ? `<span class="rating-badge">${p.rating}</span>` : `<input class="rlo-ccr-ovr" data-key="ccr-${i}" type="number" min="1" max="99" value="${p.rating}" title="Overall nesta Carreira Online" />`}</td>
          <td class="l"><span class="pname">${esc(p.name)}</span>${p.me ? '<span class="tag-you">Você</span>' : ''}${p.human ? ` <span class="tag-you">${esc(p.human)}</span>` : ''}</td>
          <td class="l">${esc(p.nation || '—')}</td>
          <td class="l">${p.human ? '' : `<span class="rlo-trbar" title="${Math.round(p.progress * 100)}% do próximo ponto"><i style="width:${Math.round(p.progress * 100)}%"></i></span>`}</td>
          <td style="text-align:right;">${p.me || p.human ? `<span class="role-tag ${p.starter ? 'on' : ''}">${p.starter ? 'Titular' : 'Reserva'}</span>`
            : `<button type="button" class="role-tag rlo-role ${p.starter ? 'on' : ''}" data-act="ccr-starter" data-i="${i}" title="${p.starter ? 'Mandar para o banco' : 'Pôr entre os titulares'}">${p.starter ? 'Titular' : 'Reserva'}</button>`}</td></tr>`).join('')}
        </tbody></table>`;
    } else {
      const own = players.filter((p) => !p.human);
      const cells = t.slots.map((name, k) => {
        const p = own.find((x) => x.name === name);
        const picking = st.ccTrainPick === k;
        if (!p) return `<div class="tsq empty${picking ? ' picking' : ''}" data-act="cct-open" data-slot="${k}" role="button" tabindex="0">
          <div class="tsq-hex">${HEX_ADD}</div><div class="tsq-label">Adicionar jogador</div><div class="tsq-num">${k + 1}</div></div>`;
        const n = t.slots.filter((x) => x === name).length;
        return `<div class="tsq${picking ? ' picking' : ''}${p.rating >= 99 ? ' held' : ''}" data-act="cct-open" data-slot="${k}" role="button" tabindex="0">
          <div class="tsq-face">${face(p.name, 'tsq-photo')}</div><div class="tsq-name">${esc(p.name)}</div>
          <div class="tsq-rate"><span class="tr-lo">${p.rating}</span><span class="tr-bar"><i style="width:${Math.round(p.progress * 100)}%"></i></span><span class="tr-hi">${Math.min(99, p.rating + 1)}</span></div>
          <div class="tsq-sessions">${n} ${n === 1 ? 'sessão' : 'sessões'} por semana</div>
          ${p.rating >= 99 ? '<div class="tsq-held">Overall máximo</div>' : ''}
          <button class="tsq-clear" data-act="cct-clear" data-slot="${k}" title="Esvaziar esta sessão">&times;</button><div class="tsq-num">${k + 1}</div></div>`;
      }).join('');
      const choose = st.ccTrainPick == null ? '' : `<div class="tsq-choose"><div class="tsq-choose-h">Quem treina na sessão ${st.ccTrainPick + 1}?</div>
        <div class="tsq-choose-row">${own.map((p) => `<button class="tsq-opt${p.rating >= 99 ? ' held' : ''}" data-act="cct-set" data-slot="${st.ccTrainPick}" data-i="${idx(p)}">
          ${face(p.name, 'tsq-optface')}<span class="tsq-optname">${esc(p.name)}</span><span class="tsq-optrate">${p.rating}</span>${p.me ? '<span class="tsq-opttag">Você</span>' : ''}</button>`).join('')}</div>
        <button class="btn ghost sm" data-act="cct-cancel">Cancelar</button></div>`;
      const runLabel = t.ready ? 'Começar o treino' : t.daysLeft == null ? 'O treino começa com a temporada' : `Pronto em ${t.daysLeft} dia(s)`;
      body = `<div class="tsq-wrap"><div class="tsq-grid">${cells}</div>${choose}
        <div class="tsq-actions"><button class="tsq-act primary" data-act="cct-run"${t.ready && filled && !st.busy ? '' : ' disabled'}>${runLabel}</button>
          <button class="tsq-act" data-act="cct-clear-all"${filled && !st.busy ? '' : ' disabled'}>Limpar tudo</button></div></div>`;
    }
    const ptab = (v, label) => `<button class="ptab${view === v ? ' active' : ''}" data-act="ccr-view" data-v="${v}">${label}</button>`;
    const note = view === 'pitch' ? '<b class="good">Você está entre os três titulares.</b> Arraste um reserva para o campo para trocar os titulares.'
      : view === 'list' ? 'Mude o overall na coluna Overall e os titulares na coluna Função. Os bots dos seus jogos usam esse elenco.'
      : 'Cinco sessões por semana, como no modo carreira: cada sessão dá uma fração de ponto, menor quanto melhor o jogador. Você também pode treinar o seu jogador.';
    const panel = `<div class="panel"><div class="panel-head"><div class="panel-titles"><div class="panel-title">${esc(me?.name || 'Seu clube')}</div>
        <div class="panel-sub"><span class="stat-bit"><b>${ovr}</b> Geral</span><i class="stat-dot"></i><span class="stat-bit"><b>${players.length}</b> Jogadores</span><i class="stat-dot"></i>
          <span class="stat-bit"><b>${esc(L.name)}</b> Carreira Online</span>${L.status === 'signup' ? '' : `<i class="stat-dot"></i><span class="stat-bit"><b>Dia ${L.day}</b></span>`}</div></div>
        <div class="panel-meta"><button class="btn ghost sm" data-act="ccr-back">Voltar</button></div></div>
      <div class="panel-body"><div class="ptabs">${ptab('pitch', 'Escalação')}${ptab('list', 'Lista do elenco')}${ptab('train', 'Treino')}</div>${body}
        <div class="panel-note">${note} Não muda o clube da aba Online nem o seu save.</div></div></div>`;
    const tiles = `<div class="tile club-tile info"><div class="club-crest">${ccCrest(L, me, 'club')}</div><div class="club-name">${esc(me?.name || '')}</div><div class="club-league">${esc(L.name)}</div></div>
      <div class="tile tall clickable" data-act="ccr-view" data-v="train" role="button" tabindex="0"><div class="tile-text"><div class="tile-title">Treino</div>
        <div class="tile-desc">${t.ready ? `Cinco sessões prontas &middot; ${filled} de 5 preenchidas` : t.daysLeft == null ? 'Começa com a temporada' : `Próximas sessões em ${t.daysLeft} dia(s)`}</div></div><div class="tile-icon">&#9650;</div></div>`;
    return `<div class="fifa-screen rlo-cc-squad"><div class="fifa-main">${panel}</div><div class="fifa-tiles">${tiles}</div></div>`;
  }

  function careerPageHtml() {
    const gate = (title, sub, actions = '') => `<div class="rlo-cc-gate"><div class="card setup-card"><div class="card-h">Carreira Online</div><div class="card-b">
      <div class="setup-title">${title}</div><div class="setup-sub">${sub}</div>${actions ? `<div class="gate-actions">${actions}</div>` : ''}</div></div></div>`;
    const toOnline = '<button class="btn primary" data-act="open-tab">Abrir a aba Online</button>';
    if (!st.loggedIn) return gate('Escolha seu nick', 'Escolha seu nick na aba Online para jogar a Carreira Online.', toOnline);
    if (!st.connected) return gate('Sem sala', st.error ? esc(st.error) : 'Conectando à sala…', toOnline);
    const L = st.career;
    if (L === undefined) return gate('Carregando', 'Lendo a liga da sala…');
    if (st.careerOld) {
      return gate('Sala sem Carreira Online', `A sala em que você está${roomName() ? ` (<b>${esc(roomName())}</b>)` : ''} ainda não tem a Carreira Online: o dono dela precisa aplicar o zip novo do RL Career Online.${roomName() ? ' Ou volte para a sua sala e crie a liga lá.' : ''}`,
        roomName() ? '<button class="btn primary" data-act="leave-room">Voltar para a minha sala</button>' : '');
    }
    if (!L?.mine && (!L || L.status === 'signup')) {
      if (st.saves === null) return gate('Carregando', 'Lendo os saves da sua carreira…');
      if (!ccSaves().length) return gate('Crie a sua carreira', 'A Carreira Online joga com o time de um save do modo carreira. Crie uma carreira (Novo save: técnico ou jogador) e volte aqui.');
    }
    if (!L) return careerPickHtml(null);
    if (!L.mine && L.status === 'signup') return careerPickHtml(L);
    if (st.ccRoster && L.roster) return careerRosterHtml(L);
    return careerHomeHtml(L);
  }

  function scrimHtml(s) {
    const tag = `<span class="scout-tag">${s.mode === 'live' ? 'Ao vivo' : 'Simulada'} · 3v3</span>`;
    if (s.status === 'invited') {
      return `<div class="card rlo-scrim"><div class="card-b">${tag} ${vs(s)}${lineups(s)}<div class="doc-actions">
        ${s.role === 'mate'
          ? `<span class="doc-intro">Você está escalado no elenco de ${esc(s.host.handle)}. Aguardando ${esc(s.guest.handle)} aceitar…</span>`
          : s.role === 'guest'
          ? `<button class="btn primary" data-act="scrim-accept" data-id="${s.id}" ${st.club ? '' : 'disabled'}>Aceitar</button>
             <button class="btn ghost" data-act="scrim-decline" data-id="${s.id}">Recusar</button>${st.club ? '' : '<span class="doc-intro rlo-warn">Monte seu clube para aceitar.</span>'}
             ${s.mode === 'live' && st.club ? '<span class="doc-intro">Ao aceitar, o Rocket League e o BakkesMod abrem sozinhos nos dois PCs.</span>' : ''}`
          : `<span class="doc-intro">Aguardando ${esc(s.guest.handle)} aceitar…</span><button class="btn ghost" data-act="scrim-cancel" data-id="${s.id}">Cancelar</button>`}
      </div></div></div>`;
    }
    const mate = s.role === 'mate';
    const side = sideOf(s);
    const myClub = side === 'host' ? s.hostClub : s.guestClub;
    const me = mate ? myClub?.players.find((p) => p.human?.userId === st.user?.id) : myClub?.players.find((p) => p.id === myClub.me);
    const r = st.run?.scrimId === s.id ? st.run : null;
    const rel = st.live?.scrimId === s.id ? st.live : null;
    const mine = s.stages?.[mate ? `mate:${st.user?.id}` : s.role]?.stage;
    const theirs = s.stages?.[s.role === 'host' ? 'guest' : 'host'];
    // A standard scrim asks first whether to join now (time to change the car preset).
    const order = ['launching', ...(s.career ? [] : ['deciding']), 'ready', s.role === 'host' ? 'hosting' : 'joining', 'started'];
    // The friends in the starting threes, as their Hubs report.
    const mateLines = (s.mates || []).filter((m) => m.userId !== st.user?.id).map((m) => {
      const ms = s.stages?.[`mate:${m.userId}`];
      return `<br>${esc(m.handle)} (${m.side === side ? 'seu time' : 'adversário'}): ${esc(ms ? ms.msg || ms.stage : 'ainda não abriu o jogo.')}`;
    }).join('');
    const reached = (k) => (r?.step === 'failed' ? -1 : order.indexOf(r?.step || mine || '')) >= order.indexOf(k);
    const labels = {
      launching: 'Abrir o Rocket League e o BakkesMod',
      deciding: 'Entrar na partida agora? (Não = trocar o preset do carro antes)',
      ready: 'Tela de carregamento: esperando adversário',
      hosting: 'Criar a partida com os bots dos dois elencos',
      joining: 'Entrar na partida do anfitrião',
      started: 'Os dois em campo: a tela de carregamento sai e a partida começa',
    };
    const steps = order.map((k) => `<li class="${reached(k) ? 'done' : ''}">${labels[k]}</li>`).join('');
    const relay = !rel ? '' : rel.relay === 'open' ? (rel.peer ? ' · conexão com o amigo: <b class="happy">ok</b>' : ' · conexão: esperando o amigo') : ' · conexão: conectando…';
    const theirWho = mate ? `Anfitrião (${esc(s.host.handle)})` : 'Adversário';
    const theirLine = s.vsBots && !mate ? `Contra os bots de ${esc(s.guestClub?.name || '')}.${mateLines}`
      : `${theirWho}: ${theirs ? esc(theirs.msg || theirs.stage) : 'ainda não abriu o jogo.'}${mateLines}`;
    const running = r?.active;
    const failed = r && !r.active && r.error;
    const bo = bestOfOf(s);
    const unit = bo > 1 ? 'a série ' : '';
    const rep = s.myReport ? `Você enviou ${unit}${s.myReport.hostGoals} x ${s.myReport.guestGoals}.` : '';
    const their = s.theirReport ? ` Seu amigo enviou ${unit}${s.theirReport.hostGoals} x ${s.theirReport.guestGoals}.` : '';
    const played = r?.games || [];
    const hw = played.filter((g) => g.hostGoals > g.guestGoals).length;
    const seriesNow = bo > 1 && r ? `<p class="doc-intro">MD${bo} · jogo <b>${Number(r.game) || 1}</b> · série <b>${hw} x ${played.length - hw}</b>${played.length ? ` (${played.map((g) => `${g.hostGoals}-${g.guestGoals}`).join(', ')})` : ''}</p>` : '';
    const fsmStates = ['LOBBY', 'PREPARING', 'COUNTDOWN', 'IN_GAME', 'MATCH_END', 'NEXT_MATCH'];
    const curFsm = s.matchState?.state || r?.matchState || 'LOBBY';
    const fsmIdx = fsmStates.indexOf(curFsm);
    const fsmHtml = `<div class="rlo-fsm">${fsmStates.map((stName, idx) => `<span class="${idx === fsmIdx ? 'now' : idx < fsmIdx ? 'done' : ''}">${stName}</span>`).join('')}</div>`;
    const asking = running && r.asking;
    return `<div class="card rlo-scrim" id="rlo-scrim-${s.id}"><div class="card-h">${s.career ? 'Jogo da Carreira Online' : 'Scrim ao vivo'}${bo > 1 ? ` · MD${bo}` : ''}<span class="card-meta">Você é o time ${side === 'host' ? 'azul' : 'laranja'}${mate ? ` (elenco de ${esc((side === 'host' ? s.host : s.guest).handle)})` : ''}${relay}</span></div><div class="card-b">
      ${tag} ${vs(s)}${lineups(s)}${fsmHtml}
      ${s.status === 'disputed' ? '<p class="doc-intro rlo-warn">Os placares enviados não batem. Confiram e enviem de novo.</p>' : ''}
      <p class="doc-intro">Você joga com <b>${esc(me?.name || 'seu jogador')}</b>. Os outros titulares dos dois clubes entram como os bots do modo carreira, cada um no nível do seu elenco, seguindo as táticas do seu time; um amigo titular joga com o carro dele. ${s.vsBots ? `O time de bots joga na dificuldade máxima. Você tem um timeout por série.` : 'Cada time tem um timeout por série.'}</p>
      ${mate ? '<p class="doc-intro">Você entra direto na partida do anfitrião: seu PC precisa estar na mesma rede que o dele (Radmin VPN ou LAN). O placar quem envia são os donos dos clubes.</p>' : ''}
      ${s.link && !mate && !s.vsBots ? `<p class="doc-intro">Porta <b>${Number(s.link.port)}</b> · senha <b>${esc(s.link.password)}</b>: criadas para esta scrim e já aplicadas nos dois Hubs. Não precisa digitar nada.</p>` : ''}
      ${seriesNow}<ol class="rlo-steps">${steps}</ol>
      ${asking ? `<div class="rlo-ask"><b>Deseja entrar na partida agora?</b><span class="doc-intro">A pergunta também aparece no jogo. Respondendo Não lá, um botão "Partida online" fica no canto da tela: troque o preset do carro e clique nele (ou em Salas &amp; Fila) para entrar na partida.</span>
        <div class="doc-actions"><button class="btn primary" data-act="live-answer" data-v="join">Entrar na partida</button><button class="btn ghost" data-act="live-answer" data-v="decline">Recusar</button></div></div>` : ''}
      ${running && r.canRejoin ? `<div class="rlo-ask"><b>Você saiu da partida para trocar preset</b><span class="doc-intro">A partida continua aberta. Quando terminar de trocar seu carro na garagem, clique abaixo (ou em Salas &amp; Fila) para entrar novamente sem reiniciar o jogo.</span>
        <div class="doc-actions"><button class="btn primary" data-act="live-rejoin" data-id="${s.id}">Entrar novamente na partida</button></div></div>` : ''}
      <p class="doc-intro">${running || failed ? `<b class="${failed ? 'rlo-warn' : ''}">${esc(failed ? r.error : r.msg)}</b><br>` : ''}${theirLine}</p>
      <div class="doc-actions">
        ${running && s.role !== 'host' && !r.canRejoin && !asking ? '<button class="btn" data-act="live-leave-preset">Trocar preset (sair temporariamente)</button>' : ''}
        ${running ? '<button class="btn ghost" data-act="live-cancel">Parar</button>'
          : `<button class="btn primary" data-act="live-rejoin" data-id="${s.id}">${failed ? 'Tentar de novo / Entrar novamente' : 'Abrir o jogo e a partida'}</button>`}
        <button class="btn ghost" data-act="live-force-cancel" data-id="${s.id}"${isBusy('cancel-all') ? ' disabled' : ''}>Cancelar scrim</button>
      </div>
      ${mate ? '' : `<div class="rlo-idrow">
        <label class="field rlo-num"><span>${bo > 1 ? 'Vitórias ' : ''}${esc(s.hostClub?.abbrev || 'Azul')}</span><input data-key="rh-${s.id}" id="rlo-rh-${s.id}" type="number" min="0" max="50" value="${s.myReport?.hostGoals ?? ''}" /></label>
        <span class="rlo-x-sep">x</span>
        <label class="field rlo-num"><span>${bo > 1 ? 'Vitórias ' : ''}${esc(s.guestClub?.abbrev || 'Laranja')}</span><input data-key="rg-${s.id}" id="rlo-rg-${s.id}" type="number" min="0" max="50" value="${s.myReport?.guestGoals ?? ''}" /></label>
        <button class="btn primary" data-act="scrim-report" data-id="${s.id}">Enviar placar</button>
        <button class="btn ghost" data-act="scrim-cancel" data-id="${s.id}">${s.career ? 'Cancelar o jogo' : 'Cancelar scrim'}</button>
      </div>
      <p class="doc-intro">${rep}${their} ${bo > 1 ? 'No fim da série, cada Hub envia os placares lidos do jogo; se não der, envie aqui as vitórias de cada time.' : 'No fim da partida, cada Hub envia o placar lido do jogo; se não der, envie aqui.'} ${s.career ? 'O jogo fecha' : 'A scrim fecha'} quando os placares batem.</p>`}
    </div></div>`;
  }

  function resultHtml(s) {
    const r = s.result;
    const detail = r.live ? `Ao vivo${seriesTag(s)}${gamesLine(r)}`
      : `Simulada${r.overtime ? ' · prorrogação' : ''} · MVP ${esc(r.mvp)} · ${esc(s.hostClub.abbrev)}: ${esc(r.hostScorers.join(', ') || '—')} · ${esc(s.guestClub.abbrev)}: ${esc(r.guestScorers.join(', ') || '—')}`;
    return `<div class="offer-row"><span class="rlo-wl ${won(s) ? 'win' : 'loss'}">${won(s) ? 'V' : 'D'}</span>
      <div class="offer-text"><div class="offer-name">${vs(s)}</div><div class="offer-sub">${detail} · ${new Date(s.updated).toLocaleString('pt-BR')}</div></div>
      <div class="offer-fee rlo-score">${r.hostGoals} x ${r.guestGoals}</div></div>`;
  }

  // ---------- events ----------
  const val = (id) => document.getElementById(id)?.value ?? '';

  // The league starters (besides you), saved at once.
  function ccStarters(names) {
    return run(async () => { st.career = await call('career.roster', { starters: names }); });
  }
  // Editar elenco: drag a player onto another to swap a starter and a reserve.
  let dragI = null;
  page.addEventListener('dragstart', (e) => {
    const c = e.target.closest?.('[data-ccr-i][draggable="true"]');
    if (!c) return;
    dragI = Number(c.dataset.ccrI);
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', String(dragI)); } catch { /* fine */ }
    c.classList.add('rlo-dragging');
  });
  page.addEventListener('dragend', (e) => { dragI = null; e.target.closest?.('[data-ccr-i]')?.classList.remove('rlo-dragging'); for (const x of page.querySelectorAll('.rlo-drop')) x.classList.remove('rlo-drop'); });
  page.addEventListener('dragover', (e) => {
    if (dragI == null) return;
    const c = e.target.closest?.('[data-ccr-i]');
    if (!c || Number(c.dataset.ccrI) === dragI) return;
    e.preventDefault();
    for (const x of page.querySelectorAll('.rlo-drop')) if (x !== c) x.classList.remove('rlo-drop');
    c.classList.add('rlo-drop');
  });
  page.addEventListener('drop', (e) => {
    const c = e.target.closest?.('[data-ccr-i]');
    const from = dragI;
    dragI = null;
    if (!c || from == null) return;
    e.preventDefault();
    const ps = st.career?.roster?.players || [];
    const [a, b] = [ps[from], ps[Number(c.dataset.ccrI)]];
    if (!a || !b || a === b) return;
    if (a.starter === b.starter) return; // two starters or two reserves: nothing changes
    const [inP, outP] = a.starter ? [b, a] : [a, b];
    if (outP.me) { toast('Você sempre joga: troque com outro titular.'); return; }
    if (outP.human || inP.human) { toast('Os amigos titulares ficam no time.'); return; }
    ccStarters(ps.filter((x) => x.starter && !x.me && !x.human).map((x) => (x === outP ? inP : x).name));
  });

  function onInput(e) {
    const k = e.target.dataset.key;
    if (k && k.startsWith('rm-')) {
      const f = k.slice(3);
      if (f in st.rmForm) st.rmForm[f] = e.target.value;
      return;
    }
    if (k && k.startsWith('mm-')) {
      const f = k.slice(3);
      if (f === 'mode') st.mmForm.mode = e.target.value;
      if (f === 'bo') st.mmForm.bestOf = e.target.value;
      return;
    }
    if (k && k.startsWith('cf-')) {
      const field = k.slice(3);
      if (field in st.cf) st.cf[field] = e.target.value;
      if (e.target.tagName === 'SELECT') render();
      return;
    }
    if (k && k.startsWith('ccr-')) {
      const p = st.career?.roster?.players[Number(k.slice(4))];
      if (!p || e.type !== 'change' || e.target.value === '') return;
      const r = clampRating(e.target.value);
      e.target.value = r;
      if (r !== p.rating) run(async () => { st.career = await call('career.roster', { ratings: { [p.name]: r } }); });
      return;
    }
    if (k && k.startsWith('bots-')) {
      const b = st.bots;
      const v = e.target.value;
      if (k === 'bots-team') b.teamId = v;
      else if (k === 'bots-bo') b.bo = v;
      else if (k === 'bots-name') b.name = v;
      else if (k === 'bots-c1') b.c1 = v;
      else if (k === 'bots-c2') b.c2 = v;
      else if (/^bots-p[0-2]$/.test(k)) b.players[Number(k.slice(-1))] = v;
      else if (/^bots-r[0-2]$/.test(k)) {
        // Kept while typing; clamped to 1–99 when the field is left.
        if (v !== '') b.ratings[ratingKey(e.target.dataset.name)] = clampRating(v);
        if (e.type === 'change') { e.target.value = ratingOf({ name: e.target.dataset.name, rating: clampRating(v) }); render(); }
        return;
      }
      if (e.target.tagName === 'SELECT') render();
      else if (b.kind === 'custom') {
        // Typing the name keeps the field: only the button follows it.
        const btn = document.querySelector('[data-act="bots-start"]');
        if (btn) btn.disabled = st.busy || onlineScrims().some((x) => x.vsBots && ['live', 'disputed'].includes(x.status)) || b.name.trim().length < 2 || new Set(b.players.filter(Boolean)).size < 3;
      }
      return;
    }
    const d = st.draft;
    if (d && k === 'c-name') d.name = e.target.value;
    else if (d && k === 'c-abbrev') d.abbrev = e.target.value.toUpperCase();
    else if (d && k === 'c-c1') d.colors[0] = e.target.value;
    else if (d && k === 'c-c2') d.colors[1] = e.target.value;
  }

  function onEnter(e) {
    if (e.key !== 'Enter') return;
    const k = e.target.dataset.key;
    if (k === 'nick') act('set-nick');
    if (k === 'room-ip') act('join-room');
    if (k === 'oh-room-ip') act('join-room', { src: 'rlo-oh-room-ip' });
    if (k === 'oh-friend-add') act('friend-add', { src: 'rlo-oh-friend-add' });
    if (k === 'panel-friend-add') act('friend-add', { src: 'rlo-panel-friend-add' });
    if (k === 'rm-name') act('room-create');
    if (k === 'rm-code') act('room-join-code');
  }

  function onClick(e) {
    if (e.currentTarget === modal && e.target === modal) { st.viewClub = null; st.ccBig = false; return render(); } // backdrop
    const b = e.target.closest('[data-act]');
    if (b && !b.disabled) act(b.dataset.act, b.dataset);
  }

  function act(a, ds = {}) {
    const id = Number(ds.id);
    const d = st.draft;
    switch (a) {
      case 'open-tab': return openTab();
      case 'cf-pmode': st.cf.pmode = ds.mode === 'new' ? 'new' : 'save'; return render();
      case 'cf-set': if (['format', 'count'].includes(ds.k)) st.cf[ds.k] = ds.v; return render();
      case 'cf-region': {
        const regions = [...new Set(ccTeamList().map((t) => t.region))];
        if (!regions.length) return;
        const i = regions.indexOf(ccRegion(regions));
        st.cf.region = regions[(i + Number(ds.step) + regions.length) % regions.length];
        return render();
      }
      case 'cc-view': st.ccView = ds.v; return render();
      case 'cc-games': st.ccGames = ds.v; return render();
      case 'noop': return;
      case 'career-create': return run(async () => {
        const cf = st.cf;
        const regions = [...new Set(ccTeamList().map((t) => t.region))];
        const region = ccRegion(regions);
        st.career = await call('career.create', { name: cf.name.trim(), format: cf.format, region, count: Number(cf.count), player: careerPlayerArg(), save: ccSave()?.file });
        toast('Carreira Online criada! Passe o IP da sua sala para os amigos se inscreverem.');
      });
      case 'career-join': return run(async () => { st.career = await call('career.join', { player: careerPlayerArg(), save: ccSave()?.file }); toast('Seu clube está na liga!'); });
      case 'career-leave': return run(async () => { st.career = await call('career.leave'); });
      case 'career-start': return run(async () => { st.career = await call('career.start'); toast('A temporada começou!'); });
      case 'career-play': return run(async () => {
        st.career = await call('career.play', { fixtureId: Number(ds.id) });
        toast('Jogo aberto! Contra bots o Rocket League abre agora; contra um clube de amigos, ele recebe o convite.');
      });
      case 'career-watch': document.getElementById(`rlo-scrim-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return;
      case 'cc-roster': st.ccRoster = 'pitch'; st.ccTrainPick = null; render(); return slide();
      case 'ccr-view': st.ccRoster = ['list', 'train'].includes(ds.v) ? ds.v : 'pitch'; st.ccTrainPick = null; return render();
      case 'ccr-back': st.ccRoster = false; st.ccTrainPick = null; render(); return slide(true);
      case 'ccr-starter': {
        // From the list: a reserve takes the place of the weakest starter (not you), a
        // starter gives his to the best reserve.
        const ps = st.career?.roster?.players || [];
        const p = ps[Number(ds.i)];
        if (!p || p.me || p.human) return;
        const others = ps.filter((x) => x.starter && !x.me && !x.human);
        const bench = ps.filter((x) => !x.starter && !x.human).sort((a, b) => b.rating - a.rating);
        let out;
        if (p.starter) {
          if (!bench.length) { toast('Não tem reserva para entrar.'); return; }
          out = others.map((x) => (x === p ? bench[0] : x));
        } else {
          const weakest = [...others].sort((a, b) => a.rating - b.rating)[0];
          out = weakest ? others.map((x) => (x === weakest ? p : x)) : [...others, p];
        }
        return ccStarters(out.map((x) => x.name));
      }
      case 'cct-open': st.ccTrainPick = Number(ds.slot); return render();
      case 'cct-cancel': st.ccTrainPick = null; return render();
      case 'cct-set': return run(async () => {
        const p = st.career?.roster?.players[Number(ds.i)];
        st.career = await call('career.trainSet', { slot: Number(ds.slot), player: p?.name });
        st.ccTrainPick = null;
      });
      case 'cct-clear': return run(async () => { st.career = await call('career.trainSet', { slot: Number(ds.slot), player: null }); });
      case 'cct-clear-all': return run(async () => {
        const slots = st.career?.roster?.training.slots || [];
        for (let k = 0; k < slots.length; k++) if (slots[k]) st.career = await call('career.trainSet', { slot: k, player: null });
      });
      case 'cct-run': return run(async () => {
        const before = new Map((st.career?.roster?.players || []).map((p) => [p.name, p.rating + p.progress]));
        st.career = await call('career.train');
        const gains = (st.career.roster?.players || []).filter((p) => before.has(p.name) && p.rating + p.progress > before.get(p.name))
          .map((p) => `${p.name} +${(p.rating + p.progress - before.get(p.name)).toFixed(2).replace('.', ',')}`);
        toast(`Treino feito${gains.length ? `: ${gains.join(', ')}` : ''}. As sessões voltam em 7 dias.`);
      });
      case 'cc-day': return run(async () => {
        st.career = await call('career.day');
        setTimeout(() => {
          const w = page.querySelector('.adv-week');
          if (w) { w.classList.remove('slide'); void w.offsetWidth; w.classList.add('slide'); }
        }, 0);
      });
      case 'cc-day-force':
        if (!confirm('Avançar o dia deixando os jogos de hoje para outra tentativa? Eles precisam ser jogados antes dos playoffs.')) return;
        return run(async () => { st.career = await call('career.day', { force: true }); });
      case 'cc-sim': return run(async () => {
        st.career = await call('career.simulate', { fixtureId: id });
        const x = careerFixtures(st.career).find((y) => y.id === id);
        toast(x?.status === 'done' ? `Jogo simulado: ${x.homeWins} x ${x.awayWins}.` : 'Pedido enviado: o dono do outro clube precisa aceitar simular.');
      });
      case 'cc-sim-yes': return run(async () => {
        st.career = await call('career.simAnswer', { fixtureId: id, accept: true });
        const x = careerFixtures(st.career).find((y) => y.id === id);
        if (x?.status === 'done') toast(`Jogo simulado: ${x.homeWins} x ${x.awayWins}.`);
      });
      case 'cc-sim-no': return run(async () => { st.career = await call('career.simAnswer', { fixtureId: id, accept: false }); });
      case 'cc-big': st.ccBig = true; return render();
      case 'cc-big-close': st.ccBig = false; return render();
      case 'career-end': {
        const done = st.career?.status === 'done';
        if (!confirm(done ? 'Começar outra Carreira Online? A tabela desta temporada some.' : 'Encerrar a Carreira Online? A liga e os resultados somem para todos.')) return;
        return run(async () => { st.career = await call('career.end'); });
      }
      case 'toggle-panel': st.panel = !st.panel; st.inviteFor = null; return render();
      case 'oh-mode': st.oh.mode = ['bots', 'career'].includes(ds.v) ? ds.v : 'friend'; return render();
      case 'oh-friend': st.oh.friend = Number(ds.v); return render();
      case 'oh-live': st.oh.live = ds.v === '1'; return render();
      case 'oh-bo': st.oh.bo = Number(ds.v) || 3; return render();
      case 'oh-invite': // a friend's Scrim button: the Jogar card, set to him
        Object.assign(st.oh, { mode: 'friend', friend: id });
        if (st.view !== 'home') { st.view = 'home'; render(); slide(true); } else render();
        setTimeout(() => page.querySelector('.rlo-oh-play')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 0);
        return;
      case 'oh-send': return run(async () => {
        if (!id) return;
        const s = await call('scrim.invite', { userId: id, mode: st.oh.live ? 'live' : 'sim', format: 3, ...(st.oh.live ? { bestOf: st.oh.bo } : {}) });
        upsertScrim(s);
        toast(st.oh.live ? 'Convite enviado! Quando ele aceitar, o Rocket League abre nos dois PCs.' : 'Convite enviado!');
      });
      case 'oh-bots-bo': st.bots.bo = String(Number(ds.v) || 3); return render();
      case 'oh-bots-start': st.bots.kind = 'team'; return act('bots-start', ds);
      case 'open-career': return openTab('career');
      case 'view': { const order = ['home', 'rooms', 'club', 'scrims', 'account']; const back = order.indexOf(ds.view) < order.indexOf(st.view); st.view = ds.view; if (ds.view === 'rooms' && st.connected) Promise.all([getRooms(), getLiveMatches()]).then(([l, lm]) => { st.roomList = l; st.liveMatches = lm; render(); }); render(); return slide(back); }
      case 'reconnect': return run(async () => { Object.assign(st, await api('reconnect')); toast('Reconectando ao servidor…'); }, 'reconnect');
      case 'mm-join': return run(async () => { st.matchmaking = await call('matchmaking.join', { mode: st.mmForm.mode, bestOf: Number(st.mmForm.bestOf) || 3 }); toast('Na fila de matchmaking!'); }, 'mm');
      case 'mm-leave': return run(async () => { st.matchmaking = await call('matchmaking.leave'); toast('Saiu da fila.'); }, 'mm');
      case 'room-create': return run(async () => {
        st.activeRoom = await call('room.create', { name: st.rmForm.name.trim(), password: st.rmForm.password, mode: st.rmForm.mode, bestOf: Number(st.rmForm.bestOf) || 3, maxPlayers: Number(st.rmForm.maxPlayers) || 6 });
        st.rmForm.name = ''; st.rmForm.password = '';
        toast(`Sala ${st.activeRoom.name} criada! Código: ${st.activeRoom.code}`);
      }, 'room-create');
      case 'room-join-code': return run(async () => {
        const code = (st.rmForm.code || val('rlo-rm-code')).trim().toUpperCase();
        if (!code) { toast('Digite o código da sala.'); return; }
        st.activeRoom = await call('room.join', { code });
        st.rmForm.code = '';
        toast(`Entrou na sala ${st.activeRoom.name}!`);
      }, 'room-join');
      case 'room-join-id': return run(async () => {
        const target = (st.roomList || []).find((x) => x.id === id);
        let password = '';
        if (target?.hasPassword) { password = prompt('Senha da sala:') ?? ''; if (!password) return; }
        st.activeRoom = await call('room.join', { roomId: id, password });
        toast(`Entrou na sala ${st.activeRoom.name}!`);
      }, 'room-join');
      case 'room-refresh': return run(async () => { const [l, lm] = await Promise.all([getRooms(), getLiveMatches()]); st.roomList = l; st.liveMatches = lm; }, 'room-refresh');
      case 'room-spectate-code': return run(async () => {
        const code = (st.rmForm.code || val('rlo-rm-code')).trim().toUpperCase();
        if (!code) { toast('Digite o código da sala ou partida.'); return; }
        st.spectate = await api('live.spectate', { code });
        st.rmForm.code = '';
        toast('Abrindo Rocket League no modo Espectador (Spec)…');
      }, 'spectate');
      case 'room-spectate-id': return run(async () => {
        const target = (st.roomList || []).find((x) => x.id === id);
        let password = '';
        if (target?.hasPassword && st.activeRoom?.id !== id) { password = prompt('Senha da sala:') ?? ''; if (!password) return; }
        st.spectate = await api('live.spectate', { roomId: id, password });
        toast('Entrando na partida em modo Espectador (Spec)…');
      }, 'spectate');
      case 'scrim-spectate': return run(async () => {
        st.spectate = await api('live.spectate', { scrimId: id });
        toast('Entrando na partida em modo Espectador (Spec)…');
      }, 'spectate');
      case 'spectate-stop': return run(async () => {
        st.spectate = await api('live.unspectate');
        toast('Saindo do modo Espectador…');
      }, 'spectate');
      case 'room-team': return run(async () => { st.activeRoom = await call('room.team', { team: ds.v }); }, 'room-team');
      case 'room-ready': return run(async () => { st.activeRoom = await call('room.ready'); }, 'room-ready');
      case 'room-leave': return run(async () => { await call('room.leave'); st.activeRoom = null; st.roomList = await getRooms(); }, 'room-leave');
      case 'room-close': return run(async () => { await call('room.close'); st.activeRoom = null; st.roomList = await getRooms(); toast('Sala encerrada.'); }, 'room-close');
      case 'room-cancel-match': return run(async () => {
        const res = await api('live.forceCancel', { scrimId: st.activeRoom?.activeScrimId || 0, cancelRoom: true });
        if (res) { st.run = res.run; st.spectate = res.spectate; }
        st.activeRoom = await getCurrentRoom();
        const [l, lm] = await Promise.all([getRooms(), getLiveMatches()]);
        st.roomList = l; st.liveMatches = lm;
        toast('Partida cancelada e sala destravada!');
      }, 'cancel-all');
      case 'live-force-cancel': return run(async () => {
        const res = await api('live.forceCancel', { scrimId: id || st.run?.scrimId || 0, cancelRoom: !!st.activeRoom?.activeScrimId });
        if (res) { st.run = res.run; st.spectate = res.spectate; }
        if (st.connected) {
          st.scrims = await call('scrim.list').catch(() => st.scrims);
          st.activeRoom = await getCurrentRoom();
          const [l, lm] = await Promise.all([getRooms(), getLiveMatches()]);
          st.roomList = l; st.liveMatches = lm;
        }
        toast('Scrim/partida cancelada e destravada!');
      }, 'cancel-all');
      case 'room-start': return run(async () => {
        const out = await call('room.start', {}, `rs-${st.activeRoom?.id}-${Date.now()}`);
        if (out?.room) st.activeRoom = out.room;
        st.view = 'scrims';
        toast('Partida da sala iniciada! Preparando Rocket League…');
      }, 'room-start');
      case 'copy-code': navigator.clipboard.writeText(ds.code).then(() => toast('Código copiado!'), () => toast(ds.code)); return;
      case 'set-nick': return run(async () => { resetRoomState(); Object.assign(st, await api('setNick', { nick: val('rlo-nick') })); st.view = 'home'; }, 'set-nick');
      case 'join-room': return run(async () => {
        resetRoomState();
        Object.assign(st, await api('joinRoom', { ip: ds.ip || val(ds.src || 'rlo-room-ip') }));
        toast('Conectando ao servidor/sala…');
      }, 'room-connect');
      case 'leave-room': return run(async () => { resetRoomState(); Object.assign(st, await api('leaveRoom')); }, 'room-connect');
      case 'copy-ip': navigator.clipboard.writeText(ds.ip).then(() => toast('IP copiado!'), () => toast(ds.ip)); return;
      case 'copy-handle': navigator.clipboard.writeText(handle(st.user)).then(() => toast('Copiado!'), () => toast(handle(st.user))); return;
      case 'friend-add': return run(async () => {
        const src = ds.src || 'rlo-panel-friend-add';
        const input = document.getElementById(src);
        const h = (input?.value || '').trim();
        if (!h) { toast('Digite o nick#tag do amigo (ex: Nome#1234).'); return; }
        st.friends = await call('friends.request', { handle: h });
        if (input) input.value = '';
        toast(`Pedido de amizade enviado para ${h}!`);
      }, 'friend-add');
      case 'friend-accept': return run(async () => { st.friends = await call('friends.respond', { userId: id, accept: true }); });
      case 'friend-decline': return run(async () => { st.friends = await call('friends.respond', { userId: id, accept: false }); });
      case 'friend-remove': return run(async () => { st.friends = await call('friends.remove', { userId: id }); });
      case 'friend-club': return run(async () => { st.ccBig = false; st.viewClub = { handle: ds.handle, club: await call('club.of', { userId: id }) }; }, 'friend-club');
      case 'close-club': st.viewClub = null; return render();
      case 'invite-open': st.inviteFor = st.inviteFor === id ? null : id; return render();
      case 'invite-send': return run(async () => {
        const mode = val('rlo-inv-mode');
        const s = await call('scrim.invite', { userId: id, mode, format: 3, ...(mode === 'live' ? { bestOf: Number(val('rlo-inv-bo')) || 3 } : {}) });
        upsertScrim(s); st.inviteFor = null; toast('Convite enviado!');
      });
      case 'bots-kind': st.bots.kind = ds.kind === 'custom' ? 'custom' : 'team'; return render();
      case 'bots-reset': for (const p of botChoice()) delete st.bots.ratings[ratingKey(p.name)]; return render();
      case 'bots-start': return run(async () => {
        const b = st.bots;
        const teamId = b.teamId || st.botTeams?.teams?.[0]?.id;
        const ratings = botChoice().map((p) => clampRating(ratingOf(p)));
        const s = await call('scrim.bots', b.kind === 'custom'
          ? { playerIds: b.players.map(Number), name: b.name.trim(), colors: [b.c1, b.c2], bestOf: Number(b.bo) || 3, ratings }
          : { teamId: Number(teamId), bestOf: Number(b.bo) || 3, ratings });
        upsertScrim(s); toast(`Partida contra ${s.guestClub.name} criada. Abrindo o Rocket League…`);
      });
      case 'scrim-accept': return run(async () => { upsertScrim(await call('scrim.respond', { scrimId: id, accept: true })); });
      case 'scrim-decline': return run(async () => { upsertScrim(await call('scrim.respond', { scrimId: id, accept: false })); });
      case 'scrim-cancel': return run(async () => { upsertScrim(await call('scrim.cancel', { scrimId: id })); });
      case 'scrim-report': return run(async () => {
        const sc = st.scrims.find((x) => x.id === id);
        const [h, g] = [Number(val(`rlo-rh-${id}`)), Number(val(`rlo-rg-${id}`))];
        upsertScrim(await call('scrim.report', { scrimId: id, ...((sc?.link?.bestOf || 1) > 1 ? { hostWins: h, guestWins: g } : { hostGoals: h, guestGoals: g }) }));
      });
      case 'live-run': return run(async () => { st.run = await api('live.run', { scrimId: id }); });
      case 'live-rejoin': return run(async () => { st.run = await api('live.rejoin', { scrimId: id }); toast('Entrando novamente na partida…'); }, 'live-rejoin');
      case 'live-leave-preset': return run(async () => { st.run = await api('live.leaveForPreset'); toast('Saindo da partida para trocar preset…'); });
      case 'live-cancel': return run(async () => { st.run = await api('live.cancel'); });
      case 'live-answer': return run(async () => { st.run = await api('live.answer', { choice: ds.v }); });
      case 'load-saves': return run(async () => { st.saves = await api('saves'); });
      case 'import-save': {
        const s = st.saves?.[Number(val('rlo-save-pick'))];
        if (!s || !d) return;
        // VOCÊ and the starters first, then the bench, up to 5.
        const byName = new Map(s.roster.map((p) => [p.name, p]));
        const order = [...new Set([...(s.me ? [s.me] : []), ...s.lineup, ...s.roster.map((p) => p.name)])].filter((n) => byName.has(n));
        if (order.length < 3) { toast('Esse save tem menos de 3 jogadores no clube.'); return; }
        d.name = s.team.slice(0, 24); d.abbrev = (s.abbrev || '').slice(0, 4).toUpperCase();
        if (s.colors?.length === 2) d.colors = s.colors.map((c) => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#ffffff'));
        d.players = order.slice(0, 5).map((n) => byName.get(n));
        const names = d.players.map((p) => p.name);
        d.lineup = s.lineup.filter((n) => names.includes(n)).slice(0, 3);
        for (const n of names) if (d.lineup.length < 3 && !d.lineup.includes(n)) d.lineup.push(n);
        d.me = s.me && names.includes(s.me) ? s.me : names[0];
        d.logo = s.logo || null;
        toast(`Clube importado de ${s.save}. Confira e salve.`);
        return render();
      }
      case 'remove-player':
        if (!d) return;
        if (d.players.length <= 3) { toast('O clube precisa de pelo menos 3 jogadores.'); return; }
        d.players = d.players.filter((p) => p.name !== ds.name);
        d.lineup = d.lineup.filter((n) => n !== ds.name);
        if (d.me === ds.name) d.me = d.players[0]?.name ?? null;
        return render();
      case 'toggle-starter':
        if (!d) return;
        if (d.lineup.includes(ds.name)) d.lineup = d.lineup.filter((n) => n !== ds.name);
        else if (d.lineup.length < 3) d.lineup.push(ds.name);
        else toast('Já tem 3 titulares. Tire um antes.');
        return render();
      case 'set-me': if (d) d.me = ds.name; return render();
      case 'bench-tab': st.benchTab = ds.view === 'friends' ? 'friends' : 'bench'; return render();
      case 'mate-invite': return run(async () => { Object.assign(st, await call('club.invite', { userId: id })); mergeDraft(); toast('Convite pro elenco enviado!'); });
      case 'mate-remove': return run(async () => { Object.assign(st, await call('club.remove', { userId: id })); mergeDraft(); });
      case 'mate-accept': return run(async () => { Object.assign(st, await call('club.respond', { ownerId: id, accept: true })); toast('Você entrou no elenco!'); });
      case 'mate-decline': return run(async () => { Object.assign(st, await call('club.respond', { ownerId: id, accept: false })); });
      case 'mate-leave': return run(async () => { Object.assign(st, await call('club.leave', { ownerId: id })); toast('Você saiu do elenco.'); });
      case 'save-club': return run(async () => {
        // A crest saved before and not loaded into the editor yet is kept as it is.
        if (!d.logo && st.club?.hasLogo) d.logo = await call('club.logo', { userId: st.user.id }).catch(() => null);
        const { logo, ...rest } = d;
        // The friends in the roster are the server's: only the lineup names them.
        const players = d.players.filter((p) => !p.human).map(({ human, ...p }) => p);
        st.club = await call('club.save', { club: { ...rest, players, abbrev: d.abbrev.toUpperCase(), ...(logo ? { logo } : {}) } });
        st.draft = null;
        toast('Clube salvo!');
      });
      default:
    }
  }

  api('state').then((s) => {
    Object.assign(st, s);
    showUpdate(s.update);
    render();
    if (s.connected) refreshAll().catch((e) => toast(e.message));
  }).catch(() => render());
}

// Only layout glue lives here; colours, type and components come from the hub's own CSS.
const CSS = `
#app .content.rlo-on > :not(#rlo-page){display:none!important}
#rlo-page{display:block}
#rlo-page .fifa-screen{align-items:flex-start}
#rlo-dock{position:fixed;top:10px;right:190px;z-index:900}
#rlo-page .rlo-crest{width:64px;height:64px;object-fit:contain;flex:none;align-self:center}
#rlo-page .rlo-crest-none{display:flex;align-items:center;justify-content:center;font-weight:700;border:1px solid currentColor;border-radius:6px;opacity:.6}
#rlo-page .card-h,#rlo-panel .card-h,#rlo-modal .card-h{display:flex;align-items:center;gap:8px}
#rlo-page .card-h .card-meta{margin-left:auto}
.rlo-friends-btn{position:relative;width:38px;height:38px;border-radius:50%;display:grid;place-items:center;cursor:pointer;
  background:var(--panel);color:var(--text);box-shadow:inset 0 0 0 1px var(--raise-line,rgba(255,255,255,.18))}
.rlo-friends-btn:hover,.rlo-friends-btn.on{background:var(--panel-2);box-shadow:inset 0 0 0 1px var(--red)}
.rlo-friends-btn .nav-badge{position:absolute;top:-5px;right:-5px}
#rlo-panel{position:fixed;top:58px;right:16px;width:400px;max-height:calc(100vh - 80px);overflow:auto;z-index:901;box-shadow:0 18px 50px rgba(0,0,0,.55)}
#rlo-panel[hidden],#rlo-modal[hidden]{display:none}
#rlo-panel .card{margin:0}
.rlo-x{margin-left:auto}
#rlo-panel .card-h,#rlo-modal .card-h{display:flex;align-items:center;gap:8px}
#rlo-modal{position:fixed;inset:0;z-index:902;background:rgba(0,0,0,.55);display:grid;place-items:center}
.rlo-modal-card{width:420px;max-height:80vh;overflow:auto}
#rlo-toast{position:fixed;bottom:26px;left:50%;transform:translate(-50%,16px);opacity:0;transition:.25s;z-index:903;pointer-events:none;
  background:var(--panel-2);color:var(--text);box-shadow:inset 0 0 0 1px var(--red),0 10px 30px rgba(0,0,0,.5);padding:11px 18px;border-radius:var(--r-sm,6px);font-weight:700}
#rlo-toast.show{opacity:1;transform:translate(-50%,0)}
.rlo-sm{padding:6px 10px!important;font-size:12px!important}
.rlo-status{width:9px;height:9px;border-radius:50%;background:var(--text-dim);flex:none;margin-right:8px}
.rlo-status.on{background:var(--xp-gain,#3ccf5a);box-shadow:0 0 6px var(--xp-gain,#3ccf5a)}
.rlo-addrow{display:flex;gap:8px;align-items:flex-end;margin:8px 0 4px}.rlo-addrow .field{flex:1}
.field>span{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--text-dim);margin-bottom:5px}
#rlo-page .field,#rlo-panel .field{display:block;margin:6px 0}
.rlo-idrow{display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap}.rlo-idrow .field{flex:1;min-width:120px}
.rlo-idrow .rlo-abbr{flex:0 0 90px;min-width:0}.rlo-idrow .rlo-color{flex:0 0 70px;min-width:0}
.rlo-color input{height:42px;padding:4px!important;cursor:pointer}
.rlo-num{flex:0 0 110px!important;min-width:0!important}
.rlo-x-sep{padding-bottom:12px;font-weight:800}
.rlo-invite{padding:10px 0 12px}
.rlo-club{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);gap:22px}
.rlo-pane .doc-section:first-child{margin-top:4px}
.rlo-cards{display:flex;gap:12px;flex-wrap:wrap;margin:8px 0 10px}
.rlo-pcard{width:170px;cursor:default}
.rlo-pc-acts{display:flex;gap:4px;justify-content:center;padding:6px 4px 8px;flex-wrap:wrap}
.rlo-cc-wide{display:flex;width:100%;justify-content:center;margin-top:12px}
.rlo-cc-save{margin-top:10px;display:flex;flex-direction:column;gap:4px;align-items:center}.rlo-cc-save select{max-width:240px}
.rlo-cc-squad .pcard[draggable="true"]{cursor:grab}.rlo-cc-squad .pcard.rlo-dragging{opacity:.45}
.rlo-cc-squad .pcard.rlo-drop{outline:2px solid var(--accent, #ff2f7a);outline-offset:2px}
.rlo-ccr-ovr{width:64px}
.rlo-trbar{display:inline-block;width:90px;height:6px;border-radius:3px;background:rgba(255,255,255,.12);overflow:hidden;vertical-align:middle}
.rlo-trbar i{display:block;height:100%;background:var(--accent, #ff2f7a)}
.rlo-role{cursor:pointer;border:0;font:inherit}
.rlo-cc-stand.clickable,.rlo-cc-adv.clickable{cursor:pointer}
.rlo-cc-bigcard{width:min(980px,94vw)!important;max-height:90vh;overflow:auto}
.rlo-cc-table.big .rlo-cc-trow{grid-template-columns:34px 30px 1fr 48px 48px 48px 70px 60px;font-size:15px;padding:10px 12px}
#rlo-page .btn:hover:not(:disabled),#rlo-modal .btn:hover:not(:disabled),#rlo-page .pick-league-chip:hover,#rlo-page .pick-arrow:hover,#rlo-page .rlo-role:hover{transform:scale(1.03)}
#rlo-page .pick-league-chip,#rlo-page .pick-arrow,#rlo-page .rlo-role,#rlo-modal .btn{transition:transform var(--t, .12s)}
.rlo-oh{padding-bottom:24px}
.rlo-oh-top{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;flex-wrap:wrap;margin-bottom:16px}
.rlo-oh-top .ptabs{margin:0}
.rlo-oh-now{display:grid;gap:12px;margin-bottom:16px}
.rlo-oh-start{margin-bottom:16px}
.rlo-oh-steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.rlo-oh-step{display:flex;align-items:center;gap:12px;padding:12px;border-radius:var(--r-sm,8px);background:var(--panel-2,#222a36);flex-wrap:wrap}
.rlo-oh-step.done{opacity:.6}
.rlo-oh-num{width:34px;height:34px;flex:none;border-radius:50%;display:grid;place-items:center;font-weight:800;background:var(--accent,#ff2f7a);color:var(--accent-ink,#fff)}
.rlo-oh-step.done .rlo-oh-num{background:var(--teal,#2bb3a3)}
.rlo-oh-stext{flex:1;min-width:120px}.rlo-oh-stitle{font-weight:800}.rlo-oh-ssub{font-size:var(--f-small,13px);color:var(--text-dim,#9aa4b5)}
.rlo-oh-modes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:16px}
.rlo-oh-mode{padding:16px 14px;border-radius:var(--r-sm,8px);background:var(--panel-2,#222a36);display:flex;flex-direction:column;gap:6px;min-height:118px;box-shadow:inset 0 0 0 2px transparent}
.rlo-oh-mode.on{background:var(--accent,#ff2f7a);color:var(--accent-ink,#fff)}
.rlo-oh-ico svg{width:34px;height:34px}
.rlo-oh-mt{font-weight:800;font-size:var(--f-lg,17px);text-transform:uppercase;letter-spacing:.04em}
.rlo-oh-md{font-size:var(--f-small,13px);opacity:.8}
.rlo-oh-form{display:grid;gap:12px}
.rlo-oh-row{display:grid;grid-template-columns:70px minmax(0,1fr);align-items:center;gap:12px}
.rlo-oh-k{font-size:var(--f-tiny,11px);font-weight:700;color:var(--text-dim,#9aa4b5);text-transform:uppercase;letter-spacing:.14em}
.rlo-oh-chips{display:flex;flex-wrap:wrap;gap:8px}
.rlo-oh-chip{display:inline-flex;align-items:center;gap:6px;border:0;border-radius:999px;padding:7px 14px;font:inherit;font-weight:700;cursor:pointer;
  background:var(--raise,#2b3442);color:var(--text,#fff);transition:transform var(--t,.12s)}
.rlo-oh-chip:hover{transform:scale(1.04)}.rlo-oh-chip.on{background:var(--accent,#ff2f7a);color:var(--accent-ink,#fff)}
.rlo-oh-chip .rlo-status{margin:0}
.rlo-oh-select{width:100%}
.rlo-oh-go{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:4px}
.rlo-oh-hint{font-size:var(--f-small,13px);color:var(--text-dim,#9aa4b5)}
.rlo-oh-empty{color:var(--text-dim,#9aa4b5);line-height:1.45;padding:4px 0}
.rlo-oh-ctop{display:flex;align-items:center;gap:14px;margin-bottom:14px}
.rlo-oh-ctop .crest{width:64px;height:72px;flex:none;font-size:20px}.rlo-oh-ctop .crest.logo{width:72px}
.rlo-oh-ctop .crest.logo img{width:100%;height:100%;object-fit:contain}
.rlo-oh-cname{font-size:var(--f-lg,18px);font-weight:800}.rlo-oh-csub{color:var(--text-dim,#9aa4b5)}
.rlo-oh-three{display:grid;gap:8px}
.rlo-oh-pl{display:grid;grid-template-columns:36px minmax(0,1fr) auto;align-items:center;gap:10px}
.rlo-oh-face{width:36px;height:36px;font-size:12px}
.rlo-oh-pn{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rlo-oh-roomtop{display:grid;gap:6px;justify-items:start;margin-bottom:16px}
.rlo-oh-ip{font-size:24px;font-weight:800;letter-spacing:.03em;user-select:text}
.rlo-oh-join{display:flex;gap:8px;margin:6px 0 10px}.rlo-oh-join input{flex:1;min-width:0}
.rlo-oh-fr,.rlo-oh-res{display:grid;grid-template-columns:14px minmax(0,1fr) auto auto;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line,rgba(255,255,255,.08))}
.rlo-oh-res{grid-template-columns:30px minmax(0,1fr) auto}
.rlo-oh-fr:last-of-type,.rlo-oh-res:last-child{border-bottom:0}
.rlo-oh-fname{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rlo-oh-fname small{display:block;font-weight:500;color:var(--text-dim,#9aa4b5)}
.rlo-oh-score{font-size:var(--f-lg,17px)}
.rlo-oh-asks{margin-bottom:8px}
@media (max-width:1100px){.rlo-oh-steps,.rlo-oh-modes{grid-template-columns:1fr}}
#rlo-update{position:fixed;right:20px;bottom:24px;z-index:9999;max-width:300px;padding:14px 16px;border-radius:10px;background:var(--panel, #1b2230);
  border-left:4px solid var(--accent, #ff2f7a);box-shadow:0 10px 30px rgba(0,0,0,.45);animation:vSlide .25s ease-out}
#rlo-update .rlo-on-k{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--accent, #ff2f7a);font-weight:800}
#rlo-update .rlo-on-v{font-size:18px;font-weight:800;margin:2px 0 6px}
#rlo-update .rlo-on-sub{font-size:12px;color:var(--text-dim, #9aa4b5);line-height:1.4}
#rlo-update .rlo-upd-btns{display:flex;gap:8px;margin-top:10px}
#rlo-offline-note{position:fixed;left:20px;bottom:24px;z-index:9999;max-width:280px;padding:14px 16px;border-radius:10px;background:var(--panel, #1b2230);
  border-left:4px solid var(--accent, #ff2f7a);box-shadow:0 10px 30px rgba(0,0,0,.45);animation:vSlideBack .25s ease-out}
#rlo-offline-note .rlo-on-k{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--accent, #ff2f7a);font-weight:800}
#rlo-offline-note .rlo-on-v{font-size:18px;font-weight:800;margin:2px 0 6px}
#rlo-offline-note .rlo-on-sub{font-size:12px;color:var(--text-dim, #9aa4b5);line-height:1.4}
.rlo-cc-live{margin-bottom:12px}
.rlo-ccr-ovr{width:100%;display:flex;align-items:center;justify-content:center;gap:6px}.rlo-ccr-ovr input{width:64px}
.rlo-ask{display:flex;flex-direction:column;gap:6px;padding:10px 12px;margin:8px 0;border:1px solid #ffb020;border-radius:8px}
.rlo-warn{color:#ffb020!important}
.rlo-sw{display:inline-block;width:12px;height:12px;border-radius:3px}
.rlo-wl{width:30px;height:30px;border-radius:6px;display:grid;place-items:center;font-weight:800;flex:none;margin-right:10px}
.rlo-wl.win{background:rgba(60,207,90,.18);color:var(--xp-gain,#3ccf5a)}.rlo-wl.loss{background:rgba(255,77,94,.18);color:#ff8a97}
.rlo-score{font-size:20px;font-weight:800}
.rlo-scrim{margin:10px 0}
.rlo-scrim .doc-actions{align-items:flex-end;display:flex;flex-wrap:wrap;gap:8px}
.rlo-steps{margin:10px 0;padding-left:20px;line-height:1.7;color:var(--text-dim)}
.rlo-steps li.done{color:var(--text)}
.rlo-steps li.done::marker{color:var(--xp-gain,#3ccf5a)}
.rlo-auth{max-width:520px;margin:24px auto}
.rlo-tag{color:#e7c46a!important}
.rlo-human{color:var(--xp-gain,#3ccf5a)!important}
.rlo-bench-tabs{margin:14px 0 6px}
.rlo-bots-ratings{display:grid;grid-template-columns:repeat(3,1fr);gap:0 12px;margin:6px 0}.rlo-bots-ratings .rlo-bots-rtitle,.rlo-bots-ratings .doc-actions{grid-column:1/-1;font-size:12px;opacity:.8;margin:4px 0}.rlo-bots-ratings input{width:100%}.rlo-bots-colors{display:flex;gap:12px}.rlo-bots-colors .field{flex:1}.rlo-bots-colors input{height:36px;padding:2px 4px;cursor:pointer}.rlo-wide{display:flex!important;align-items:center;flex-wrap:wrap;gap:8px}.rlo-wide .offer-text{flex:1 1 260px;min-width:0}.rlo-wide .offer-act{display:flex;gap:6px}
.rlo-crew .offer-act{display:flex;gap:6px;align-items:center}
.rlo-lineups{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:8px 0;font-size:13px}
.rlo-lineups>div{display:flex;flex-direction:column;gap:2px}
.rlo-lineups .rlo-tag{font-size:11px}
.rlo-cc-gate{display:flex;min-height:62vh;padding:24px}.rlo-cc-gate .setup-card{margin:auto}
.pre.rlo-cc-pick{height:auto;min-height:0;background:none;color:var(--pre-text);padding:6px 0 28px;grid-template-rows:minmax(600px,auto) auto;overflow:visible}
.rlo-cc-pick .pick-region{padding-bottom:16px}.rlo-cc-region{font-family:"Bahnschrift SemiCondensed","Bahnschrift","Segoe UI",sans-serif;font-size:var(--f-title);font-weight:800;text-transform:uppercase;line-height:1.05;margin-top:8px}
.rlo-cc-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}.rlo-cc-chips.center{justify-content:center;margin-top:24px}
.rlo-cc-pick .pick-league .pick-league-chip{color:var(--pre-ink);background:rgba(20,23,26,.07)}.rlo-cc-pick .pick-league .pick-league-chip.on{background:rgba(20,23,26,.16)}
.rlo-cc-pick .pick-league-chip:disabled{opacity:.35;cursor:default}.rlo-cc-pick .rlo-cc-chips.center .pick-league-chip{max-width:none}
.rlo-cc-input{display:block;width:100%;box-sizing:border-box;margin-top:8px;font-size:var(--f-sub)}
.rlo-cc-note{margin-top:6px;color:var(--pre-dim);line-height:1.45;font-size:var(--f-body)}.rlo-cc-note b{color:var(--pre-text)}
.rlo-cc-pick .pre-exp-v{margin-top:8px}
.rlo-cc-newp{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:14px}.rlo-cc-newp .pre-select{font-size:var(--f-body);padding:9px 12px}
.rlo-cc-pick .pre-man-face.chat-face{width:104px;height:104px;border-radius:50%;font-size:var(--f-title)}
.rlo-cc-foot{color:var(--text-dim);font-size:var(--f-body)}
.rlo-cc-home{padding-bottom:24px}
.rlo-cc-adv .adv-vs{flex-direction:column;align-items:center;gap:4px;min-height:52px}.rlo-cc-adv .adv-vs .crest{width:30px;height:30px}.rlo-cc-adv .adv-vs .crest:not(.logo){width:28px;height:31px;font-size:9px}
.rlo-cc-res{font-size:var(--f-tiny);font-weight:800;letter-spacing:.06em}.rlo-cc-res.w{color:var(--green)}.rlo-cc-res.l{color:var(--red)}
.rlo-cc-games{height:245px;overflow-y:auto}.rlo-cc-msg .msg-title{padding-right:150px}
.rlo-cc-msg-act{position:absolute;right:10px;top:50%;transform:translateY(-50%);display:flex;gap:6px;align-items:center;font-size:var(--f-small);color:var(--text-dim)}
.rlo-cc-legend{color:var(--text-dim);font-size:var(--f-small);margin-top:10px}
.rlo-cc-nm-act{display:flex;justify-content:center;align-items:center;gap:8px;margin-top:16px;color:var(--text-dim);font-size:var(--f-body)}
.rlo-cc-done{font-weight:800;color:var(--text)}
.rlo-cc-next .nm-big .crest:not(.logo){font-size:calc(var(--nm-badge) * .26)}.rlo-cc-champ .nm-round{color:var(--gold);font-size:var(--f-screen)}
.rlo-cc-trow{grid-template-columns:2.5ch 22px minmax(0,1fr) repeat(4,5ch)}.rlo-cc-trow>span:nth-child(n+4){text-align:right}
.rlo-cc-trow.head{background:none;color:var(--text-dim);font-size:var(--f-tiny);letter-spacing:.12em;text-transform:uppercase}
.rlo-cc-trow.up:not(.me){box-shadow:inset 3px 0 0 var(--teal)}.rlo-cc-trow .crest{width:22px;height:22px;font-size:8px}.rlo-cc-trow small{opacity:.7;font-weight:400}
.rlo-cc-stand .card-b{max-height:min(640px,62vh);overflow-y:auto}
.rlo-cc-brk{padding:18px 16px;min-height:330px;background:linear-gradient(135deg,hsl(var(--th,217) 30% 12%),hsl(var(--th,217) 30% 7%))}.rlo-cc-brk-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:22px;align-items:center;margin-top:18px}
.rlo-cc-col-h{font-size:var(--f-tiny);font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:rgba(255,255,255,.75);margin-bottom:6px}
.rlo-cc-champ-slot{display:grid;justify-items:center;gap:8px;padding:10px 0}
.rlo-cc-m{margin:0 0 12px 8px}.rlo-cc-m-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:4px 0 0 15px;font-size:var(--f-tiny);color:var(--text-dim);min-height:24px}
.rlo-cc-m-act{display:flex;gap:6px;align-items:center}
.rlo-cc-rounds{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:16px}.rlo-cc-rounds .rlo-cc-col{background:var(--raise);padding:10px 10px 2px}.rlo-cc-rounds .rlo-cc-col.now{box-shadow:inset 0 3px 0 var(--accent)}
.rlo-cc-clubs{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}
.rlo-cc-club{display:flex;gap:12px;align-items:flex-start;padding:12px;background:var(--raise)}.rlo-cc-club.mine{box-shadow:inset 3px 0 0 var(--accent)}
.rlo-cc-club-name{font-weight:800;text-transform:uppercase;letter-spacing:.04em}.rlo-cc-club ul{list-style:none;margin:6px 0 0;padding:0;font-size:var(--f-small);color:var(--text-dim)}.rlo-cc-club li b{color:var(--text)}
.rlo-cc-fact{margin:0 0 8px;color:var(--text-dim);line-height:1.45}.rlo-cc-fact b{color:var(--text)}.rlo-cc-buttons{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.rlo-net-pill{display:inline-flex;align-items:center;vertical-align:middle;margin-left:10px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.04em;background:rgba(255,255,255,.1);color:var(--text-dim)}
.rlo-net-pill.good{background:rgba(60,207,90,.16);color:#4ee36e}
.rlo-net-pill.mid{background:rgba(255,176,32,.18);color:#ffca57}
.rlo-net-pill.bad{background:rgba(255,77,94,.2);color:#ff7b8a}
.rlo-fsm{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 4px}
.rlo-fsm span{font-size:10px;font-weight:800;letter-spacing:.08em;padding:3px 8px;border-radius:4px;background:rgba(255,255,255,.06);color:var(--text-dim)}
.rlo-fsm span.done{background:rgba(60,207,90,.16);color:#4ee36e}
.rlo-fsm span.now{background:var(--accent,#ff2f7a);color:#fff}
.rlo-diag{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:8px 0}
.rlo-diag>div{background:var(--raise,#222a36);padding:10px 12px;border-radius:8px;display:flex;flex-direction:column;gap:3px}
.rlo-diag span{font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:var(--text-dim)}
.rlo-diag b{font-size:15px}
`;
