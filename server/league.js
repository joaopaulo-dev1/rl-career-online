'use strict';
// RL Career Online — Carreira Online: one season of a league that the room keeps, with
// clubs of people and clubs of career bots that the league's creator brings from his
// career. The room is only the server everyone plays on: each person in it signs up his
// own club (the team of his career save) and is its only human; being in the same room
// never puts two people in one club.
//
// The season runs on days. It is a round robin (every club meets every other once, one
// round a week), then the top four play semifinals and a final (top two straight to the
// final with fewer than four clubs), a week apart. A game with people in it is a live
// match, started by the people's own scrims: against a bot club as a match against bots,
// between two clubs of people as a live invite the other club accepts. Either side may
// instead simulate it from the ratings: at once against a bot club, and with the other
// owner's yes against a club of people. Games between two bot clubs are simulated when
// their day is over.
//
// Any club owner advances the day. A day with games of people still to play cannot be
// passed until they are played or simulated; the league's creator may pass it anyway,
// leaving those league games for another try (they are never simulated on their own,
// and the playoffs start once every league game is played).
//
// Each club of people plays the season with its own roster: a copy of his save's team
// taken at sign-up, which only the owner edits here (overalls, training, starters). It
// never changes his Online tab club or his career save, and they never change it.
//
// The league is kept in the room's file; the career saves on the PCs are never touched.

