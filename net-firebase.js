// Skyfall Royale online backend on Google Firebase (free "Spark" plan: always on, no PC needed).
// Accounts = Firebase Authentication. Matchmaking + match traffic = Firebase Realtime Database.
// The game talks to this file with the same small messages it used for the old server:
//   send({t:'signup'|'login'|'logout'|'queue'|'unqueue'|'startNow'|'st'|'ev'|'leave'|'result', ...})
//   onNet({t:'auth'|'lobby'|'start'|'st'|'ev'|'left'|'win'|'stats', ...})
(function () {
  'use strict';
  const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
  const EMAIL_DOMAIN = '@players.skyfall-royale.game'; // usernames become hidden emails for Firebase Auth
  const COUNTDOWN = 25, MAX_PLAYERS = 30;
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
    let user = null, profile = null, offset = 0, pendingName = null, q = null, match = null, starting = false;
    db.ref('.info/serverTimeOffset').on('value', s => { offset = s.val() || 0; });
    const now = () => Date.now() + offset;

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
        try { profile = await loadProfile(u); onNet({ t: 'auth', ok: true, auto: true, user: { name: profile.name, stats: profile.stats, progress: profile.progress || null } }); }
        catch (e) { onNet({ t: 'auth', ok: false, auto: true, err: errText(e) }); }
      } else { profile = null; onNet({ t: 'auth', ok: false, auto: true, signedOut: true }); }
    });

    /* ---------------- matchmaking ---------------- */
    async function joinQueue(colors) {
      if (!user || !profile || match || q) return;
      const ref = db.ref('queue/' + user.uid);
      q = { ref, list: [], lobbyStart: null, offs: [] };
      await ref.set({ name: profile.name, colors: colors || {}, t: SV.TIMESTAMP });
      ref.onDisconnect().remove();
      const listen = (r, ev, fn) => { r.on(ev, fn); q.offs.push(() => r.off(ev, fn)); };
      listen(db.ref('queue').orderByChild('t'), 'value', s => {
        if (!q) return; const list = [];
        s.forEach(c => { const v = c.val(); if (v && v.name && !v.match && v.t && now() - v.t < 3 * 3600e3) list.push({ uid: c.key, name: v.name, colors: v.colors || {}, t: v.t }); });
        q.list = list; updateLobby();
      });
      listen(db.ref('lobbyStart'), 'value', s => { if (q) { q.lobbyStart = s.val(); updateLobby(); } });
      listen(db.ref('queue/' + user.uid + '/match'), 'value', s => { const id = s.val(); if (id) enterMatch(id); });
      q.tick = setInterval(updateLobby, 1000);
    }
    function updateLobby() {
      if (!q || !user) return;
      const list = q.list, host = list[0], amHost = !!host && host.uid === user.uid;
      let countdown = null;
      const ls = q.lobbyStart && now() - q.lobbyStart < (COUNTDOWN + 20) * 1000 ? q.lobbyStart : null; // ignore stale timers
      if (list.length >= 1) {   // bots fill the empty spots, so the countdown starts as soon as anyone is waiting
        if (ls) countdown = Math.max(0, Math.ceil(COUNTDOWN - (now() - ls) / 1000));
        else if (amHost) db.ref('lobbyStart').set(SV.TIMESTAMP);
      } else if (amHost && q.lobbyStart) db.ref('lobbyStart').remove();
      onNet({ t: 'lobby', players: list.map(p => p.name), host: host ? host.name : null, countdown });
      if (amHost && (countdown === 0 || list.length >= MAX_PLAYERS)) hostStart();
    }
    async function hostStart() {
      if (!q || starting || !q.list.length || q.list[0].uid !== user.uid) return;
      starting = true;
      try {
        const list = q.list.slice(0, MAX_PLAYERS), ref = db.ref('matches').push(), players = {};
        list.forEach((p, i) => { players['p' + (i + 1)] = { uid: p.uid, name: p.name, colors: p.colors }; });
        await ref.set({ seed: Math.floor(Math.random() * 2147483647), created: SV.TIMESTAMP, players });
        const upd = { lobbyStart: null };
        list.forEach(p => { upd['queue/' + p.uid + '/match'] = ref.key; });
        await db.ref().update(upd);
        // tidy up matches nobody cleaned (older than 2 hours) so the free storage never fills up
        db.ref('matches').orderByChild('created').endAt(now() - 2 * 3600e3).once('value', s => s.forEach(c => { c.ref.remove(); }));
      } catch (e) { console.warn('Could not start match', e); }
      finally { starting = false; }
    }
    function stopQueue() {
      if (!q) return;
      clearInterval(q.tick); q.offs.forEach(f => f());
      q.ref.onDisconnect().cancel(); q.ref.remove();
      q = null;
    }

    /* ---------------- in a match ---------------- */
    async function enterMatch(id) {
      if (match) return;
      const m = (await db.ref('matches/' + id).once('value')).val();
      if (!m || !m.players || !user) return;
      const me = Object.keys(m.players).find(k => m.players[k].uid === user.uid);
      if (!me) return;
      stopQueue();
      const ids = Object.keys(m.players);
      const base = db.ref('matches/' + id);
      // bots fill every empty spot up to MAX_PLAYERS (ids b1, b2, ...); they count as fighters for the win
      const botIds = Array.from({ length: Math.max(0, MAX_PLAYERS - ids.length) }, (_, i) => 'b' + (i + 1));
      match = { id, me, base, alive: new Set([...ids, ...botIds]), n: ids.length, total: ids.length + botIds.length, won: false, offs: [] };
      base.child('left/' + me).onDisconnect().set(true);
      base.child('st/' + me).onDisconnect().remove();
      onNet({ t: 'start', seed: m.seed, you: me, players: ids.map(k => ({ id: k, name: m.players[k].name, colors: m.players[k].colors || {} })) });
      const listen = (r, ev, fn) => { r.on(ev, fn); match.offs.push(() => r.off(ev, fn)); };
      const onSt = c => { if (c.key === me) return; const v = c.val(); if (v) { v.t = 'st'; v.id = c.key; onNet(v); } };
      listen(base.child('st'), 'child_added', onSt);
      listen(base.child('st'), 'child_changed', onSt);
      listen(base.child('ev'), 'child_added', c => {
        const v = c.val(); if (!v || !v.e || v.from === me || !match) return;
        if (v.e.k === 'dead') { match.alive.delete(v.e.bot || v.from); }   // a bot's death is sent by the game running it
        onNet({ t: 'ev', from: v.from, e: v.e });
        if (v.e.k === 'dead') checkWin();
      });
      // all bots' positions, shared by the player whose game runs them
      listen(base.child('bots'), 'value', s => { const d = s.val(); if (d) onNet({ t: 'bots', d }); });
      listen(base.child('left'), 'child_added', c => {
        if (!match || c.key === me) return;
        onNet({ t: 'gone', id: c.key });   // closed the match (alive or not) - decides who runs the bots
        if (!match.alive.has(c.key)) return;
        match.alive.delete(c.key); onNet({ t: 'left', id: c.key }); checkWin();
      });
    }
    function checkWin() {
      if (!match || match.won || match.total < 2) return;
      if (match.alive.size === 1 && match.alive.has(match.me)) {
        match.won = true; onNet({ t: 'win', id: match.me });
        const base = match.base; setTimeout(() => base.remove(), 20000); // winner cleans up the match data
      }
    }
    function leaveMatch() {
      if (!match) return;
      const m = match; match = null;
      m.offs.forEach(f => f());
      m.base.child('left/' + m.me).set(true);
      m.base.child('left/' + m.me).onDisconnect().cancel();
      m.base.child('st/' + m.me).onDisconnect().cancel();
      m.base.child('st/' + m.me).remove();
    }
    async function saveResult(r) {
      if (!user) return;
      const k = Math.max(0, Math.min(99, r.kills | 0)), pl = Math.max(1, Math.min(30, r.placement | 0));
      const res = await db.ref('users/' + user.uid + '/stats').transaction(s => {
        s = Object.assign(newStats(), s || {});
        s.matches++; s.kills += k; s.dmg += Math.max(0, Math.min(5000, r.dmg | 0)); s.xp += Math.max(0, Math.min(5000, r.xp | 0));
        if (r.won) s.wins++; if (pl <= 5) s.top5++; s.bestKills = Math.max(s.bestKills, k);
        return s;
      });
      if (profile && res && res.snapshot) { profile.stats = res.snapshot.val(); onNet({ t: 'stats', stats: profile.stats }); }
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
          case 'logout': stopQueue(); leaveMatch(); await auth.signOut(); return;
          case 'queue': return await joinQueue(m.colors);
          case 'unqueue': return stopQueue();
          case 'startNow': return await hostStart();
          case 'st': if (match) match.base.child('st/' + match.me).set(m); return;
          case 'ev':
            if (!match || !m.e) return;
            match.base.child('ev').push({ from: match.me, e: m.e });
            if (m.e.k === 'dead') { match.alive.delete(m.e.bot || match.me); checkWin(); }   // e.g. you took out the last bot
            return;
          case 'bots': if (match) match.base.child('bots').set(m.d || []); return;
          case 'leave': return leaveMatch();
          case 'result': return await saveResult(m);
          case 'progress': // coins, owned outfits and quest progress
            if (user && m.data && typeof m.data === 'object') { const d = JSON.parse(JSON.stringify(m.data)); if (JSON.stringify(d).length < 20000) await db.ref('users/' + user.uid + '/progress').set(d); }
            return;
        }
      } catch (e) {
        pendingName = null;
        if (m.t === 'signup' || m.t === 'login') onNet({ t: 'auth', ok: false, err: errText(e) });
        else console.warn('Online error', e);
      }
    }
    return { send };
  }
  (typeof window !== 'undefined' ? window : globalThis).createFirebaseNet = createFirebaseNet;
})();
