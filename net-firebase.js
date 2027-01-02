// Skyfall Royale online backend on Google Firebase (free "Spark" plan: always on, no PC needed).
// Accounts = Firebase Authentication. Matchmaking + match traffic = Firebase Realtime Database.
// The game talks to this file with the same small messages it used for the old server:
//   send({t:'signup'|'login'|'logout'|'queue'|'unqueue'|'startNow'|'st'|'ev'|'leave'|'result'|'friendAdd'|'invite'|..., ...})
//   onNet({t:'auth'|'lobby'|'start'|'st'|'ev'|'left'|'stats'|'social', ...})
// Teams (solo/duo/trio/squad): the game decides who won, because it sees every fighter's death.
(function () {
  'use strict';
  // the ?v= number this file was loaded with. Two versions of the game must never share a match: the world or the guns may differ
  const VER = (/[?&]v=(\w+)/.exec(typeof document !== 'undefined' && document.currentScript && document.currentScript.src || '') || [])[1] || '0';
  const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
  const EMAIL_DOMAIN = '@players.skyfall-royale.game'; // usernames become hidden emails for Firebase Auth
  const MAPS = ['isle', 'frost', 'dune', 'night', 'ember', 'reef', 'prism', 'city', 'canyon', 'gloom'];   // same ids as in index.html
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
    // the live event is on hold since this moment (0: it isn't)
    db.ref('evPause').on('value', s => onNet({ t: 'evPause', at: Number(s.val()) || 0 }), () => {});
    // announcements, the maintenance screen and today's featured player: everyone can read them
    db.ref('news').on('value', s => { const v = s.val() || {}; onNet({ t: 'news', list: Object.keys(v).map(id => Object.assign({ id }, v[id])) }); }, () => {});
    db.ref('maint').on('value', s => onNet({ t: 'maint', v: s.val() }), () => {});
    db.ref('feat').on('value', s => onNet({ t: 'feat', v: s.val() }), () => {});
    db.ref('cupWin').on('value', s => onNet({ t: 'cupWin', v: s.val() }), () => {});
    const now = () => Date.now() + offset;
    const quiet = p => { if (p && p.catch) p.catch(() => {}); };   // match traffic after the match was cleaned up is refused: that's fine
    let pst = 'lobby', down = false, downT = 0;   // the connection dropped, and we're waiting for it to come back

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
      q = { ref, size, nb, key: 'v' + VER + '_' + (ev ? 'ev' : (nb ? 'z' : '') + size), line: size + 'v' + VER, ev: Number(ev) || 0, maps: MAPS.filter(m => (maps || MAPS.slice(0, 4)).includes(m)), list: [], lobbyStart: null, offs: [] };
      q.entry = { name: profile.name, colors: colors || {}, size: q.line, nb, members, t: now() };   // size holds the version too, so games from before this also leave us out
      if (q.ev) q.entry.ev = true;   // kept, to stand in line again (same place) after a connection drop
      await ref.set(Object.assign({}, q.entry, { t: SV.TIMESTAMP }));
      ref.onDisconnect().remove();
      if (party) db.ref('parties/' + user.uid).update({ q: true, match: null });
      const listen = (r, ev, fn) => { r.on(ev, fn); q.offs.push(() => r.off(ev, fn)); };
      listen(db.ref('queue').orderByChild('t'), 'value', s => {
        if (!q) return; const list = [];
        s.forEach(c => {
          const v = c.val();
          if (!v || !v.name || v.match || !v.t || now() - v.t > 3 * 3600e3 || v.size !== q.line || !!v.nb !== q.nb || !!v.ev !== !!q.ev) return;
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
        await ref.set({ seed: Math.floor(Math.random() * 2147483647), created: SV.TIMESTAMP, v: VER, size, map, nb, ev, players, uids: uidList(players) });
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
      if (m.v !== VER) {   // a party whose leader has another version of the game
        quiet(db.ref('matches/' + id + '/left/' + me).set(true));
        return emitSocial('You and your party leader have different versions of the game. Both of you: refresh the page');
      }
      stopQueue();
      const ids = Object.keys(m.players);
      const base = db.ref('matches/' + id);
      // bots fill every empty spot up to MAX_PLAYERS (ids b1, b2, ...); they count as fighters for the win
      const botIds = Array.from({ length: m.custom || m.ev ? 0 : Math.max(0, MAX_PLAYERS - ids.length) }, (_, i) => 'b' + (i + 1));
      match = { id, me, base, raid: !!m.raid, who: ids.map(k => m.players[k].uid), alive: new Set([...ids, ...botIds]), offs: [] };
      setPresence('match');
      if (social && social.partyId && social.partyId !== user.uid) db.ref('parties/' + social.partyId + '/members/' + user.uid + '/ready').set(false);   // ready up again for the next one
      base.child('left/' + me).onDisconnect().set('lost');
      base.child('st/' + me).onDisconnect().remove();
      onNet({ t: 'start', seed: m.seed, you: me, size: m.size || 1, map: m.map || 'isle', nb: !!m.nb, ev: !!m.ev, raid: !!m.raid, custom: m.custom || null, players: ids.map((k, i) => ({ id: k, uid: m.players[k].uid, name: m.players[k].name, colors: m.players[k].colors || {}, team: m.players[k].team != null ? m.players[k].team : i })) });
      const listen = (r, ev, fn) => { r.on(ev, fn); match.offs.push(() => r.off(ev, fn)); };
      const seen = new Set(), mine = match;
      const onSt = c => { seen.add(c.key); if (c.key === me) return; const v = c.val(); if (v) { v.t = 'st'; v.id = c.key; onNet(v); } };
      listen(base.child('st'), 'child_added', onSt);
      listen(base.child('st'), 'child_changed', onSt);
      listen(base.child('ev'), 'child_added', c => {
        const v = c.val(); if (!v || !v.e || v.from === me || !match) return;
        if (v.e.k === 'dead') { match.alive.delete(v.e.bot || v.from); } else if (v.e.k === 'back') match.alive.add(v.e.bot || v.from);   // a bot's death is sent by the game running it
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
    // a match on a small map (1v1 arena or a creator map), or Extraction for two (raid), only for the leader's own party
    async function startDuel(map, nb, raid) {
      const p = social && social.party, mem = p && social.partyId === user.uid ? Object.keys(p.members || {}).filter(k => !p.members[k].off) : [];
      if (match || q || starting || mem.length < 2 || mem.length > (raid ? 2 : 4) || !map && !raid) return;
      starting = true;
      try {
        const ref = db.ref('matches').push(), players = {};
        mem.sort((a, b) => (b === user.uid) - (a === user.uid)).forEach((uid, i) => { players['p' + (i + 1)] = { uid, name: p.members[uid].name, colors: p.members[uid].colors || {}, team: raid ? 0 : i }; });
        await ref.set(Object.assign({ seed: Math.floor(Math.random() * 2147483647), created: SV.TIMESTAMP, v: VER, players, uids: uidList(players) }, raid ? { size: 2, map: 'rome', nb: true, raid: true } : { size: 1, map: map.t, nb: !!nb, custom: { n: map.n, t: map.t, d: map.d } }));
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
            await ref.set({ seed: 1, created: SV.TIMESTAMP, v: VER, size: 4, map: 'isle', nb: true, ev: true, players, uids: uidList(players) });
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
      const M = match;   // you can be back in the lobby before all of this is saved
      const k = Math.max(0, Math.min(99, r.kills | 0)), pl = Math.max(1, Math.min(100, r.placement | 0));
      const res = await db.ref('users/' + user.uid + '/stats').transaction(s => {
        s = Object.assign(newStats(), s || {});
        s.matches++; s.kills += k; s.dmg += Math.max(0, Math.min(5000, r.dmg | 0)); s.xp += Math.max(0, Math.min(5000, r.xp | 0));
        if (r.won) s.wins++; if (pl <= 5) s.top5++; s.bestKills = Math.max(s.bestKills, k);
        return s;
      });
      if (profile && res && res.snapshot) { profile.stats = res.snapshot.val(); onNet({ t: 'stats', stats: profile.stats }); }
      // the most eliminations in one online match in the last 24 hours; the rules turn down anything lower
      if (M && !M.raid) await cupAdd(M.id, k, pl).catch(e => console.warn('Cup points not saved', e));
      const by = M && social && social.by;
      if (by && M.who.includes(by)) await db.ref('pals/' + by + '/' + user.uid).set(M.id).then(() => onNet({ t: 'pal' })).catch(e => console.warn('Invite not saved', e));
      if (k > 0 && M && !M.raid) await db.ref('feat').transaction(v => v && v.k >= k && now() - v.t < 864e5 ? undefined : { uid: user.uid, n: profile.name, k, t: SV.TIMESTAMP }).catch(() => {});
    }

    /* ---------------- Weekend Cup and invites ----------------
       cup/<uid> = {n, s, w, o, m, t}      points this cup (w: week number, o: w * 1000000 + s, m: the last match that counted). A new week writes over the old one
       cupWin = {u, n, s, o}               the last winner: the first player to look after the cup ended writes it, and the rules check it
       invitedBy/<new uid> = <uid>         once, before the first match
       pals/<uid>/<new uid> = match id     they played an online match together */
    const CUP0 = 190800000, CUP_WEEK = 6048e5, CUP_LEN = 1728e5, cupNo = () => Math.floor((now() - CUP0) / CUP_WEEK), cupOn = () => (now() - CUP0) % CUP_WEEK < CUP_LEN;
    async function cupAdd(id, k, pl) {
      if (!cupOn()) return;
      const w = cupNo(), pts = 1 + Math.min(30, k) + (pl === 1 ? 10 : pl <= 5 ? 6 : pl <= 10 ? 4 : pl <= 25 ? 2 : 0), ref = db.ref('cup/' + user.uid), v = (await ref.once('value')).val();
      if (v && v.m === id) return;
      const s = (v && v.w === w ? v.s : 0) + pts;
      await ref.set({ n: profile.name, s, w, o: w * 1e6 + s, m: id, t: SV.TIMESTAMP });
    }
    async function cupTop() {
      const w = cupNo(), v = (await db.ref('cup').orderByChild('o').startAt(w * 1e6).limitToLast(10).once('value')).val() || {};
      const list = Object.keys(v).map(uid => ({ uid, n: String(v[uid].n), s: Number(v[uid].s) || 0, o: Number(v[uid].o) || 0 })).sort((a, b) => b.o - a.o), top = list[0];
      if (user && !list.some(x => x.uid === user.uid)) { const me = (await db.ref('cup/' + user.uid).once('value')).val(); if (me && me.w === w) list.push({ uid: user.uid, n: String(me.n), s: me.s, r: '…' }); }
      onNet({ t: 'cup', list });
      if (!cupOn() && top) { const win = (await db.ref('cupWin').once('value')).val(); if (!win || win.o < top.o) await db.ref('cupWin').set({ u: top.uid, n: top.n, s: top.s, o: top.o }).catch(() => {}); }
    }
    async function invited(name) {
      if (!NAME_RE.test(name) || profile.stats.matches > 0) return;   // only for new players
      const me = user.uid, by = (await db.ref('names/' + name.toLowerCase()).once('value')).val();
      if (!by || by === me || !social) return;
      await db.ref('invitedBy/' + me).set(by); social.by = by;
      await friendAdd(name);
    }

    /* ---------------- social lounge ----------------
       lounge/<room>/<uid> = {n: name, c: look, s: "x,y,z,yaw,vx,vz,ground,crouch,emote", y: {w: phrase, t}}   removed when the tab closes
       loungeTop/<game>/<uid> = {n, s, t}   best results of the mini-games */
    const ROOM_MAX = 12; let lounge = null;
    async function joinLounge(colors) {
      if (!user || !profile || match || lounge) return;
      const me = user.uid, L = lounge = { offs: [], said: {} }, all = (await db.ref('lounge').once('value')).val() || {};
      if (lounge !== L) return;
      const near = Object.assign({}, social && social.friends, social && social.party && social.party.members), n = r => Object.keys(all[r] || {}).filter(k => k !== me).length;
      const open = Array.from({ length: 30 }, (_, i) => 'r' + (i + 1)).filter(r => n(r) < ROOM_MAX), pals = r => Object.keys(all[r] || {}).filter(k => k !== me && near[k]).length;
      const room = open.sort((a, b) => pals(b) - pals(a) || n(b) - n(a))[0] || 'r1', base = db.ref('lounge/' + room); L.ref = base.child(me);   // where your friends are, or else the busiest one with space
      L.put = () => { L.ref.onDisconnect().remove(); return L.ref.set({ n: profile.name, c: colors || {} }); };
      await L.put(); if (lounge !== L) return void quiet(L.ref.remove());
      const listen = (ev, fn) => { base.on(ev, fn); L.offs.push(() => base.off(ev, fn)); };
      const on = c => {
        const v = c.val(); if (c.key === me || !v || !v.n) return;
        onNet({ t: 'lgSt', id: c.key, n: String(v.n), c: v.c || {}, s: v.s ? String(v.s) : '' });
        if (v.y && v.y.t !== L.said[c.key]) { L.said[c.key] = v.y.t; if (now() - v.y.t < 6000) onNet({ t: 'lgSay', id: c.key, w: String(v.y.w) }); }
      };
      listen('child_added', on); listen('child_changed', on); listen('child_removed', c => onNet({ t: 'lgLeft', id: c.key }));
      setPresence('lounge');
    }
    function leaveLounge() {
      if (!lounge) return; const L = lounge; lounge = null; L.offs.forEach(f => f());
      if (L.ref) { L.ref.onDisconnect().cancel(); quiet(L.ref.remove()); }
    }
    async function loungeTop() {
      const low = g => g === 'dash' || g === 'climb';   // the shortest time wins
      const out = {}; await Promise.all(['dash', 'climb', 'aim', 'memo', 'rush'].map(async g => { const r = db.ref('loungeTop/' + g).orderByChild('s'), v = (await (low(g) ? r.limitToFirst(5) : r.limitToLast(5)).once('value')).val() || {};
        out[g] = Object.keys(v).map(k => ({ n: String(v[k].n), s: Number(v[k].s) || 0 })).sort((a, b) => low(g) ? a.s - b.s : b.s - a.s); }));
      onNet({ t: 'lgTop', top: out });
    }

    /* ---------------- friends & party ----------------
       names/<lower name> = uid               lets you find a player by username
       friends/<uid>/<friend uid> = name      both sides are written when a request is accepted
       requests/<to uid>/<from uid> = name    friend requests
       presence/<uid> = {name, st}            online now (removed when the tab closes)
       invites/<to uid>/<leader uid> = {name,t}
       parties/<leader uid> = {size, q, priv, to, nudge, match:{id,t}, members:{uid:{name,colors}}}   priv: 'public', 'friends' or nothing (invite only) · to: the next leader · nudge: when the leader last asked everyone to ready up
       partyChat/<leader uid>/<id> = {u,m,t}  only the party can read it, and it is off in public parties
       openParties/<leader uid> = {name,n,t}  public parties anybody can join
       reports/<uid>/<from uid> = {n,by,why,m,t} · muted/<uid> · staff/<uid> = {n,r} · adminLog/<id> = {uid,by,a,t} */
    function startSocial() {
      stopSocial();
      const me = user.uid, S = social = { offs: [], friends: {}, pres: {}, requests: {}, invites: {}, party: null, partyId: null, partyOff: null };
      const listen = (r, ev, fn) => { r.on(ev, fn); S.offs.push(() => r.off(ev, fn)); };
      db.ref('names/' + profile.name.toLowerCase()).set(me).catch(() => {});
      quiet(db.ref('parties/' + me).remove()); quiet(db.ref('partyChat/' + me).remove()); quiet(db.ref('voice/' + me).remove()); quiet(db.ref('openParties/' + me).remove());   // a party left over from a closed tab
      let wasOn = false, told = false;
      listen(db.ref('.info/connected'), 'value', s => {
        if (social !== S) return;
        if (!s.val()) { if (wasOn && !down) { down = true; downT = setTimeout(() => { told = true; onNet({ t: 'conn', on: false }); }, 2500); } return; }
        wasOn = true; db.ref('presence/' + me).onDisconnect().remove(); setPresence();
        if (!down) return;
        if (lounge && lounge.put) quiet(lounge.put());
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
      listen(db.ref('staff/' + me), 'value', s => onNet({ t: 'role', r: (s.val() || {}).r || '' }));
      listen(db.ref('requests/' + me), 'value', s => { S.requests = s.val() || {}; emitSocial(); });
      listen(db.ref('invites/' + me), 'value', s => { S.invites = s.val() || {}; emitSocial(); });
      db.ref('invitedBy/' + me).once('value').then(s => { if (s.val()) S.by = s.val(); }).catch(() => {});
      listen(db.ref('pals/' + me), 'child_added', () => onNet({ t: 'pal' }));   // someone you invited played a match with you
      cupTop().catch(() => {});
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
      leaveLounge();
      if (!social) return;
      const S = social; social = null;
      S.offs.forEach(f => f()); for (const k in S.pres) S.pres[k].off(); if (S.partyOff) S.partyOff(); if (S.chatOff) S.chatOff(); if (S.vcOff) S.vcOff(); voiceLeave(S); onNet({ t: 'voice', leader: null, on: [] });
      if (user) { const r = db.ref('presence/' + user.uid); r.onDisconnect().cancel(); r.remove(); }
      onNet({ t: 'social', friends: [], requests: [], invites: [], party: null });
    }
    // open: friends can join this player's party without an invite
    function setPresence(st) {
      if (st) pst = st;
      const S = social, p = S && S.party, open = !!(p && S.partyId === user.uid && p.priv && Object.keys(p.members || {}).length < 4);
      if (S && user && profile) { S.open = open; db.ref('presence/' + user.uid).set({ name: profile.name, st: pst, open }).catch(() => {}); }
    }
    function emitSocial(msg) {
      if (!social) return;
      const S = social, p = S.party;
      const friends = Object.keys(S.friends).map(uid => { const pr = S.pres[uid] && S.pres[uid].v; return { uid, name: String(S.friends[uid]), on: !!pr, st: pr && pr.st || '', open: !!(pr && pr.open) }; })
        .sort((a, b) => (b.on - a.on) || a.name.localeCompare(b.name));
      const requests = Object.keys(S.requests).map(uid => ({ uid, name: String(S.requests[uid]) }));
      const invites = Object.keys(S.invites).filter(uid => S.invites[uid] && now() - S.invites[uid].t < 10 * 60e3).map(uid => ({ uid, name: String(S.invites[uid].name) }));
      const party = p ? { leader: S.partyId, me: user.uid, size: p.size || 2, q: !!p.q, priv: p.priv || '', members: Object.keys(p.members || {}).map(uid => ({ uid, name: p.members[uid].name, colors: p.members[uid].colors || {}, ready: p.members[uid].ready === true && !p.members[uid].off, off: !!p.members[uid].off })) } : null;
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
      social.partyOff = null; social.party = null; social.partyId = leader; social.nudge = undefined; watchChat(null); watchVoice(null);
      if (!leader) { if (social.open) setPresence(); return emitSocial(); }
      const S = social, r = db.ref('parties/' + leader);
      let seenMatch = null;
      const fn = s => {
        if (social !== S || S.partyId !== leader) return;
        const p = s.val();
        if (!p || !p.members || !p.members[user.uid]) {   // the party closed, or you left
          const gone = leader !== user.uid; watchParty(null);
          if (gone) emitSocial(p && p.members ? 'You were removed from the party' : 'The party ended');
          return;
        }
        S.party = p; emitSocial();
        watchChat(p.priv === 'public' ? null : leader); watchVoice(p.priv === 'public' ? null : leader);
        if (S.nudge !== undefined && p.nudge && p.nudge !== S.nudge && leader !== user.uid && !p.members[user.uid].ready) onNet({ t: 'nudge', from: (p.members[leader] || {}).name });
        S.nudge = p.nudge || 0;
        if (leader === user.uid) syncOpen(p);
        if (p.to && p.to !== leader && p.members[p.to] && S.moving !== leader) return void newLeader(S, leader, p).catch(e => console.warn('Could not change the leader', e));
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
    // only a leader has these: whether friends can join, and the public list
    function syncOpen(p) {
      const n = Object.keys(p.members).length, list = p.priv === 'public' && n < 4 && !p.q, S = social, r = db.ref('openParties/' + user.uid);
      if (S.open !== (!!p.priv && n < 4)) setPresence();
      if (list && S.listed !== n) { S.listed = n; r.onDisconnect().remove(); quiet(r.set({ name: profile.name, n, t: SV.TIMESTAMP })); }
      else if (!list && S.listed) { S.listed = 0; quiet(r.remove()); }
    }
    /* voice chat: voice/<leader>/on/<uid> = true  who is talking together
       voice/<leader>/sig/<to uid>/<id> = {u: from, d}  the notes two browsers need to find each other; the sound itself never touches the database */
    function watchVoice(leader) {
      const S = social; if (!S || S.vc === leader) return;
      if (S.vcOff) { S.vcOff(); voiceLeave(S); } S.vcOff = null; S.vc = leader; onNet({ t: 'voice', leader, on: [] });
      if (!leader) return;
      const r = db.ref('voice/' + leader + '/on'), fn = s => { if (S.vc === leader) onNet({ t: 'voice', leader, on: Object.keys(s.val() || {}) }); };
      r.on('value', fn, () => { if (S.vc === leader) S.vc = undefined; }); S.vcOff = () => r.off('value', fn);
    }
    async function voiceJoin() {
      const S = social; if (!S || !S.vc || S.vcMe) return;
      const leader = S.vc, sig = db.ref('voice/' + leader + '/sig/' + user.uid), me = db.ref('voice/' + leader + '/on/' + user.uid);
      const fn = c => { const v = c.val(); quiet(c.ref.remove()); if (v && S.vcMe && S.vcMe.leader === leader) onNet({ t: 'sig', u: String(v.u), d: String(v.d) }); };
      S.vcMe = { leader, me, off: () => sig.off('child_added', fn) };
      try { await sig.remove(); if (!S.vcMe || S.vcMe.leader !== leader) return; sig.on('child_added', fn, () => {}); me.onDisconnect().remove(); await me.set(true); }
      catch (e) { voiceLeave(S); onNet({ t: 'voiceNo' }); }
    }
    function voiceLeave(S) { const v = S && S.vcMe; if (!v) return; S.vcMe = null; v.off(); v.me.onDisconnect().cancel(); quiet(v.me.remove()); }
    function watchChat(leader) {
      const S = social; if (!S || S.chat === leader) return;
      if (S.chatOff) S.chatOff(); S.chatOff = null; S.chat = leader; onNet({ t: 'chatClear' });
      if (!leader) return;
      const r = db.ref('partyChat/' + leader).limitToLast(40), fn = c => { const v = c.val(); if (v && S.chat === leader) onNet({ t: 'chat', id: c.key, u: String(v.u), m: String(v.m), at: v.t }); };
      r.on('child_added', fn, () => { if (S.chat === leader) S.chat = null; }); S.chatOff = () => r.off('child_added', fn);
    }
    // a party lives under its leader's id, so a new leader makes a copy, everyone moves over and the old one is removed
    async function newLeader(S, old, p) {
      S.moving = old; const me = user.uid, to = p.to, here = () => social === S && S.partyId === old;
      try {
        if (to === me) {
          const members = {}; for (const k in p.members) if (!p.members[k].off) members[k] = { name: p.members[k].name, colors: p.members[k].colors || {} };
          await db.ref('parties/' + me).set({ size: p.size || 2, q: false, priv: p.priv || null, from: old, members });
        }
        let ok = false;
        for (let i = 0; i < 12 && !ok; i++) { const n = (await db.ref('parties/' + to).once('value')).val(); ok = !!n && n.from === old && !!n.members && !!n.members[me]; if (!ok) await new Promise(r => setTimeout(r, 400)); }
        if (!here()) return;
        if (!ok) { if (old === me) await db.ref('parties/' + me + '/to').remove(); return; }
        db.ref('parties/' + old + '/members/' + me + '/off').onDisconnect().cancel();
        db.ref('parties/' + to + '/members/' + me + '/off').onDisconnect().set(true);
        if (old === me && S.listed) { S.listed = 0; quiet(db.ref('openParties/' + me).remove()); }
        watchParty(to); emitSocial(to === me ? 'You are the party leader now' : p.members[to].name + ' is the party leader now');
        if (old === me) setTimeout(async () => { if ((await db.ref('parties/' + me + '/to').once('value')).val() === to) { await db.ref('parties/' + me).remove(); quiet(db.ref('partyChat/' + me).remove()); quiet(db.ref('voice/' + me).remove()); } }, 6000);   // give the others time to move
      } finally { S.moving = null; }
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
      if (!social.invites[leader] && !p.priv) return emitSocial('That party is invite only');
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
      if (mine) { quiet(db.ref('partyChat/' + leader).remove()); quiet(db.ref('voice/' + leader).remove()); if (social.listed) { social.listed = 0; quiet(db.ref('openParties/' + leader).remove()); } }
      watchParty(null);
      const r = db.ref(mine ? 'parties/' + leader : 'parties/' + leader + '/members/' + user.uid);
      db.ref('parties/' + leader + '/members/' + user.uid + '/off').onDisconnect().cancel(); await r.remove();   // a leader leaving ends the party for everyone
    }

    // clans/<tag> = {n, c, o: owner uid, t, mem:{uid:name}}
    async function clanList() {
      const v = (await db.ref('clans').once('value')).val() || {};
      onNet({ t: 'clans', me: user ? user.uid : '', list: Object.keys(v).map(tag => ({ tag, n: String(v[tag].n), c: String(v[tag].c), o: v[tag].o, mem: Object.keys(v[tag].mem || {}).map(uid => ({ uid, name: String(v[tag].mem[uid]) })) })) });
    }
    // what staff did, for the activity log
    const log = a => quiet(db.ref('adminLog').push({ uid: user.uid, by: profile.name, a: String(a).slice(0, 160), t: SV.TIMESTAMP }));
    const uidOf = async name => (await db.ref('names/' + String(name || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '-')).once('value')).val();
    // each part is only readable by the staff who need it; the rules decide
    async function staffData() {
      const get = async r => { try { return (await r.once('value')).val() || {}; } catch (e) { return null; } };
      const [reports, staff, lines, muted] = await Promise.all([get(db.ref('reports')), get(db.ref('staff')), get(db.ref('adminLog').limitToLast(60)), get(db.ref('muted'))]);
      onNet({ t: 'staffData', reports, staff, log: lines, muted });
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
            if (m.e.k === 'back') match.alive.add(m.e.bot || match.me);   // a teammate brought them back
            if (m.e.k === 'dead') {
              match.alive.delete(m.e.bot || match.me);
              if (!m.e.bot) quiet(match.base.child('st/' + match.me + '/out').set(true));   // still connected, but only watching (shown in the admin's match list)
            }
            return;
          case 'bots': if (match) quiet(match.base.child('bots').set(m.d || [])); return;
          case 'ping': { if (!user) return; const t = Date.now(); await db.ref('users/' + user.uid + '/created').once('value'); return onNet({ t: 'ping', ms: Math.max(1, Date.now() - t) }); }   // there and back
          case 'reconnect': db.goOffline(); db.goOnline(); return;
          case 'status': if (pst !== m.st) setPresence(m.st); return;
          case 'count': {   // how many players are logged in right now: only the ids are listed
            if (!user) return; const res = await fetch(db.ref('presence').toString() + '.json?shallow=true&auth=' + await user.getIdToken());
            if (res.ok) onNet({ t: 'count', n: Object.keys(await res.json() || {}).length }); return;
          }
          case 'partyLead': if (social && social.party && social.partyId === user.uid && !q && !match && social.party.members[m.uid] && !social.party.members[m.uid].off) await db.ref('parties/' + user.uid + '/to').set(m.uid); return;
          case 'partyKick': if (social && social.partyId === user.uid && m.uid !== user.uid) await db.ref('parties/' + user.uid + '/members/' + m.uid).remove(); return;
          case 'partyPriv': {
            if (!social || social.partyId && social.partyId !== user.uid) return; if (!social.partyId) await makeParty(m.size, m.colors);
            if (m.priv === 'public') await db.ref('partyChat/' + user.uid).remove();   // strangers never see what was said before
            return await db.ref('parties/' + user.uid + '/priv').set(['public', 'friends'].includes(m.priv) ? m.priv : null);
          }
          case 'nudge': if (social && social.partyId === user.uid) await db.ref('parties/' + user.uid + '/nudge').set(SV.TIMESTAMP); return;
          case 'voiceOn': return await voiceJoin();
          case 'voiceOff': return voiceLeave(social);
          case 'sig': if (social && social.vcMe) quiet(db.ref('voice/' + social.vcMe.leader + '/sig/' + m.to).push({ u: user.uid, d: String(m.d).slice(0, 12000) })); return;
          case 'chat': if (social && social.chat) try { await db.ref('partyChat/' + social.chat).push({ u: user.uid, m: String(m.m).slice(0, 120), t: SV.TIMESTAMP }); } catch (e) { emitSocial('That message was not sent. You may be muted.'); } return;
          case 'openList': { const v = (await db.ref('openParties').orderByChild('t').limitToLast(20).once('value')).val() || {}; return onNet({ t: 'openList', list: Object.keys(v).filter(k => k !== user.uid).map(k => ({ uid: k, name: String(v[k].name), n: v[k].n | 0 })) }); }
          case 'report': await db.ref('reports/' + m.uid + '/' + user.uid).set({ n: m.name, by: profile.name, why: m.why, m: String(m.m || '').slice(0, 120), t: SV.TIMESTAMP }); return emitSocial('Thanks. Staff will look at your report about ' + m.name + '.');
          case 'lounge': return await joinLounge(m.colors);
          case 'loungeLeave': return leaveLounge();
          case 'loungeSt': if (lounge && lounge.ref) quiet(lounge.ref.child('s').set(m.s)); return;
          case 'loungeSay': if (lounge && lounge.ref) quiet(lounge.ref.child('y').set({ w: m.w, t: SV.TIMESTAMP })); return;
          case 'loungeTop': if (user) await loungeTop(); return;
          case 'loungeScore': if (user) { await db.ref('loungeTop/' + m.g + '/' + user.uid).set({ n: profile.name, s: m.s, t: SV.TIMESTAMP }); await loungeTop(); } return;
          case 'clans': if (user) await clanList(); return;
          case 'clanNew': if ((await db.ref('clans/' + m.tag).once('value')).exists()) return emitSocial('The tag ' + m.tag + ' is taken'); await db.ref('clans/' + m.tag).set({ n: m.n, c: m.c, o: user.uid, t: SV.TIMESTAMP, mem: { [user.uid]: profile.name } }); return await clanList();
          case 'clanJoin': await db.ref('clans/' + m.tag + '/mem/' + user.uid).set(profile.name); return await clanList();
          case 'clanLeave': await db.ref('clans/' + m.tag + (m.all ? '' : '/mem/' + user.uid)).remove(); if (m.staff) log('Removed the clan ' + m.tag); return await clanList();
          /* staff */
          case 'staffData': return await staffData();
          case 'reportClear': await db.ref('reports/' + m.uid).remove(); log('Closed the reports about ' + m.name); return await staffData();
          case 'mute': await db.ref('muted/' + m.uid).set(m.on ? { n: m.name, t: SV.TIMESTAMP } : null); log((m.on ? 'Muted ' : 'Unmuted ') + m.name); return await staffData();
          case 'newsPut': await db.ref('news').push({ m: m.m, at: m.at, end: m.end, by: profile.name }); log('Announcement: ' + m.m); return onNet({ t: 'admin', msg: 'Announcement saved' });
          case 'newsDel': await db.ref('news/' + m.id).remove(); log('Removed an announcement: ' + m.m); return;
          case 'invited': return await invited(String(m.by));
          case 'cupTop': return await cupTop();
          case 'cupDel': { await db.ref('cup/' + m.uid).remove(); const w = (await db.ref('cupWin').once('value')).val(); if (w && w.u === m.uid) await db.ref('cupWin').remove(); log('Removed a player from the Weekend Cup'); return await cupTop(); }
          case 'featDel': await db.ref('feat').remove(); log('Removed the featured player'); return;
          case 'maint': await db.ref('maint').set(m.on ? { m: m.m || '', t: SV.TIMESTAMP } : null); log('Maintenance ' + (m.on ? 'on' : 'off')); return onNet({ t: 'admin', msg: m.on ? 'Maintenance is on. Only staff can use the game.' : 'Maintenance is off.' });
          case 'staffSet': {
            const uid = await uidOf(m.name); if (!uid) return onNet({ t: 'admin', msg: 'No player called ' + m.name });
            await db.ref('staff/' + uid).set(m.r ? { n: m.name, r: m.r } : null); log(m.r ? 'Made ' + m.name + ' staff: ' + m.r : 'Removed ' + m.name + ' from staff'); onNet({ t: 'admin', msg: m.r ? m.name + ' is staff now' : m.name + ' is not staff any more' }); return await staffData();
          }
          case 'eventPause':
            try {
              if (m.on) await db.ref('evPause').set(SV.TIMESTAMP);
              else { const [at, since] = await Promise.all(['event', 'evPause'].map(async k => (await db.ref(k).once('value')).val())); if (!since) return; await db.ref().update({ event: at + Math.round(now() - since), evPause: null }); }   // it goes on where it stopped
              log(m.on ? 'Paused the live event' : 'Continued the live event'); return onNet({ t: 'admin', toast: true, msg: m.on ? 'The event is paused for everyone' : 'The event goes on' });
            } catch (e) { return onNet({ t: 'admin', toast: true, msg: 'That did not work: ' + errText(e) }); }
          case 'leave': return leaveMatch();
          case 'partyEvent': return await partyEvent();
          case 'raid': return await startDuel(null, true, true);
          case 'duel': return await startDuel(m.map, m.nb);
          case 'endDuel': if (match) { const base = match.base; setTimeout(() => quiet(base.remove()), 20000); } return;
          case 'mapSave': if (user && /^m[0-4]$/.test(m.id)) await db.ref('users/' + user.uid + '/maps/' + m.id).set(m.map || null); return;
          case 'mapList': if (user) await mapList(m.admin); return;
          case 'mapPub':
            await db.ref('cmapWait/' + user.uid + '/' + m.id).set({ n: m.map.n, t: m.map.t, d: m.map.d, by: profile.name, c: SV.TIMESTAMP });
            onNet({ t: 'mapMsg', msg: '"' + m.map.n + '" was sent in. It shows up for everyone after it has been checked.' }); return await mapList(m.admin);
          case 'mapDel': await db.ref('cmapWait/' + user.uid + '/' + m.id).remove(); await db.ref('cmapLive/' + user.uid + '_' + m.id).remove(); return await mapList(m.admin);
          case 'mapReport': await db.ref('cmapReports/' + m.key + '/' + user.uid).set(true); return onNet({ t: 'mapMsg', msg: 'Thanks! The map will be checked.' });
          case 'mapOk': await db.ref('cmapLive/' + m.map.uid + '_' + m.map.id).set({ n: m.map.n, t: m.map.t, d: m.map.d, by: m.map.by, uid: m.map.uid, c: SV.TIMESTAMP }); await db.ref('cmapReports/' + m.map.uid + '_' + m.map.id).remove(); await mapChecked(m.map); log('Approved map: ' + m.map.n); return await mapList(true);
          case 'mapNo': await mapChecked(m.map, true); log('Turned down map: ' + m.map.n); return await mapList(true);
          case 'mapOff': log('Took down map ' + m.key); await db.ref('cmapLive/' + m.key).remove(); await db.ref('cmapReports/' + m.key).remove(); return await mapList(true);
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
            try { await db.ref('event').set(m.at); log('Started the live event'); return onNet({ t: 'admin', toast: true, msg: 'The live event is starting for everyone!' }); }
            catch (e) { return onNet({ t: 'admin', toast: true, msg: 'The event did not start: ' + errText(e) }); }
          case 'giftDone': if (user) await db.ref('gifts/' + user.uid + '/' + m.id).remove(); return;
          case 'adminGift': {   // the database rules only let admins do this
            const uid = (await db.ref('names/' + String(m.name || '').trim().toLowerCase()).once('value')).val();
            if (!uid) return onNet({ t: 'admin', msg: 'No player called ' + m.name + ' (they need to log in once on the new version)' });
            await db.ref('gifts/' + uid).push(m.item ? { item: m.item, kind: m.kind, from: profile.name, t: SV.TIMESTAMP } : { coins: Math.floor(m.coins), from: profile.name, t: SV.TIMESTAMP });
            log('Sent ' + (m.item ? m.itemName : Math.floor(m.coins) + ' coins') + ' to ' + m.name);
            return onNet({ t: 'admin', msg: 'Sent ' + (m.item ? '"' + m.itemName + '"' : Math.floor(m.coins) + ' coins') + ' to ' + m.name + '. They get it next time they log in (or right away if online).' });
          }
          case 'adminMatches': {
            let r; try { r = { list: await liveMatches() }; } catch (e) { r = { err: errText(e) }; }
            return onNet(Object.assign({ t: 'matches' }, r));
          }
          case 'shopPut': await db.ref('shop/' + m.id).set(m.item); log('Store: added ' + m.item.name); return onNet({ t: 'admin', msg: '"' + m.item.name + '" is in the store' });
          case 'shopDel': await db.ref('shop/' + m.id).remove(); log('Store: removed ' + m.id); return onNet({ t: 'admin', msg: 'Removed from the store' });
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
        else { console.warn('Online error', e); if (/^(admin|shop|staff|news|maint|mute|reportC)/.test(m.t)) onNet({ t: 'admin', msg: 'Failed: ' + errText(e) }); else if (social) emitSocial('Something went wrong: ' + errText(e)); }
      }
    }
    return { send };
  }
  (typeof window !== 'undefined' ? window : globalThis).createFirebaseNet = createFirebaseNet;
})();