// Series lengths, as the career's own presets (league games / semifinals / final).
const FORMATS = {
  quick: { name: 'Rápido', league: 1, semi: 3, final: 3 },
  shortened: { name: 'Atual', league: 3, semi: 5, final: 7 },
  authentic: { name: 'Autêntico', league: 5, semi: 7, final: 7 },
};
const MIN_CLUBS = 3;
const MAX_CLUBS = 16;
const NEW_PLAYER_RATING = 60; // a new player starts where a new career player does
const LEAGUE_NAME_RE = /^[\p{L}\p{N} ._'-]{2,32}$/u;
const WEEK = 7; // days between two rounds, and between two trainings
// Training, as the career's: five sessions a week, each a fraction of a point that gets
// smaller as the player gets better (TRAIN_PER_SESSION at GAIN_KNEE, e-fold every GAIN_TAU).
const TRAIN_SLOTS = 5;
const TRAIN_PER_SESSION = 0.08;
const GAIN_KNEE = 60;
const GAIN_TAU = 16;

function createLeague(deps) {
  const {
    q, ApiError, now, push, handleOf, ownClub, validateClub, checkPlayer, checkLogo,
    simulate, openBotsScrim, openLiveInvite, cancelScrim,
  } = deps;

  // A league from before the season had days: round r on day 1 + (r-1)*WEEK, today the
  // day of its current round, and the games of people left behind in earlier rounds kept
  // for another try.
  function withDays(L) {
    if (!L || L.status === 'signup' || L.day != null) return L;
    const cur = Math.max(1, Math.min(L.round, L.rounds.length));
    L.day = 1 + (cur - 1) * WEEK;
    L.rounds.forEach((r, i) => r.forEach((f) => {
      f.day = 1 + i * WEEK;
      if (i + 1 < cur && f.status !== 'done') f.left = true;
    }));
    for (const stage of L.playoffs) for (const f of stage) f.day = L.day;
    return L;
  }
  const load = () => withDays(q.league.get() || null);
  const save = (L) => q.setLeague.run(L);
  const active = () => { const L = load(); return L && L.status !== 'done' ? L : null; };
  const need = (L) => { if (!L) throw new ApiError('no_league', 'Nenhuma Carreira Online nesta sala.'); return L; };
  const clubByKey = (L, key) => L.clubs.find((c) => c.key === key);
  const clubOfUser = (L, uid) => L.clubs.find((c) => c.kind === 'human' && c.humans.includes(uid));
  const owns = (L, uid) => L.clubs.find((c) => c.kind === 'human' && c.owner === uid);
  const fixtures = (L) => [...L.rounds.flat(), ...L.playoffs.flat()];
  const fixtureById = (L, id) => fixtures(L).find((f) => f.id === Number(id));
  const human = (L, key) => clubByKey(L, key)?.kind === 'human';
  const withPeople = (L, f) => human(L, f.home) || human(L, f.away);
  const bestOfOf = (L, f) => FORMATS[L.format][f.stage];

  // ---- views ----
  function clubView_(c) {
    const club = c.club;
    const byId = new Map(club.players.map((p) => [p.id, p]));
    const starters = [...new Set([club.me, ...club.lineup])].slice(0, 3).map((id) => byId.get(id)).filter(Boolean);
    const user = (id) => q.userById.get(id);
    return {
      key: c.key, kind: c.kind, name: club.name, abbrev: club.abbrev, colors: club.colors, hasLogo: !!c.logo,
      owner: c.owner ? { userId: c.owner, handle: handleOf(user(c.owner)) } : null,
      humans: (c.humans || []).map((id) => ({ userId: id, handle: handleOf(user(id)) })),
      starters: starters.map((p) => ({
        name: p.name, rating: p.rating, nation: p.nation || '',
        ...(p.title ? { title: p.title } : {}),
        ...(p.human ? { human: p.human.handle } : p.id === club.me && c.kind === 'human' ? { human: handleOf(user(c.owner)) } : {}),
      })),
    };
  }

  // The owner's own roster in the league, as its editor shows it: each player with the
  // fraction of a point his training has built, and the week's five sessions.
  const startersOf = (club) => [...new Set([club.me, ...club.lineup])].slice(0, 3);
  const exactOf = (p) => (typeof p.exact === 'number' ? p.exact : p.rating);
  function rosterView(L, c) {
    const on = new Set(startersOf(c.club));
    const t = c.club.training || {};
    const nameOf = (id) => c.club.players.find((p) => p.id === id && !p.human)?.name ?? null;
    return {
      players: c.club.players.map((p) => ({
        name: p.name, rating: p.rating, nation: p.nation || '', ...(p.title ? { title: p.title } : {}),
        progress: Math.round((exactOf(p) - Math.floor(exactOf(p))) * 100) / 100,
        me: p.id === c.club.me, starter: on.has(p.id), ...(p.human ? { human: p.human.handle } : {}),
      })),
      training: {
        slots: Array.from({ length: TRAIN_SLOTS }, (_, i) => nameOf((t.slots || [])[i])),
        ready: trainReady(L, c.club), daysLeft: trainDaysLeft(L, c.club),
      },
    };
  }

  function fixtureView(L, f) {
    return {
      id: f.id, stage: f.stage, round: f.round, day: f.day ?? null, home: f.home, away: f.away, status: f.status, bestOf: bestOfOf(L, f),
      homeWins: f.homeWins, awayWins: f.awayWins, games: f.games, simulated: !!f.simulated, attempts: f.attempts,
      scrimId: f.scrimId, people: withPeople(L, f), simAsk: f.simAsk || null, left: !!f.left,
    };
  }

  // Series won first, then games won minus lost, then games won.
  function table(L) {
    const rows = new Map(L.clubs.map((c) => [c.key, { key: c.key, played: 0, wins: 0, losses: 0, gamesWon: 0, gamesLost: 0 }]));
    for (const f of L.rounds.flat()) {
      if (f.status !== 'done') continue;
      const [h, a] = [rows.get(f.home), rows.get(f.away)];
      h.played++; a.played++;
      h.gamesWon += f.homeWins; h.gamesLost += f.awayWins;
      a.gamesWon += f.awayWins; a.gamesLost += f.homeWins;
      if (f.homeWins > f.awayWins) { h.wins++; a.losses++; } else { a.wins++; h.losses++; }
    }
    const name = (k) => clubByKey(L, k).club.name;
    return [...rows.values()].sort((x, y) => y.wins - x.wins || (y.gamesWon - y.gamesLost) - (x.gamesWon - x.gamesLost)
      || y.gamesWon - x.gamesWon || name(x.key).localeCompare(name(y.key)));
  }

  function view(L, uid) {
    if (!L) return null;
    const mine = clubOfUser(L, uid);
    const leagueLeft = L.rounds.flat().filter((f) => f.status !== 'done').length;
    return {
      id: L.id, name: L.name, status: L.status, created: L.created,
      owner: { userId: L.owner, handle: handleOf(q.userById.get(L.owner)) }, isOwner: L.owner === uid,
      format: { id: L.format, ...FORMATS[L.format] },
      round: L.round, rounds: L.rounds.length, day: L.day || 0, week: WEEK,
      // The games of people that keep today from being passed.
      due: L.status === 'signup' ? [] : due(L).map((f) => f.id),
      clubs: L.clubs.map(clubView_), mine: mine?.key || null, myOwn: !!(mine && mine.owner === uid),
      roster: mine && mine.owner === uid ? rosterView(L, mine) : null,
      table: L.status === 'signup' ? [] : table(L),
      league: L.rounds.map((r) => r.map((f) => fixtureView(L, f))),
      playoffs: L.playoffs.map((r) => r.map((f) => fixtureView(L, f))),
      leagueLeft, champion: L.champion,
    };
  }

  // Everyone in the room sees the league (in a room everyone is a friend).
  function broadcast(L) {
    for (const u of q.allUsers.all()) push(u.id, 'career', view(L, u.id));
  }
  const commit = (L) => { save(L); broadcast(L); return L; };

  // ---- clubs ----
  // The club as it plays this season: the team of the owner's career save as his Hub
  // sends it (validated like any club), or else his own Online tab club without the
  // friends in it; his own player from his career or a new one. He is its only human.
  function snapshot(uid, player, sent) {
    const club = sent != null ? validateClub(sent) : ownClub(uid);
    if (!club) throw new ApiError('no_club', 'Escolha o save da sua carreira: é o time dele que joga a Carreira Online.');
    const { logo, ...rest } = club;
    const snap = JSON.parse(JSON.stringify(rest));
    if (player?.mode === 'new') {
      const { name, nation } = checkPlayer(player.name, player.nation);
      if (snap.players.some((p) => p.id !== snap.me && p.name.toLowerCase() === name.toLowerCase()))
        throw new ApiError('bad_player', 'Já tem um jogador com esse nome no seu elenco.');
      const me = snap.players.find((p) => p.id === snap.me);
      Object.assign(me, { name, nation, rating: NEW_PLAYER_RATING });
      delete me.title;
    }
    return { club: snap, logo: logo || null, humans: [uid] };
  }

  function addClub(L, uid, player, sent) {
    if (L.clubs.length >= MAX_CLUBS) throw new ApiError('full', `A liga já tem ${MAX_CLUBS} clubes.`);
    const taken = clubOfUser(L, uid);
    if (taken) throw new ApiError('busy', `Você já está na liga, no ${taken.club.name}.`);
    const s = snapshot(uid, player, sent);
    if (L.clubs.some((c) => c.club.name.toLowerCase() === s.club.name.toLowerCase()))
      throw new ApiError('busy', `Já tem um ${s.club.name} na liga. Use outro save (ou outro time).`);
    L.clubs.push({ key: `u${uid}`, kind: 'human', owner: uid, humans: s.humans, club: s.club, logo: s.logo, newPlayer: player?.mode === 'new' });
  }

  // ---- days ----
  // Games of people whose day has come and that keep it from being passed: not played,
  // and not left for another try.
  const due = (L) => fixtures(L).filter((f) => withPeople(L, f) && f.status !== 'done' && f.day <= L.day && !f.left);
  const trainReady = (L, club) => ['season', 'playoffs'].includes(L.status)
    && (club.training?.lastDay == null || L.day - club.training.lastDay >= WEEK);
  const trainDaysLeft = (L, club) => (!['season', 'playoffs'].includes(L.status) ? null
    : trainReady(L, club) ? 0 : WEEK - (L.day - club.training.lastDay));

  // ---- schedule ----
  // Round robin by the circle method; a bye when the count is odd. Round r on day
  // 1 + (r-1)*WEEK.
  function roundRobin(L) {
    const keys = L.clubs.map((c) => c.key);
    if (keys.length % 2) keys.push(null);
    const n = keys.length;
    const rounds = [];
    for (let r = 0; r < n - 1; r++) {
      const round = [];
      for (let i = 0; i < n / 2; i++) {
        const [x, y] = [keys[i], keys[n - 1 - i]];
        if (x && y) round.push(r % 2 ? [y, x] : [x, y]);
      }
      rounds.push(round);
      keys.splice(1, 0, keys.pop());
    }
    return rounds.map((round, r) => round.map(([home, away]) => newFixture(L, 'league', r + 1, home, away, 1 + r * WEEK)));
  }

  function newFixture(L, stage, round, home, away, day) {
    return { id: ++L.seq, stage, round, day, home, away, status: 'pending', scrimId: null, hostKey: null, homeWins: 0, awayWins: 0, games: [], attempts: 0, simulated: false, simAsk: null };
  }

  // Game by game from the ratings until one side has the series (two bot clubs, or a
  // game its people chose to simulate).
  function simulateFixture(L, f) {
    const need_ = Math.floor(bestOfOf(L, f) / 2) + 1;
    const [h, a] = [clubByKey(L, f.home).club, clubByKey(L, f.away).club];
    let g = 0;
    while (f.homeWins < need_ && f.awayWins < need_) {
      const r = simulate(h, a, 3, (L.id * 7919 + f.id * 104729 + g++ * 31) >>> 0);
      f.games.push({ home: r.hostGoals, away: r.guestGoals });
      if (r.hostGoals > r.guestGoals) f.homeWins++; else f.awayWins++;
    }
    f.status = 'done';
    f.simulated = true;
    f.simAsk = null;
  }

  // Moves the season on as far as the day allows: closes the rounds whose day is over
  // (their bot games simulated), starts the playoffs a week after the last league game,
  // plays each stage's bot games when its day is over, and crowns the champion.
  function progress(L) {
    for (;;) {
      if (L.status === 'season') {
        while (L.round <= L.rounds.length && L.rounds[L.round - 1][0].day < L.day) {
          for (const f of L.rounds[L.round - 1]) if (!withPeople(L, f) && f.status !== 'done') simulateFixture(L, f);
          L.round++;
        }
        if (L.round <= L.rounds.length) return;
        if (L.rounds.flat().some((f) => f.status !== 'done')) return; // games left for another try
        const top = table(L).map((r) => r.key);
        const day = L.day + WEEK;
        L.playoffs = top.length >= 4
          ? [[newFixture(L, 'semi', 1, top[0], top[3], day), newFixture(L, 'semi', 1, top[1], top[2], day)]]
          : [[newFixture(L, 'final', 1, top[0], top[1], day)]];
        L.status = 'playoffs';
        continue;
      }
      if (L.status === 'playoffs') {
        const stage = L.playoffs[L.playoffs.length - 1];
        if (stage[0].day < L.day) for (const f of stage) if (!withPeople(L, f) && f.status !== 'done') simulateFixture(L, f);
        if (stage.some((f) => f.status !== 'done')) return;
        const winners = stage.map((f) => (f.homeWins > f.awayWins ? f.home : f.away));
        if (stage[0].stage === 'final') {
          L.champion = winners[0];
          L.status = 'done';
          L.finished = now();
          return;
        }
        L.playoffs.push([newFixture(L, 'final', 1, winners[0], winners[1], Math.max(L.day, stage[0].day) + WEEK)]);
        continue;
      }
      return;
    }
  }

  // The games a club of people can play now: in the league, any not yet played whose day
  // has come (earlier ones are retries); in the playoffs, the current stage's on its day.
  function playable(L, f) {
    if (f.status !== 'pending' || f.day > L.day) return false;
    if (L.status === 'season') return f.stage === 'league';
    if (L.status === 'playoffs') return L.playoffs[L.playoffs.length - 1].includes(f);
    return false;
  }
  // The owner's club in a game, and the other club.
  function sides(L, u, fixtureId) {
    const f = fixtureById(L, fixtureId);
    if (!f) throw new ApiError('not_found', 'Jogo não encontrado.');
    const mine = owns(L, u.id);
    if (!mine || ![f.home, f.away].includes(mine.key)) throw new ApiError('forbidden', 'Só o dono de um dos clubes decide esse jogo.');
    return { f, mine, other: clubByKey(L, f.home === mine.key ? f.away : f.home) };
  }
  // The owner's club, to edit its roster or its training.
  function ownedClub(L, u) {
    const c = owns(L, u.id);
    if (!c) throw new ApiError('not_found', 'Seu clube não está na liga.');
    return c;
  }
  function ownPlayer(club, name) {
    const p = typeof name === 'string' ? club.players.find((x) => !x.human && x.name.toLowerCase() === name.trim().toLowerCase()) : undefined;
    if (!p) throw new ApiError('bad_player', `${name} não é jogador do seu elenco.`);
    return p;
  }

  // ---- results from the matches ----
  // A scrim of a league game changed: done gives the result; cancelled or declined puts
  // the game back for another try.
  function scrimChanged(s) {
    const L = active();
    if (!L) return;
    const f = fixtures(L).find((x) => x.scrimId === s.id);
    if (!f || f.status !== 'live') return;
    if (s.status === 'done') {
      const r = JSON.parse(s.result || '{}');
      const hostHome = f.hostKey === f.home;
      const games = Array.isArray(r.games) ? r.games : [];
      f.games = games.map((g) => (hostHome ? { home: g.hostGoals, away: g.guestGoals } : { home: g.guestGoals, away: g.hostGoals }));
      const [hw, gw] = [Number(r.hostWins ?? (r.hostGoals > r.guestGoals ? 1 : 0)), Number(r.guestWins ?? (r.guestGoals > r.hostGoals ? 1 : 0))];
      [f.homeWins, f.awayWins] = hostHome ? [hw, gw] : [gw, hw];
      f.status = 'done';
    } else if (['cancelled', 'declined'].includes(s.status)) {
      f.status = 'pending';
      f.scrimId = null;
      f.hostKey = null;
      f.attempts++;
    } else return;
    progress(L);
    commit(L);
  }

  // ---- commands ----
  const commands = {
    'career.get': (u) => view(load(), u.id),

    // The creator names the league, picks the series lengths and brings the bot clubs
    // from his career (validated like any club); his own club (club: his save's team)
    // joins at once.
    'career.create': (u, { name, format, bots, player, club }) => {
      if (active()) throw new ApiError('busy', 'Já existe uma Carreira Online nesta sala.');
      const n = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
      if (!LEAGUE_NAME_RE.test(n)) throw new ApiError('bad_name', 'Nome da liga: 2–32 letras ou números.');
      if (!FORMATS[format]) throw new ApiError('bad_format', 'Formato inválido.');
      if (!Array.isArray(bots) || bots.length > MAX_CLUBS - 1) throw new ApiError('bad_club', `No máximo ${MAX_CLUBS - 1} times de bots.`);
      const prev = load();
      const L = { id: (prev?.id || 0) + 1, name: n, owner: u.id, format, status: 'signup', created: now(), seq: 0, clubs: [], rounds: [], round: 0, playoffs: [], champion: null };
      bots.forEach((t, i) => {
        const { logo, ...club } = validateClub({ ...t, logo: undefined });
        if (L.clubs.some((c) => c.club.name.toLowerCase() === club.name.toLowerCase())) throw new ApiError('bad_club', `Time repetido: ${club.name}.`);
        L.clubs.push({ key: `b${i + 1}`, kind: 'bot', club: { ...club, bots: true }, logo: null });
      });
      addClub(L, u.id, player, club);
      return view(commit(L), u.id);
    },
    // A bot club's crest, one per call (crests are large).
    'career.botLogo': (u, { key, logo }) => {
      const L = need(active());
      if (L.owner !== u.id) throw new ApiError('forbidden', 'Só quem criou a liga.');
      const c = clubByKey(L, String(key));
      if (!c || c.kind !== 'bot') throw new ApiError('not_found', 'Time não encontrado.');
      c.logo = checkLogo(logo);
      save(L);
      return true;
    },
    'career.logo': (u, { key }) => clubByKey(need(load()), String(key))?.logo || null,

    'career.join': (u, { player, club }) => {
      const L = need(active());
      if (L.status !== 'signup') throw new ApiError('bad_state', 'A temporada já começou.');
      addClub(L, u.id, player, club);
      return view(commit(L), u.id);
    },
    'career.leave': (u) => {
      const L = need(active());
      if (L.status !== 'signup') throw new ApiError('bad_state', 'A temporada já começou.');
      if (L.owner === u.id) throw new ApiError('bad_state', 'Você criou a liga: para sair, encerre a Carreira Online.');
      const c = owns(L, u.id);
      if (!c) throw new ApiError('not_found', 'Seu clube não está na liga.');
      L.clubs = L.clubs.filter((x) => x !== c);
      return view(commit(L), u.id);
    },
    'career.start': (u) => {
      const L = need(active());
      if (L.owner !== u.id) throw new ApiError('forbidden', 'Só quem criou a liga começa a temporada.');
      if (L.status !== 'signup') throw new ApiError('bad_state', 'A temporada já começou.');
      if (L.clubs.length < MIN_CLUBS) throw new ApiError('few', `A liga precisa de pelo menos ${MIN_CLUBS} clubes.`);
      L.rounds = roundRobin(L);
      L.round = 1;
      L.day = 1;
      L.status = 'season';
      progress(L);
      return view(commit(L), u.id);
    },
    // The owner of a club of people starts one of its games: a match against bots, or a
    // live invite to the other club's owner.
    'career.play': (u, { fixtureId }) => {
      const L = need(active());
      const { f, mine, other } = sides(L, u, fixtureId);
      if (!playable(L, f)) throw new ApiError('bad_state', f.status === 'live' ? 'Esse jogo já está aberto (veja em Seus jogos).' : 'Esse jogo não pode ser jogado agora.');
      const games = bestOfOf(L, f);
      // A bot club goes in as a club is sent (starters and "me" by name), with its crest.
      const nameOf = (id) => other.club.players.find((p) => p.id === id)?.name;
      const sent = { ...other.club, lineup: other.club.lineup.map(nameOf), me: nameOf(other.club.me), ...(other.logo ? { logo: other.logo } : {}) };
      const scrimId = other.kind === 'bot'
        ? openBotsScrim(u.id, mine.club, sent, games)
        : openLiveInvite(u.id, other.owner, mine.club, games);
      f.status = 'live';
      f.scrimId = scrimId;
      f.hostKey = mine.key;
      f.simAsk = null;
      commit(L);
      return view(L, u.id);
    },
    // Simulate a game instead of playing it: at once against a bot club; against a club of
    // people, it asks that club's owner, and simulates when he asks too (or says yes).
    'career.simulate': (u, { fixtureId }) => {
      const L = need(active());
      const { f, mine, other } = sides(L, u, fixtureId);
      if (!playable(L, f)) throw new ApiError('bad_state', f.status === 'live' ? 'Esse jogo já está sendo jogado.' : 'Esse jogo não pode ser decidido agora.');
      if (other.kind === 'human' && f.simAsk !== other.key) {
        f.simAsk = mine.key;
        return view(commit(L), u.id);
      }
      simulateFixture(L, f);
      progress(L);
      return view(commit(L), u.id);
    },
    'career.simAnswer': (u, { fixtureId, accept }) => {
      const L = need(active());
      const { f, mine } = sides(L, u, fixtureId);
      if (!f.simAsk || f.simAsk === mine.key) throw new ApiError('bad_state', 'Ninguém pediu para simular esse jogo.');
      if (accept === true) {
        if (!playable(L, f)) throw new ApiError('bad_state', 'Esse jogo não pode ser decidido agora.');
        simulateFixture(L, f);
        progress(L);
      } else f.simAsk = null;
      return view(commit(L), u.id);
    },
    // The next day. A day with games of people still to play is passed only by the
    // league's creator with force: its league games stay for another try.
    'career.day': (u, { force } = {}) => {
      const L = need(active());
      if (!owns(L, u.id) && L.owner !== u.id) throw new ApiError('forbidden', 'Só quem tem clube na liga avança os dias.');
      if (!['season', 'playoffs'].includes(L.status)) throw new ApiError('bad_state', 'A temporada ainda não começou.');
      const left = due(L);
      if (left.length) {
        const names = left.map((f) => `${clubByKey(L, f.home).club.name} x ${clubByKey(L, f.away).club.name}`).join(', ');
        if (force !== true) throw new ApiError('bad_state', `Hoje tem jogo: ${names}. Jogue ou simule antes de avançar.`);
        if (L.owner !== u.id) throw new ApiError('forbidden', 'Só quem criou a liga avança deixando jogos para depois.');
        if (left.some((f) => f.stage !== 'league' || f.status === 'live')) throw new ApiError('bad_state', 'Jogos dos playoffs e jogos em andamento não ficam para depois.');
        for (const f of left) { f.left = true; f.attempts++; f.simAsk = null; }
      }
      L.day++;
      progress(L);
      return view(commit(L), u.id);
    },
    // Training, as the career's: five sessions a week, each on one of the club's own
    // players (his own player too), set slot by slot.
    'career.trainSet': (u, { slot, player }) => {
      const L = need(active());
      const { club } = ownedClub(L, u);
      const i = Number(slot);
      if (!Number.isInteger(i) || i < 0 || i >= TRAIN_SLOTS) throw new ApiError('bad_player', 'Sessão inválida.');
      const slots = Array.from({ length: TRAIN_SLOTS }, (_, k) => club.training?.slots?.[k] ?? null);
      slots[i] = player == null ? null : ownPlayer(club, player).id;
      club.training = { lastDay: club.training?.lastDay ?? null, slots };
      return view(commit(L), u.id);
    },
    'career.train': (u) => {
      const L = need(active());
      const { club } = ownedClub(L, u);
      if (!trainReady(L, club)) {
        const n = trainDaysLeft(L, club);
        throw new ApiError('bad_state', n == null ? 'O treino começa com a temporada.' : `O próximo treino fica pronto em ${n} dia(s).`);
      }
      const ids = (club.training?.slots || []).filter((id) => id != null);
      const players = ids.map((id) => club.players.find((p) => p.id === id && !p.human)).filter(Boolean);
      if (!players.length) throw new ApiError('bad_state', 'Ponha alguém numa sessão primeiro.');
      for (const p of players) {
        const x = exactOf(p);
        if (x >= 99) continue;
        p.exact = Math.min(99, x + TRAIN_PER_SESSION * Math.exp(-(x - GAIN_KNEE) / GAIN_TAU));
        p.rating = Math.max(1, Math.min(99, Math.floor(p.exact)));
      }
      club.training.lastDay = L.day;
      return view(commit(L), u.id);
    },
    // The owner edits his club's roster for this league: overalls (1-99, his own career
    // players and his own player; a training session is one more point) and which of
    // them start. "Me" always starts, and the friends in the starting three keep their
    // places (they are in the league as people of this club). Games already open keep
    // the roster they started with.
    'career.roster': (u, { ratings, starters }) => {
      const L = need(active());
      const { club } = ownedClub(L, u);
      const own = club.players.filter((p) => !p.human);
      const byName = (n) => (typeof n === 'string' ? own.find((p) => p.name.toLowerCase() === n.trim().toLowerCase()) : undefined);
      const rated = new Map();
      if (ratings != null) {
        if (typeof ratings !== 'object' || Array.isArray(ratings)) throw new ApiError('bad_player', 'Overall inválido.');
        for (const [n, v] of Object.entries(ratings)) {
          const p = byName(n);
          if (!p) throw new ApiError('bad_player', `${n} não é jogador do seu elenco.`);
          const r = Number(v);
          if (!Number.isInteger(r) || r < 1 || r > 99) throw new ApiError('bad_player', `Overall de ${p.name}: de 1 a 99.`);
          rated.set(p, r);
        }
      }
      let lineup = null;
      if (starters != null) {
        if (!Array.isArray(starters)) throw new ApiError('bad_player', 'Titulares inválidos.');
        const picked = starters.map(byName);
        if (picked.includes(undefined)) throw new ApiError('bad_player', 'Titular fora do seu elenco.');
        const friends = startersOf(club).filter((id) => club.players.find((p) => p.id === id)?.human);
        lineup = [...new Set([club.me, ...picked.map((p) => p.id), ...friends])];
        if (lineup.length !== 3) throw new ApiError('bad_player', `Escolha 3 titulares (você${friends.length ? ' e os amigos' : ''} entre eles).`);
      }
      // A changed overall starts over from that point (its training fraction is dropped).
      for (const [p, r] of rated) if (p.rating !== r) { p.rating = r; delete p.exact; }
      if (lineup) club.lineup = lineup;
      return view(commit(L), u.id);
    },
    'career.end': (u) => {
      const L = need(load());
      if (L.owner !== u.id) throw new ApiError('forbidden', 'Só quem criou a liga pode encerrar.');
      for (const f of fixtures(L)) if (f.status === 'live' && f.scrimId) { try { cancelScrim(f.scrimId); } catch { /* already over */ } }
      q.setLeague.run(null);
      for (const x of q.allUsers.all()) push(x.id, 'career', null);
      return null;
    },
  };

  // The club a user plays a league game with, when that scrim is one (else null).
  function clubForScrim(scrimId, uid) {
    const L = active();
    const f = L && fixtures(L).find((x) => x.scrimId === scrimId);
    const c = f && owns(L, uid);
    return c && [f.home, f.away].includes(c.key) ? c.club : null;
  }

  return { commands, scrimChanged, clubForScrim, view: (uid) => view(load(), uid) };
}

module.exports = { createLeague, FORMATS, NEW_PLAYER_RATING, WEEK };
