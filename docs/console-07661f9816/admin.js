'use strict';
/*
 * Trexpanda admin console (trexpanda.com/console-07661f9816/).
 * No third-party scripts. The session lives in this tab only (sessionStorage).
 * The publishable key is the same public key every app ships. What an account can
 * see and do is decided by the database (admin_* / desk_* functions, two-step required)
 * and by the admin-actions function. Ticket and account text is untrusted: it is
 * always escaped, never run.
 */
(function () {
  var URL_ = 'https://yiltfbpjubflwdajzrhe.supabase.co';
  var KEY = 'sb_publishable__QXUpFN58UPGk6eNgoVEIg_iAFfD-ju';
  var $ = function (id) { return document.getElementById(id); };
  var session = null, me = null, factorId = null, pendingPassword = null;
  try { session = JSON.parse(sessionStorage.getItem('tx_admin') || 'null'); } catch (e) { session = null; }

  // ---------- small helpers ----------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmt(v) { var d = new Date(v); return v && !isNaN(d) ? d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''; }
  function day(v) { var d = new Date(v); return v && !isNaN(d) ? d.toLocaleDateString(undefined, { dateStyle: 'medium' }) : ''; }
  function ago(v) {
    if (!v) return ''; var s = (Date.now() - new Date(v).getTime()) / 1000;
    if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago'; if (s < 86400 * 30) return Math.floor(s / 86400) + ' d ago'; return day(v);
  }
  function num(n) { return (Number(n) || 0).toLocaleString(); }
  function say(id, text, kind) { var m = $(id); if (!m) return; m.textContent = text || ''; m.className = 'msg' + (kind ? ' ' + kind : ''); }
  function toast(t) { var el = $('toast'); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(function () { el.hidden = true; }, 2600); }
  function save(s) { session = s; try { if (s) sessionStorage.setItem('tx_admin', JSON.stringify(s)); else sessionStorage.removeItem('tx_admin'); } catch (e) {} }
  function claims() { try { return JSON.parse(atob(session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { return {}; } }
  function h(html) { var t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }
  function on(root, sel, ev, fn) { root.addEventListener(ev, function (e) { var t = e.target.closest(sel); if (t && root.contains(t)) fn(e, t); }); }
  function copy(text) { navigator.clipboard.writeText(text).then(function () { toast('Copied'); }, function () { toast('Copy failed'); }); }
  function download(name, text, type) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: type || 'text/csv' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
  }
  function pill(text, tone) { return '<span class="pill ' + (tone || '') + '">' + esc(text) + '</span>'; }
  var ST_LETTER = { new: 'N', open: 'O', pending: 'P', on_hold: 'H', solved: 'S', closed: 'C' };
  var ST_NAME = { new: 'New', open: 'Open', pending: 'Pending', on_hold: 'On-hold', solved: 'Solved', closed: 'Closed' };
  function st(s) { return '<span class="st st-' + esc(s) + '" title="' + esc(ST_NAME[s] || s) + '">' + esc(ST_LETTER[s] || '?') + '</span>'; }
  function planTone(p) { return /^Pro/.test(p) ? 'good' : p === 'Trial' ? 'blue' : ''; }

  // ---------- dialog ----------
  // ask({title, html, okText, danger, input:{label,value,type}}) -> Promise<false|true|string>
  function ask(o) {
    return new Promise(function (resolve) {
      $('dlg-title').textContent = o.title || '';
      $('dlg-body').innerHTML = (o.html || '') + (o.input ? '<label for="dlg-in">' + esc(o.input.label) + '</label><input id="dlg-in" type="' + (o.input.type || 'text') + '" value="' + esc(o.input.value || '') + '">' : '');
      var ok = $('dlg-ok'); ok.textContent = o.okText || 'OK'; ok.className = 'btn ' + (o.danger ? 'danger' : 'primary');
      $('dlg').hidden = false;
      var inp = $('dlg-in'); (inp || ok).focus();
      function done(v) { $('dlg').hidden = true; ok.onclick = null; $('dlg-cancel').onclick = null; document.removeEventListener('keydown', key); resolve(v); }
      function key(e) { if (e.key === 'Escape') done(false); if (e.key === 'Enter' && inp && document.activeElement === inp) ok.click(); }
      document.addEventListener('keydown', key);
      ok.onclick = function () { done(inp ? inp.value : true); };
      $('dlg-cancel').onclick = function () { done(false); };
    });
  }

  // ---------- server ----------
  async function authCall(path, body, method) {
    var headers = { 'Content-Type': 'application/json', apikey: KEY };
    if (session && !/^token|^recover/.test(path)) headers.Authorization = 'Bearer ' + await token();
    var r = await fetch(URL_ + '/auth/v1/' + path, { method: method || 'POST', headers: headers, body: body ? JSON.stringify(body) : undefined });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(j.error_description || j.msg || j.message || 'Sign-in failed.');
    return j;
  }
  // fresh = a new sign-in (password or reset code). It starts the 12-hour clock; refreshes and two-step keep it.
  function keep(j, fresh) {
    save({ access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in || 3600) * 1000,
           email: (j.user && j.user.email) || (session && session.email),
           signed_in_at: (!fresh && session && session.signed_in_at) || Date.now() });
  }
  // Admins are signed out 12 hours after they signed in, even with the tab left open.
  var MAX_SESSION_MS = 12 * 60 * 60 * 1000;
  function timedOut() { return !!session && !(session.signed_in_at && Date.now() - session.signed_in_at < MAX_SESSION_MS); }
  function checkTimeout() {
    if (!timedOut()) return false;
    var old = session;
    // Revoke the refresh token on the server so the old session can't be reused.
    fetch(URL_ + '/auth/v1/logout', { method: 'POST', headers: { apikey: KEY, Authorization: 'Bearer ' + old.access_token } }).catch(function () {});
    signOut(); say('m-signin', 'You were signed out because 12 hours passed. Please sign in again.');
    return true;
  }
  setInterval(checkTimeout, 60000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) checkTimeout(); });
  async function token() {
    if (!session || checkTimeout()) throw new Error('Please sign in again.');
    if (Date.now() > session.expires_at - 60000) {
      try {
        var r = await fetch(URL_ + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: KEY }, body: JSON.stringify({ refresh_token: session.refresh_token }) });
        var j = await r.json(); if (!r.ok) throw new Error('expired'); keep(j);
      } catch (e) { signOut(); throw new Error('Please sign in again.'); }
    }
    return session.access_token;
  }
  async function rpc(name, args) {
    var r = await fetch(URL_ + '/rest/v1/rpc/' + name, { method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: 'Bearer ' + await token() }, body: JSON.stringify(args || {}) });
    var j = await r.json().catch(function () { return null; });
    if (!r.ok) {
      var msg = (j && (j.message || j.hint)) || 'Request failed.';
      if (r.status === 404 || /Could not find the function/i.test(msg)) msg = 'This part of the console isn\'t set up on the server yet.';
      throw new Error(msg);
    }
    return j;
  }
  async function act(action, args) {
    var r = await fetch(URL_ + '/functions/v1/admin-actions', { method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: 'Bearer ' + await token() },
      body: JSON.stringify({ action: action, args: args || {} }) });
    var j = await r.json().catch(function () { return null; });
    if (!r.ok) throw new Error((j && j.error) || (r.status === 404 ? 'Payments and account actions aren\'t set up on the server yet.' : 'Request failed.'));
    return j;
  }
  // Run a button's work with a busy state and an error toast.
  async function busy(btn, fn) {
    if (btn) btn.disabled = true;
    try { return await fn(); } catch (e) { toast(e.message); throw e; } finally { if (btn) btn.disabled = false; }
  }

  // ---------- sign in + two-step ----------
  function showAuth(which) {
    $('auth').hidden = false; $('app').hidden = true;
    ['s-signin', 's-reset', 's-code', 's-setup'].forEach(function (id) { $(id).hidden = id !== which; });
    var out = which === 's-signin' || which === 's-reset';
    $('signout').hidden = out; $('who').textContent = out ? '' : (session && session.email) || '';
  }
  function signOut() { save(null); me = null; showAuth('s-signin'); }
  $('signout').onclick = function () { if (session) authCall('logout', {}).catch(function () {}); signOut(); };
  $('b-code-back').onclick = signOut; $('b-setup-back').onclick = signOut;

  $('f-signin').onsubmit = async function (e) {
    e.preventDefault(); say('m-signin', 'Signing in…');
    try {
      keep(await authCall('token?grant_type=password', { email: $('in-email').value.trim(), password: $('in-pass').value }), true);
      $('in-pass').value = ''; say('m-signin', ''); await route();
    } catch (err) { say('m-signin', err.message, 'bad'); }
  };
  // Forgot password: a 6-digit code is emailed; it is checked here and the new password is set on this page.
  $('b-forgot').onclick = async function () {
    var email = $('in-email').value.trim();
    if (!email) { say('m-signin', 'Type your email first.', 'bad'); return; }
    try {
      await authCall('recover', { email: email });
      $('reset-email').textContent = email; say('m-reset', ''); say('m-signin', '');
      showAuth('s-reset'); $('in-reset-code').focus();
    } catch (err) { say('m-signin', err.message, 'bad'); }
  };
  $('b-reset-back').onclick = function () { pendingPassword = null; showAuth('s-signin'); };
  $('f-reset').onsubmit = async function (e) {
    e.preventDefault(); say('m-reset', 'Checking…');
    var pass = $('in-reset-pass').value;
    if (pass.length < 8) return say('m-reset', 'Use at least 8 characters.', 'bad');
    try {
      keep(await authCall('verify', { type: 'recovery', email: $('reset-email').textContent, token: $('in-reset-code').value.trim() }), true);
    } catch (err) { return say('m-reset', /invalid|expired/i.test(err.message) ? 'That code didn\'t work or has expired. Ask for a new one.' : err.message, 'bad'); }
    $('in-reset-code').value = ''; $('in-reset-pass').value = '';
    try { await setPassword(pass); toast('Password changed'); await route(); }
    catch (err) {
      // Accounts with two-step sign-in must enter their code before the password can change.
      if (/aal|assurance|two-step|mfa/i.test(err.message)) { pendingPassword = pass; say('m-reset', ''); await route(); }
      else say('m-reset', err.message, 'bad');
    }
  };
  async function setPassword(pass) { await authCall('user', { password: pass }, 'PUT'); }

  // Google sign-in: the auth server sends the person back here with the session in the address (#access_token=…).
  $('b-google').onclick = function () {
    location.href = URL_ + '/auth/v1/authorize?provider=google&redirect_to=' + encodeURIComponent(location.origin + location.pathname);
  };
  function takeRedirect() {
    var h = location.hash.slice(1);
    if (!/(^|&)(access_token|error_description)=/.test(h)) return;
    var q = new URLSearchParams(h);
    history.replaceState(null, '', location.pathname);
    if (q.get('access_token')) {
      keep({ access_token: q.get('access_token'), refresh_token: q.get('refresh_token'), expires_in: Number(q.get('expires_in')) || 3600 }, true);
      session.email = claims().email || ''; save(session);
    } else say('m-signin', q.get('error_description') || 'Google sign-in didn\'t finish.', 'bad');
  }

  async function verify(code, msgId) {
    var ch = await authCall('factors/' + factorId + '/challenge', {});
    keep(await authCall('factors/' + factorId + '/verify', { challenge_id: ch.id, code: code }));
    say(msgId, '');
  }
  $('f-code').onsubmit = async function (e) {
    e.preventDefault(); say('m-code', 'Checking…');
    try {
      await verify($('in-code').value.trim(), 'm-code'); $('in-code').value = '';
      if (pendingPassword) { var pw = pendingPassword; pendingPassword = null; await setPassword(pw); toast('Password changed'); }
      await route();
    }
    catch (err) { say('m-code', /invalid|expired/i.test(err.message) ? 'That code didn\'t work. Try the newest code.' : err.message, 'bad'); }
  };
  $('b-setup').onclick = async function () {
    say('m-setup', '');
    try {
      var u = await authCall('user', null, 'GET');
      // remove an unfinished setup from before, then start fresh
      for (var f of (u.factors || [])) if (f.status !== 'verified') await authCall('factors/' + f.id, null, 'DELETE').catch(function () {});
      var r = await authCall('factors', { factor_type: 'totp', friendly_name: 'Trexpanda admin ' + new Date().toISOString().slice(0, 10) });
      factorId = r.id; $('setup-qr').src = qrSrc(r.totp.qr_code); $('setup-secret').textContent = r.totp.secret;
      $('setup-start').hidden = true; $('setup-scan').hidden = false; $('in-setup-code').focus();
    } catch (err) { say('m-setup', err.message, 'bad'); }
  };
  // The auth server returns the QR code as plain SVG text (older versions: a data: URL). Make it an image address.
  function qrSrc(q) {
    q = String(q || '');
    if (/^data:/.test(q)) { var i = q.indexOf(','); if (/;base64,/.test(q)) return q; var body = q.slice(i + 1); try { body = decodeURIComponent(body); } catch (e) {} return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(body); }
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(q);
  }
  $('f-setup').onsubmit = async function (e) {
    e.preventDefault(); say('m-setup', 'Checking…');
    try { await verify($('in-setup-code').value.trim(), 'm-setup'); toast('Two-step sign-in is on'); await route(); }
    catch (err) { say('m-setup', /invalid|expired/i.test(err.message) ? 'That code didn\'t work. Try the newest code.' : err.message, 'bad'); }
  };

  // Decide what to show for the current session.
  async function route() {
    if (!session) return showAuth('s-signin');
    try {
      if (claims().aal !== 'aal2') {
        var u = await authCall('user', null, 'GET');
        var f = (u.factors || []).find(function (x) { return x.status === 'verified' && x.factor_type === 'totp'; });
        if (f) { factorId = f.id; showAuth('s-code'); $('in-code').focus(); }
        else { $('setup-start').hidden = false; $('setup-scan').hidden = true; showAuth('s-setup'); }
        return;
      }
      me = await rpc('admin_me');
      if (!me || !me.is_admin) { showAuth('s-signin'); say('m-signin', 'This account isn\'t a Trexpanda admin.', 'bad'); save(null); return; }
      startApp();
    } catch (err) { showAuth('s-signin'); say('m-signin', err.message, 'bad'); }
  }

  // ---------- console shell ----------
  var SECTIONS = [
    ['overview', 'Overview'], ['support', 'Support'], ['coupons', 'Coupons'], ['accounts', 'Accounts'], ['payments', 'Payments'],
    ['errors', 'Error reports'], ['emails', 'Emails'], ['activity', 'Activity'], ['send', 'Send an email', true], ['admins', 'Admins', true],
  ];
  var SEP_BEFORE = { errors: 1, send: 1 };
  var loaded = {};
  function startApp() {
    $('auth').hidden = true; $('app').hidden = false; $('signout').hidden = false;
    $('who').textContent = (me.email || '') + (me.role === 'super' ? ' · super admin' : '');
    $('jump').innerHTML = SECTIONS.filter(function (s) { return !s[2] || me.role === 'super'; }).map(function (s) {
      return (SEP_BEFORE[s[0]] ? '<div class="sep"></div>' : '') + '<a href="#' + s[0] + '" data-v="' + s[0] + '"><span>' + esc(s[1]) + '</span>' + (s[0] === 'support' ? '<span class="badge" id="sup-badge" hidden></span>' : '') + '</a>';
    }).join('');
    window.onhashchange = show; show();
    refreshBadge(); setInterval(refreshBadge, 60000);
  }
  async function refreshBadge() {
    try { var c = await rpc('desk_counts'); var b = $('sup-badge'); var n = (c.new || 0) + (c.open || 0); b.textContent = n; b.hidden = !n; } catch (e) {}
  }
  function show() {
    var parts = (location.hash || '#overview').slice(1).split('/');
    var v = parts[0]; if (!RENDER[v] || ((v === 'send' || v === 'admins') && me.role !== 'super')) v = 'overview';
    document.querySelectorAll('.view').forEach(function (el) { el.classList.toggle('on', el.id === 'v-' + v); });
    document.querySelectorAll('#jump a').forEach(function (a) { a.classList.toggle('on', a.dataset.v === v); });
    RENDER[v](parts.slice(1).map(decodeURIComponent));
  }
  function sectionHead(title, help, buttons) {
    return '<div class="head"><div class="grow"><h1>' + esc(title) + '</h1><p class="help">' + esc(help) + '</p></div>' + (buttons || '') + '</div>';
  }
  function fail(el, err) { el.innerHTML = '<div class="card"><p class="msg bad">' + esc(err.message) + '</p></div>'; }

  var RENDER = {};

  // ---------- Overview ----------
  RENDER.overview = async function () {
    var el = $('v-overview');
    el.innerHTML = sectionHead('Overview', 'How Trexpanda is doing today.', '<button class="btn" id="ov-refresh">Refresh</button>') + '<p class="muted">Loading…</p>';
    $('ov-refresh').onclick = function () { RENDER.overview(); };
    try {
      var o = await rpc('admin_overview');
      var mins = (o.saved_chars_total || 0) / 5 / 35;
      var kp = [[num(o.accounts), 'Accounts'], [num(o.new_7d), 'New this week'], [num(o.new_30d), 'New in 30 days'], [num(o.paying), 'Paying (Pro)'],
        [num(o.on_code), 'Pro from a code'], [num(o.in_trial), 'In trial'], [num(o.active_7d), 'Active this week'], [num(o.active_30d), 'Active in 30 days'],
        [num(o.expansions_total), 'Expansions, all time'], [Math.round(mins / 60).toLocaleString() + ' h', 'Time saved, all time'],
        [num(o.tickets_attention), 'Tickets need attention'], [num(o.errors_24h), 'Errors, last 24 h']];
      var max = Math.max.apply(null, (o.signups_30d || []).map(function (d) { return d.n; }).concat([1]));
      var bars = (o.signups_30d || []).map(function (d) { return '<i style="height:' + Math.max(2, Math.round(d.n / max * 100)) + '%" title="' + esc(day(d.day) + ': ' + d.n) + '"></i>'; }).join('');
      var am = o.active_by_month || [], amMax = Math.max.apply(null, am.map(function (m) { return m.n; }).concat([1]));
      var plat = o.platforms || {};
      el.innerHTML = sectionHead('Overview', 'How Trexpanda is doing today.', '<button class="btn" id="ov-refresh">Refresh</button>') +
        '<div class="kpis">' + kp.map(function (k) { return '<div class="kpi"><b>' + esc(k[0]) + '</b><span>' + esc(k[1]) + '</span></div>'; }).join('') + '</div>' +
        '<div class="grid g2">' +
          '<div class="card"><h2>Sign-ups, last 30 days</h2><div class="chart">' + bars + '</div><div class="chart-x"><span>30 days ago</span><span>today</span></div></div>' +
          '<div class="card"><h2>Active people by month</h2><table><tbody>' + (am.length ? am.map(function (m) {
            return '<tr><td class="nowrap">' + esc(m.month) + '</td><td style="width:70%"><div style="background:var(--blue);height:10px;border-radius:5px;width:' + Math.round(m.n / amMax * 100) + '%"></div></td><td class="right">' + num(m.n) + '</td></tr>';
          }).join('') : '<tr><td class="muted">No usage yet.</td></tr>') + '</tbody></table>' +
          '<h3>Devices by platform</h3><p>' + (Object.keys(plat).length ? Object.keys(plat).map(function (k) { return pill(k + ': ' + plat[k]); }).join(' ') : '<span class="muted">None yet.</span>') + '</p></div>' +
          '<div class="card"><h2>Newest accounts</h2><ul class="list">' + (o.newest || []).map(function (u) {
            return '<li><a href="#accounts/' + esc(u.id) + '">' + esc(u.email) + '</a> <span class="dim small">' + esc(ago(u.created_at)) + '</span></li>';
          }).join('') + '</ul></div>' +
          '<div class="card"><h2>Latest error reports</h2><ul class="list">' + ((o.latest_errors || []).length ? o.latest_errors.map(function (x) {
            return '<li>' + esc(x.title) + ' <span class="dim small">×' + num(x.occurrences) + ' · ' + esc(x.platform || '') + ' ' + esc(x.app_version || '') + ' · ' + esc(ago(x.last_seen)) + '</span></li>';
          }).join('') : '<li class="muted">None. Nice.</li>') + '</ul>' +
          '<p class="small muted">Emails waiting: ' + num(o.emails_queued) + ' · failed in 7 days: ' + num(o.emails_failed_7d) + '</p></div>' +
        '</div>';
      $('ov-refresh').onclick = function () { RENDER.overview(); };
    } catch (e) { fail(el, e); }
  };

  // ---------- Support desk ----------
  var VIEWS = [['mine', 'Your unsolved tickets'], ['unassigned', 'Unassigned tickets'], ['unsolved', 'All unsolved tickets'],
    ['urgent', 'High and urgent'], ['overdue', 'SLA overdue'], null, ['new', 'New'], ['open', 'Open'], ['pending', 'Pending'],
    ['on_hold', 'On-hold'], ['solved', 'Solved'], ['closed', 'Closed'], null, ['all', 'All tickets']];
  var MACROS = {
    'How to update': 'Trexpanda updates itself. To get the newest version now, quit Trexpanda from the tray or menu bar and open it again. You can check your version in Settings.',
    'Expansion not working in one app': 'Some apps block simulated typing. Please try: 1) make sure Trexpanda is running and turned on, 2) on Mac, check System Settings > Privacy & Security > Accessibility and Input Monitoring, 3) try the same trigger in Notepad or TextEdit. Tell us which app it is and we\'ll look into it.',
    'Invite code': 'Here is a code for Trexpanda Pro: CODE. Open the Trexpanda app, go to Account and paste it into "Have a code?" under your plan.',
    'Fixed in latest version': 'Good news: this is fixed in the latest version of Trexpanda. It updates itself; restart the app once to get it. Let us know if you still see the problem.',
    'Need more details': 'Thanks for writing to us. Could you tell us a bit more: which device and app you were using, what you typed, and what happened instead? A screenshot helps a lot (please hide anything private).',
  };
  var desk = { view: 'unsolved', search: '', sel: {} };
  var ticketKeys = null;
  document.addEventListener('keydown', function (e) { if (ticketKeys && location.hash.indexOf('#support/') === 0) ticketKeys(e); });
  document.addEventListener('click', function (e) { var m = $('tk-menu'); if (m && !m.hidden && !e.target.closest('.submit')) m.hidden = true; });
  RENDER.support = async function (args) {
    var el = $('v-support');
    if (args && args[0]) return openTicket(args[0]);
    el.innerHTML = '<div class="deskcard"><nav class="views"><div class="vh"><b>Views</b><button class="btn small" id="dk-refresh" title="Refresh" aria-label="Refresh">↻</button></div><div id="dk-views"></div>' +
        '<p class="legend-text">New: just arrived. Open: the customer replied. Pending: waiting for the customer; solves itself after 48 h with no reply. ' +
        'On-hold: waiting on our side; never changes by itself. Solved: closes after 24 h. Closed: final; a new message makes a new ticket.</p></nav>' +
      '<div class="list"><div class="lhead"><h2 id="dk-title"></h2><span class="small muted" id="dk-count"></span><input id="dk-search" placeholder="Search tickets, people, tags" value="' + esc(desk.search) + '"></div>' +
      '<div id="dk-bulk"></div><div class="tablewrap" id="dk-list"><p class="muted" style="padding:12px">Loading…</p></div></div></div>';
    $('dk-refresh').onclick = function () { loadViews(); loadList(); refreshBadge(); };
    $('dk-search').onkeydown = function (e) { if (e.key === 'Enter') { desk.search = this.value; loadList(); } };
    on($('dk-views'), 'a', 'click', function (e, a) { e.preventDefault(); desk.view = a.dataset.v; desk.sel = {}; loadViews(); loadList(); });
    loadViews(); loadList();
    stopLive(); clearInterval(desk.timer);
    desk.timer = setInterval(function () {
      if (document.hidden || location.hash.replace(/^#/, '') !== 'support' || Object.keys(desk.sel).length) return;
      loadViews(); loadList();
    }, 30000);
  };
  async function loadViews() {
    try {
      var c = await rpc('desk_counts');
      $('dk-views').innerHTML = VIEWS.map(function (v) {
        if (!v) return '<hr>';
        return '<a href="#" data-v="' + v[0] + '" class="' + (desk.view === v[0] ? 'on ' : '') + (v[0] === 'overdue' && c.overdue ? 'red' : '') + '"><span>' + esc(v[1]) + '</span><span>' + num(c[v[0]]) + '</span></a>';
      }).join('');
    } catch (e) { $('dk-views').innerHTML = '<p class="msg bad">' + esc(e.message) + '</p>'; }
  }
  async function loadList() {
    var box = $('dk-list');
    try {
      var rows = await rpc('desk_list', { p_view: desk.view, p_search: desk.search || null, p_limit: 300 });
      var vname = (VIEWS.find(function (v) { return v && v[0] === desk.view; }) || [0, 'Tickets'])[1];
      $('dk-title').textContent = desk.search ? 'Search results' : vname; $('dk-count').textContent = rows.length + (rows.length === 1 ? ' ticket' : ' tickets');
      renderBulk();
      if (!rows.length) { box.innerHTML = '<p class="muted" style="padding:12px;text-align:center">No tickets in this view.</p>'; return; }
      box.innerHTML = '<table><thead><tr><th><input type="checkbox" id="dk-all" aria-label="Select all"></th><th></th><th>ID</th><th>Subject</th><th>Channel</th><th>Requester</th><th>Requested</th><th>Updated</th><th>Assignee</th><th>Priority</th><th>SLA</th></tr></thead><tbody>' +
        rows.map(function (t) {
          return '<tr class="click" data-ref="' + esc(t.ref) + '"><td><input type="checkbox" class="dk-sel" data-ref="' + esc(t.ref) + '"' + (desk.sel[t.ref] ? ' checked' : '') + ' aria-label="Select"></td>' +
            '<td>' + st(t.desk_status) + '</td><td class="nowrap">' + esc(t.ref) + '</td><td class="subj">' + esc(t.title) + (t.tags && t.tags.length ? ' <span class="dim small">' + t.tags.map(esc).join(', ') + '</span>' : '') + '</td>' +
            '<td>' + esc(t.channel) + '</td><td>' + esc(t.requester || '') + '</td><td class="nowrap">' + esc(ago(t.created_at)) + '</td><td class="nowrap">' + esc(ago(t.updated_at)) + '</td>' +
            '<td>' + esc(t.assignee || '-') + '</td><td>' + pill(t.priority, t.priority === 'urgent' ? 'bad' : t.priority === 'high' ? 'warn' : '') + '</td>' +
            '<td class="nowrap">' + (t.overdue ? pill('Overdue', 'bad') : t.sla_due ? '<span class="small muted">due ' + esc(fmt(t.sla_due)) + '</span>' : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
      $('dk-all').onclick = function () { var c = this.checked; rows.forEach(function (t) { if (c) desk.sel[t.ref] = 1; else delete desk.sel[t.ref]; }); loadList(); };
      on(box, '.dk-sel', 'click', function (e, cb) { e.stopPropagation(); if (cb.checked) desk.sel[cb.dataset.ref] = 1; else delete desk.sel[cb.dataset.ref]; renderBulk(); });
      on(box, 'tr.click', 'click', function (e, tr) { if (e.target.closest('input')) return; hideTip(); location.hash = '#support/' + encodeURIComponent(tr.dataset.ref); });
      // Hover preview, like the FilesBolt desk.
      box.onmouseover = function (e) {
        var tr = e.target.closest('tr.click'); if (!tr) return;
        var t = rows.find(function (x) { return x.ref === tr.dataset.ref; }); if (!t) return;
        showTip(e, '<b>' + esc(t.title) + '</b>' + st(t.desk_status) + ' ' + esc(ST_NAME[t.desk_status] || '') + ' · ' + esc(t.ticket_type || '') + ' · ' + esc(t.priority) +
          '<br><span class="muted">' + esc(t.requester || 'unknown') + ' · ' + esc(t.channel) + '</span>' + (t.tags && t.tags.length ? '<br><span class="dim">' + t.tags.map(esc).join(', ') + '</span>' : ''));
      };
      box.onmousemove = function (e) { moveTip(e); };
      box.onmouseleave = hideTip;
    } catch (e) { box.innerHTML = '<p class="msg bad" style="padding:12px">' + esc(e.message) + '</p>'; }
  }
  function renderBulk() {
    var refs = Object.keys(desk.sel), el = $('dk-bulk'); if (!el) return;
    if (!refs.length) { el.innerHTML = ''; return; }
    el.innerHTML = '<div class="bulk"><b>' + refs.length + ' selected</b>' +
      '<select id="bk-status"><option value="">Set status…</option>' + Object.keys(ST_NAME).map(function (k) { return '<option value="' + k + '">' + ST_NAME[k] + '</option>'; }).join('') + '</select>' +
      '<select id="bk-assign"><option value="">Assign to…</option><option value="me">Me</option><option value="none">Nobody</option></select>' +
      '<select id="bk-prio"><option value="">Priority…</option><option>low</option><option>normal</option><option>high</option><option>urgent</option></select>' +
      '<button class="btn primary small" id="bk-apply">Apply</button><button class="btn small" id="bk-clear">Clear</button></div>';
    $('bk-clear').onclick = function () { desk.sel = {}; loadList(); };
    $('bk-apply').onclick = function () {
      var p = {}; if ($('bk-status').value) p.desk_status = $('bk-status').value;
      if ($('bk-assign').value) p.assignee = $('bk-assign').value === 'none' ? '' : 'me';
      if ($('bk-prio').value) p.priority = $('bk-prio').value;
      if (!Object.keys(p).length) return toast('Pick something to change');
      busy(this, async function () { var r = await rpc('desk_bulk', { p_refs: refs, p: p }); toast('Updated ' + r.updated); desk.sel = {}; loadViews(); loadList(); refreshBadge(); });
    };
  }

  function showTip(e, html) { var t = $('tip'); if (!t) { t = document.createElement('div'); t.id = 'tip'; // creates id="tip"
      t.className = 'tip'; document.body.appendChild(t); } t.innerHTML = html; t.hidden = false; moveTip(e); }
  function moveTip(e) { var t = $('tip'); if (!t || t.hidden) return; t.style.left = Math.min(e.clientX + 14, innerWidth - 380) + 'px'; t.style.top = (e.clientY + 16) + 'px'; }
  function hideTip() { var t = $('tip'); if (t) t.hidden = true; }
  function initials(s) { s = String(s || '?').replace(/@.*/, '').replace(/[^A-Za-z0-9 ._-]/g, ''); var p = s.split(/[ ._-]+/).filter(Boolean); return ((p[0] || '?')[0] + (p[1] ? p[1][0] : '')).toUpperCase(); }
  function av(name, role) { return '<span class="av ' + esc(role || '') + '" aria-hidden="true">' + esc(initials(name)) + '</span>'; }
  var SUBMIT_KEYS = { new: 'N', open: 'O', pending: 'P', on_hold: 'D', solved: 'S' };
  var ST_COLOR = { new: '#F79A3E', open: '#E34F32', pending: '#3091EC', on_hold: '#2F3941', solved: '#87929D', closed: '#C2C8CC' };
  function sbadge(s) { return '<span class="sbadge" style="background:' + (ST_COLOR[s] || '#87929D') + '">' + esc(ST_NAME[s] || s) + '</span>'; }

  async function openTicket(ref) {
    var el = $('v-support');
    el.innerHTML = '<p class="muted">Loading ' + esc(ref) + '…</p>';
    try { renderTicket(await rpc('desk_ticket', { p_ref: ref })); } catch (e) { fail(el, e); }
  }
  // Live updates: an open ticket checks for new messages every 10 seconds, the list every 30.
  var live = { timer: null, ref: null, sig: '' };
  function ticketSig(t) { return [t.updated_at, (t.comments || []).length, t.desk_status, t.assignee_id, t.priority].join('|'); }
  function stopLive() { clearInterval(live.timer); live.timer = null; live.ref = null; }
  function watchTicket(t) {
    if (live.ref !== t.ref) { stopLive(); live.ref = t.ref; live.timer = setInterval(async function () {
      if (document.hidden || location.hash.indexOf('#support/') !== 0) return;
      try { var n = await rpc('desk_ticket', { p_ref: live.ref }); if (ticketSig(n) !== live.sig) { renderTicket(n); refreshBadge(); } } catch (e) {}
    }, 10000); }
    live.sig = ticketSig(t);
  }
  function renderTicket(t) {
    var el = $('v-support'), mode = 'public';
    // keep what the admin was typing when the ticket refreshes
    var draft = $('tk-body') && $('tk-body').dataset.ref === t.ref ? { body: $('tk-body').value, internal: $('tk-comp').classList.contains('internal') } : null;
    watchTicket(t);
    var cust = t.customer, reqName = t.requester_name || t.requester_email || 'Customer';
    function msg(who, role, when, body, extra) {
      return '<div class="m ' + esc(role) + (extra || '') + '">' + av(who, role) + '<div class="mb"><div class="meta"><b>' + esc(who) + '</b> ' + esc(fmt(when)) + '</div><div class="text">' + body + '</div></div></div>';
    }
    var conv = msg(reqName, 'user', t.created_at, esc(t.description || '(no message)') + (t.steps ? '<div class="meta" style="margin-top:8px">Steps</div>' + esc(t.steps) : '')) +
      (t.comments || []).map(function (c) {
        var who = c.role === 'user' ? reqName : c.role === 'support' ? (c.author_email || 'Support') : 'System';
        return msg(who + (c.internal ? ' · internal note' : ''), c.role, c.created_at, esc(c.body), c.internal ? ' internal' : '');
      }).join('') +
      ((t.attachments || []).length ? '<div class="m system"><div class="mb"><div class="meta">Attachments</div>' + t.attachments.map(function (a) { return esc(a.name) + ' <span class="dim small">(' + esc(a.mime) + ')</span>'; }).join('<br>') + '<p class="small muted">Open files from the desktop Support desk.</p></div></div>' : '');
    var adm = (t.admins || []).map(function (a) { return '<option value="' + esc(a.id) + '"' + (a.id === t.assignee_id ? ' selected' : '') + '>' + esc(a.email) + (a.id === claims().sub ? ' (you)' : '') + '</option>'; }).join('');
    var closed = t.desk_status === 'closed';
    el.innerHTML = '<div class="actions" style="margin:0 0 10px"><a class="btn small" href="#support">← Back to views</a></div>' +
      '<div class="tkcard">' +
        '<div>' +
          '<label style="margin-top:0">Requester</label><div><b>' + esc(t.requester_name || '') + '</b><br><span class="small muted">' + esc(t.requester_email || 'unknown') + '</span></div>' +
          '<label for="tk-asg">Assignee</label><select id="tk-asg"><option value="">Nobody</option>' + adm + '</select>' +
          '<button class="btn link small" id="tk-take">take it</button>' +
          '<label for="tk-tags">Tags</label><input id="tk-tags" value="' + esc((t.tags || []).join(', ')) + '" placeholder="billing, mac">' +
          '<div class="two"><div><label for="tk-type">Type</label><select id="tk-type">' + ['question', 'problem', 'incident', 'task'].map(function (x) { return '<option value="' + x + '"' + (x === t.ticket_type ? ' selected' : '') + '>' + x[0].toUpperCase() + x.slice(1) + '</option>'; }).join('') + '</select></div>' +
          '<div><label for="tk-prio">Priority</label><select id="tk-prio">' + ['low', 'normal', 'high', 'urgent'].map(function (x) { return '<option value="' + x + '"' + (x === t.priority ? ' selected' : '') + '>' + x[0].toUpperCase() + x.slice(1) + '</option>'; }).join('') + '</select></div></div>' +
          '<label for="tk-status">Status</label><select id="tk-status">' + Object.keys(ST_NAME).map(function (k) { return '<option value="' + k + '"' + (k === t.desk_status ? ' selected' : '') + '>' + ST_NAME[k] + '</option>'; }).join('') + '</select>' +
          '<div class="actions"><button class="btn small" id="tk-save">Save</button></div>' +
          '<label>Fix pipeline</label><div class="small">' + esc(t.status_label || t.eng_status) + (t.pr_url ? '<br><a href="' + esc(t.pr_url) + '" target="_blank" rel="noopener">Pull request</a>' : '') +
            '<br><span class="muted">Fix approvals stay in the desktop Support desk.</span></div>' +
        '</div>' +
        '<div style="display:flex;flex-direction:column;padding:0">' +
          '<div style="padding:14px;border-bottom:1px solid var(--line)"><h2>' + esc(t.title) + '</h2><p class="small muted" style="margin:4px 0 0">' + sbadge(t.desk_status) + ' ' + esc(t.ref) + ' · via ' + esc(t.channel) + ' · ' + esc(fmt(t.created_at)) +
            (t.platform ? ' · ' + esc(t.platform) + ' ' + esc(t.app_version || '') : '') + '</p></div>' +
          '<div class="conv" style="padding:14px;flex:1">' + conv + '</div>' +
          '<div style="padding:14px;border-top:1px solid var(--line)"><div class="tabs"><button class="on" data-mode="public">Public reply</button><button data-mode="internal">Internal note</button></div>' +
          '<div class="composer" id="tk-comp"><textarea id="tk-body" placeholder="Write a reply. It\'s emailed from support@trexpanda.com."' + (closed ? ' disabled' : '') + '></textarea>' +
          '<div class="actions"><select id="tk-macro" style="width:auto"><option value="">Apply macro…</option>' + Object.keys(MACROS).map(function (k) { return '<option>' + esc(k) + '</option>'; }).join('') + '</select>' +
          '<span style="flex:1"></span><div class="submit"><button class="btn go" id="tk-send" data-st="pending"' + (closed ? ' disabled' : '') + '>Submit as Pending</button>' +
            '<button class="btn more" id="tk-more" aria-label="Submit with another status" aria-haspopup="true"' + (closed ? ' disabled' : '') + '>▲</button>' +
            '<div class="menu" id="tk-menu" hidden>' + Object.keys(SUBMIT_KEYS).map(function (k) {
              return '<button data-st="' + k + '">' + st(k) + ' Submit as ' + ST_NAME[k] + '<kbd>Ctrl+Alt+' + SUBMIT_KEYS[k] + '</kbd></button>'; }).join('') + '</div></div></div></div>' +
          (closed ? '<p class="small muted">This ticket is closed and can\'t be reopened. If the customer writes again, a new ticket is made.</p>' : '') + '</div>' +
        '</div>' +
        '<div>' + (cust ? '<div class="cust">' + av(t.requester_name || t.requester_email, 'user') + '<div><b>' + esc(t.requester_name || cust.name || '') + '</b><br><span class="small muted">' + esc(t.requester_email) + '</span></div></div>' +
            '<div class="kv"><span>Plan</span><span>' + pill(cust.plan.plan, planTone(cust.plan.plan)) + '</span><span>Other tickets</span><span>' + num(cust.other_tickets) + '</span></div>' +
            '<a href="#accounts/' + esc(cust.id) + '">Open in Accounts</a><h3>Notes</h3><p class="small muted">Only admins see these. Shown on the account and on this person\'s tickets.</p>' +
            (cust.notes.length ? '<ul class="list">' + cust.notes.map(function (n) { return '<li>' + (n.pinned ? '📌 ' : '') + '<span class="text">' + esc(n.body) + '</span></li>'; }).join('') + '</ul>' : '<p class="muted small">No notes yet.</p>')
          : '<div class="cust">' + av(t.requester_email || '?', 'user') + '<div><b>' + esc(t.requester_name || '') + '</b><br><span class="small muted">' + esc(t.requester_email || '') + '</span></div></div><p class="muted small">No Trexpanda account for this email.</p>') +
        '<h3>Audit</h3><ul class="list small">' + (t.audit || []).slice(-8).reverse().map(function (a) { return '<li>' + esc(a.action) + ' <span class="dim">' + esc(ago(a.created_at)) + (a.actor_email ? ' · ' + esc(a.actor_email) : '') + '</span></li>'; }).join('') + '</ul></div>' +
      '</div>';
    $('tk-body').dataset.ref = t.ref;
    if (draft) { $('tk-body').value = draft.body; if (draft.internal) setTimeout(function () { el.querySelector('.tabs button[data-mode=internal]').click(); }, 0); }
    on(el.querySelector('.tabs'), 'button', 'click', function (e, b) {
      mode = b.dataset.mode; el.querySelectorAll('.tabs button').forEach(function (x) { x.classList.toggle('on', x === b); });
      $('tk-comp').classList.toggle('internal', mode === 'internal'); $('tk-body').placeholder = mode === 'internal' ? 'Only admins see this note.' : 'Write your reply…';
    });
    $('tk-macro').onchange = function () { if (this.value) { var b = $('tk-body'); b.value = (b.value ? b.value + '\n\n' : '') + MACROS[this.value]; this.value = ''; b.focus(); } };
    // With text: reply (or note) and set the status. Without text: just save the status and the
    // fields on the left, and send nothing to the customer (like Zendesk).
    function submit(stv, btn) {
      var body = $('tk-body').value.trim();
      $('tk-menu').hidden = true;
      busy(btn, async function () {
        if (!body) {
          renderTicket(await rpc('desk_update', { p_ref: t.ref, p: Object.assign(leftFields(), { desk_status: stv }) }));
          toast('Saved as ' + ST_NAME[stv]); refreshBadge(); return;
        }
        renderTicket(await rpc('desk_reply', { p_ref: t.ref, p_body: body, p_internal: mode === 'internal', p_status: stv }));
        toast(mode === 'internal' ? 'Note added' : 'Reply sent'); refreshBadge();
      });
    }
    function leftFields() {
      return { assignee: $('tk-asg').value, ticket_type: $('tk-type').value, priority: $('tk-prio').value,
        tags: $('tk-tags').value.split(',').map(function (x) { return x.trim(); }).filter(Boolean) };
    }
    $('tk-send').onclick = function () { submit(this.dataset.st, this); };
    $('tk-more').onclick = function (e) { e.stopPropagation(); $('tk-menu').hidden = !$('tk-menu').hidden; };
    on($('tk-menu'), 'button[data-st]', 'click', function (e, b) { submit(b.dataset.st, $('tk-send')); });
    ticketKeys = function (e) {
      if (!e.ctrlKey || !e.altKey || !$('tk-send') || $('tk-send').disabled) return;
      var k = Object.keys(SUBMIT_KEYS).find(function (x) { return SUBMIT_KEYS[x] === e.key.toUpperCase(); });
      if (k) { e.preventDefault(); submit(k, $('tk-send')); }
    };
    $('tk-take').onclick = function () { busy(this, async function () { renderTicket(await rpc('desk_update', { p_ref: t.ref, p: { assignee: 'me' } })); }); };
    $('tk-save').onclick = function () {
      var p = Object.assign(leftFields(), { desk_status: $('tk-status').value });
      busy(this, async function () { renderTicket(await rpc('desk_update', { p_ref: t.ref, p: p })); toast('Saved'); refreshBadge(); });
    };
  }

  // ---------- Coupons ----------
  function lastDay(v) { return v ? new Date(v + 'T23:59:59').toISOString() : null; }
  function firstDay(v) { return v ? new Date(v + 'T00:00:00').toISOString() : null; }
  function genCode(n) { var a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', out = '', r = crypto.getRandomValues(new Uint32Array(n)); for (var i = 0; i < n; i++) out += a[r[i] % a.length]; return out; }
  RENDER.coupons = async function () {
    var el = $('v-coupons'), mode = 'one';
    el.innerHTML = '<h1>Coupon codes</h1><p class="help">Plan codes give Trexpanda Pro when someone redeems them in the app.</p>' +
      '<div class="grid2"><div class="card">' +
        '<div class="head" style="align-items:center"><h2 class="grow">New code</h2><div class="seg" id="cp-mode"><button class="on" data-m="one">One code</button><button data-m="many">Many codes</button></div></div>' +
        '<div id="cp-one"><label for="cp-code">Code <span class="hint">— what customers type</span></label><div class="row"><input id="cp-code" class="grow" placeholder="LAUNCH60" maxlength="40"><button class="btn" id="cp-gen" type="button">Generate</button></div></div>' +
        '<div id="cp-many" hidden><div class="two"><div><label for="cp-count">How many</label><input id="cp-count" type="number" min="1" max="500" value="10"></div>' +
          '<div><label for="cp-prefix">Prefix <span class="hint">(optional)</span></label><input id="cp-prefix" placeholder="GIFT" maxlength="12"></div></div>' +
          '<p class="small muted">Each code works once, like GIFT-7KQ2-MX9A.</p></div>' +
        '<label>Gives</label><div class="choice">' +
          '<label><input type="radio" name="cp-gives" value="days" checked> Unlimited for <input type="number" id="cp-days" min="1" max="3650" value="30"> days' +
            '<span class="chips" id="cp-chips"><button type="button" data-d="30" class="on">30 days</button><button type="button" data-d="60">60 days</button><button type="button" data-d="90">90 days</button><button type="button" data-d="365">1 year</button></span></label>' +
          '<label><input type="radio" name="cp-gives" value="until"> Unlimited until <input type="date" id="cp-until"></label>' +
          '<label><input type="radio" name="cp-gives" value="lifetime"> Lifetime, never ends</label></div>' +
        '<div id="cp-uses-row"><label for="cp-uses">Total uses <span class="hint">— blank for no limit</span></label><input id="cp-uses" type="number" min="1" placeholder="No limit"></div>' +
        '<div class="two"><div><label for="cp-first">First day <span class="hint">(optional)</span></label><input id="cp-first" type="date"></div>' +
          '<div><label for="cp-last">Last day <span class="hint">(optional)</span></label><input id="cp-last" type="date"></div></div>' +
        '<label for="cp-note">Note <span class="hint">— only you see this</span></label><textarea id="cp-note" style="min-height:60px" maxlength="300" placeholder="e.g. Launch email, December"></textarea>' +
        '<div class="actions"><button class="btn primary" id="cp-create">Create code</button></div><p class="msg" id="cp-msg"></p><textarea id="cp-out" readonly hidden></textarea>' +
      '</div>' +
      '<div class="card"><div class="tools"><input id="cp-search" placeholder="Search codes and notes"><button class="btn small" id="cp-copyall">Copy all</button><button class="btn small" id="cp-csv">Download CSV</button><span class="small muted" id="cp-count-label" style="margin-left:auto"></span></div><div class="tablewrap" id="cp-list"></div></div></div>' +
      '<h1 style="margin-top:28px">Discount codes</h1><p class="help">Money off Trexpanda Pro at checkout. Customers type the code on the payment page.</p>' +
      '<div class="grid2"><div class="card"><h2>New discount code</h2>' +
        '<label for="dc-code">Code <span class="hint">— what customers type (letters, numbers, - or _)</span></label><div class="row"><input id="dc-code" class="grow" placeholder="WELCOME50"><button class="btn" id="dc-gen" type="button">Generate</button></div>' +
        '<label>Discount</label><div class="choice">' +
          '<label><input type="radio" name="dc-kind" value="percent" checked> Percent off <input id="dc-pct" type="number" min="1" max="100" value="50"> %</label>' +
          '<label><input type="radio" name="dc-kind" value="amount"> Amount off US$ <input id="dc-amt" placeholder="5.00"></label></div>' +
        '<label>How long</label><div class="choice">' +
          '<label><input type="radio" name="dc-dur" value="once" checked> First payment only</label>' +
          '<label><input type="radio" name="dc-dur" value="repeating"> First <input id="dc-months" type="number" min="1" max="36" value="3"> months</label>' +
          '<label><input type="radio" name="dc-dur" value="forever"> Every payment (forever)</label></div>' +
        '<div class="two"><div><label for="dc-uses">Total uses <span class="hint">— blank for no limit</span></label><input id="dc-uses" type="number" min="1" placeholder="No limit"></div>' +
          '<div><label for="dc-last">Last day <span class="hint">(optional)</span></label><input id="dc-last" type="date"></div></div>' +
        '<div class="check"><input type="checkbox" id="dc-new"><label for="dc-new">New customers only (never paid before)</label></div>' +
        '<div class="actions"><button class="btn primary" id="dc-create">Create discount code</button></div><p class="msg" id="dc-msg"></p></div>' +
      '<div class="card"><div class="tablewrap" id="dc-list"></div></div></div>';
    on($('cp-mode'), 'button', 'click', function (e, b) {
      mode = b.dataset.m; $('cp-mode').querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
      $('cp-one').hidden = mode !== 'one'; $('cp-many').hidden = mode !== 'many'; $('cp-uses-row').hidden = mode === 'many';
      $('cp-create').textContent = mode === 'many' ? 'Create codes' : 'Create code';
    });
    $('cp-gen').onclick = function () { $('cp-code').value = genCode(8); };
    $('dc-gen').onclick = function () { $('dc-code').value = genCode(8); };
    on($('cp-chips'), 'button', 'click', function (e, b) {
      e.preventDefault(); $('cp-days').value = b.dataset.d; el.querySelector('input[name=cp-gives][value=days]').checked = true;
      $('cp-chips').querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
    });
    $('cp-days').oninput = function () { var v = this.value; $('cp-chips').querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x.dataset.d === v); }); };
    $('cp-until').onfocus = function () { el.querySelector('input[name=cp-gives][value=until]').checked = true; };
    $('cp-create').onclick = function () {
      var kind = el.querySelector('input[name=cp-gives]:checked').value;
      var p = { mode: mode, kind: kind, note: $('cp-note').value.trim() || null,
        starts_at: firstDay($('cp-first').value), expires_at: lastDay($('cp-last').value) };
      if (kind === 'days') p.days = parseInt($('cp-days').value, 10);
      if (kind === 'until') { if (!$('cp-until').value) return say('cp-msg', 'Pick the end date.', 'bad'); p.until = lastDay($('cp-until').value); }
      if (mode === 'many') { p.count = parseInt($('cp-count').value, 10) || 0; p.prefix = $('cp-prefix').value.trim(); }
      else { p.code = $('cp-code').value.trim() || null; p.max_redemptions = $('cp-uses').value ? parseInt($('cp-uses').value, 10) : null; }
      busy(this, async function () {
        try {
          var r = await rpc('admin_coupon_create', { p: p }), codes = r.codes || [];
          say('cp-msg', 'Created ' + codes.length + (codes.length === 1 ? ' code: ' + codes[0] : ' codes. They\'re below; copy or download them.'), 'good');
          $('cp-out').hidden = codes.length < 2; $('cp-out').value = codes.join('\n');
          if (mode === 'one') $('cp-code').value = '';
          loadCoupons();
        } catch (err) { say('cp-msg', err.message, 'bad'); }
      });
    };
    $('cp-search').onkeydown = function (e) { if (e.key === 'Enter') loadCoupons(); };
    $('dc-create').onclick = function () {
      var kind = el.querySelector('input[name=dc-kind]:checked').value, dur = el.querySelector('input[name=dc-dur]:checked').value;
      var a = { code: $('dc-code').value, duration: dur, months: $('dc-months').value, max_redemptions: $('dc-uses').value || null,
        expires_at: lastDay($('dc-last').value), first_time: $('dc-new').checked };
      if (kind === 'percent') a.percent_off = $('dc-pct').value; else a.amount_off = $('dc-amt').value;
      busy(this, async function () {
        try { var r = await act('discount_create', a); say('dc-msg', 'Created ' + r.code, 'good'); loadDiscounts(); }
        catch (e) { say('dc-msg', e.message, 'bad'); }
      });
    };
    loadCoupons(); loadDiscounts();
  };
  function gives(c) {
    return c.kind === 'lifetime' ? 'Lifetime' : c.kind === 'until' ? 'Until ' + day(c.until_at) : num(c.days) + ' days';
  }
  function valid(c) {
    if (!c.starts_at && !c.expires_at) return 'Any time';
    if (c.starts_at && c.expires_at) return day(c.starts_at) + ' to ' + day(c.expires_at);
    return c.starts_at ? 'From ' + day(c.starts_at) : 'Until ' + day(c.expires_at);
  }
  var couponRows = [];
  async function loadCoupons() {
    var box = $('cp-list');
    try {
      couponRows = await rpc('admin_coupons', { p_search: ($('cp-search') && $('cp-search').value.trim()) || null });
      $('cp-count-label').textContent = couponRows.length + (couponRows.length === 1 ? ' code' : ' codes');
      $('cp-copyall').onclick = function () { copy(couponRows.map(function (c) { return c.code; }).join('\n')); };
      $('cp-csv').onclick = function () {
        var q = function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; };
        download('trexpanda-codes.csv', 'code,gives,used,max_uses,first_day,last_day,note,active,created\n' + couponRows.map(function (c) {
          return [c.code, gives(c), c.times_redeemed, c.max_redemptions || '', c.starts_at || '', c.expires_at || '', c.note || '', c.active, c.created_at].map(q).join(',');
        }).join('\n'));
      };
      if (!couponRows.length) { box.innerHTML = '<p class="muted" style="padding:12px">No codes yet.</p>'; return; }
      box.innerHTML = '<table><thead><tr><th>Code <span class="hint">(click to copy)</span></th><th>Gives</th><th>Used</th><th>Valid</th><th>Status</th><th></th></tr></thead><tbody>' + couponRows.map(function (c) {
        var now = new Date(), expired = c.expires_at && new Date(c.expires_at) < now, early = c.starts_at && new Date(c.starts_at) > now;
        var full = c.max_redemptions && c.times_redeemed >= c.max_redemptions;
        return '<tr><td><code class="copy" data-copy="' + esc(c.code) + '" title="Copy">' + esc(c.code) + '</code>' + (c.note ? '<br><span class="small muted">' + esc(c.note) + '</span>' : '') + '</td><td>' + esc(gives(c)) + '</td>' +
          '<td>' + num(c.times_redeemed) + (c.max_redemptions ? ' / ' + num(c.max_redemptions) : '') + '</td><td class="small">' + esc(valid(c)) + '</td>' +
          '<td>' + (!c.active ? pill('Paused', 'warn') : expired ? pill('Ended') : full ? pill('Used up') : early ? pill('Not yet', 'blue') : pill('Active', 'good')) + '</td>' +
          '<td class="nowrap"><button class="btn small" data-a="' + (c.active ? 'pause' : 'resume') + '" data-c="' + esc(c.code) + '">' + (c.active ? 'Pause' : 'Resume') + '</button> ' +
          '<button class="btn small" data-a="edit" data-c="' + esc(c.code) + '">Edit</button> <button class="btn small ghost-danger" data-a="delete" data-c="' + esc(c.code) + '">Delete</button></td></tr>';
      }).join('') + '</tbody></table>';
      on(box, 'code[data-copy]', 'click', function (e, c) { copy(c.dataset.copy); });
      on(box, 'button[data-a]', 'click', async function (e, b) {
        var code = b.dataset.c, a = b.dataset.a, row = couponRows.find(function (c) { return c.code === code; }) || {};
        if (a === 'delete' && !(await ask({ title: 'Delete ' + code + '?', html: '<p>People who already redeemed it keep their plan.</p>', okText: 'Delete', danger: true }))) return;
        var p = {};
        if (a === 'edit') {
          var uses = await ask({ title: 'Edit ' + code, html: '<p class="help">Total uses. Leave empty for no limit.</p>', input: { label: 'Total uses', value: row.max_redemptions || '', type: 'number' }, okText: 'Save' });
          if (uses === false) return; p.max_redemptions = uses;
        }
        busy(b, async function () { await rpc('admin_coupon_update', { p_code: code, p_action: a, p: p }); toast('Done'); loadCoupons(); });
      });
    } catch (e) { box.innerHTML = '<p class="msg bad" style="padding:12px">' + esc(e.message) + '</p>'; }
  }
  async function loadDiscounts() {
    var box = $('dc-list');
    try {
      var rows = await act('discounts_list');
      if (!rows.length) { box.innerHTML = '<p class="muted" style="padding:12px">No discount codes yet.</p>'; return; }
      box.innerHTML = '<table><thead><tr><th>Code</th><th>Discount</th><th>Applies to</th><th>Used</th><th>Last day</th><th>Status</th><th></th></tr></thead><tbody>' + rows.map(function (d) {
        return '<tr><td><code>' + esc(d.code) + '</code>' + (d.first_time ? ' <span class="small muted">new customers</span>' : '') + '</td><td>' + (d.percent_off ? esc(d.percent_off) + '% off' : esc(d.amount_off && d.amount_off.text) + ' off') + '</td>' +
          '<td>' + esc(d.duration === 'once' ? 'First payment' : d.duration === 'forever' ? 'Every payment' : 'First ' + d.months + ' months') + '</td><td>' + num(d.times_redeemed) + (d.max_redemptions ? ' / ' + num(d.max_redemptions) : '') + '</td>' +
          '<td>' + esc(d.expires_at ? day(d.expires_at * 1000) : '-') + '</td><td>' + (d.active ? pill('On', 'good') : pill('Off')) + '</td>' +
          '<td><button class="btn small" data-id="' + esc(d.id) + '" data-on="' + (d.active ? '0' : '1') + '">' + (d.active ? 'Turn off' : 'Turn on') + '</button></td></tr>';
      }).join('') + '</tbody></table>';
      on(box, 'button[data-id]', 'click', function (e, b) { busy(b, async function () { await act('discount_toggle', { id: b.dataset.id, active: b.dataset.on === '1' }); loadDiscounts(); }); });
    } catch (e) { box.innerHTML = '<p class="msg bad" style="padding:12px">' + esc(e.message) + '</p>'; }
  }

  // ---------- Accounts ----------
  var acctSearch = '';
  RENDER.accounts = async function (args) {
    var el = $('v-accounts');
    el.innerHTML = sectionHead('Accounts', 'Everyone with a Trexpanda account. Manage opens one account.',
      '<div class="row"><input id="ac-search" placeholder="Search name, email, username" value="' + esc(acctSearch) + '"><button class="btn" id="ac-go">Search</button></div>') +
      '<div class="tablewrap" id="ac-list" style="max-height:none"><p class="muted" style="padding:12px">Loading…</p></div>';
    $('ac-go').onclick = function () { acctSearch = $('ac-search').value; loadAccounts(); };
    $('ac-search').onkeydown = function (e) { if (e.key === 'Enter') $('ac-go').click(); };
    await loadAccounts();
    if (args && args[0]) manage(args[0]);
    on($('ac-list'), 'button[data-manage]', 'click', function (e, b) {
      var id = b.dataset.manage, open = $('ac-list').querySelector('tr.manage');
      var same = open && open.dataset.id === id;
      closeManage();
      if (!same) { history.replaceState(null, '', '#accounts/' + id); manage(id); } else history.replaceState(null, '', '#accounts');
    });
  };
  async function loadAccounts() {
    var box = $('ac-list');
    try {
      var rows = await rpc('admin_accounts', { p_search: acctSearch || null, p_limit: 300 });
      if (!rows.length) { box.innerHTML = '<p class="muted" style="padding:12px">No accounts found.</p>'; return; }
      box.innerHTML = '<table><thead><tr><th>Name and email</th><th>Plan</th><th>Expansions</th><th>Last active</th><th>Devices</th><th>Joined</th><th></th></tr></thead><tbody>' + rows.map(function (u) {
        return '<tr data-id="' + esc(u.id) + '"><td><b>' + esc(u.name || u.username || '-') + '</b><br><span class="muted">' + esc(u.email) + '</span>' + (u.is_admin ? ' ' + pill('admin', 'blue') : '') + (u.banned ? ' ' + pill('deactivated', 'bad') : '') + '</td>' +
          '<td>' + pill(u.plan, planTone(u.plan)) + (u.plan === 'Trial' ? '<br><span class="small muted">ends ' + esc(day(u.trial_ends_at)) + '</span>' : '') + '</td>' +
          '<td>' + num(u.expansions) + '</td><td>' + esc(ago(u.last_active || u.last_sign_in_at) || '-') + '</td><td>' + num(u.devices) + '</td><td class="nowrap">' + esc(day(u.created_at)) + '</td>' +
          '<td><button class="btn small" data-manage="' + esc(u.id) + '">Manage</button></td></tr>';
      }).join('') + '</tbody></table>';
    } catch (e) { box.innerHTML = '<p class="msg bad" style="padding:12px">' + esc(e.message) + '</p>'; }
  }
  // Manage opens inline, under the account's row (like FilesBolt).
  function closeManage() {
    var list = $('ac-list'); if (!list) return;
    list.querySelectorAll('tr.manage').forEach(function (r) { r.remove(); });
    list.querySelectorAll('tr.open-row').forEach(function (r) { r.classList.remove('open-row'); });
    list.querySelectorAll('button[data-manage]').forEach(function (b) { b.textContent = 'Manage'; });
  }
  function manageRow(id) {
    var list = $('ac-list'), tb = list && list.querySelector('tbody'); if (!tb) return null;
    var row = tb.querySelector('tr.manage[data-id="' + CSS.escape(id) + '"]');
    if (row) return row;
    closeManage();
    row = document.createElement('tr'); row.className = 'manage'; row.dataset.id = id;
    row.innerHTML = '<td colspan="7"><p class="muted">Loading…</p></td>';
    var owner = tb.querySelector('tr[data-id="' + CSS.escape(id) + '"]');
    if (owner) { owner.classList.add('open-row'); owner.after(row); var b = owner.querySelector('button[data-manage]'); if (b) b.textContent = 'Close'; }
    else tb.prepend(row);
    return row;
  }
  async function manage(id) {
    var row = manageRow(id); if (!row) return;
    try { renderManage(await rpc('admin_account', { p_user: id })); }
    catch (e) { row.firstElementChild.innerHTML = '<p class="msg bad">' + esc(e.message) + '</p>'; }
  }
  function renderManage(a) {
    var row = manageRow(a.id), p = a.plan || {}, isSuper = me.role === 'super';
    if (!row) return;
    var d = document.createElement('td'); d.colSpan = 7; row.replaceChildren(d);   // fresh cell: no stacked listeners
    d.innerHTML = '<div role="region" aria-label="Manage account">' +
      '<p class="small muted" style="margin:0 0 10px">' + esc(a.email) + ' · joined ' + esc(day(a.created_at)) + (a.provider ? ' · signs in with ' + esc(a.provider) : '') + '</p>' +
      '<div class="mgrid">' +
        '<div class="mbox"><h3>Profile</h3><p>Username: ' + esc(a.username || '-') + '<br>Email: ' + esc(a.email) + ' <button class="btn link small" id="mg-email">Change</button><br>' +
          'Last sign-in: ' + esc(fmt(a.last_sign_in_at) || '-') + '<br>Snippets: ' + num(a.snippet_count) + (a.banned ? '<br>' + pill('Deactivated', 'bad') : '') + '</p>' +
          '<div class="actions"><button class="btn small" id="mg-reset">Send password reset link</button></div></div>' +
        '<div class="mbox"><h3>Plan</h3><p>' + pill(p.plan, planTone(p.plan)) + ' ' +
          (p.sub_status ? 'Subscription: ' + esc(p.sub_status) + (p.cancel_at_period_end ? ' (ends ' + esc(day(p.renews_at)) + ')' : p.renews_at ? ' (renews ' + esc(day(p.renews_at)) + ')' : '') : '') +
          (p.has_grant ? '<br>Code/comp: ' + (p.grant_until ? 'until ' + esc(day(p.grant_until)) : 'for life') + ' (' + esc(p.grant_source) + ')' : '') +
          (p.plan === 'Trial' ? '<br>Trial ends ' + esc(day(p.trial_ends_at)) : '') + '</p>' +
          '<div class="row"><select id="mg-plan" style="width:auto"><option value="days:30">Give Pro for 30 days</option><option value="days:90">Give Pro for 90 days</option><option value="days:365">Give Pro for 1 year</option><option value="until">Give Pro until a date…</option><option value="lifetime">Give Pro for life</option></select>' +
          '<button class="btn small primary" id="mg-plan-go">Apply</button>' + (p.has_grant ? '<button class="btn small" id="mg-plan-rm">Remove code/comp</button>' : '') + '</div>' +
          (p.sub_status ? '<div class="actions">' + (p.cancel_at_period_end ? '<button class="btn small" data-r="renewal_resume">Turn renewal back on</button>' : '<button class="btn small" data-r="renewal_cancel">Cancel renewal</button>') +
            '<button class="btn small" data-r="renewal_pause">Pause</button><button class="btn small" data-r="renewal_unpause">Resume payments</button><a class="btn small" href="#payments/' + esc(a.id) + '">Payments &amp; refunds</a></div>' : '') +
        '</div>' +
        '<div class="mbox"><h3>Emails</h3><p class="help">Which emails this person gets. Changes are kept in the consent history.</p>' +
          [['news', 'Tips, news and offers'], ['trial', 'Trial reminders'], ['monthly', 'Monthly summary']].map(function (k) {
            return '<div class="check"><input type="checkbox" id="mg-e-' + k[0] + '"' + (a.emails[k[0]] ? ' checked' : '') + '><label for="mg-e-' + k[0] + '">' + k[1] + '</label></div>';
          }).join('') + '<div class="actions"><button class="btn small" id="mg-emails">Save</button></div>' +
          '<h3>Recent emails</h3><ul class="list small">' + ((a.emails_sent || []).length ? a.emails_sent.slice(0, 8).map(function (q) { return '<li>' + esc(q.kind) + ' ' + pill(q.status, q.status === 'sent' ? 'good' : q.status === 'failed' ? 'bad' : '') + ' <span class="dim">' + esc(ago(q.sent_at || q.created_at)) + '</span></li>'; }).join('') : '<li class="muted">None.</li>') + '</ul></div>' +
      '</div><div class="mgrid" style="margin-top:12px">' +
        '<div class="mbox"><h3>Notes</h3><p class="help">Private to admins. They also show on this person\'s tickets.</p><textarea id="mg-note" placeholder="Add a note…" style="min-height:70px"></textarea>' +
          '<div class="row" style="margin-top:6px"><div class="check"><input type="checkbox" id="mg-pin"><label for="mg-pin">Pin</label></div><button class="btn small primary" id="mg-note-add">Add note</button></div>' +
          '<ul class="list" id="mg-notes">' + (a.notes || []).map(function (n) {
            return '<li>' + (n.pinned ? '📌 ' : '') + '<span class="text">' + esc(n.body) + '</span><br><span class="small dim">' + esc(n.author || '') + ' · ' + esc(ago(n.created_at)) + '</span> ' +
              '<button class="btn link small" data-n="' + n.id + '" data-a="' + (n.pinned ? 'unpin' : 'pin') + '">' + (n.pinned ? 'Unpin' : 'Pin') + '</button><button class="btn link small" data-n="' + n.id + '" data-a="delete">Delete</button></li>';
          }).join('') + '</ul></div>' +
        '<div class="mbox"><h3>Devices</h3><p class="help">Counts only. Snippet text is never shown here.</p><ul class="list">' + ((a.devices || []).length ? a.devices.map(function (x) {
          return '<li>' + esc(x.platform || 'device') + ' · ' + num(x.expansions) + ' expansions · last seen ' + esc(ago(x.updated_at)) + '</li>'; }).join('') : '<li class="muted">No devices have reported usage.</li>') + '</ul>' +
          '<h3>Tickets</h3><ul class="list">' + ((a.tickets || []).length ? a.tickets.map(function (t) { return '<li>' + st(t.desk_status) + ' <a href="#support/' + esc(t.ref) + '">' + esc(t.ref) + '</a> ' + esc(t.title) + '</li>'; }).join('') : '<li class="muted">None.</li>') + '</ul></div>' +
        '<div class="mbox"><h3>History</h3><ul class="list small">' + (a.history || []).map(function (x) { return '<li>' + esc(x.what) + ' <span class="dim">' + esc(fmt(x.at)) + (x.by ? ' · ' + esc(x.by) : '') + '</span></li>'; }).join('') + '</ul>' +
          '<h3>Consent history</h3><p class="help">Kept for legal records.</p><ul class="list small">' + ((a.consent || []).length ? a.consent.map(function (c) {
            return '<li>' + esc(c.kind) + ': ' + (c.answer ? 'yes' : 'no') + ' <span class="dim">' + esc(fmt(c.created_at)) + ' · ' + esc(c.source) + '</span></li>'; }).join('') : '<li class="muted">No choices recorded yet.</li>') + '</ul></div>' +
      '</div>' +
      '<div class="danger" style="margin-top:12px"><h3>Danger zone</h3><div class="dgrid3">' +
        (a.banned ? '<div><b>Reactivate</b><p>They can sign in and sync again.</p><button class="btn small" data-d="account_reactivate">Reactivate</button></div>'
                  : '<div><b>Deactivate</b><p>Signs them out everywhere until you reactivate.</p><button class="btn small ghost-danger" data-d="account_deactivate">Deactivate</button></div>') +
        '<div><b>Two-step sign-in</b><p>Turn it off only when you\'re sure the request came from the account owner.</p><button class="btn small ghost-danger" data-d="account_reset_two_step">Turn off two-step</button></div>' +
        (isSuper ? '<div><b>Delete account</b><p>Deletes the account and its snippets for good and cancels any subscription. Can\'t be undone.</p><button class="btn small danger" data-d="account_delete">Delete account</button></div>'
                 : '<div><b>Delete account</b><p>Only a super admin can delete accounts.</p></div>') +
      '</div></div></div>';
    var reload = function () { return manage(a.id); };
    $('mg-email').onclick = async function () {
      var v = await ask({ title: 'Change email', html: '<p class="help">The new email is confirmed right away. The person is told at both addresses.</p>', input: { label: 'New email', value: a.email, type: 'email' }, okText: 'Change' });
      if (v && v !== a.email) busy(this, async function () { await act('account_change_email', { user_id: a.id, email: v }); toast('Email changed'); reload(); });
    };
    $('mg-reset').onclick = function () { busy(this, async function () { await act('account_send_reset', { user_id: a.id }); toast('Reset link sent'); }); };
    $('mg-plan-go').onclick = async function () {
      var v = $('mg-plan').value, args = { p_user: a.id, p_mode: v.split(':')[0], p_days: v.indexOf('days:') === 0 ? parseInt(v.split(':')[1], 10) : null, p_until: null, p_note: 'given by ' + me.email };
      if (v === 'until') { var dt = await ask({ title: 'Pro until', input: { label: 'Last day', type: 'date' }, okText: 'Apply' }); if (!dt) return; args.p_until = new Date(dt + 'T23:59:59').toISOString(); }
      busy(this, async function () { await rpc('admin_account_plan', args); toast('Plan updated'); reload(); });
    };
    if ($('mg-plan-rm')) $('mg-plan-rm').onclick = function () { busy(this, async function () { await rpc('admin_account_plan', { p_user: a.id, p_mode: 'remove' }); toast('Removed'); reload(); }); };
    on(d, 'button[data-r]', 'click', function (e, b) { busy(b, async function () { await act(b.dataset.r, { user_id: a.id }); toast('Done'); reload(); }); });
    $('mg-emails').onclick = function () {
      var p = { news: $('mg-e-news').checked, trial: $('mg-e-trial').checked, monthly: $('mg-e-monthly').checked };
      busy(this, async function () { await rpc('admin_account_emails', { p_user: a.id, p: p }); toast('Saved'); reload(); });
    };
    $('mg-note-add').onclick = function () {
      var body = $('mg-note').value.trim(); if (!body) return;
      busy(this, async function () { await rpc('admin_account_note', { p_user: a.id, p_body: body, p_pinned: $('mg-pin').checked }); reload(); });
    };
    on($('mg-notes'), 'button[data-n]', 'click', function (e, b) { busy(b, async function () { await rpc('admin_note_update', { p_id: Number(b.dataset.n), p_action: b.dataset.a }); reload(); }); });
    on(d, 'button[data-d]', 'click', async function (e, b) {
      var what = b.dataset.d, words = { account_deactivate: ['Deactivate this account?', 'They can\'t sign in or sync until you reactivate them.', 'Deactivate'],
        account_reactivate: ['Reactivate this account?', 'They can sign in again.', 'Reactivate'],
        account_reset_two_step: ['Turn off two-step sign-in?', 'Do this only after you\'re sure the request came from the account owner.', 'Turn off'],
        account_delete: ['Delete this account for good?', 'This removes the account and its snippets and cancels any subscription. It can\'t be undone. Type DELETE to confirm.', 'Delete account'] }[what];
      var ok = await ask({ title: words[0], html: '<p>' + esc(words[1]) + '</p>', okText: words[2], danger: what !== 'account_reactivate', input: what === 'account_delete' ? { label: 'Type DELETE' } : null });
      if (!ok || (what === 'account_delete' && ok !== 'DELETE')) return;
      busy(b, async function () { await act(what, { user_id: a.id }); toast('Done'); if (what === 'account_delete') { closeManage(); history.replaceState(null, '', '#accounts'); loadAccounts(); } else reload(); });
    });
  }

  // ---------- Payments ----------
  RENDER.payments = async function (args) {
    var el = $('v-payments'), forUser = args && args[0];
    el.innerHTML = sectionHead('Payments', forUser ? 'Payments for one account.' : 'The latest 50 card payments. Search by email.',
      '<div class="row"><input id="py-search" placeholder="customer@email.com"><button class="btn" id="py-go">Search</button>' + (forUser ? '<a class="btn" href="#payments">All payments</a>' : '') + '</div>') +
      '<div class="tablewrap" id="py-list"><p class="muted" style="padding:12px">Loading…</p></div>';
    $('py-go').onclick = function () { loadPayments({ search: $('py-search').value.trim() }); };
    $('py-search').onkeydown = function (e) { if (e.key === 'Enter') $('py-go').click(); };
    loadPayments(forUser ? { user_id: forUser } : {});
  };
  async function loadPayments(args) {
    var box = $('py-list');
    try {
      var rows = await act('payments_list', args);
      if (!rows.length) { box.innerHTML = '<p class="muted" style="padding:12px">No payments found.</p>'; return; }
      box.innerHTML = '<table><thead><tr><th>Date</th><th>Customer</th><th>Amount</th><th>Status</th><th>Plan now</th><th></th></tr></thead><tbody>' + rows.map(function (p, i) {
        return '<tr><td class="nowrap">' + esc(fmt(p.created * 1000)) + '</td><td>' + (p.user_id ? '<a href="#accounts/' + esc(p.user_id) + '">' + esc(p.email || '-') + '</a>' : esc(p.email || '-')) + '</td>' +
          '<td>' + esc(p.amount.text) + (p.refunded.minor ? '<br><span class="small muted">refunded ' + esc(p.refunded.text) + '</span>' : '') + '</td>' +
          '<td>' + pill(p.status, p.status === 'succeeded' ? 'good' : /refund/.test(p.status) ? 'warn' : 'bad') + '</td>' +
          '<td>' + esc(p.plan_status || '-') + (p.cancel_at_period_end ? ' <span class="small muted">(not renewing)</span>' : '') + '</td>' +
          '<td class="nowrap">' + (p.receipt_url ? '<a class="btn small" href="' + esc(p.receipt_url) + '" target="_blank" rel="noopener">Receipt</a> ' : '') +
          (p.status === 'succeeded' || p.status === 'partly refunded' ? '<button class="btn small ghost-danger" data-i="' + i + '">Refund…</button> ' : '') +
          (p.user_id ? '<a class="btn small" href="#accounts/' + esc(p.user_id) + '">Renewal…</a>' : '') + '</td></tr>';
      }).join('') + '</tbody></table>';
      on(box, 'button[data-i]', 'click', async function (e, b) {
        var p = rows[Number(b.dataset.i)];
        var amt = await ask({ title: 'Refund ' + p.amount.text + '?', html: '<p>To ' + esc(p.email || 'this customer') + '. Leave the amount empty for a full refund.</p>', input: { label: 'Amount (optional)', value: '' }, okText: 'Refund now', danger: true });
        if (amt === false) return;
        busy(b, async function () { var r = await act('payment_refund', { charge: p.id, amount: amt || null }); toast('Refunded ' + r.amount.text); loadPayments(args); });
      });
    } catch (e) { box.innerHTML = '<p class="msg bad" style="padding:12px">' + esc(e.message) + '</p>'; }
  }

  // ---------- Error reports ----------
  RENDER.errors = async function () {
    var el = $('v-errors');
    el.innerHTML = sectionHead('Error reports', 'Crashes and errors the apps reported by themselves. Personal details are removed before they are sent.',
      '<div class="row"><button class="btn" id="er-refresh">Refresh</button><button class="btn ghost-danger" id="er-clear">Clear all</button></div>') + '<div class="tablewrap" id="er-list"><p class="muted" style="padding:12px">Loading…</p></div>';
    $('er-refresh').onclick = function () { RENDER.errors(); };
    $('er-clear').onclick = async function () {
      if (!(await ask({ title: 'Clear all error reports?', html: '<p>Closes every report nobody has looked at yet. If an error happens again it comes back.</p>', okText: 'Clear all', danger: true }))) return;
      busy(this, async function () { var r = await rpc('admin_errors_clear'); toast('Closed ' + r.closed); RENDER.errors(); });
    };
    try {
      var rows = await rpc('admin_errors', { p_limit: 300 });
      $('er-list').className = '';
      $('er-list').innerHTML = rows.length ? rows.map(function (x) {
        return '<details class="err" data-ref="' + esc(x.ref) + '"><summary><b>' + esc(x.title) + '</b><span class="small muted">×' + num(x.occurrences) + ' · ' + esc(x.platform || '') + ' ' + esc(x.app_version || '') +
          ' · first ' + esc(ago(x.first_seen)) + ' · last ' + esc(ago(x.last_seen)) + '</span>' + pill(x.eng_status) + '</summary><pre>Loading…</pre></details>';
      }).join('') : '<div class="card"><p class="muted" style="margin:0">No open error reports.</p></div>';
      $('er-list').querySelectorAll('details.err').forEach(function (d) {
        d.addEventListener('toggle', async function () {
          if (!d.open || d.dataset.loaded) return; d.dataset.loaded = '1';
          try { var t = await rpc('desk_ticket', { p_ref: d.dataset.ref }); d.querySelector('pre').textContent = d.dataset.ref + '\n\n' + (t.diagnostics || t.description || '(no details)'); }
          catch (e) { d.querySelector('pre').textContent = e.message; d.dataset.loaded = ''; }
        });
      });
    } catch (e) { fail(el, e); }
  };

  // ---------- Emails ----------
  var EMAIL_NAMES = {
    welcome: ['Welcome', 'When someone confirms their account'], trial_5_days: ['Trial: 5 days left', 'Five days before the free trial ends'],
    trial_last_day: ['Trial: last day', 'On the last day of the free trial'], monthly_summary: ['Monthly summary', 'Start of each month: how much time Trexpanda saved them'],
    coupon_active: ['Code activated', 'After someone redeems a Pro code'], launch_gift: ['Launch gift', 'Pro given as a launch gift'],
    password_changed: ['Password changed', 'Security notice after a password change'], email_changed_old: ['Email changed (old address)', 'Security notice to the old address'],
    email_changed_new: ['Email changed (new address)', 'Confirmation to the new address'], ticket_received: ['Ticket received', 'Confirms we got their support request'],
    ticket_reply: ['Support reply', 'Your public reply on a ticket'], ticket_alert: ['New ticket alert', 'Tells the support inbox about a new ticket'],
    newsletter: ['Newsletter', 'Sent from "Send an email"'],
  };
  function emailName(k) { return (EMAIL_NAMES[k] || [String(k || '').replace(/_/g, ' ')])[0]; }
  function emailWhy(k) { return (EMAIL_NAMES[k] || [0, ''])[1]; }
  // Turn a sending error into plain words.
  function emailError(e) {
    e = String(e || '');
    if (/too many times|quota|limit/i.test(e)) return 'The daily sending limit was reached. It will be tried again automatically.';
    if (/invalid.*(email|address)|recipient/i.test(e)) return 'The email address doesn\'t work.';
    if (/timed? ?out|network|fetch/i.test(e)) return 'A connection problem. It will be tried again.';
    return e ? 'Couldn\'t send: ' + e : 'Couldn\'t send.';
  }
  var STATUS_WORDS = { sent: ['Sent', 'good'], failed: ['Failed', 'bad'], queued: ['Waiting to send', 'blue'], sending: ['Sending', 'blue'], held: ['On hold', 'warn'], cancelled: ['Cancelled', ''] };
  function emailStatus(s) { var w = STATUS_WORDS[s] || [s, '']; return pill(w[0], w[1]); }
  // The preview loads the logo from this site, so it also shows before the site is live.
  function previewHtml(html) { return html.split('https://trexpanda.com/icon.png').join(window.TX_PREVIEW_LOGO || (location.origin + '/icon.png')); }
  RENDER.emails = async function () {
    var el = $('v-emails');
    var kinds = TrexEmails.kinds.filter(function (k) { return k !== 'newsletter'; });
    el.innerHTML = sectionHead('Emails', 'Trexpanda emails people by itself: a welcome, trial reminders, support replies and security notices. ' +
        'Here you can check that an email reached someone, send a failed one again, and see what each email looks like.', '<button class="btn" id="em-refresh">Refresh</button>') +
      '<div class="card"><h2>Sent recently</h2><p class="help">Newest first. "Waiting to send" goes out within a few minutes.</p><div class="tablewrap" id="em-list" style="max-height:420px"><p class="muted" style="padding:12px">Loading…</p></div></div>' +
      '<div class="card"><h2>What each email looks like</h2><p class="help">Pick an email to see it with sample details. Customers get the same design with their own name and numbers.</p>' +
        '<div class="row"><select id="em-kind" style="width:auto">' + kinds.map(function (k) { return '<option value="' + esc(k) + '">' + esc(emailName(k)) + '</option>'; }).join('') + '</select>' +
        '<span class="small muted" id="em-why"></span></div><p class="small" id="em-subj" style="margin:8px 0"></p>' +
        '<iframe class="preview" id="em-frame" sandbox title="Email preview"></iframe></div>';
    $('em-refresh').onclick = function () { RENDER.emails(); };
    function pv() {
      var k = $('em-kind').value, r = TrexEmails.render(k, JSON.parse(JSON.stringify(TrexEmails.samples[k] || {})));
      $('em-why').textContent = 'Sent: ' + emailWhy(k).charAt(0).toLowerCase() + emailWhy(k).slice(1) + '.';
      $('em-subj').innerHTML = '<b>Subject:</b> ' + esc(r.subject); $('em-frame').srcdoc = previewHtml(r.html);
    }
    $('em-kind').onchange = pv; pv();
    try {
      var rows = await rpc('admin_email_log', { p_limit: 300 });
      $('em-list').innerHTML = rows.length ? '<table><thead><tr><th>Email</th><th>Sent to</th><th style="min-width:220px">Result</th><th>When</th><th></th></tr></thead><tbody>' + rows.map(function (q) {
        return '<tr><td><b>' + esc(emailName(q.kind)) + '</b></td><td>' + esc(q.to) + '</td><td>' + emailStatus(q.status) +
          (q.status === 'failed' ? '<br><span class="small muted">' + esc(emailError(q.error)) + '</span>' : '') + '</td>' +
          '<td class="nowrap">' + esc(ago(q.sent_at || q.created_at)) + '</td><td class="nowrap">' + (q.status === 'failed' ? '<button class="btn small" data-id="' + q.id + '">Send again</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table>' : '<p class="muted" style="padding:12px">No emails sent yet.</p>';
      on($('em-list'), 'button[data-id]', 'click', function (e, b) { busy(b, async function () { await rpc('admin_email_retry', { p_id: Number(b.dataset.id) }); toast('It will be sent again in a few minutes'); RENDER.emails(); }); });
    } catch (e) { $('em-list').innerHTML = '<p class="msg bad" style="padding:12px">' + esc(e.message) + '</p>'; }
  };

  // ---------- Activity ----------
  RENDER.activity = async function () {
    var el = $('v-activity');
    el.innerHTML = sectionHead('Activity', 'Who did what in the console, newest first.', '<button class="btn" id="at-refresh">Refresh</button>') + '<div class="tablewrap" id="at-list"><p class="muted" style="padding:12px">Loading…</p></div>';
    $('at-refresh').onclick = function () { RENDER.activity(); };
    try {
      var rows = await rpc('admin_activity_list', { p_limit: 500 });
      $('at-list').innerHTML = rows.length ? '<table><thead><tr><th>When</th><th>Admin</th><th>Action</th><th>Account</th><th>Details</th></tr></thead><tbody>' + rows.map(function (x) {
        return '<tr><td class="nowrap">' + esc(fmt(x.created_at)) + '</td><td>' + esc(x.actor || '-') + '</td><td>' + esc(String(x.action).replace(/_/g, ' ')) + '</td>' +
          '<td>' + (x.target_id ? '<a href="#accounts/' + esc(x.target_id) + '">' + esc(x.target || x.target_id) + '</a>' : '') + '</td><td class="small muted">' + esc(Object.keys(x.detail || {}).length ? JSON.stringify(x.detail) : '') + '</td></tr>';
      }).join('') + '</tbody></table>' : '<p class="muted" style="padding:12px">Nothing yet.</p>';
    } catch (e) { fail(el, e); }
  };

  // ---------- Send an email (super admin) ----------
  var draftId = null;
  RENDER.send = async function () {
    var el = $('v-send');
    el.innerHTML = sectionHead('Send an email', 'Write one email, like news or a tip, and send it to every customer who said yes to "Tips, news and offers". ' +
        'People who said no never get it, and every email has an unsubscribe link.') +
      '<div class="grid g2"><div class="card"><h2>Write it</h2><ol class="steps small" style="margin:6px 0 4px"><li>Write a subject and a message.</li><li>Click <b>Send a test to me</b> and check it in your inbox.</li><li>Click <b>Send to everyone</b>. About 80 go out each hour, so a big send takes a while. You can pause it.</li></ol>' +
        '<p id="sd-aud" class="pill blue" style="margin:8px 0 0">Counting people…</p>' +
        '<label for="sd-subj">Subject</label><input id="sd-subj" maxlength="200">' +
        '<label for="sd-body">Message</label><textarea id="sd-body" style="min-height:220px" placeholder="Hi {first_name},&#10;&#10;…"></textarea>' +
        '<p class="small muted">Blank lines start a new paragraph. {first_name} becomes the person\'s first name.</p>' +
        '<div class="actions"><button class="btn" id="sd-preview">Preview</button><button class="btn" id="sd-test">Send a test to me</button><button class="btn primary" id="sd-send">Send to everyone…</button></div><p class="msg" id="sd-msg"></p></div>' +
      '<div class="card"><h2>Preview</h2><p class="help">Updates as you type. This is what people will see.</p><iframe class="preview" id="sd-frame" sandbox title="Newsletter preview"></iframe></div></div>' +
      '<div class="card"><h2>Earlier emails and drafts</h2><p class="help">Emails you sent from here, and drafts you saved by sending a test.</p><div class="tablewrap" id="sd-list"></div></div>';
    var aud = 0;
    rpc('admin_campaign_audience').then(function (n) { aud = n; $('sd-aud').textContent = 'It will go to ' + num(n) + (n === 1 ? ' person' : ' people'); }, function (e) { $('sd-aud').textContent = e.message; });
    function preview() {
      var r = TrexEmails.render('newsletter', { first_name: me.email.split('@')[0], prefs_token: 'preview', campaign_subject: $('sd-subj').value || 'Your subject appears here', campaign_body: $('sd-body').value || 'Hi {first_name},\n\nYour message appears here as you type.' });
      $('sd-frame').srcdoc = previewHtml(r.html);
    }
    async function saveDraft() {
      var s = $('sd-subj').value.trim(), b = $('sd-body').value.trim();
      if (!s || !b) throw new Error('Write a subject and a message first.');
      draftId = (await rpc('admin_campaign_save', { p_id: draftId, p_subject: s, p_body: b })).id;
      return draftId;
    }
    $('sd-preview').onclick = preview;
    var pvT; $('sd-subj').oninput = $('sd-body').oninput = function () { clearTimeout(pvT); pvT = setTimeout(preview, 250); };
    $('sd-test').onclick = function () { busy(this, async function () { await rpc('admin_campaign_test', { p_id: await saveDraft() }); preview(); say('sd-msg', 'A test is on its way to ' + me.email + ' (subject starts with [Test]).', 'good'); loadCampaigns(); }); };
    $('sd-send').onclick = async function () {
      var btn = this;
      try { await saveDraft(); } catch (e) { return say('sd-msg', e.message, 'bad'); }
      var typed = await ask({ title: 'Send to ' + num(aud) + ' people?', html: '<p>This can\'t be unsent, but you can pause or cancel what hasn\'t gone out yet.</p>', input: { label: 'Type ' + aud + ' to confirm', type: 'number' }, okText: 'Send', danger: true });
      if (typed === false) return;
      busy(btn, async function () {
        var r = await rpc('admin_campaign_send', { p_id: draftId, p_confirm: parseInt(typed, 10) });
        say('sd-msg', 'Sending to ' + num(r.recipients) + ' people.', 'good'); draftId = null; $('sd-subj').value = ''; $('sd-body').value = ''; loadCampaigns();
      });
    };
    preview(); loadCampaigns();
  };
  async function loadCampaigns() {
    var box = $('sd-list');
    try {
      var rows = await rpc('admin_campaigns');
      var CW = { draft: ['Draft', ''], sending: ['Sending', 'blue'], paused: ['Paused', 'warn'], done: ['Sent', 'good'], cancelled: ['Cancelled', ''] };
      box.innerHTML = rows.length ? '<table><thead><tr><th>Subject</th><th>Status</th><th>To</th><th>Sent</th><th>Still to send</th><th>Failed</th><th>Started</th><th></th></tr></thead><tbody>' + rows.map(function (c) {
        var w = CW[c.status] || [c.status, ''];
        return '<tr><td>' + esc(c.subject) + '</td><td>' + pill(w[0], w[1]) + '</td><td>' + num(c.recipients) + '</td><td>' + num(c.sent) + '</td><td>' + num(c.waiting) + '</td><td>' + num(c.failed) + '</td>' +
          '<td class="nowrap">' + esc(fmt(c.started_at) || '-') + '</td><td class="nowrap">' +
          (c.status === 'draft' ? '<button class="btn small" data-edit="' + c.id + '">Edit</button> ' : '') +
          (c.status === 'sending' ? '<button class="btn small" data-c="pause" data-id="' + c.id + '">Pause</button> ' : '') +
          (c.status === 'paused' ? '<button class="btn small" data-c="resume" data-id="' + c.id + '">Resume</button> ' : '') +
          (['draft', 'sending', 'paused'].indexOf(c.status) >= 0 ? '<button class="btn small ghost-danger" data-c="cancel" data-id="' + c.id + '">Cancel</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table>' : '<p class="muted" style="padding:12px">You haven\'t sent one yet.</p>';
      on(box, 'button[data-c]', 'click', function (e, b) { busy(b, async function () { await rpc('admin_campaign_control', { p_id: Number(b.dataset.id), p_action: b.dataset.c }); loadCampaigns(); }); });
      on(box, 'button[data-edit]', 'click', function (e, b) {
        var c = rows.find(function (x) { return String(x.id) === b.dataset.edit; }); draftId = c.id; $('sd-subj').value = c.subject; $('sd-body').value = c.body; $('sd-preview').click();
      });
    } catch (e) { box.innerHTML = '<p class="msg bad" style="padding:12px">' + esc(e.message) + '</p>'; }
  }

  // ---------- Admins (super admin) ----------
  RENDER.admins = async function () {
    var el = $('v-admins');
    el.innerHTML = sectionHead('Admins', 'People who can use this console. Each one must turn on two-step sign-in the first time.') +
      '<div class="card"><div class="row"><input id="ad-email" class="grow" type="email" placeholder="Email of an existing Trexpanda account"><select id="ad-role" style="width:auto"><option value="admin">Admin</option><option value="super">Super admin</option></select><button class="btn primary" id="ad-add">Add admin</button></div><p class="msg" id="ad-msg"></p></div>' +
      '<div class="tablewrap" id="ad-list"><p class="muted" style="padding:12px">Loading…</p></div>';
    function draw(rows) {
      $('ad-list').innerHTML = '<table><thead><tr><th>Email</th><th>Role</th><th>Two-step</th><th>Added</th><th></th></tr></thead><tbody>' + rows.map(function (a) {
        return '<tr><td>' + esc(a.email) + '</td><td>' + (a.role === 'super' ? pill('Super admin', 'blue') : 'Admin') + '</td><td>' + (a.two_step ? pill('On', 'good') : pill('Not set up', 'warn')) + '</td><td>' + esc(day(a.created_at)) + '</td>' +
          '<td class="nowrap">' + (a.role !== 'super' ? '<button class="btn small ghost-danger" data-rm="' + esc(a.id) + '">Remove</button> ' : '') +
          (a.id !== claims().sub && a.role !== 'super' ? '<button class="btn small" data-mfa="' + esc(a.id) + '">Unlock (reset two-step)</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table>';
    }
    $('ad-add').onclick = function () {
      busy(this, async function () {
        try { draw(await rpc('admin_add_admin', { p_email: $('ad-email').value, p_role: $('ad-role').value })); say('ad-msg', 'Added. They\'ll set up two-step sign-in the first time they open the console.', 'good'); $('ad-email').value = ''; }
        catch (e) { say('ad-msg', e.message, 'bad'); }
      });
    };
    on($('ad-list'), 'button[data-rm]', 'click', async function (e, b) {
      if (!(await ask({ title: 'Remove this admin?', html: '<p>They keep their Trexpanda account.</p>', okText: 'Remove', danger: true }))) return;
      busy(b, async function () { draw(await rpc('admin_remove_admin', { p_user: b.dataset.rm })); });
    });
    on($('ad-list'), 'button[data-mfa]', 'click', async function (e, b) {
      if (!(await ask({ title: 'Reset their two-step sign-in?', html: '<p>Use this when an admin lost their phone. They set it up again at their next sign-in.</p>', okText: 'Reset', danger: true }))) return;
      busy(b, async function () { await act('account_reset_two_step', { user_id: b.dataset.mfa }); toast('Done'); RENDER.admins(); });
    });
    try { draw(await rpc('admin_list_admins')); } catch (e) { fail(el, e); }
  };

  takeRedirect();
  if (!checkTimeout()) route();
})();
