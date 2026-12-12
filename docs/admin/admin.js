'use strict';
/*
 * Trexpanda admin console (trexpanda.com/admin/).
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
  var session = null, me = null, factorId = null;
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
  function keep(j) {
    save({ access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in || 3600) * 1000,
           email: (j.user && j.user.email) || (session && session.email) });
  }
  async function token() {
    if (!session) throw new Error('Please sign in again.');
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
    ['s-signin', 's-code', 's-setup'].forEach(function (id) { $(id).hidden = id !== which; });
    $('signout').hidden = which === 's-signin'; $('who').textContent = which === 's-signin' ? '' : (session && session.email) || '';
  }
  function signOut() { save(null); me = null; showAuth('s-signin'); }
  $('signout').onclick = function () { if (session) authCall('logout', {}).catch(function () {}); signOut(); };
  $('b-code-back').onclick = signOut; $('b-setup-back').onclick = signOut;

  $('f-signin').onsubmit = async function (e) {
    e.preventDefault(); say('m-signin', 'Signing in…');
    try {
      keep(await authCall('token?grant_type=password', { email: $('in-email').value.trim(), password: $('in-pass').value }));
      $('in-pass').value = ''; say('m-signin', ''); await route();
    } catch (err) { say('m-signin', err.message, 'bad'); }
  };
  $('b-forgot').onclick = async function () {
    var email = $('in-email').value.trim();
    if (!email) { say('m-signin', 'Type your email first.', 'bad'); return; }
    try {
      await authCall('recover?redirect_to=' + encodeURIComponent('https://trexpanda.com/reset-password/'), { email: email });
      say('m-signin', 'If that email has an account, a reset link is on its way.', 'good');
    } catch (err) { say('m-signin', err.message, 'bad'); }
  };

  async function verify(code, msgId) {
    var ch = await authCall('factors/' + factorId + '/challenge', {});
    keep(await authCall('factors/' + factorId + '/verify', { challenge_id: ch.id, code: code }));
    say(msgId, '');
  }
  $('f-code').onsubmit = async function (e) {
    e.preventDefault(); say('m-code', 'Checking…');
    try { await verify($('in-code').value.trim(), 'm-code'); $('in-code').value = ''; await route(); }
    catch (err) { say('m-code', /invalid|expired/i.test(err.message) ? 'That code didn\'t work. Try the newest code.' : err.message, 'bad'); }
  };
  $('b-setup').onclick = async function () {
    say('m-setup', '');
    try {
      var u = await authCall('user', null, 'GET');
      // remove an unfinished setup from before, then start fresh
      for (var f of (u.factors || [])) if (f.status !== 'verified') await authCall('factors/' + f.id, null, 'DELETE').catch(function () {});
      var r = await authCall('factors', { factor_type: 'totp', friendly_name: 'Trexpanda admin ' + new Date().toISOString().slice(0, 10) });
      factorId = r.id; $('setup-qr').src = r.totp.qr_code; $('setup-secret').textContent = r.totp.secret;
      $('setup-start').hidden = true; $('setup-scan').hidden = false; $('in-setup-code').focus();
    } catch (err) { say('m-setup', err.message, 'bad'); }
  };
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
  var loaded = {};
  function startApp() {
    $('auth').hidden = true; $('app').hidden = false; $('signout').hidden = false;
    $('who').textContent = (me.email || '') + (me.role === 'super' ? ' · super admin' : '');
    $('jump').innerHTML = SECTIONS.filter(function (s) { return !s[2] || me.role === 'super'; }).map(function (s) {
      return '<a href="#' + s[0] + '" data-v="' + s[0] + '">' + esc(s[1]) + (s[0] === 'support' ? ' <span class="badge" id="sup-badge" hidden></span>' : '') + '</a>';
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
  RENDER.support = async function (args) {
    var el = $('v-support');
    if (args && args[0]) return openTicket(args[0]);
    el.innerHTML = sectionHead('Support', 'Tickets from the apps, the web support page and email. Replies are emailed to the customer.',
        '<div class="row"><input id="dk-search" placeholder="Search tickets, people, TX-…" value="' + esc(desk.search) + '"><button class="btn" id="dk-refresh">Refresh</button></div>') +
      '<div class="desk"><nav class="panel views" id="dk-views"></nav><div><div id="dk-bulk"></div><div class="tablewrap" id="dk-list"><p class="muted" style="padding:12px">Loading…</p></div></div></div>';
    $('dk-refresh').onclick = function () { RENDER.support(); };
    $('dk-search').onkeydown = function (e) { if (e.key === 'Enter') { desk.search = this.value; loadList(); } };
    on($('dk-views'), 'a', 'click', function (e, a) { e.preventDefault(); desk.view = a.dataset.v; desk.sel = {}; loadViews(); loadList(); });
    loadViews(); loadList();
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
      renderBulk();
      if (!rows.length) { box.innerHTML = '<p class="muted" style="padding:12px">No tickets here.</p>'; return; }
      box.innerHTML = '<table><thead><tr><th><input type="checkbox" id="dk-all" aria-label="Select all"></th><th></th><th>ID</th><th>Subject</th><th>Channel</th><th>Requester</th><th>Requested</th><th>Updated</th><th>Assignee</th><th>Priority</th><th>SLA</th></tr></thead><tbody>' +
        rows.map(function (t) {
          return '<tr class="click" data-ref="' + esc(t.ref) + '"><td><input type="checkbox" class="dk-sel" data-ref="' + esc(t.ref) + '"' + (desk.sel[t.ref] ? ' checked' : '') + ' aria-label="Select"></td>' +
            '<td>' + st(t.desk_status) + '</td><td class="nowrap">' + esc(t.ref) + '</td><td>' + esc(t.title) + (t.tags && t.tags.length ? ' <span class="dim small">' + t.tags.map(esc).join(', ') + '</span>' : '') + '</td>' +
            '<td>' + esc(t.channel) + '</td><td>' + esc(t.requester || '') + '</td><td class="nowrap">' + esc(ago(t.created_at)) + '</td><td class="nowrap">' + esc(ago(t.updated_at)) + '</td>' +
            '<td>' + esc(t.assignee || '-') + '</td><td>' + pill(t.priority, t.priority === 'urgent' ? 'bad' : t.priority === 'high' ? 'warn' : '') + '</td>' +
            '<td class="nowrap">' + (t.overdue ? pill('Overdue', 'bad') : t.sla_due ? '<span class="small muted">due ' + esc(fmt(t.sla_due)) + '</span>' : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
      $('dk-all').onclick = function () { var c = this.checked; rows.forEach(function (t) { if (c) desk.sel[t.ref] = 1; else delete desk.sel[t.ref]; }); loadList(); };
      on(box, '.dk-sel', 'click', function (e, cb) { e.stopPropagation(); if (cb.checked) desk.sel[cb.dataset.ref] = 1; else delete desk.sel[cb.dataset.ref]; renderBulk(); });
      on(box, 'tr.click', 'click', function (e, tr) { if (e.target.closest('input')) return; location.hash = '#support/' + encodeURIComponent(tr.dataset.ref); });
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

  async function openTicket(ref) {
    var el = $('v-support');
    el.innerHTML = '<p class="muted">Loading ' + esc(ref) + '…</p>';
    try { renderTicket(await rpc('desk_ticket', { p_ref: ref })); } catch (e) { fail(el, e); }
  }
  function renderTicket(t) {
    var el = $('v-support'), mode = 'public';
    var conv = '<div class="m"><div class="meta">' + esc(t.requester_email || 'Customer') + ' · ' + esc(fmt(t.created_at)) + ' · ' + esc(t.channel) + '</div><div class="text">' + esc(t.description || '(no message)') + '</div>' +
      (t.steps ? '<div class="meta" style="margin-top:8px">Steps</div><div class="text">' + esc(t.steps) + '</div>' : '') + '</div>' +
      (t.comments || []).map(function (c) {
        var who = c.role === 'user' ? (t.requester_email || 'Customer') : c.role === 'support' ? 'Support' : 'System';
        return '<div class="m ' + esc(c.role) + (c.internal ? ' internal' : '') + '"><div class="meta">' + esc(who) + (c.internal ? ' · internal note' : '') + ' · ' + esc(fmt(c.created_at)) + '</div><div class="text">' + esc(c.body) + '</div></div>';
      }).join('') +
      ((t.attachments || []).length ? '<div class="m"><div class="meta">Attachments</div>' + t.attachments.map(function (a) { return esc(a.name) + ' <span class="dim small">(' + esc(a.mime) + ')</span>'; }).join('<br>') + '<p class="small muted">Open files from the desktop Support desk.</p></div>' : '');
    var adm = (t.admins || []).map(function (a) { return '<option value="' + esc(a.id) + '"' + (a.id === t.assignee_id ? ' selected' : '') + '>' + esc(a.email) + '</option>'; }).join('');
    var cust = t.customer;
    el.innerHTML = '<div class="head"><div class="grow"><a href="#support" class="small">← All tickets</a><h1>' + st(t.desk_status) + ' ' + esc(t.title) + '</h1>' +
        '<p class="help">' + esc(t.ref) + ' · ' + esc(t.kind) + ' · opened ' + esc(fmt(t.created_at)) + (t.platform ? ' · ' + esc(t.platform) + ' ' + esc(t.app_version || '') : '') + '</p></div></div>' +
      '<div class="ticket">' +
        '<div class="panel">' +
          '<label>Requester</label><div>' + esc(t.requester_name || '') + ' ' + esc(t.requester_email || 'unknown') + '</div>' +
          '<label for="tk-asg">Assignee</label><select id="tk-asg"><option value="">Nobody</option>' + adm + '</select>' +
          '<button class="btn link small" id="tk-take">take it</button>' +
          '<label for="tk-tags">Tags</label><input id="tk-tags" value="' + esc((t.tags || []).join(', ')) + '" placeholder="billing, mac">' +
          '<label for="tk-type">Type</label><select id="tk-type">' + ['question', 'problem', 'incident', 'task'].map(function (x) { return '<option' + (x === t.ticket_type ? ' selected' : '') + '>' + x + '</option>'; }).join('') + '</select>' +
          '<label for="tk-prio">Priority</label><select id="tk-prio">' + ['low', 'normal', 'high', 'urgent'].map(function (x) { return '<option' + (x === t.priority ? ' selected' : '') + '>' + x + '</option>'; }).join('') + '</select>' +
          '<label for="tk-status">Status</label><select id="tk-status">' + Object.keys(ST_NAME).map(function (k) { return '<option value="' + k + '"' + (k === t.desk_status ? ' selected' : '') + '>' + ST_NAME[k] + '</option>'; }).join('') + '</select>' +
          '<div class="actions"><button class="btn primary small" id="tk-save">Save</button></div>' +
          '<label>Fix pipeline</label><div class="small">' + esc(t.status_label || t.eng_status) + (t.pr_url ? '<br><a href="' + esc(t.pr_url) + '" target="_blank" rel="noopener">Pull request</a>' : '') +
            '<br><span class="muted">Fix approvals stay in the desktop Support desk.</span></div>' +
        '</div>' +
        '<div><div class="conv">' + conv + '</div>' +
          '<div style="margin-top:14px"><div class="tabs"><button class="on" data-mode="public">Public reply</button><button data-mode="internal">Internal note</button></div>' +
          '<div class="composer" id="tk-comp"><textarea id="tk-body" placeholder="Write your reply…"></textarea>' +
          '<div class="actions"><select id="tk-macro" style="width:auto"><option value="">Apply macro…</option>' + Object.keys(MACROS).map(function (k) { return '<option>' + esc(k) + '</option>'; }).join('') + '</select>' +
          '<span style="flex:1"></span><div class="split"><button class="btn primary" id="tk-send">Submit as Pending</button><select id="tk-send-as" aria-label="Submit with another status">' +
            ['pending', 'open', 'on_hold', 'solved'].map(function (k) { return '<option value="' + k + '">' + ST_NAME[k] + '</option>'; }).join('') + '</select></div></div></div></div>' +
        '</div>' +
        '<div class="panel">' + (cust ? '<h2>Customer</h2><p>' + esc(t.requester_email) + '<br>' + pill(cust.plan.plan, planTone(cust.plan.plan)) + ' <span class="small muted">' + num(cust.other_tickets) + ' other tickets</span></p>' +
            '<a class="btn small" href="#accounts/' + esc(cust.id) + '">Open in Accounts</a><h3>Admin notes</h3>' +
            (cust.notes.length ? '<ul class="list">' + cust.notes.map(function (n) { return '<li>' + (n.pinned ? '📌 ' : '') + '<span class="text">' + esc(n.body) + '</span></li>'; }).join('') + '</ul>' : '<p class="muted small">No notes.</p>')
          : '<h2>Customer</h2><p class="muted">No Trexpanda account' + (t.requester_email ? ' for ' + esc(t.requester_email) : '') + '.</p>') +
        '<h3>Audit</h3><ul class="list small">' + (t.audit || []).slice(-8).reverse().map(function (a) { return '<li>' + esc(a.action) + ' <span class="dim">' + esc(ago(a.created_at)) + (a.actor_email ? ' · ' + esc(a.actor_email) : '') + '</span></li>'; }).join('') + '</ul></div>' +
      '</div>';
    on(el.querySelector('.tabs'), 'button', 'click', function (e, b) {
      mode = b.dataset.mode; el.querySelectorAll('.tabs button').forEach(function (x) { x.classList.toggle('on', x === b); });
      $('tk-comp').classList.toggle('internal', mode === 'internal'); $('tk-body').placeholder = mode === 'internal' ? 'Only admins see this note.' : 'Write your reply…';
    });
    $('tk-macro').onchange = function () { if (this.value) { var b = $('tk-body'); b.value = (b.value ? b.value + '\n\n' : '') + MACROS[this.value]; this.value = ''; b.focus(); } };
    $('tk-send-as').onchange = function () { $('tk-send').textContent = 'Submit as ' + ST_NAME[this.value]; };
    $('tk-send').onclick = function () {
      var body = $('tk-body').value.trim(); if (!body) return toast('Write something first');
      busy(this, async function () {
        renderTicket(await rpc('desk_reply', { p_ref: t.ref, p_body: body, p_internal: mode === 'internal', p_status: $('tk-send-as').value }));
        toast(mode === 'internal' ? 'Note added' : 'Reply sent'); refreshBadge();
      });
    };
    $('tk-take').onclick = function () { busy(this, async function () { renderTicket(await rpc('desk_update', { p_ref: t.ref, p: { assignee: 'me' } })); }); };
    $('tk-save').onclick = function () {
      var p = { assignee: $('tk-asg').value, ticket_type: $('tk-type').value, priority: $('tk-prio').value, desk_status: $('tk-status').value,
        tags: $('tk-tags').value.split(',').map(function (x) { return x.trim(); }).filter(Boolean) };
      busy(this, async function () { renderTicket(await rpc('desk_update', { p_ref: t.ref, p: p })); toast('Saved'); refreshBadge(); });
    };
  }

  // ---------- Coupons ----------
  RENDER.coupons = async function () {
    var el = $('v-coupons');
    el.innerHTML = sectionHead('Coupons', 'Plan codes give Trexpanda Pro when someone redeems them in the app. Discount codes take money off at checkout.') +
      '<div class="grid g2">' +
      '<div class="card"><h2>New plan code</h2><p class="help">One code, or many with a prefix (like GIFT-7KQ2MX9A).</p>' +
        '<div class="grid g2"><div><label for="cp-gives">Gives</label><select id="cp-gives"><option value="30">Pro for 30 days</option><option value="60">Pro for 60 days</option><option value="90">Pro for 90 days</option><option value="365">Pro for 1 year</option><option value="lifetime">Pro for life</option></select></div>' +
        '<div><label for="cp-many">How many codes</label><input id="cp-many" type="number" min="1" max="500" value="1"></div>' +
        '<div><label for="cp-code">Code (one code) or prefix (many)</label><input id="cp-code" placeholder="Leave empty for a random code"></div>' +
        '<div><label for="cp-uses">Total uses per code</label><input id="cp-uses" type="number" min="1" placeholder="Unlimited"></div>' +
        '<div><label for="cp-last">Last day to redeem</label><input id="cp-last" type="date"></div>' +
        '<div><label for="cp-note">Private note</label><input id="cp-note" maxlength="80" placeholder="e.g. Product Hunt launch"></div></div>' +
        '<div class="actions"><button class="btn primary" id="cp-create">Create</button></div><p class="msg" id="cp-msg"></p><textarea id="cp-out" readonly hidden></textarea></div>' +
      '<div class="card"><h2>New discount code</h2><p class="help">Money off at checkout. People type it on the payment page.</p>' +
        '<div class="grid g2"><div><label for="dc-code">Code</label><input id="dc-code" placeholder="LAUNCH20"></div>' +
        '<div><label for="dc-kind">Discount</label><select id="dc-kind"><option value="percent">Percent off</option><option value="amount">Amount off (US$)</option></select></div>' +
        '<div><label for="dc-value">Value</label><input id="dc-value" placeholder="20"></div>' +
        '<div><label for="dc-dur">Applies to</label><select id="dc-dur"><option value="once">First payment only</option><option value="repeating">First months</option><option value="forever">Every payment</option></select></div>' +
        '<div><label for="dc-months">Months (for "First months")</label><input id="dc-months" type="number" min="1" max="36" value="3"></div>' +
        '<div><label for="dc-uses">Total uses</label><input id="dc-uses" type="number" min="1" placeholder="Unlimited"></div>' +
        '<div><label for="dc-last">Last day</label><input id="dc-last" type="date"></div>' +
        '<div><label>&nbsp;</label><div class="check"><input type="checkbox" id="dc-new"><label for="dc-new">New customers only</label></div></div></div>' +
        '<div class="actions"><button class="btn primary" id="dc-create">Create</button></div><p class="msg" id="dc-msg"></p></div>' +
      '</div>' +
      '<div class="card"><div class="head"><div class="grow"><h2>Plan codes</h2></div><button class="btn small" id="cp-copyall">Copy all</button><button class="btn small" id="cp-csv">Download CSV</button></div><div class="tablewrap" id="cp-list"></div></div>' +
      '<div class="card"><div class="head"><div class="grow"><h2>Discount codes</h2></div></div><div class="tablewrap" id="dc-list"></div></div>';
    $('cp-create').onclick = function () {
      var gives = $('cp-gives').value, n = parseInt($('cp-many').value, 10) || 1, code = $('cp-code').value.trim(), uses = $('cp-uses').value ? parseInt($('cp-uses').value, 10) : null;
      var last = $('cp-last').value ? new Date($('cp-last').value + 'T23:59:59').toISOString() : null, note = $('cp-note').value.trim() || null;
      var kind = gives === 'lifetime' ? 'lifetime' : 'days', days = gives === 'lifetime' ? null : parseInt(gives, 10);
      busy(this, async function () {
        var r = n > 1
          ? await rpc('admin_create_coupons_bulk', { p_count: n, p_prefix: code, p_kind: kind, p_days: days, p_max_redemptions: uses || 1, p_expires_at: last, p_batch: note })
          : await rpc('admin_create_coupon', { p_code: code || null, p_kind: kind, p_days: days, p_max_redemptions: uses, p_expires_at: last, p_batch: note });
        if (!r.ok) return say('cp-msg', r.error, 'bad');
        var codes = r.codes || [r.code];
        say('cp-msg', 'Created ' + codes.length + (codes.length === 1 ? ' code: ' + codes[0] : ' codes.'), 'good');
        $('cp-out').hidden = codes.length < 2; $('cp-out').value = codes.join('\n');
        loadCoupons();
      });
    };
    $('dc-create').onclick = function () {
      var kind = $('dc-kind').value;
      var a = { code: $('dc-code').value, duration: $('dc-dur').value, months: $('dc-months').value, max_redemptions: $('dc-uses').value || null,
        expires_at: $('dc-last').value ? new Date($('dc-last').value + 'T23:59:59').toISOString() : null, first_time: $('dc-new').checked };
      if (kind === 'percent') a.percent_off = $('dc-value').value; else a.amount_off = $('dc-value').value;
      busy(this, async function () {
        try { var r = await act('discount_create', a); say('dc-msg', 'Created ' + r.code, 'good'); loadDiscounts(); }
        catch (e) { say('dc-msg', e.message, 'bad'); }
      });
    };
    loadCoupons(); loadDiscounts();
  };
  var couponRows = [];
  async function loadCoupons() {
    var box = $('cp-list');
    try {
      couponRows = await rpc('admin_list_coupons', { p_limit: 2000 });
      $('cp-copyall').onclick = function () { copy(couponRows.map(function (c) { return c.code; }).join('\n')); };
      $('cp-csv').onclick = function () {
        download('trexpanda-codes.csv', 'code,gives,uses,max_uses,last_day,note,active,created\n' + couponRows.map(function (c) {
          return [c.code, c.kind === 'lifetime' ? 'lifetime' : c.days + ' days', c.times_redeemed, c.max_redemptions || '', c.expires_at || '', '"' + String(c.batch || '').replace(/"/g, '""') + '"', c.active, c.created_at].join(',');
        }).join('\n'));
      };
      if (!couponRows.length) { box.innerHTML = '<p class="muted" style="padding:12px">No codes yet.</p>'; return; }
      box.innerHTML = '<table><thead><tr><th>Code</th><th>Gives</th><th>Used</th><th>Last day</th><th>Note</th><th>Status</th><th></th></tr></thead><tbody>' + couponRows.map(function (c) {
        var expired = c.expires_at && new Date(c.expires_at) < new Date(), full = c.max_redemptions && c.times_redeemed >= c.max_redemptions;
        return '<tr><td class="nowrap"><code>' + esc(c.code) + '</code></td><td>' + (c.kind === 'lifetime' ? 'Pro for life' : 'Pro for ' + num(c.days) + ' days') + '</td>' +
          '<td>' + num(c.times_redeemed) + (c.max_redemptions ? ' / ' + num(c.max_redemptions) : '') + '</td><td>' + esc(day(c.expires_at) || '-') + '</td><td>' + esc(c.batch || '') + '</td>' +
          '<td>' + (!c.active ? pill('Paused', 'warn') : expired ? pill('Ended') : full ? pill('Used up') : pill('Active', 'good')) + '</td>' +
          '<td class="nowrap"><button class="btn small" data-a="copy" data-c="' + esc(c.code) + '">Copy</button> <button class="btn small" data-a="' + (c.active ? 'pause' : 'resume') + '" data-c="' + esc(c.code) + '">' + (c.active ? 'Pause' : 'Resume') + '</button> ' +
          '<button class="btn small" data-a="edit" data-c="' + esc(c.code) + '">Edit</button> <button class="btn small ghost-danger" data-a="delete" data-c="' + esc(c.code) + '">Delete</button></td></tr>';
      }).join('') + '</tbody></table>';
      on(box, 'button[data-a]', 'click', async function (e, b) {
        var code = b.dataset.c, a = b.dataset.a;
        if (a === 'copy') return copy(code);
        if (a === 'delete' && !(await ask({ title: 'Delete ' + code + '?', html: '<p>People who already redeemed it keep their plan.</p>', okText: 'Delete', danger: true }))) return;
        var p = {};
        if (a === 'edit') {
          var uses = await ask({ title: 'Edit ' + code, html: '<p class="help">Leave empty for unlimited.</p>', input: { label: 'Total uses', value: (couponRows.find(function (c) { return c.code === code; }) || {}).max_redemptions || '', type: 'number' }, okText: 'Save' });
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
      '<div class="tablewrap" id="ac-list"><p class="muted" style="padding:12px">Loading…</p></div><div id="ac-drawer"></div>';
    $('ac-go').onclick = function () { acctSearch = $('ac-search').value; loadAccounts(); };
    $('ac-search').onkeydown = function (e) { if (e.key === 'Enter') $('ac-go').click(); };
    await loadAccounts();
    if (args && args[0]) manage(args[0]);
  };
  async function loadAccounts() {
    var box = $('ac-list');
    try {
      var rows = await rpc('admin_accounts', { p_search: acctSearch || null, p_limit: 300 });
      if (!rows.length) { box.innerHTML = '<p class="muted" style="padding:12px">No accounts found.</p>'; return; }
      box.innerHTML = '<table><thead><tr><th>Name and email</th><th>Plan</th><th>Expansions</th><th>Last active</th><th>Devices</th><th>Joined</th><th></th></tr></thead><tbody>' + rows.map(function (u) {
        return '<tr><td><b>' + esc(u.name || u.username || '-') + '</b><br><span class="muted">' + esc(u.email) + '</span>' + (u.is_admin ? ' ' + pill('admin', 'blue') : '') + (u.banned ? ' ' + pill('deactivated', 'bad') : '') + '</td>' +
          '<td>' + pill(u.plan, planTone(u.plan)) + (u.plan === 'Trial' ? '<br><span class="small muted">ends ' + esc(day(u.trial_ends_at)) + '</span>' : '') + '</td>' +
          '<td>' + num(u.expansions) + '</td><td>' + esc(ago(u.last_active || u.last_sign_in_at) || '-') + '</td><td>' + num(u.devices) + '</td><td class="nowrap">' + esc(day(u.created_at)) + '</td>' +
          '<td><a class="btn small" href="#accounts/' + esc(u.id) + '">Manage</a></td></tr>';
      }).join('') + '</tbody></table>';
    } catch (e) { box.innerHTML = '<p class="msg bad" style="padding:12px">' + esc(e.message) + '</p>'; }
  }
  async function manage(id) {
    var d = $('ac-drawer');
    d.innerHTML = '<div class="drawer"><p class="muted">Loading…</p></div>';
    try { renderManage(await rpc('admin_account', { p_user: id })); } catch (e) { d.innerHTML = '<div class="drawer"><p class="msg bad">' + esc(e.message) + '</p><a class="btn" href="#accounts">Close</a></div>'; }
  }
  function renderManage(a) {
    var d = $('ac-drawer'), p = a.plan || {}, isSuper = me.role === 'super';
    d.innerHTML = '<div class="drawer" role="dialog" aria-label="Manage account">' +
      '<div class="head"><div class="grow"><h1>' + esc(a.name || a.email) + '</h1><p class="help">' + esc(a.email) + ' · joined ' + esc(day(a.created_at)) + (a.provider ? ' · signs in with ' + esc(a.provider) : '') + '</p></div><a class="btn" href="#accounts">Close</a></div>' +
      '<div class="grid g2">' +
        '<div class="card"><h2>Profile</h2><p>Username: ' + esc(a.username || '-') + '<br>Email: ' + esc(a.email) + ' <button class="btn link small" id="mg-email">Change</button><br>' +
          'Last sign-in: ' + esc(fmt(a.last_sign_in_at) || '-') + '<br>Snippets: ' + num(a.snippet_count) + (a.banned ? '<br>' + pill('Deactivated', 'bad') : '') + '</p>' +
          '<div class="actions"><button class="btn small" id="mg-reset">Send password reset link</button></div></div>' +
        '<div class="card"><h2>Plan</h2><p>' + pill(p.plan, planTone(p.plan)) + ' ' +
          (p.sub_status ? 'Subscription: ' + esc(p.sub_status) + (p.cancel_at_period_end ? ' (ends ' + esc(day(p.renews_at)) + ')' : p.renews_at ? ' (renews ' + esc(day(p.renews_at)) + ')' : '') : '') +
          (p.has_grant ? '<br>Code/comp: ' + (p.grant_until ? 'until ' + esc(day(p.grant_until)) : 'for life') + ' (' + esc(p.grant_source) + ')' : '') +
          (p.plan === 'Trial' ? '<br>Trial ends ' + esc(day(p.trial_ends_at)) : '') + '</p>' +
          '<div class="row"><select id="mg-plan" style="width:auto"><option value="days:30">Give Pro for 30 days</option><option value="days:90">Give Pro for 90 days</option><option value="days:365">Give Pro for 1 year</option><option value="until">Give Pro until a date…</option><option value="lifetime">Give Pro for life</option></select>' +
          '<button class="btn small primary" id="mg-plan-go">Apply</button>' + (p.has_grant ? '<button class="btn small" id="mg-plan-rm">Remove code/comp</button>' : '') + '</div>' +
          (p.sub_status ? '<div class="actions">' + (p.cancel_at_period_end ? '<button class="btn small" data-r="renewal_resume">Turn renewal back on</button>' : '<button class="btn small" data-r="renewal_cancel">Cancel renewal</button>') +
            '<button class="btn small" data-r="renewal_pause">Pause</button><button class="btn small" data-r="renewal_unpause">Resume payments</button><a class="btn small" href="#payments/' + esc(a.id) + '">Payments &amp; refunds</a></div>' : '') +
        '</div>' +
        '<div class="card"><h2>Emails</h2><p class="help">Which emails this person gets. Changes are kept in the consent history.</p>' +
          [['news', 'Tips, news and offers'], ['trial', 'Trial reminders'], ['monthly', 'Monthly summary']].map(function (k) {
            return '<div class="check"><input type="checkbox" id="mg-e-' + k[0] + '"' + (a.emails[k[0]] ? ' checked' : '') + '><label for="mg-e-' + k[0] + '">' + k[1] + '</label></div>';
          }).join('') + '<div class="actions"><button class="btn small" id="mg-emails">Save</button></div>' +
          '<h3>Recent emails</h3><ul class="list small">' + ((a.emails_sent || []).length ? a.emails_sent.slice(0, 8).map(function (q) { return '<li>' + esc(q.kind) + ' ' + pill(q.status, q.status === 'sent' ? 'good' : q.status === 'failed' ? 'bad' : '') + ' <span class="dim">' + esc(ago(q.sent_at || q.created_at)) + '</span></li>'; }).join('') : '<li class="muted">None.</li>') + '</ul></div>' +
        '<div class="card"><h2>Notes</h2><p class="help">Private to admins. They also show on this person\'s tickets.</p><textarea id="mg-note" placeholder="Add a note…" style="min-height:70px"></textarea>' +
          '<div class="row" style="margin-top:6px"><div class="check"><input type="checkbox" id="mg-pin"><label for="mg-pin">Pin</label></div><button class="btn small primary" id="mg-note-add">Add note</button></div>' +
          '<ul class="list" id="mg-notes">' + (a.notes || []).map(function (n) {
            return '<li>' + (n.pinned ? '📌 ' : '') + '<span class="text">' + esc(n.body) + '</span><br><span class="small dim">' + esc(n.author || '') + ' · ' + esc(ago(n.created_at)) + '</span> ' +
              '<button class="btn link small" data-n="' + n.id + '" data-a="' + (n.pinned ? 'unpin' : 'pin') + '">' + (n.pinned ? 'Unpin' : 'Pin') + '</button><button class="btn link small" data-n="' + n.id + '" data-a="delete">Delete</button></li>';
          }).join('') + '</ul></div>' +
        '<div class="card"><h2>Devices</h2><p class="help">Counts only. Snippet text is never shown here.</p><ul class="list">' + ((a.devices || []).length ? a.devices.map(function (x) {
          return '<li>' + esc(x.platform || 'device') + ' · ' + num(x.expansions) + ' expansions · last seen ' + esc(ago(x.updated_at)) + '</li>'; }).join('') : '<li class="muted">No devices have reported usage.</li>') + '</ul>' +
          '<h3>Tickets</h3><ul class="list">' + ((a.tickets || []).length ? a.tickets.map(function (t) { return '<li>' + st(t.desk_status) + ' <a href="#support/' + esc(t.ref) + '">' + esc(t.ref) + '</a> ' + esc(t.title) + '</li>'; }).join('') : '<li class="muted">None.</li>') + '</ul></div>' +
        '<div class="card"><h2>History</h2><ul class="list small">' + (a.history || []).map(function (x) { return '<li>' + esc(x.what) + ' <span class="dim">' + esc(fmt(x.at)) + (x.by ? ' · ' + esc(x.by) : '') + '</span></li>'; }).join('') + '</ul>' +
          '<h3>Consent history</h3><p class="help">Kept for legal records.</p><ul class="list small">' + ((a.consent || []).length ? a.consent.map(function (c) {
            return '<li>' + esc(c.kind) + ': ' + (c.answer ? 'yes' : 'no') + ' <span class="dim">' + esc(fmt(c.created_at)) + ' · ' + esc(c.source) + '</span></li>'; }).join('') : '<li class="muted">No choices recorded yet.</li>') + '</ul></div>' +
      '</div>' +
      '<div class="danger"><h3>Danger zone</h3><div class="actions">' +
        (a.banned ? '<button class="btn small" data-d="account_reactivate">Reactivate</button>' : '<button class="btn small ghost-danger" data-d="account_deactivate">Deactivate</button>') +
        '<button class="btn small ghost-danger" data-d="account_reset_two_step">Turn off two-step sign-in</button>' +
        (isSuper ? '<button class="btn small danger" data-d="account_delete">Delete account</button>' : '') + '</div>' +
        '<p class="small muted">Deactivated people can\'t sign in or sync. Deleting removes the account and its snippets for good and cancels any subscription.</p></div>' +
      '</div>';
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
      busy(b, async function () { await act(what, { user_id: a.id }); toast('Done'); if (what === 'account_delete') { location.hash = '#accounts'; } else reload(); });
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
      $('er-list').innerHTML = rows.length ? '<table><thead><tr><th>Error</th><th>Times</th><th>Platform</th><th>Version</th><th>First seen</th><th>Last seen</th><th>Status</th></tr></thead><tbody>' + rows.map(function (x) {
        return '<tr class="click" data-ref="' + esc(x.ref) + '"><td>' + esc(x.title) + '<br><span class="small dim">' + esc(x.ref) + '</span></td><td>' + num(x.occurrences) + '</td><td>' + esc(x.platform || '') + '</td><td>' + esc(x.app_version || '') + '</td>' +
          '<td class="nowrap">' + esc(ago(x.first_seen)) + '</td><td class="nowrap">' + esc(ago(x.last_seen)) + '</td><td>' + pill(x.eng_status) + '</td></tr>';
      }).join('') + '</tbody></table>' : '<p class="muted" style="padding:12px">No open error reports.</p>';
      on($('er-list'), 'tr.click', 'click', function (e, tr) { openErr(tr.dataset.ref); });
    } catch (e) { fail(el, e); }
  };
  async function openErr(ref) {
    try {
      var t = await rpc('desk_ticket', { p_ref: ref });
      await ask({ title: t.title, html: '<p class="small muted">' + esc(ref) + ' · ' + esc(t.platform || '') + ' ' + esc(t.app_version || '') + ' · ×' + num(t.occurrences) + '</p><pre class="text small" style="max-height:320px;overflow:auto;background:var(--panel);padding:8px;border-radius:8px">' + esc(t.diagnostics || t.description || '') + '</pre>', okText: 'Close' });
    } catch (e) { toast(e.message); }
  }

  // ---------- Emails ----------
  RENDER.emails = async function () {
    var el = $('v-emails');
    var kinds = TrexEmails.kinds;
    el.innerHTML = sectionHead('Emails', 'What Trexpanda sent, and what every email looks like.', '<button class="btn" id="em-refresh">Refresh</button>') +
      '<div class="grid g2"><div class="card"><h2>Recent emails</h2><div class="tablewrap" id="em-list"><p class="muted" style="padding:12px">Loading…</p></div></div>' +
      '<div class="card"><h2>Preview</h2><div class="row"><select id="em-kind" style="width:auto">' + kinds.map(function (k) { return '<option>' + esc(k) + '</option>'; }).join('') + '</select><span class="small muted" id="em-subj"></span></div>' +
      '<iframe class="preview" id="em-frame" sandbox title="Email preview" style="margin-top:8px"></iframe></div></div>';
    $('em-refresh').onclick = function () { RENDER.emails(); };
    function pv() { var k = $('em-kind').value; var r = TrexEmails.render(k, JSON.parse(JSON.stringify(TrexEmails.samples[k] || {}))); $('em-subj').textContent = 'Subject: ' + r.subject; $('em-frame').srcdoc = r.html; }
    $('em-kind').onchange = pv; pv();
    try {
      var rows = await rpc('admin_email_log', { p_limit: 300 });
      $('em-list').innerHTML = rows.length ? '<table><thead><tr><th>Email</th><th>To</th><th>Status</th><th>When</th><th></th></tr></thead><tbody>' + rows.map(function (q) {
        return '<tr><td>' + esc(q.kind) + '</td><td>' + esc(q.to) + '</td><td>' + pill(q.status, q.status === 'sent' ? 'good' : q.status === 'failed' ? 'bad' : '') + (q.error ? '<br><span class="small dim">' + esc(q.error) + '</span>' : '') + '</td>' +
          '<td class="nowrap">' + esc(ago(q.sent_at || q.created_at)) + '</td><td>' + (q.status === 'failed' ? '<button class="btn small" data-id="' + q.id + '">Retry</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table>' : '<p class="muted" style="padding:12px">Nothing sent yet.</p>';
      on($('em-list'), 'button[data-id]', 'click', function (e, b) { busy(b, async function () { await rpc('admin_email_retry', { p_id: Number(b.dataset.id) }); toast('Will retry'); RENDER.emails(); }); });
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
    el.innerHTML = sectionHead('Send an email', 'A newsletter to everyone who chose "Tips, news and offers". About 80 an hour go out, so big sends take a while.') +
      '<div class="grid g2"><div class="card"><p id="sd-aud" class="muted">Counting people…</p>' +
        '<label for="sd-subj">Subject</label><input id="sd-subj" maxlength="200">' +
        '<label for="sd-body">Message</label><textarea id="sd-body" style="min-height:220px" placeholder="Hi {first_name},&#10;&#10;…"></textarea>' +
        '<p class="small muted">Blank lines start a new paragraph. {first_name} becomes the person\'s first name.</p>' +
        '<div class="actions"><button class="btn" id="sd-preview">Preview</button><button class="btn" id="sd-test">Send a test to me</button><button class="btn primary" id="sd-send">Send to everyone…</button></div><p class="msg" id="sd-msg"></p></div>' +
      '<div class="card"><h2>Preview</h2><iframe class="preview" id="sd-frame" sandbox title="Newsletter preview"></iframe></div></div>' +
      '<div class="card"><h2>Sent and drafts</h2><div class="tablewrap" id="sd-list"></div></div>';
    var aud = 0;
    rpc('admin_campaign_audience').then(function (n) { aud = n; $('sd-aud').textContent = num(n) + ' people get "Tips, news and offers".'; }, function (e) { $('sd-aud').textContent = e.message; });
    function preview() {
      var r = TrexEmails.render('newsletter', { first_name: me.email.split('@')[0], prefs_token: 'preview', campaign_subject: $('sd-subj').value || '(subject)', campaign_body: $('sd-body').value || '' });
      $('sd-frame').srcdoc = r.html;
    }
    async function saveDraft() {
      var s = $('sd-subj').value.trim(), b = $('sd-body').value.trim();
      if (!s || !b) throw new Error('Write a subject and a message first.');
      draftId = (await rpc('admin_campaign_save', { p_id: draftId, p_subject: s, p_body: b })).id;
      return draftId;
    }
    $('sd-preview').onclick = preview;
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
      box.innerHTML = rows.length ? '<table><thead><tr><th>Subject</th><th>Status</th><th>People</th><th>Sent</th><th>Waiting</th><th>Failed</th><th>Started</th><th></th></tr></thead><tbody>' + rows.map(function (c) {
        return '<tr><td>' + esc(c.subject) + '</td><td>' + pill(c.status, c.status === 'done' ? 'good' : c.status === 'sending' ? 'blue' : c.status === 'paused' ? 'warn' : '') + '</td><td>' + num(c.recipients) + '</td><td>' + num(c.sent) + '</td><td>' + num(c.waiting) + '</td><td>' + num(c.failed) + '</td>' +
          '<td class="nowrap">' + esc(fmt(c.started_at) || '-') + '</td><td class="nowrap">' +
          (c.status === 'draft' ? '<button class="btn small" data-edit="' + c.id + '">Edit</button> ' : '') +
          (c.status === 'sending' ? '<button class="btn small" data-c="pause" data-id="' + c.id + '">Pause</button> ' : '') +
          (c.status === 'paused' ? '<button class="btn small" data-c="resume" data-id="' + c.id + '">Resume</button> ' : '') +
          (['draft', 'sending', 'paused'].indexOf(c.status) >= 0 ? '<button class="btn small ghost-danger" data-c="cancel" data-id="' + c.id + '">Cancel</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table>' : '<p class="muted" style="padding:12px">Nothing yet.</p>';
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

  route();
})();
