// Skyfall Royale online backend on Google Firebase (free "Spark" plan: always on, no PC needed).
// Accounts = Firebase Authentication. Matchmaking + match traffic = Firebase Realtime Database.
// The game talks to this file with the same small messages it used for the old server:
//   send({t:'signup'|'login'|'logout'|'queue'|'unqueue'|'startNow'|'st'|'ev'|'leave'|'result'|'friendAdd'|'invite'|..., ...})
//   onNet({t:'auth'|'lobby'|'start'|'st'|'ev'|'left'|'stats'|'social', ...})
// Teams (solo/duo/trio/squad): the game decides who won, because it sees every fighter's death.
(function () {
  'use strict';
  const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
  const EMAIL_DOMAIN = '@players.skyfall-royale.game'; // usernames become hidden emails for Firebase Auth
  const MAPS = ['isle', 'frost', 'dune', 'night', 'ember', 'reef', 'prism'];   // same ids as in index.html
  const COUNTDOWN = 60, MAX_PLAYERS = 100;   // waiting lobby: 60s for players to join; only an admin can skip it
  const newStats = () => ({ matches: 0, wins: 0, kills: 0, top5: 0, bestKills: 0, xp: 0, dmg: 0 });
  const toEmail = u => String(u).toLowerCase() + EMAIL_DOMAIN;
  function errText(e) {
    const c = (e && e.code) || '';
    if (c.includes('email-already-in-use')) return 'That username is taken';
    if (c.includes('wrong-password') || c.includes('user-not-found') || c.includes('invalid-credential') || c.includes('invalid-login') || c.includes('invalid-email')) return 'Wrong username or password';
    if (c.includes('weak-password')) return 'Password must be at least 6 characters';
    if (c.includes('too-many-requests')) return 'Too many attempts — wait a minute and try again';
    if (c.includes('network')) return 'No internet connection';
    if (c.includes('operation-not-allowed')) return 'Email/Password sign-in is not turned on in Firebase (see SETUP-ONLINE.txt)';
    if (c.includes('permission-denied') || /permission/i.test(e && e.message || '')) return 'Firebase database rules are not set up (see SETUP-ONLINE.txt)';
    return (e && e.message) || 'Something went wrong';
  }

  function createFirebaseNet(app, onNet) {
    const auth = app.auth(), db = app.database(), SV = globalThis.firebase.database.ServerValue;
    let user = null, profile = null, offset = 0, pendingName = null, q = null, match = null, starting = false, social = null;
    db.ref('.info/serverTimeOffset').on('value', s => { offset = s.val() || 0; onNet({ t: 'time', off: offset }); });
    db.ref('.info/connected').on('value', s => onNet({ t: 'net', on: s.val() === true }));
    // items the admin put in the store with the skin maker (everyone can read them, only admins can write)
    db.ref('shop').on('value', s => onNet({ t: 'shop', items: s.val() || {} }), () => {});
    // when the live event really starts. Everyone can read it, only an admin can set it, once
    db.ref('event').on('value', s => onNet({ t: 'event', at: Number(s.val()) || 0 }), () => {});
    const now = () => Date.now() + offset;
    const quiet = p => { if (p && p.catch) p.catch(() => {}); };   // match traffic after the match was cleaned up is refused: that's fine
    let down = false, downT = 0;   // the connection dropped, and we're waiting for it to come back

    async function loadProfile(u) {
      const ref = db.ref('users/' + u.uid);
      let p = (await ref.once('value')).val();
      if (!p) { p = { name: pendingName || (u.email || 'player').split('@')[0], stats: newStats(), created: now() }; await ref.set(p); }
      if (!p.stats) p.stats = newStats();
      pendingName = null;
      return p;
    }
    auth.onAuthStateChanged(async u => {
      user = u;
      if (u) {
        try { profile = await loadProfile(u); onNet({ t: 'auth', ok: true, auto: true, user: { name: profile.name, stats: profile.stats, progress: profile.progress || null, maps: profile.maps || null } }); startSocial(); }
        catch (e) { onNet({ t: 'auth', ok: false, auto: true, err: errText(e) }); }
      } else { stopSocial(); profile = null; onNet({ t: 'auth', ok: false, auto: true, signedOut: true }); }
    });

    /* ---------------- matchmaking ---------------- */
    async function joinQueue(colors, size, nb, maps, ev) {
      if (!user || !profile || match || q) return;
      if (social && social.partyId && social.partyId !== user.uid) return;   // party members wait for their leader
      size = [1, 2, 3, 4].includes(size) ? size : 1; nb = !!nb;
      const party = social && social.party && social.partyId === user.uid ? social.party : null, members = {};
      if (party) for (const k in party.members || {}) if (!party.members[k].off) members[k] = { name: party.members[k].name, colors: party.members[k].colors || {} };
      members[user.uid] = { name: profile.name, colors: colors || {} };
      const ref = db.ref('queue/' + user.uid);
      q = { ref, size, nb, key: ev ? 'ev' : (nb ? 'z' : '') + size, ev: Number(ev) || 0, maps: MAPS.filter(m => (maps || MAPS.slice(0, 4)).includes(m)), list: [], lobbyStart: null, offs: [] };
      q.entry = { name: profile.name, colors: colors || {}, size, nb, members, t: now() }; if (q.ev) q.entry.ev = true;   // kept, to stand in line again (same place) after a connection drop
      await ref.set(Object.assign({}, q.entry, { t: SV.TIMESTAMP }));
      ref.onDisconnect().remove();
      if (party) db.ref('parties/' + user.uid).update({ q: true, match: null });
      const listen = (r, ev, fn) => { r.on(ev, fn); q.offs.push(() => r.off(ev, fn)); };
      listen(db.ref('queue').orderByChild('t'), 'value', s => {
        if (!q) return; const list = [];
        s.forEach(c => {
          const v = c.val();
          if (!v || !v.name || v.match || !v.t || now() - v.t > 3 * 3600e3 || (v.size || 1) !== q.size || !!v.nb !== q.nb || !!v.ev !== !!q.ev) return;
          const ms = v.members ? Object.keys(v.members).map(k => ({ uid: k, name: v.members[k].name, colors: v.members[k].colors || {} })) : [{ uid: c.key, name: v.name, colors: v.colors || {} }];
          list.push({ uid: c.key, name: v.name, members: ms, t: v.t, vote: q.maps.includes(v.vote) ? v.vote : null });
        });
        q.list = list; updateLobby();
      });
      listen(db.ref('lobbyStart/' + q.key), 'value', s => { if (q) { q.lobbyStart = s.val(); updateLobby(); } });
      listen(db.ref('queue/' + user.uid + '/match'), 'value', s => { const id = s.val(); if (id) enterMatch(id); });
      q.tick = setInterval(updateLobby, 1000);
    }
    function updateLobby() {
      if (!q || !user) return;
      const list = q.list, host = list[0], amHost = !!host && host.uid === user.uid, ls0 = db.ref('lobbyStart/' + q.key);
      const names = [].concat(...list.map(e => e.members.map(p => p.name)));
      let countdown = null;
      const ls = q.ev ? q.ev - COUNTDOWN * 1000 : q.lobbyStart && now() - q.lobbyStart < (COUNTDOWN + 20) * 1000 ? q.lobbyStart : null; // ignore stale timers
      if (list.length >= 1) {   // bots fill the empty spots, so the countdown starts as soon as anyone is waiting
        if (ls) countdown = Math.max(0, Math.ceil(COUNTDOWN - (now() - ls) / 1000));
        else if (amHost) ls0.set(SV.TIMESTAMP);
      } else if (amHost && q.lobbyStart) ls0.remove();
      onNet({ t: 'lobby', players: names, host: host ? host.name : null, countdown, size: q.size, nb: q.nb, ev: !!q.ev, votes: tally(list) });
      if (amHost && (countdown === 0 || names.length >= MAX_PLAYERS)) hostStart();
      // the first in line starts the match; if their game is stuck, the next ones step in after 6, 12 and 18 seconds
      const me = list.findIndex(e => e.uid === user.uid);
      if (me > 0 && me < 4 && countdown === 0 && now() - ls > (COUNTDOWN + me * 6) * 1000) hostStart();
    }
    // votes per map; a party votes with all its players
    function tally(list) { const v = {}; for (const e of list) if (e.vote) v[e.vote] = (v[e.vote] || 0) + e.members.length; return v; }
    // most votes wins; a tie, or no votes at all, is settled at random
    function pickMap(votes) { const top = Math.max(0, ...Object.values(votes)), best = top ? q.maps.filter(m => votes[m] === top) : q.maps; return best[Math.floor(Math.random() * best.length)]; }
    async function hostStart() {
      if (!q || starting || !q.list.length) return;
      starting = true;
      try {
        const size = q.size, key = q.key, nb = q.nb, first = q.list[0].uid, ev = !!q.ev, map = pickMap(tally(q.list)), list = [], teams = [];
        let n = 0;
        for (const e of q.list) { if (n + e.members.length > MAX_PLAYERS) continue; list.push(e); n += e.members.length; }
        // a party plays as its own team; players who came alone fill the open spots
        for (const e of list) if (e.members.length > 1) for (let i = 0; i < e.members.length; i += size) teams.push(e.members.slice(i, i + size));
        for (const e of list) if (e.members.length === 1) { const t = teams.find(t => t.length < size); if (t) t.push(e.members[0]); else teams.push([e.members[0]]); }
        const claim = await db.ref('queue/' + first + '/claim').transaction(v => v && now() - v < 8000 ? undefined : now());   // only one game can start this group
        if (!claim.committed || !q) return;
        const ref = db.ref('matches').push(), players = {};
        let k = 0;
        teams.forEach((t, ti) => t.forEach(p => { players['p' + (++k)] = { uid: p.uid, name: p.name, colors: p.colors, team: ti }; }));
        await ref.set({ seed: Math.floor(Math.random() * 2147483647), created: SV.TIMESTAMP, size, map, nb, ev, players, uids: uidList(players) });
        const upd = { ['lobbyStart/' + key]: null };
        list.forEach(e => { upd['queue/' + e.uid + '/match'] = ref.key; if (e.members.length > 1) upd['parties/' + e.uid + '/match'] = Object.assign({ id: ref.key, t: SV.TIMESTAMP }, ev ? { ev } : {}); });
        await db.ref().update(upd);
        // tidy up matches nobody cleaned (older than 2 hours) so the free storage never fills up
        db.ref('matches').orderByChild('created').endAt(now() - 2 * 3600e3).once('value', s => s.forEach(c => { c.ref.remove(); }));
      } catch (e) { console.warn('Could not start match', e); }
      finally { starting = false; }
    }
    const uidList = players => { const u = {}; for (const k in players) u[players[k].uid] = true; return u; };
    function stopQueue() {
      if (!q) return;
      clearInterval(q.tick); q.offs.forEach(f => f());
      q.ref.onDisconnect().cancel(); q.ref.remove();
      if (social && social.partyId === user.uid && social.party) db.ref('parties/' + user.uid + '/q').set(false);
      q = null;
    }

    /* ---------------- in a match ---------------- */
    async function enterMatch(id) {
      if (match) return;
      let m = null;
      for (let i = 0; i < 4 && !(m && m.players); i++) { if (i) await new Promise(r => setTimeout(r, 600)); m = (await db.ref('matches/' + id).once('value')).val(); }   // it can take a moment to arrive
      if (!m || !m.players || !user || match) return;
      const me = Object.keys(m.players).find(k => m.players[k].uid === user.uid);
      if (!me) return;
      stopQueue();
      const ids = Object.keys(m.players);
      const base = db.ref('matches/' + id);
      // bots fill every empty spot up to MAX_PLAYERS (ids b1, b2, ...); they count as fighters for the win
      const botIds = Array.from({ length: m.custom || m.ev ? 0 : Math.max(0, MAX_PLAYERS - ids.length) }, (_, i) => 'b' + (i + 1));
      match = { id, me, base, alive: new Set([...ids, ...botIds]), offs: [] };
      setPresence('match');
      if (social && social.partyId && social.partyId !== user.uid) db.ref('parties/' + social.partyId + '/members/' + user.uid + '/ready').set(false);   // ready up again for the next one
      base.child('left/' + me).onDisconnect().set('lost');
      base.child('st/' + me).onDisconnect().remove();
      onNet({ t: 'start', seed: m.seed, you: me, size: m.size || 1, map: m.map || 'isle', nb: !!m.nb, ev: !!m.ev, custom: m.custom || null, players: ids.map((k, i) => ({ id: k, name: m.players[k].name, colors: m.players[k].colors || {}, team: m.players[k].team != null ? m.players[k].team : i })) });
      const listen = (r, ev, fn) => { r.on(ev, fn); match.offs.push(() => r.off(ev, fn)); };
      const seen = new Set(), mine = match;
      const onSt = c => { seen.add(c.key); if (c.key === me) return; const v = c.val(); if (v) { v.t = 'st'; v.id = c.key; onNet(v); } };
      listen(base.child('st'), 'child_added', onSt);
      listen(base.child('st'), 'child_changed', onSt);
      listen(base.child('ev'), 'child_added', c => {
        const v = c.val(); if (!v || !v.e || v.from === me || !match) return;
        if (v.e.k === 'dead') { match.alive.delete(v.e.bot || v.from); }   // a bot's death is sent by the game running it
        onNet({ t: 'ev', from: v.from, e: v.e });
      });
      // all bots' positions, shared by the player whose game runs them
      listen(base.child('bots'), 'value', s => { const d = s.val(); if (d) onNet({ t: 'bots', d }); });
      const gone = k => {
        if (match !== mine) return;
        onNet({ t: 'gone', id: k });   // closed the match (alive or not) - decides who runs the bots
        if (!match.alive.has(k)) return;
        match.alive.delete(k); onNet({ t: 'left', id: k });
      };
      listen(base.child('left'), 'child_added', c => {
        const k = c.key; if (!match || k === me) return;
        if (c.val() !== 'lost') return gone(k);
        setTimeout(async () => { if (match === mine && (await base.child('left/' + k).once('value')).val()) gone(k); }, 12000);   // lost the connection: they get 12 seconds to come back
      });
      setTimeout(() => { if (match === mine && !down) for (const k of ids) if (k !== me && !seen.has(k)) gone(k); }, 75000);   // never showed up
    }
    // a match on a small map (1v1 arena or a creator map), only for the leader's own party
    async function startDuel(map, nb) {
      const p = social && social.party, mem = p && social.partyId === user.uid ? Object.keys(p.members || {}).filter(k => !p.members[k].off) : [];
      if (match || q || starting || mem.length < 2 || mem.length > 4 || !map) return;
      starting = true;
      try {
        const ref = db.ref('matches').push(), players = {};
        mem.sort((a, b) => (b === user.uid) - (a === user.uid)).forEach((uid, i) => { players['p' + (i + 1)] = { uid, name: p.members[uid].name, colors: p.members[uid].colors || {}, team: i }; });
        await ref.set({ seed: Math.floor(Math.random() * 2147483647), created: SV.TIMESTAMP, size: 1, map: map.t, nb: !!nb, custom: { n: map.n, t: map.t, d: map.d }, players, uids: uidList(players) });
        await db.ref('parties/' + user.uid + '/match').set({ id: ref.key, t: SV.TIMESTAMP });
        await enterMatch(ref.key);
      } finally { starting = false; }
    }
    // the live event, late or already on: any party member takes the whole party in. If two press at once, the first match counts for both
    async function partyEvent() {
      const leader = social && social.partyId, p = leader && social.party, fresh = v => !!v && !!v.ev && now() - (v.t || 0) < 200e3;
      try {
        if (p && !match) {
          let cur = p.match;
          if (!fresh(cur)) {
            const ref = db.ref('matches').push(), players = {};
            Object.keys(p.members).filter(k => !p.members[k].off).sort((a, b) => (b === leader) - (a === leader) || (a < b ? -1 : 1)).forEach((uid, i) => { players['p' + (i + 1)] = { uid, name: p.members[uid].name, colors: p.members[uid].colors || {}, team: 0 }; });
            await ref.set({ seed: 1, created: SV.TIMESTAMP, size: 4, map: 'isle', nb: true, ev: true, players, uids: uidList(players) });
            cur = (await db.ref('parties/' + leader + '/match').transaction(v => fresh(v) ? undefined : { id: ref.key, t: now(), ev: true })).snapshot.val();
            if (cur.id !== ref.key) quiet(ref.remove());
          }
          await enterMatch(cur.id);
        }
      } catch (e) { console.warn('Could not start the party event', e); }
      if (!match) onNet({ t: 'evSolo' });
    }
    /* ---------------- Creator Island ----------------
       users/<uid>/maps/<m0..m4> = {n,t,d,m}          your own maps (n name, t theme, d pieces, m when saved)
       cmapWait/<uid>/<m0..m4> = {n,t,d,by,c[,no]}    sent in, waiting for an admin to look (no: turned down)
       cmapLive/<uid>_<m0..m4> = {n,t,d,by,uid,c}     approved: everybody can play it (only admins can write)
       cmapReports/<live key>/<uid> = true */
    async function mapList(admin) {
      const one = async (path, r) => (await (r || db.ref(path)).once('value')).val() || {};
      const [live, mine] = await Promise.all([one('', db.ref('cmapLive').orderByChild('c').limitToLast(60)), one('cmapWait/' + user.uid)]);
      const [all, reps] = admin ? await Promise.all([one('cmapWait'), one('cmapReports')]) : [{}, {}];
      const st = {}, wait = [], rn = {};
      for (const k in live) if (live[k].uid === user.uid) st[k.slice(user.uid.length + 1)] = 'live';
      for (const k in mine) st[k] = mine[k].no ? 'no' : 'wait';
      for (const u in all) for (const k in all[u]) if (!all[u][k].no) wait.push(Object.assign({}, all[u][k], { key: u + '_' + k, uid: u, id: k }));
      for (const k in reps) if (live[k]) rn[k] = Object.keys(reps[k]).length;
      onNet({ t: 'cmaps', live: Object.keys(live).map(k => Object.assign({ key: k }, live[k])).sort((a, b) => b.c - a.c), mine: st, wait: wait.sort((a, b) => a.c - b.c), reps: rn });
    }
    // take a map out of the waiting list, but only if it is still the one the admin looked at
    async function mapChecked(m, value) {
      const r = db.ref('cmapWait/' + m.uid + '/' + m.id), cur = (await r.once('value')).val();
      if (cur && cur.c === m.c) await (value ? r.child('no').set(true) : r.remove());
    }
    function leaveMatch() {
      if (!match) return;
      const m = match; match = null;
      m.offs.forEach(f => f());
      quiet(m.base.child('left/' + m.me).set(true));
      m.base.child('left/' + m.me).onDisconnect().cancel();
      m.base.child('st/' + m.me).onDisconnect().cancel();
      quiet(m.base.child('st/' + m.me).remove());
      setPresence('lobby');
    }
    // Matches being played right now, for the admin panel. Only the match ids are listed first ("shallow"),
    // then a few small parts of each: a whole match also holds every shot fired and can be megabytes.
    async function liveMatches() {
      const res = await fetch(db.ref('matches').toString() + '.json?shallow=true&auth=' + await user.getIdToken());
      if (!res.ok) throw new Error('could not read the matches (' + res.status + ')');
      const ids = Object.keys(await res.json() || {}).sort().slice(-40), get = async p => (await db.ref('matches/' + p).once('value')).val();   // ids sort by time, newest last
      const list = await Promise.all(ids.map(async id => {
        const [created, st, left] = await Promise.all(['created', 'st', 'left'].map(k => get(id + '/' + k)));
        const on = st || {}, gone = left || {}, age = Math.max(0, (now() - created) / 1000);
        // someone must still be connected; a match that is only just loading has no updates yet
        if (!created || (!Object.keys(on).some(k => !gone[k]) && (age > 60 || left))) return null;
        const [players, size, bots, duel] = await Promise.all(['players', 'size', 'bots', 'custom/n'].map(k => get(id + '/' + k)));
        if (!players) return null;
        const who = Object.keys(players).map(k => ({ name: String(players[k].name || '?'), hp: on[k] && on[k].hp || 0,
          st: gone[k] ? 'left' : !on[k] ? (age > 60 ? 'left' : 'loading') : on[k].out ? 'out' : on[k].dn ? 'down' : 'alive' }));
        return { id, age, size: size || 1, players: who, bots: duel ? 0 : bots ? Object.keys(bots).length : Math.max(0, MAX_PLAYERS - who.length) };
      }));
      return list.filter(Boolean).reverse();
    }
    async function saveResult(r) {
      if (!user) return;
      const k = Math.max(0, Math.min(99, r.kills | 0)), pl = Math.max(1, Math.min(100, r.placement | 0));
      const res = await db.ref('users/' + user.uid + '/stats').transaction(s => {
        s = Object.assign(newStats(), s || {});
        s.matches++; s.kills += k; s.dmg += Math.max(0, Math.min(5000, r.dmg | 0)); s.xp += Math.max(0, Math.min(5000, r.xp | 0));
        if (r.won) s.wins++; if (pl <= 5) s.top5++; s.bestKills = Math.max(s.bestKills, k);
        return s;
      });
      if (profile && res && res.snapshot) { profile.stats = res.snapshot.val(); onNet({ t: 'stats', stats: profile.stats }); }
    }

    /* ---------------- friends & party ----------------
       names/<lower name> = uid               lets you find a player by username
       friends/<uid>/<friend uid> = name      both sides are written when a request is accepted
       requests/<to uid>/<from uid> = name    friend requests
       presence/<uid> = {name, st}            online now (removed when the tab closes)
       invites/<to uid>/<leader uid> = {name,t}
       parties/<leader uid> = {size, q, match:{id,t}, members:{uid:{name,colors}}} */
    function startSocial() {
      stopSocial();
      const me = user.uid, S = social = { offs: [], friends: {}, pres: {}, requests: {}, invites: {}, party: null, partyId: null, partyOff: null };
      const listen = (r, ev, fn) => { r.on(ev, fn); S.offs.push(() => r.off(ev, fn)); };
      db.ref('names/' + profile.name.toLowerCase()).set(me).catch(() => {});
      quiet(db.ref('parties/' + me).remove());   // a party left over from a closed tab
      let wasOn = false, told = false;
      listen(db.ref('.info/connected'), 'value', s => {
        if (social !== S) return;
        if (!s.val()) { if (wasOn && !down) { down = true; downT = setTimeout(() => { told = true; onNet({ t: 'conn', on: false }); }, 2500); } return; }
        wasOn = true; db.ref('presence/' + me).onDisconnect().remove(); setPresence(match ? 'match' : 'lobby');
        if (!down) return;
        down = false; clearTimeout(downT); if (told) { told = false; onNet({ t: 'conn', on: true }); }
        comeBack().catch(e => console.warn('Could not rejoin', e));
      });
      listen(db.ref('friends/' + me), 'value', s => {
        const f = s.val() || {};
        for (const uid in S.pres) if (!(uid in f)) { S.pres[uid].off(); delete S.pres[uid]; }
        for (const uid in f) if (!S.pres[uid]) {
          const r = db.ref('presence/' + uid), w = { v: null }, fn = x => { w.v = x.val(); emitSocial(); };
          w.off = () => r.off('value', fn); S.pres[uid] = w; r.on('value', fn);
        }
        S.friends = f; emitSocial();
      });
      listen(db.ref('requests/' + me), 'value', s => { S.requests = s.val() || {}; emitSocial(); });
      listen(db.ref('invites/' + me), 'value', s => { S.invites = s.val() || {}; emitSocial(); });
      // coins an admin sent: the game adds them to the wallet, then says giftDone so they're removed
      listen(db.ref('gifts/' + me), 'child_added', c => { const v = c.val(); if (v && (v.coins > 0 || typeof v.item === 'string')) onNet({ t: 'gift', id: c.key, coins: Math.min(1e7, Math.floor(v.coins) || 0), item: v.item || null, kind: v.kind || null, from: String(v.from || '') }); });
      emitSocial();
    }
    // the server tidied up after us when the connection dropped: put everything back
    async function comeBack() {
      if (q) { q.ref.onDisconnect().remove(); await q.ref.update(q.entry); }
      if (match) { const m = match; m.base.child('left/' + m.me).onDisconnect().set('lost'); m.base.child('st/' + m.me).onDisconnect().remove(); await m.base.child('left/' + m.me).remove(); }
      if (social && social.partyId) { const r = db.ref('parties/' + social.partyId + '/members/' + user.uid + '/off'); r.onDisconnect().set(true); await r.remove(); }
    }
    // somebody in the party has been offline for 15 seconds
    async function dropLost(S, leader) {
      if (social !== S || S.partyId !== leader || !S.party || down) return;
      const mem = S.party.members;
      if (leader === user.uid) { for (const k in mem) if (k !== leader && mem[k].off) await db.ref('parties/' + leader + '/members/' + k).remove(); }
      else if (!mem[leader] || mem[leader].off) { await leaveParty(); emitSocial('Your party leader lost their connection'); }
    }
    function stopSocial() {
      if (!social) return;
      const S = social; social = null;
      S.offs.forEach(f => f()); for (const k in S.pres) S.pres[k].off(); if (S.partyOff) S.partyOff();
      if (user) { const r = db.ref('presence/' + user.uid); r.onDisconnect().cancel(); r.remove(); }
      onNet({ t: 'social', friends: [], requests: [], invites: [], party: null });
    }
    function setPresence(st) { if (social && user && profile) db.ref('presence/' + user.uid).set({ name: profile.name, st }).catch(() => {}); }
    function emitSocial(msg) {
      if (!social) return;
      const S = social, p = S.party;
      const friends = Object.keys(S.friends).map(uid => { const pr = S.pres[uid] && S.pres[uid].v; return { uid, name: String(S.friends[uid]), on: !!pr, st: pr && pr.st || '' }; })
        .sort((a, b) => (b.on - a.on) || a.name.localeCompare(b.name));
      const requests = Object.keys(S.requests).map(uid => ({ uid, name: String(S.requests[uid]) }));
      const invites = Object.keys(S.invites).filter(uid => S.invites[uid] && now() - S.invites[uid].t < 10 * 60e3).map(uid => ({ uid, name: String(S.invites[uid].name) }));
      const party = p ? { leader: S.partyId, me: user.uid, size: p.size || 2, q: !!p.q, members: Object.keys(p.members || {}).map(uid => ({ uid, name: p.members[uid].name, colors: p.members[uid].colors || {}, ready: p.members[uid].ready === true && !p.members[uid].off, off: !!p.members[uid].off })) } : null;
      onNet({ t: 'social', friends, requests, invites, party, msg });
    }
    async function friendAdd(name) {
      name = String(name || '').trim();
      if (!NAME_RE.test(name)) return emitSocial('Type a username (3–16 letters, numbers or _)');
      if (name.toLowerCase() === profile.name.toLowerCase()) return emitSocial('That\'s you!');
      const uid = (await db.ref('names/' + name.toLowerCase()).once('value')).val();
      if (!uid) return emitSocial('No player called ' + name + ' (they need to log in once on the new version)');
      if (social.friends[uid]) return emitSocial('You\'re already friends with ' + social.friends[uid]);
      if (social.requests[uid]) return friendAccept(uid);   // they already asked you
      await db.ref('requests/' + uid + '/' + user.uid).set(profile.name);
      emitSocial('Friend request sent to ' + name);
    }
    async function friendAccept(uid) {
      const name = social.requests[uid]; if (!name) return;
      // one write: both friend lists, and the request is used up
      await db.ref().update({ ['friends/' + user.uid + '/' + uid]: name, ['friends/' + uid + '/' + user.uid]: profile.name, ['requests/' + user.uid + '/' + uid]: null });
      emitSocial('You and ' + name + ' are now friends');
    }
    function watchParty(leader) {
      if (!social) return;
      if (social.partyOff) social.partyOff();
      social.partyOff = null; social.party = null; social.partyId = leader;
      if (!leader) return emitSocial();
      const S = social, r = db.ref('parties/' + leader);
      let seenMatch = null;
      const fn = s => {
        if (social !== S || S.partyId !== leader) return;
        const p = s.val();
        if (!p || !p.members || !p.members[user.uid]) {   // the party closed, or you left
          const gone = leader !== user.uid; watchParty(null);
          if (gone) emitSocial('The party ended');
          return;
        }
        S.party = p; emitSocial();
        clearTimeout(S.offT); if (Object.keys(p.members).some(k => k !== user.uid && p.members[k].off) || !p.members[leader]) S.offT = setTimeout(() => dropLost(S, leader).catch(() => {}), 15000);
        if (q && leader === user.uid) {   // somebody joined or left while we're waiting for a match: they come along (or not)
          const mem = {}; for (const k in p.members) if (!p.members[k].off) mem[k] = { name: p.members[k].name, colors: p.members[k].colors || {} };
          if (Object.keys(mem).sort().join() !== Object.keys(q.entry.members).sort().join()) { q.entry.members = mem; quiet(q.ref.child('members').set(mem)); }
        }
        // party members follow their leader into the match
        if ((leader !== user.uid || p.match && p.match.ev) && p.match && p.match.id !== seenMatch && now() - (p.match.t || 0) < 60e3) { seenMatch = p.match.id; enterMatch(p.match.id); }
      };
      r.on('value', fn); S.partyOff = () => r.off('value', fn);
    }
    async function makeParty(size, colors) {
      if (social.partyId) return;
      const r = db.ref('parties/' + user.uid);
      await r.set({ size: [2, 3, 4].includes(size) ? size : 2, q: false, members: { [user.uid]: { name: profile.name, colors: colors || {} } } });
      r.child('members/' + user.uid + '/off').onDisconnect().set(true);
      watchParty(user.uid);
    }
    async function invite(uid, size, colors) {
      if (!social.friends[uid]) return;
      if (social.partyId && social.partyId !== user.uid) return emitSocial('Only the party leader can invite');
      if (social.party && Object.keys(social.party.members || {}).length >= 4) return emitSocial('Your party is full (4 players)');
      if (!social.partyId) await makeParty(size, colors);
      await db.ref('invites/' + uid + '/' + user.uid).set({ name: profile.name, t: SV.TIMESTAMP });
      emitSocial('Invite sent to ' + social.friends[uid]);
    }
    async function joinParty(leader, colors) {
      if (match || q) return emitSocial('Finish what you\'re doing first');
      const p = (await db.ref('parties/' + leader).once('value')).val();
      if (!p || !p.members) { await db.ref('invites/' + user.uid + '/' + leader).remove(); return emitSocial('That party is gone'); }
      if (Object.keys(p.members).length >= 4) return emitSocial('That party is full');
      await leaveParty();
      await db.ref().update({ ['parties/' + leader + '/members/' + user.uid]: { name: profile.name, colors: colors || {} }, ['invites/' + user.uid + '/' + leader]: null });
      db.ref('parties/' + leader + '/members/' + user.uid + '/off').onDisconnect().set(true);
      watchParty(leader);
      // two people joining at the same moment can fill the last spot twice: the later name gives it back
      const all = Object.keys((await db.ref('parties/' + leader + '/members').once('value')).val() || {}).sort((a, b) => (b === leader) - (a === leader) || (a < b ? -1 : 1));
      if (all.indexOf(user.uid) >= 4) { await leaveParty(); emitSocial('That party is full'); }
    }
    async function leaveParty() {
      if (!social || !social.partyId) return;
      const leader = social.partyId, mine = leader === user.uid;
      watchParty(null);
      const r = db.ref(mine ? 'parties/' + leader : 'parties/' + leader + '/members/' + user.uid);
      db.ref('parties/' + leader + '/members/' + user.uid + '/off').onDisconnect().cancel(); await r.remove();   // a leader leaving ends the party for everyone
    }

    /* ---------------- messages from the game ---------------- */
    async function send(m) {
      try {
        switch (m.t) {
          case 'signup':
            if (!NAME_RE.test(m.u || '')) return onNet({ t: 'auth', ok: false, err: 'Username must be 3–16 letters, numbers or _' });
            if (String(m.p || '').length < 6) return onNet({ t: 'auth', ok: false, err: 'Password must be at least 6 characters' });
            pendingName = m.u;
            await auth.createUserWithEmailAndPassword(toEmail(m.u), m.p); return; // the auth listener reports success
          case 'login':
            if (!NAME_RE.test(m.u || '')) return onNet({ t: 'auth', ok: false, err: 'Wrong username or password' });
            await auth.signInWithEmailAndPassword(toEmail(m.u), m.p); return;
          case 'logout': stopQueue(); leaveMatch(); await leaveParty(); stopSocial(); await auth.signOut(); return;
          case 'queue': return await joinQueue(m.colors, m.size, m.nb, m.maps, m.ev);
          case 'vote': if (q && MAPS.includes(m.map)) q.entry.vote = m.map; if (q && MAPS.includes(m.map)) await q.ref.child('vote').set(m.map); return;
          case 'ready': if (social && social.partyId && social.partyId !== user.uid) await db.ref('parties/' + social.partyId + '/members/' + user.uid + '/ready').set(!!m.on); return;
          case 'unqueue': return stopQueue();
          // admin skip: move the lobby timer back so the countdown hits 0 (the rules only let admins write a time in the past)
          case 'startNow': if (q) await db.ref('lobbyStart/' + q.key).set(now() - COUNTDOWN * 1000); return;
          case 'st': if (match) quiet(match.base.child('st/' + match.me).set(m)); return;
          case 'ev':
            if (!match || !m.e) return;
            quiet(match.base.child('ev').push({ from: match.me, e: m.e }));
            if (m.e.k === 'dead') {
              match.alive.delete(m.e.bot || match.me);
              if (!m.e.bot) quiet(match.base.child('st/' + match.me + '/out').set(true));   // still connected, but only watching (shown in the admin's match list)
            }
            return;
          case 'bots': if (match) quiet(match.base.child('bots').set(m.d || [])); return;
          case 'ping': { if (!user) return; const t = Date.now(); await db.ref('users/' + user.uid + '/created').once('value'); return onNet({ t: 'ping', ms: Math.max(1, Date.now() - t) }); }   // there and back
          case 'leave': return leaveMatch();
          case 'partyEvent': return await partyEvent();
          case 'duel': return await startDuel(m.map, m.nb);
          case 'endDuel': if (match) { const base = match.base; setTimeout(() => quiet(base.remove()), 20000); } return;
          case 'mapSave': if (user && /^m[0-4]$/.test(m.id)) await db.ref('users/' + user.uid + '/maps/' + m.id).set(m.map || null); return;
          case 'mapList': if (user) await mapList(m.admin); return;
          case 'mapPub':
            await db.ref('cmapWait/' + user.uid + '/' + m.id).set({ n: m.map.n, t: m.map.t, d: m.map.d, by: profile.name, c: SV.TIMESTAMP });
            onNet({ t: 'mapMsg', msg: '"' + m.map.n + '" was sent in. It shows up for everyone after it has been checked.' }); return await mapList(m.admin);
          case 'mapDel': await db.ref('cmapWait/' + user.uid + '/' + m.id).remove(); await db.ref('cmapLive/' + user.uid + '_' + m.id).remove(); return await mapList(m.admin);
          case 'mapReport': await db.ref('cmapReports/' + m.key + '/' + user.uid).set(true); return onNet({ t: 'mapMsg', msg: 'Thanks! The map will be checked.' });
          case 'mapOk': await db.ref('cmapLive/' + m.map.uid + '_' + m.map.id).set({ n: m.map.n, t: m.map.t, d: m.map.d, by: m.map.by, uid: m.map.uid, c: SV.TIMESTAMP }); await db.ref('cmapReports/' + m.map.uid + '_' + m.map.id).remove(); await mapChecked(m.map); return await mapList(true);
          case 'mapNo': await mapChecked(m.map, true); return await mapList(true);
          case 'mapOff': await db.ref('cmapLive/' + m.key).remove(); await db.ref('cmapReports/' + m.key).remove(); return await mapList(true);
          case 'mapKeep': await db.ref('cmapReports/' + m.key).remove(); return await mapList(true);
          case 'result':
            if (m.won && match) { const base = match.base; setTimeout(() => quiet(base.remove()), 20000); } // winners clean up the match data
            return await saveResult(m);
          case 'progress': // coins, owned outfits and quest progress
            if (user && m.data && typeof m.data === 'object') { const d = JSON.parse(JSON.stringify(m.data)); if (JSON.stringify(d).length < 20000) await db.ref('users/' + user.uid + '/progress').set(d); }
            return;
          case 'profile': {   // another player's page: name, stats and what they wear
            const [name, stats, progress] = await Promise.all(['name', 'stats', 'progress'].map(async k => (await db.ref('users/' + m.uid + '/' + k).once('value')).val()));
            return onNet({ t: 'profile', uid: m.uid, name, stats, progress });
          }
          case 'eventGo':
            try { await db.ref('event').set(m.at); return onNet({ t: 'admin', toast: true, msg: 'The live event is starting for everyone!' }); }
            catch (e) { return onNet({ t: 'admin', toast: true, msg: 'The event did not start: ' + errText(e) }); }
          case 'giftDone': if (user) await db.ref('gifts/' + user.uid + '/' + m.id).remove(); return;
          case 'adminGift': {   // the database rules only let admins do this
            const uid = (await db.ref('names/' + String(m.name || '').trim().toLowerCase()).once('value')).val();
            if (!uid) return onNet({ t: 'admin', msg: 'No player called ' + m.name + ' (they need to log in once on the new version)' });
            await db.ref('gifts/' + uid).push(m.item ? { item: m.item, kind: m.kind, from: profile.name, t: SV.TIMESTAMP } : { coins: Math.floor(m.coins), from: profile.name, t: SV.TIMESTAMP });
            return onNet({ t: 'admin', msg: 'Sent ' + (m.item ? '"' + m.itemName + '"' : Math.floor(m.coins) + ' coins') + ' to ' + m.name + '. They get it next time they log in (or right away if online).' });
          }
          case 'adminMatches': {
            let r; try { r = { list: await liveMatches() }; } catch (e) { r = { err: errText(e) }; }
            return onNet(Object.assign({ t: 'matches' }, r));
          }
          case 'shopPut': await db.ref('shop/' + m.id).set(m.item); return onNet({ t: 'admin', msg: '"' + m.item.name + '" is in the store' });
          case 'shopDel': await db.ref('shop/' + m.id).remove(); return onNet({ t: 'admin', msg: 'Removed from the store' });
          case 'friendAdd': return await friendAdd(m.name);
          case 'friendAccept': return await friendAccept(m.uid);
          case 'friendDecline': return await db.ref('requests/' + user.uid + '/' + m.uid).remove();
          case 'friendRemove': return await db.ref().update({ ['friends/' + user.uid + '/' + m.uid]: null, ['friends/' + m.uid + '/' + user.uid]: null });
          case 'invite': return await invite(m.uid, m.size, m.colors);
          case 'inviteDecline': return await db.ref('invites/' + user.uid + '/' + m.uid).remove();
          case 'joinParty': return await joinParty(m.uid, m.colors);
          case 'leaveParty': return await leaveParty();
          case 'partySize': if (social && social.partyId === user.uid && [2, 3, 4].includes(m.size)) await db.ref('parties/' + user.uid + '/size').set(m.size); return;
          case 'partyColors': if (social && social.partyId && social.partyId !== user.uid) await db.ref('parties/' + social.partyId + '/members/' + user.uid + '/colors').set(m.colors || {}); return;
        }
      } catch (e) {
        pendingName = null;
        if (m.t === 'signup' || m.t === 'login') onNet({ t: 'auth', ok: false, err: errText(e) });
        else if (/^map/.test(m.t)) { console.warn('Online error', e); onNet({ t: 'mapMsg', msg: 'That didn\'t work: ' + errText(e) }); }
        else { console.warn('Online error', e); if (/^(admin|shop)/.test(m.t)) onNet({ t: 'admin', msg: 'Failed: ' + errText(e) }); else if (social) emitSocial('Something went wrong: ' + errText(e)); }
      }
    }
    return { send };
  }
  (typeof window !== 'undefined' ? window : globalThis).createFirebaseNet = createFirebaseNet;
})();
