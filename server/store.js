'use strict';
// RL Career Online — the server's storage: plain JavaScript tables kept in memory and
// written to one JSON file. The server runs inside every Hub (Electron's Node has no
// SQLite) as well as on its own, so this needs nothing but Node.
//
// openStore(file) gives the queries the server uses, each with the shape of a prepared
// statement: get() one row or undefined, all() a list, run() a change ({ lastInsertRowid }).
// Rows come back as copies. ':memory:' keeps everything in memory (tests).

const fs = require('fs');
const path = require('path');

const SAVE_DELAY_MS = 200;

function emptyData() {
  return {
    version: 1, seq: { users: 0, scrims: 0 },
    users: [], tokens: [], friends: [], clubs: [], scrims: [], club_members: [], scrim_mates: [], league: null,
  };
}

function openStore(file) {
  const memory = file === ':memory:';
  let d = emptyData();
  if (!memory) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) d = { ...emptyData(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  }

  // Writes go to the file shortly after a change (one write for a burst), through a
  // temporary file so a crash never leaves half a file.
  let timer = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (memory) return;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(d));
    fs.renameSync(tmp, file);
  };
  const changed = () => { if (!memory && !timer) timer = setTimeout(flush, SAVE_DELAY_MS); };

  const copy = (r) => (r ? { ...r } : undefined);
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
      return { ...f, uid: o.id, nick: o.nick, tag: o.tag };
    }) }),

    // ---- clubs ----
    clubOf: stmt({ get: (userId) => { const c = d.clubs.find((x) => x.user_id === userId); return c && { data: c.data }; } }),
    upsertClub: stmt({ run: write((userId, data, updated) => {
      const c = d.clubs.find((x) => x.user_id === userId);
      if (c) Object.assign(c, { data, updated });
      else d.clubs.push({ user_id: userId, data, updated });
    }) }),

    // ---- scrims ----
    // kind: 'scrim' (the Online tab's) or 'career' (a Carreira Online game). The two
    // never get in each other's way: each kind has its own open matches and invites.
    // Rows from before kinds are scrims.
    insertScrim: stmt({ run: write((host, guest, mode, format, hostClub, link, created, updated, kind = 'scrim') => {
      const id = ++d.seq.scrims;
      d.scrims.push({
        id, kind, host, guest, mode, format, status: 'invited', host_club: hostClub, guest_club: null, result: null,
        host_report: null, guest_report: null, created, updated, link,
      });
      return { changes: 1, lastInsertRowid: id };
    }) }),
    scrim: stmt({ get: (id) => copy(d.scrims.find((s) => s.id === id)) }),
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
        status, guest_club: guestClub ?? s.guest_club, result: result ?? s.result,
        host_report: hostReport, guest_report: guestReport, updated,
      });
    }) }),
    scrimsOf: stmt({ all: (uid) => {
      const mine = new Set(d.scrim_mates.filter((m) => m.user_id === uid).map((m) => m.scrim_id));
      return d.scrims.filter((s) => (s.host === uid || s.guest === uid || mine.has(s.id)) && !['declined', 'cancelled'].includes(s.status))
        .sort((x, y) => y.updated - x.updated || x.id - y.id).slice(0, 50).map(copy);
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
      .map((m) => { const u = user(m.member); return { ...m, nick: u.nick, tag: u.tag }; }) }),
    clubsOfMember: stmt({ all: (member) => d.club_members.filter((m) => m.member === member).sort((x, y) => x.created - y.created)
      .map((m) => { const u = user(m.owner); return { ...m, nick: u.nick, tag: u.tag }; }) }),
    insertMate: stmt({ run: write((scrimId, userId, side) => {
      if (d.scrim_mates.some((m) => m.scrim_id === scrimId && m.user_id === userId)) return { changes: 0 };
      d.scrim_mates.push({ scrim_id: scrimId, user_id: userId, side });
    }) }),
    matesOf: stmt({ all: (scrimId) => d.scrim_mates.filter((m) => m.scrim_id === scrimId)
      .sort((x, y) => x.side.localeCompare(y.side) || x.user_id - y.user_id)
      .map((m) => { const u = user(m.user_id); return { user_id: m.user_id, side: m.side, nick: u.nick, tag: u.tag }; }) }),

    // ---- Carreira Online: the room's one league, kept whole (null when there is none) ----
    league: stmt({ get: () => (d.league ? JSON.parse(JSON.stringify(d.league)) : undefined) }),
    setLeague: stmt({ run: write((league) => { d.league = league ? JSON.parse(JSON.stringify(league)) : null; }) }),
  };

  return { q, close: flush };
}

module.exports = { openStore };
