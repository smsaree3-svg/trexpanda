'use strict';
/*
 * Trexpanda web support (trexpanda.com/support/): for phone users and anyone without the
 * desktop app. Signs in with the Trexpanda account, opens tickets, lists them, shows replies.
 * No third-party scripts. The session lives in this tab only (sessionStorage).
 * The publishable key is the same public key every app build ships; row-level security and
 * the support_* database functions decide what each account can see and do.
 */
(function () {
  var URL_ = 'https://yiltfbpjubflwdajzrhe.supabase.co';
  var KEY = 'sb_publishable__QXUpFN58UPGk6eNgoVEIg_iAFfD-ju';
  var TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'application/json', 'text/csv'];
  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.search);
  var files = [];
  var session = null;
  try { session = JSON.parse(sessionStorage.getItem('tx_support') || 'null'); } catch (e) { session = null; }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function say(id, text, kind) { var m = $(id); m.textContent = text || ''; m.className = 'msg' + (kind ? ' ' + kind : ''); }
  function fmt(v) { var d = new Date(v); return isNaN(d) ? '' : d.toLocaleString(); }
  function save(s) { session = s; try { if (s) sessionStorage.setItem('tx_support', JSON.stringify(s)); else sessionStorage.removeItem('tx_support'); } catch (e) {} }

  async function auth(path, body) {
    var r = await fetch(URL_ + '/auth/v1/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: KEY }, body: JSON.stringify(body) });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(j.error_description || j.msg || j.message || 'Sign-in failed.');
    return j;
  }
  function keep(j) { save({ access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in || 3600) * 1000, email: j.user && j.user.email }); }
  async function token() {
    if (!session) throw new Error('Please sign in again.');
    if (Date.now() > session.expires_at - 60000) {
      try { keep(await auth('token?grant_type=refresh_token', { refresh_token: session.refresh_token })); }
      catch (e) { save(null); show(); throw new Error('Please sign in again.'); }
    }
    return session.access_token;
  }
  async function rpc(name, args) {
    var r = await fetch(URL_ + '/rest/v1/rpc/' + name, { method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: 'Bearer ' + await token() }, body: JSON.stringify(args || {}) });
    var j = await r.json().catch(function () { return null; });
    if (!r.ok) throw new Error((j && (j.message || j.hint)) || 'Request failed.');
    return j;
  }
  function uid() { try { return JSON.parse(atob(session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub; } catch (e) { return null; } }

  function show() {
    var on = !!session;
    $('signin').hidden = on; $('app').hidden = !on; $('signout').hidden = !on;
    $('who').textContent = on && session.email ? session.email : '';
    if (on) tab(params.get('tab') === 'tickets' ? 'tickets' : 'report');
  }
  function tab(which) {
    $('tab-report').setAttribute('aria-selected', String(which === 'report'));
    $('tab-tickets').setAttribute('aria-selected', String(which !== 'report'));
    $('report').hidden = which !== 'report'; $('done').hidden = true;
    $('tickets').hidden = which !== 'tickets'; $('detail').hidden = which !== 'detail';
    if (which === 'tickets') list();
  }

  $('si-go').addEventListener('click', async function () {
    var b = this; b.disabled = true; say('si-msg', '');
    try { keep(await auth('token?grant_type=password', { email: $('email').value.trim(), password: $('password').value })); $('password').value = ''; show(); }
    catch (e) { say('si-msg', e.message, 'bad'); }
    b.disabled = false;
  });
  $('password').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('si-go').click(); });
  $('si-forgot').addEventListener('click', async function () {
    var email = $('email').value.trim();
    if (!email) { say('si-msg', 'Type your email first.', 'bad'); return; }
    try { await auth('recover', { email: email }); say('si-msg', 'If that email has an account, a reset link is on its way.', 'good'); }
    catch (e) { say('si-msg', e.message, 'bad'); }
  });
  $('signout').addEventListener('click', function () { save(null); show(); });
  $('tab-report').addEventListener('click', function () { tab('report'); });
  $('tab-tickets').addEventListener('click', function () { tab('tickets'); });
  $('back').addEventListener('click', function () { tab('tickets'); });
  $('done-list').addEventListener('click', function () { tab('tickets'); });

  function renderFiles() {
    $('filelist').innerHTML = files.map(function (f, i) { return '<span class="chip">' + esc(f.name) + ' <button type="button" data-i="' + i + '" aria-label="Remove ' + esc(f.name) + '">✕</button></span>'; }).join('');
    $('filelist').querySelectorAll('[data-i]').forEach(function (b) { b.addEventListener('click', function () { files.splice(Number(b.dataset.i), 1); renderFiles(); }); });
  }
  $('files').addEventListener('change', function (e) {
    Array.prototype.forEach.call(e.target.files, function (f) {
      var mime = f.type || (/\.(log|txt)$/i.test(f.name) ? 'text/plain' : '');
      if (files.length >= 5) return say('r-msg', 'Up to 5 files.', 'bad');
      if (TYPES.indexOf(mime) < 0) return say('r-msg', f.name + ': use an image, PDF or text file.', 'bad');
      if (f.size > 10485760) return say('r-msg', f.name + ' is larger than 10 MB.', 'bad');
      files.push({ file: f, name: f.name, mime: mime });
    });
    e.target.value = ''; renderFiles();
  });

  function diagnostics() {
    var plat = params.get('platform'), v = params.get('v');
    return ['Web support page', plat ? 'App: ' + plat + (v ? ' ' + v : '') : 'App: not stated',
      'Browser: ' + navigator.userAgent, 'Language: ' + navigator.language, 'Screen: ' + screen.width + '×' + screen.height].join('\n');
  }

  $('send').addEventListener('click', async function () {
    var b = this; var title = $('title').value.trim(), desc = $('desc').value.trim();
    if (title.length < 3) { say('r-msg', 'Add a short title.', 'bad'); $('title').focus(); return; }
    if (desc.length < 5) { say('r-msg', 'Tell us what happened.', 'bad'); $('desc').focus(); return; }
    b.disabled = true; b.textContent = 'Sending…'; say('r-msg', '');
    try {
      var plat = (params.get('platform') || 'web').replace(/[^a-z]/gi, '').slice(0, 20);
      var res = await rpc('support_create_ticket', { p: { kind: $('kind').value, title: title, description: desc, steps: $('steps').value.trim(),
        severity: $('sev').value, platform: plat, app_version: (params.get('v') || '').slice(0, 32), os: navigator.platform || '',
        diagnostics: $('incl').checked ? diagnostics() : '' } });
      var failed = [];
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        try {
          var path = uid() + '/' + res.ref + '/' + Date.now() + '-' + f.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80);
          var up = await fetch(URL_ + '/storage/v1/object/support-files/' + path.split('/').map(encodeURIComponent).join('/'), {
            method: 'POST', headers: { apikey: KEY, Authorization: 'Bearer ' + await token(), 'Content-Type': f.mime, 'x-upsert': 'false' }, body: f.file });
          if (!up.ok) throw new Error('upload failed');
          await rpc('support_add_attachment', { p_ref: res.ref, p_path: path, p_name: f.name, p_mime: f.mime, p_size: f.file.size });
        } catch (e) { failed.push(f.name); }
      }
      ['title', 'desc', 'steps'].forEach(function (id) { $(id).value = ''; }); files = []; renderFiles();
      $('report').hidden = true; $('done').hidden = false; $('done-ref').textContent = res.ref;
      if (failed.length) say('r-msg', 'Some files could not be attached: ' + failed.join(', '), 'bad');
    } catch (e) { say('r-msg', e.message, 'bad'); }
    b.disabled = false; b.textContent = 'Send to support';
  });

  async function list() {
    $('list').innerHTML = '<p class="muted">Loading…</p>';
    try {
      var rows = await rpc('support_my_tickets');
      $('list').innerHTML = rows.length ? rows.map(function (t) {
        return '<button class="ticket" type="button" data-ref="' + esc(t.ref) + '"><span class="t"><b>' + esc(t.title) + '</b><span class="muted">' + esc(t.ref) + ' · updated ' + esc(fmt(t.updated_at)) +
          '</span></span><span class="pill' + (t.status === 'resolved' ? ' ok' : '') + '">' + esc(t.status_label) + '</span></button>';
      }).join('') : '<div class="card"><p class="muted">No tickets yet.</p></div>';
      $('list').querySelectorAll('[data-ref]').forEach(function (b) { b.addEventListener('click', function () { open(b.dataset.ref); }); });
    } catch (e) { $('list').innerHTML = '<p class="msg bad">' + esc(e.message) + '</p>'; }
  }

  async function open(ref) {
    tab('detail'); $('detail-body').innerHTML = '<p class="muted">Loading…</p>';
    try {
      var t = await rpc('support_ticket', { p_ref: ref });
      var who = function (r) { return r === 'user' ? 'You' : r === 'system' ? 'Trexpanda' : 'Support'; };
      $('detail-body').innerHTML = '<h2>' + esc(t.title) + '</h2><p class="muted">' + esc(t.ref) + ' · opened ' + esc(fmt(t.created_at)) + '</p>' +
        '<p style="margin:10px 0"><span class="pill' + (t.status === 'resolved' ? ' ok' : '') + '">' + esc(t.status_label) + '</span></p>' +
        '<div class="text">' + esc(t.description) + '</div>' +
        (t.steps ? '<label>Steps</label><div class="text">' + esc(t.steps) + '</div>' : '') +
        '<label>Conversation</label><div class="msgs">' + (t.comments.length ? t.comments.map(function (c) {
          return '<div class="m ' + esc(c.role) + '"><div class="meta">' + who(c.role) + ' · ' + esc(fmt(c.created_at)) + '</div><div class="text">' + esc(c.body) + '</div></div>';
        }).join('') : '<p class="muted">No replies yet. We\'ll answer here.</p>') + '</div>' +
        '<label for="reply">Add a message</label><textarea id="reply" style="min-height:80px"></textarea>' +
        '<div class="actions"><button class="btn primary" id="reply-send" type="button">Send</button></div><p class="msg" id="d-msg" role="status"></p>';
      $('reply-send').addEventListener('click', async function () {
        var body = $('reply').value.trim(); if (!body) return;
        try { await rpc('support_add_comment', { p_ref: ref, p_body: body, p_internal: false }); open(ref); }
        catch (e) { say('d-msg', e.message, 'bad'); }
      });
    } catch (e) { $('detail-body').innerHTML = '<p class="msg bad">' + esc(e.message) + '</p>'; }
  }

  show();
})();
