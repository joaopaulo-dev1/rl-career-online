'use strict';
// RL Career Online — Non-blocking atomic storage.
// Plain JavaScript tables kept in memory and persisted asynchronously to JSON via
// atomic temp-file rename (so disk I/O never stalls the WebSocket / UDP relay loop).
// Large PNG club logos are deduplicated by SHA-256 hash so scrim history stays tiny.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const SAVE_DELAY_MS = 150;
const MAX_DONE_SCRIMS = 200;

function emptyData() {
  return {
    version: 2,
    seq: { users: 0, scrims: 0 },
    users: [],
    tokens: [],
    friends: [],
    clubs: [],
    profiles: [],
    logos: {},
    scrims: [],
    club_members: [],
    scrim_mates: [],
    league: null,
  };
}

function hashLogo(logo) {
  return crypto.createHash('sha256').update(logo).digest('hex').slice(0, 20);
}

function openStore(file) {
  const memory = file === ':memory:';
  let d = emptyData();
  if (!memory) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        d = { ...emptyData(), ...parsed, logos: { ...(parsed.logos || {}) }, profiles: parsed.profiles || [] };
      } catch {
        // Backup corrupt file and start clean instead of crashing the Hub.
        try { fs.copyFileSync(file, `${file}.corrupt.${Date.now()}`); } catch { /* ignore */ }
        d = emptyData();
      }
    }
  }

  // Deduplicate club logo inside a JSON-serialized club string to prevent scrim bloat.
  function compactClubJson(raw) {
    if (!raw || typeof raw !== 'string') return raw;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj.logo === 'string' && obj.logo.startsWith('data:image/')) {
        const h = hashLogo(obj.logo);
        d.logos[h] = obj.logo;
        const { logo: _drop, ...rest } = obj;
        rest.logoHash = h;
        return JSON.stringify(rest);
      }
      return raw;
    } catch {
      return raw;
    }
  }

  function hydrateClubJson(raw) {
    if (!raw || typeof raw !== 'string') return raw;
    try {
      const obj = JSON.parse(raw);
      if (obj && obj.logoHash && !obj.logo && d.logos[obj.logoHash]) {
        const { logoHash, ...rest } = obj;
        return JSON.stringify({ ...rest, logo: d.logos[logoHash] });
      }
      return raw;
    } catch {
      return raw;
    }
  }

  // Migrate any legacy inline logos in scrims on load so existing room.json shrinks immediately.
  for (const s of d.scrims) {
    if (s.host_club) s.host_club = compactClubJson(s.host_club);
    if (s.guest_club) s.guest_club = compactClubJson(s.guest_club);
  }

  // Serialized non-blocking atomic writes so the event loop / UDP relay is never blocked.
  let timer = null;
  let dirty = false;
  let writing = false;
  let closed = false;

  async function writeAsync() {
    if (memory || closed || writing || !dirty) return;
    writing = true;
    dirty = false;
    const payload = JSON.stringify(d);
    const tmp = `${file}.tmp.${process.pid}`;
    try {
      await fsp.writeFile(tmp, payload);
      await fsp.rename(tmp, file);
    } catch {
      // Fallback: if rename collided transiently on Windows, retry next cycle.
      dirty = true;
      try { await fsp.unlink(tmp); } catch { /* ignore */ }
    } finally {
      writing = false;
      if (dirty && !closed && !timer) {
        timer = setTimeout(() => { timer = null; writeAsync(); }, SAVE_DELAY_MS);
        timer.unref?.();
      }
    }
  }

  const changed = () => {
    if (memory || closed) return;
    dirty = true;
    if (!timer && !writing) {
      timer = setTimeout(() => { timer = null; writeAsync(); }, SAVE_DELAY_MS);
      timer.unref?.();
    }
  };

  // Synchronous flush ONLY on server shutdown so no data is ever lost on exit.
  const flushSync = () => {
    closed = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (memory) return;
    try {
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(d));
      fs.renameSync(tmp, file);
      dirty = false;
    } catch { /* ignore */ }
  };

  // Prune old completed/cancelled scrims so memory never grows unboundedly.
  function pruneScrims() {
    const active = [];
    const inactive = [];
    for (const s of d.scrims) {
      if (['invited', 'live', 'disputed'].includes(s.status)) active.push(s);
      else inactive.push(s);
    }
    if (inactive.length <= MAX_DONE_SCRIMS) return;
    inactive.sort((a, b) => b.updated - a.updated || b.id - a.id);
    const kept = inactive.slice(0, MAX_DONE_SCRIMS);
    const keptIds = new Set([...active, ...kept].map((s) => s.id));
    d.scrims = [...active, ...kept].sort((a, b) => a.id - b.id);
    d.scrim_mates = d.scrim_mates.filter((m) => keptIds.has(m.scrim_id));
  }

  const copy = (r) => (r ? { ...r } : undefined);
  const copyScrim = (s) => (s ? {
    ...s,
    host_club: hydrateClubJson(s.host_club),
    guest_club: hydrateClubJson(s.guest_club),
  } : undefined);
  const user = (id) => d.users.find((u) => u.id === id);
  const stmt = (s) => ({ get: () => undefined, all: () => [], run: () => ({ changes: 0 }), ...s });
  const write = (fn) => (...a) => { const out = fn(...a) || { changes: 1 }; changed(); return out; };
  const remove = (table, keep) => { const before = d[table].length; d[table] = d[table].filter(keep); return { changes: before - d[table].length }; };

  const q = {
    // ---- users and sign-in ----
    userById: stmt({ get: (id) => { const u = user(id); return u && { id: u.id, nick: u.nick, tag: u.tag }; } }),
    userByHandle: stmt({ get: (nickLc, tag) => { const u = d.users.find((x) => x.nick_lc === nickLc && x.tag === tag); return u && { id: u.id, nick: u.nick, tag: u.tag, pass: u.pass }; } }),
    tagsForNick: stmt({ all: (nickLc) => d.users.filter((u) => u.nick_lc === nickLc).map((u) => ({ tag: u.tag })) }),
    allUsers: stmt({ all: () => d.users.map((u) => ({ id: u.id, nick: u.nick, tag: u.tag })) }),
    insertUser: stmt({ run: write((nick, nickLc, tag, pass, created) => {
      if (d.users.some((u) => u.nick_lc === nickLc && u.tag === tag)) throw new Error('UNIQUE constraint failed: users.nick_lc, users.tag');
      const id = ++d.seq.users;
      d.users.push({ id, nick, nick_lc: nickLc, tag, pass, created });
      return { changes: 1, lastInsertRowid: id };
    }) }),
    insertToken: stmt({ run: write((hash, userId, expires) => { d.tokens.push({ hash, user_id: userId, expires }); }) }),
    tokenUser: stmt({ get: (hash, t) => { const x = d.tokens.find((k) => k.hash === hash && k.expires > t); return x && { user_id: x.user_id }; } }),
    deleteToken: stmt({ run: write((hash) => remove('tokens', (k) => k.hash !== hash)) }),
    purgeTokens: stmt({ run: write((t) => remove('tokens', (k) => k.expires > t)) }),

    // ---- synced career profiles (nick, rlName, equipped title/tag, achievements, level) ----
    profileOf: stmt({ get: (userId) => { const p = d.profiles.find((x) => x.user_id === userId); return p ? JSON.parse(p.data) : null; } }),
    upsertProfile: stmt({ run: write((userId, data, updated) => {
      const json = typeof data === 'string' ? data : JSON.stringify(data);
      const p = d.profiles.find((x) => x.user_id === userId);
      if (p) Object.assign(p, { data: json, updated });
      else d.profiles.push({ user_id: userId, data: json, updated });
    }) }),

    // ---- friends (a < b) ----
    friendRow: stmt({ get: (a, b) => copy(d.friends.find((f) => f.a === a && f.b === b)) }),
    insertFriend: stmt({ run: write((a, b, requester, created) => {
      if (d.friends.some((f) => f.a === a && f.b === b)) throw new Error('UNIQUE constraint failed: friends.a, friends.b');
      d.friends.push({ a, b, requester, status: 'pending', created });
    }) }),
    acceptFriend: stmt({ run: write((a, b) => { for (const f of d.friends) if (f.a === a && f.b === b) f.status = 'accepted'; }) }),
    deleteFriend: stmt({ run: write((a, b) => remove('friends', (f) => !(f.a === a && f.b === b))) }),
    friendsOf: stmt({ all: (id) => d.friends.filter((f) => f.a === id || f.b === id).map((f) => {
      const o = user(f.a === id ? f.b : f.a);
      return o ? { ...f, uid: o.id, nick: o.nick, tag: o.tag } : null;
    }).filter(Boolean) }),

    // ---- clubs ----
    clubOf: stmt({ get: (userId) => { const c = d.clubs.find((x) => x.user_id === userId); return c && { data: hydrateClubJson(c.data) }; } }),
    upsertClub: stmt({ run: write((userId, data, updated) => {
      const compacted = compactClubJson(data);
      const c = d.clubs.find((x) => x.user_id === userId);
      if (c) Object.assign(c, { data: compacted, updated });
      else d.clubs.push({ user_id: userId, data: compacted, updated });
    }) }),

    // ---- scrims ----
    insertScrim: stmt({ run: write((host, guest, mode, format, hostClub, link, created, updated, kind = 'scrim') => {
      const id = ++d.seq.scrims;
      d.scrims.push({
        id, kind, host, guest, mode, format, status: 'invited',
        host_club: compactClubJson(hostClub), guest_club: null, result: null,
        host_report: null, guest_report: null, created, updated, link,
      });
      pruneScrims();
      return { changes: 1, lastInsertRowid: id };
    }) }),
    scrim: stmt({ get: (id) => copyScrim(d.scrims.find((s) => s.id === id)) }),
    activeBetween: stmt({ get: (h1, g1, h2, g2, kind = 'scrim') => {
      const s = d.scrims.find((x) => (x.kind || 'scrim') === kind && ['invited', 'live', 'disputed'].includes(x.status)
        && ((x.host === h1 && x.guest === g1) || (x.host === h2 && x.guest === g2)));
      return s && { id: s.id };
    } }),
    pendingBy: stmt({ get: (host, kind = 'scrim') => ({ n: d.scrims.filter((s) => (s.kind || 'scrim') === kind && s.host === host && s.status === 'invited').length }) }),
    setScrim: stmt({ run: write((status, guestClub, result, hostReport, guestReport, updated, id) => {
      const s = d.scrims.find((x) => x.id === id);
      if (!s) return { changes: 0 };
      Object.assign(s, {
        status,
        guest_club: guestClub != null ? compactClubJson(guestClub) : s.guest_club,
        result: result ?? s.result,
        host_report: hostReport,
        guest_report: guestReport,
        updated,
      });
      if (!['invited', 'live', 'disputed'].includes(status)) pruneScrims();
    }) }),
    scrimsOf: stmt({ all: (uid) => {
      const mine = new Set(d.scrim_mates.filter((m) => m.user_id === uid).map((m) => m.scrim_id));
      return d.scrims.filter((s) => (s.host === uid || s.guest === uid || mine.has(s.id)) && !['declined', 'cancelled'].includes(s.status))
        .sort((x, y) => y.updated - x.updated || x.id - y.id).slice(0, 50).map(copyScrim);
    } }),

    // ---- friends in a club's roster ----
    memberRow: stmt({ get: (owner, member) => copy(d.club_members.find((m) => m.owner === owner && m.member === member)) }),
    insertMember: stmt({ run: write((owner, member, created) => {
      if (owner === member) throw new Error('CHECK constraint failed: owner <> member');
      if (d.club_members.some((m) => m.owner === owner && m.member === member)) throw new Error('UNIQUE constraint failed: club_members');
      d.club_members.push({ owner, member, status: 'pending', created });
    }) }),
    acceptMember: stmt({ run: write((owner, member) => { for (const m of d.club_members) if (m.owner === owner && m.member === member) m.status = 'accepted'; }) }),
    deleteMember: stmt({ run: write((owner, member) => remove('club_members', (m) => !(m.owner === owner && m.member === member))) }),
    dropOtherInvites: stmt({ run: write((member, owner) => remove('club_members', (m) => !(m.member === member && m.status === 'pending' && m.owner !== owner))) }),
    membersOf: stmt({ all: (owner) => d.club_members.filter((m) => m.owner === owner).sort((x, y) => x.created - y.created)
      .map((m) => { const u = user(m.member); return u ? { ...m, nick: u.nick, tag: u.tag } : null; }).filter(Boolean) }),
    clubsOfMember: stmt({ all: (member) => d.club_members.filter((m) => m.member === member).sort((x, y) => x.created - y.created)
      .map((m) => { const u = user(m.owner); return u ? { ...m, nick: u.nick, tag: u.tag } : null; }).filter(Boolean) }),
    insertMate: stmt({ run: write((scrimId, userId, side) => {
      if (d.scrim_mates.some((m) => m.scrim_id === scrimId && m.user_id === userId)) return { changes: 0 };
      d.scrim_mates.push({ scrim_id: scrimId, user_id: userId, side });
    }) }),
    matesOf: stmt({ all: (scrimId) => d.scrim_mates.filter((m) => m.scrim_id === scrimId)
      .sort((x, y) => x.side.localeCompare(y.side) || x.user_id - y.user_id)
      .map((m) => { const u = user(m.user_id); return u ? { user_id: m.user_id, side: m.side, nick: u.nick, tag: u.tag } : null; }).filter(Boolean) }),

    // ---- Carreira Online ----
    league: stmt({ get: () => (d.league ? JSON.parse(JSON.stringify(d.league)) : undefined) }),
    setLeague: stmt({ run: write((league) => { d.league = league ? JSON.parse(JSON.stringify(league)) : null; }) }),
  };

  return { q, close: flushSync, flush: flushSync };
}

module.exports = { openStore };
