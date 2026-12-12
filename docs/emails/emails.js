'use strict';
// "Choose your emails" page. The link in each email carries a random token (never the
// address). The token lets this page read and change only that person's email choices.
(function () {
  var URL_ = 'https://yiltfbpjubflwdajzrhe.supabase.co';
  var KEY = 'sb_publishable__QXUpFN58UPGk6eNgoVEIg_iAFfD-ju';
  var $ = function (id) { return document.getElementById(id); };
  var tok = new URLSearchParams(location.search).get('t') || '';
  function say(t, k) { $('msg').textContent = t; $('msg').className = 'msg' + (k ? ' ' + k : ''); }
  async function rpc(name, args) {
    var r = await fetch(URL_ + '/rest/v1/rpc/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: KEY }, body: JSON.stringify(args) });
    var j = await r.json().catch(function () { return null; });
    if (!r.ok) throw new Error((j && j.message) || 'Something went wrong. Please try again.');
    return j;
  }
  function fill(p) { $('news').checked = !!p.news; $('trial').checked = !!p.trial; $('monthly').checked = !!p.monthly; }
  async function set(p) {
    try { fill(await rpc('email_set_prefs_by_token', { p_token: tok, p: p })); say('Saved. Thanks!', 'good'); }
    catch (e) { say(e.message, 'bad'); }
  }
  if (!/^[0-9a-f-]{36}$/i.test(tok)) { $('who').textContent = 'Open this page from the link at the bottom of a Trexpanda email.'; return; }
  rpc('email_prefs_by_token', { p_token: tok }).then(function (p) {
    $('who').textContent = 'For ' + p.email; fill(p); $('f').hidden = false;
  }, function (e) { $('who').textContent = e.message; });
  $('f').onsubmit = function (e) { e.preventDefault(); set({ news: $('news').checked, trial: $('trial').checked, monthly: $('monthly').checked }); };
  $('none').onclick = function () { set({ news: false, trial: false, monthly: false }); };
})();
