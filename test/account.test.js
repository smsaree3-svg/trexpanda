'use strict';

// Account features (FilesBolt-style Settings): email codes for sign-up, forgot
// password and delete account; change password and name; refer a friend.
// Uses fake Supabase clients. No network, no Electron.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { CloudService, TERMS_VERSION } = require('../src/cloud/index');

let passed = 0;
const pending = [];
function test(name, fn) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log('  ok  ' + name); },
    (e) => { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }));
}

const USER = { id: 'u1', email: 'sam@example.test', app_metadata: { providers: ['email'] }, user_metadata: { username: 'sam', display_name: 'Sam' } };
const MISSING = { code: 'PGRST202', message: 'Could not find the function' };

function fake(over = {}) {
  const calls = [];
  const rec = (name, r) => async (...a) => { calls.push([name, ...a]); return typeof r === 'function' ? r(...a) : r; };
  const c = {
    calls,
    rpc: rec('rpc', over.rpc || (() => ({ data: { ok: true }, error: null }))),
    from: () => {
      const q = { select: () => q, eq: () => q, update: (p) => { calls.push(['update', p]); return q; },
        maybeSingle: async () => ({ data: { id: 'u1', username: 'sam' }, error: null }),
        then: (res) => res(over.updateResult || { data: [{ id: 'u1' }], error: null }) };
      return q;
    },
    auth: {
      verifyOtp: rec('verifyOtp', over.verifyOtp || { data: { user: USER, session: {} }, error: null }),
      resend: rec('resend', { error: null }),
      signInWithPassword: rec('signInWithPassword', over.signIn || { data: { user: USER }, error: null }),
      signInWithOtp: rec('signInWithOtp', { error: null }),
      updateUser: rec('updateUser', over.updateUser || { data: {}, error: null }),
      reauthenticate: rec('reauthenticate', { error: null }),
      getUser: async () => ({ data: { user: over.user || USER } }),
      signOut: rec('signOut', { error: null }),
      resetPasswordForEmail: rec('reset', { error: null }),
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({ data: over.aal || { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null }),
        listFactors: async () => ({ data: { totp: over.factors || [] }, error: null }),
        challengeAndVerify: rec('challengeAndVerify', { error: null }),
      },
    },
  };
  return c;
}

function service(client, check) {
  const mem = {};
  const svc = new CloudService({ get: (k, d) => (k in mem ? mem[k] : d), set: (k, v) => { mem[k] = v; } });
  svc.client = client;
  svc._requireClient = () => client;
  svc._ensureProfile = async () => {};
  if (check) svc._ephemeralFactory = () => check;
  return svc;
}

test('sign-up code: 6 digits, checked as a signup code', async () => {
  const c = fake();
  await assert.rejects(service(c).verifySignupCode({ email: 'a@b.c', code: '12345' }), /6-digit code from the email/);
  await service(c).verifySignupCode({ email: 'a@b.c', code: '123 456' });
  const v = c.calls.find((x) => x[0] === 'verifyOtp');
  assert.deepStrictEqual(v[1], { email: 'a@b.c', token: '123456', type: 'signup' });
});

test('a wrong or old sign-up code gets a plain-words message', async () => {
  const c = fake({ verifyOtp: { data: null, error: { message: 'Token has expired or is invalid' } } });
  await assert.rejects(service(c).verifySignupCode({ email: 'a@b.c', code: '123456' }), /15 minutes, once/);
});

test('signing in before confirming sends a new code instead of an error', async () => {
  const c = fake({ signIn: { data: null, error: { code: 'email_not_confirmed', message: 'Email not confirmed' } } });
  const r = await service(c).signIn({ email: 'a@b.c', password: 'longpassword' });
  assert.strictEqual(r.needsConfirmation, true);
  assert(c.calls.some((x) => x[0] === 'resend' && x[1].type === 'signup'));
});

test('sign-up needs 8+ character passwords', async () => {
  await assert.rejects(service(fake()).signUp({ email: 'a@b.c', password: 'short', username: 'sam', ageConfirmed: true }), /at least 8/);
});

test('forgot password: code is a recovery code; two-step asks for the app code next', async () => {
  const c = fake({ aal: { currentLevel: 'aal1', nextLevel: 'aal2' } });
  const r = await service(c).verifyResetCode({ email: 'a@b.c', code: '654321' });
  assert.strictEqual(c.calls.find((x) => x[0] === 'verifyOtp')[1].type, 'recovery');
  assert.strictEqual(r.needsTwoStep, true);
});

test('change password checks the current one on a separate client', async () => {
  const main = fake();
  const check = fake({ signIn: { data: null, error: { message: 'Invalid login credentials' } } });
  await assert.rejects(service(main, check).changePassword({ current: 'wrong', next: 'a-new-password' }), /current password isn't right/);
  assert(!main.calls.some((x) => x[0] === 'updateUser'), 'nothing saved');
  assert(!main.calls.some((x) => x[0] === 'signInWithPassword'), 'the main session is untouched');
  assert(check.calls.some((x) => x[0] === 'signOut' && x[1] && x[1].scope === 'local'), 'only the check session is signed out');
});

test('change password: when the server wants proof, a code is emailed and used as the nonce', async () => {
  let first = true;
  const main = fake({ updateUser: () => (first ? (first = false, { error: { code: 'reauthentication_needed', message: 'Reauthentication required' } }) : { error: null }) });
  const svc = service(main, fake());
  const r = await svc.changePassword({ current: 'old-password', next: 'a-new-password' });
  assert.strictEqual(r.needsCode, true);
  assert(main.calls.some((x) => x[0] === 'reauthenticate'));
  const r2 = await svc.changePassword({ current: 'old-password', next: 'a-new-password', code: '111222' });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(main.calls.filter((x) => x[0] === 'updateUser').pop()[1].nonce, '111222');
});

test('Google-only accounts can add a password without a current one', async () => {
  const main = fake({ user: { ...USER, app_metadata: { providers: ['google'] } } });
  const r = await service(main, fake()).changePassword({ next: 'a-new-password' });
  assert.strictEqual(r.ok, true);
});

test('change name: a taken username reads clearly', async () => {
  const c = fake({ updateResult: { data: null, error: { code: '23505', message: 'duplicate' } } });
  await assert.rejects(service(c).updateProfile({ username: 'taken.name' }), /username is taken/);
  await assert.rejects(service(fake()).updateProfile({ username: 'x' }), /3-24 characters/);
});

test('delete account: typed email must match, code + two-step go to the database check', async () => {
  const main = fake();
  const check = fake({ factors: [{ id: 'f1', status: 'verified' }] });
  const svc = service(main, check);
  await assert.rejects(svc.deleteAccountStart({ email: 'other@example.test' }), /isn't the email/);
  await svc.deleteAccountStart({ email: 'SAM@example.test' });
  assert(check.calls.some((x) => x[0] === 'signInWithOtp' && x[1].options.shouldCreateUser === false));
  await assert.rejects(svc.deleteAccountConfirm({ code: '123456' }), /authenticator app/);
  await svc.deleteAccountStart({ email: 'sam@example.test' });
  const r = await svc.deleteAccountConfirm({ code: '123456', twoStepCode: '654321' });
  assert.strictEqual(r.ok, true);
  assert(check.calls.some((x) => x[0] === 'rpc' && x[1] === 'delete_my_account_confirmed'));
  assert(main.calls.some((x) => x[0] === 'signOut'), 'this device signs out after deleting');
});

test('delete account before the migration falls back to the old function', async () => {
  const check = fake({ rpc: (name) => (name === 'delete_my_account_confirmed' ? { data: null, error: MISSING } : { data: { ok: true }, error: null }) });
  const svc = service(fake(), check);
  await svc.deleteAccountStart({ email: 'sam@example.test' });
  const r = await svc.deleteAccountConfirm({ code: '123456' });
  assert.strictEqual(r.ok, true);
  assert(check.calls.some((x) => x[0] === 'rpc' && x[1] === 'delete_my_account'));
});

test('refer a friend: codes are cleaned up; server refusals come through', async () => {
  const c = fake({ rpc: (name, a) => ({ data: a.p_code === 'HARS38108' ? { ok: true } : { ok: false, error: 'That invite code isn\'t right.' }, error: null }) });
  await service(c).useReferralCode(' hars 38108 ', 'device-1');
  await assert.rejects(service(c).useReferralCode('nope'), /isn't right/);
  assert.strictEqual(await service(fake({ rpc: { data: null, error: MISSING } })).myReferral(), null);
});

// --- the window itself (static checks; screenshots cover the look) --------
const index = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');

test('Settings has the FilesBolt pages, in order', () => {
  const pages = [...index.matchAll(/data-sp="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(pages, ['account', 'usage', 'refer', 'redeem', 'general', 'help', 'data']);
  for (const p of pages) assert(index.includes('id="sp-' + p + '"'), 'page ' + p);
});

test('email address can only be changed through support', () => {
  assert(!index.includes('btn-change-email'), 'no change-email option at all');
  for (const page of ['index.html', 'help.html']) {
    const html = fs.readFileSync(path.join(__dirname, '../docs', page), 'utf8');
    assert(html.includes('Can I change the email on my account?'), 'FAQ on ' + page);
  }
  assert(!/updateUser\(\{\s*email/.test(fs.readFileSync(path.join(__dirname, '../src/cloud/index.js'), 'utf8')), 'the app never changes the email itself');
});

test('sign-up shows a code box, not a "check your inbox for a link" message', () => {
  assert(index.includes('id="code-input"') && index.includes('15 minutes, once'));
  assert(!/confirmation link/i.test(renderer));
});

test('export is free for everyone', () => {
  assert(!/Export is a Pro feature/.test(renderer));
});

test('Google sign-in can be cancelled after the browser is closed', async () => {
  const { loopbackOAuth } = require('../src/cloud/oauth');
  const client = { auth: { signInWithOAuth: async () => ({ data: { url: 'https://example.test/auth' }, error: null }) } };
  const ref = {};
  let opened = false;
  const p = loopbackOAuth({ client, provider: 'google', port: 0, openExternal: () => { opened = true; }, cancelRef: ref });
  await new Promise((r) => setTimeout(r, 50));
  assert(opened && typeof ref.cancel === 'function');
  ref.cancel();
  await assert.rejects(p, (e) => e.cancelled === true);
});

test('Google sign-in times out with a friendly message', async () => {
  const { loopbackOAuth } = require('../src/cloud/oauth');
  const client = { auth: { signInWithOAuth: async () => ({ data: { url: 'https://example.test/auth' }, error: null }) } };
  await assert.rejects(loopbackOAuth({ client, provider: 'google', port: 0, openExternal: () => {}, timeoutMs: 30 }),
    (e) => e.timedOut === true && /try again/.test(e.message));
});

test('Google sign-in takes over the port from an earlier sign-in that is still waiting', async () => {
  const { loopbackOAuth } = require('../src/cloud/oauth');
  const client = { auth: { signInWithOAuth: async () => ({ data: { url: 'https://example.test/auth' }, error: null }) } };
  const port = 18765 + Math.floor(Math.random() * 500);
  const ref2 = {};
  const old = loopbackOAuth({ client, provider: 'google', port, openExternal: () => {} });
  await new Promise((r) => setTimeout(r, 50));
  const fresh = loopbackOAuth({ client, provider: 'google', port, openExternal: () => {}, cancelRef: ref2 });
  await assert.rejects(old, (e) => e.cancelled === true);
  await new Promise((r) => setTimeout(r, 500));
  ref2.cancel();
  await assert.rejects(fresh, (e) => e.cancelled === true, 'the new sign-in got the port');
});

test('Google sign-in: a port held by something else gives a plain message, not a port number', async () => {
  const http = require('http');
  const { loopbackOAuth, PORT_BUSY_MESSAGE } = require('../src/cloud/oauth');
  const other = http.createServer((q, r) => { r.writeHead(404); r.end(); });
  await new Promise((r) => other.listen(0, 'localhost', r));
  const port = other.address().port;
  const client = { auth: { signInWithOAuth: async () => ({ data: { url: 'https://example.test/auth' }, error: null }) } };
  await assert.rejects(loopbackOAuth({ client, provider: 'google', port, openExternal: () => {} }),
    (e) => e.portBusy === true && e.message === PORT_BUSY_MESSAGE && !/\d{4}/.test(e.message));
  other.close();
});

test('Google sign-in: the browser gets a branded page and the code leaves the address bar', async () => {
  const http = require('http');
  const { loopbackOAuth } = require('../src/cloud/oauth');
  const port = 19300 + Math.floor(Math.random() * 500);
  const client = { auth: {
    signInWithOAuth: async () => ({ data: { url: 'https://example.test/auth' }, error: null }),
    exchangeCodeForSession: async () => ({ data: { session: {} }, error: null }) } };
  const p = loopbackOAuth({ client, provider: 'google', port, openExternal: () => {} });
  await new Promise((r) => setTimeout(r, 50));
  const html = await new Promise((resolve, reject) => http.get({ host: 'localhost', port, path: '/callback?code=abc123secret' }, (res) => {
    let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(b));
  }).on('error', reject));
  await p;
  assert(/history\.replaceState\(null,'','\/signed-in'\)/.test(html), 'address is cleaned');
  assert(!html.includes('abc123secret'), 'code is not echoed');
  assert(html.includes('re signed in') && html.includes('data:image/png;base64,'), 'branded with the logo');
});

test('CloudService: cancelGoogleSignIn ends a waiting sign-in quietly; a second click replaces the first', async () => {
  const svc = service(fake());
  let waits = 0;
  svc._oauthImpl = ({ cancelRef }) => new Promise((_res, rej) => {
    waits++;
    cancelRef.cancel = () => rej(Object.assign(new Error('Sign-in cancelled.'), { cancelled: true }));
  });
  const first = svc.signInWithGoogle();
  await new Promise((r) => setImmediate(r));
  const second = svc.signInWithGoogle();
  assert.deepStrictEqual(await first, { ok: false, cancelled: true });
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(svc.cancelGoogleSignIn(), { ok: true });
  assert.deepStrictEqual(await second, { ok: false, cancelled: true });
  assert.strictEqual(waits, 2);
  assert.deepStrictEqual(svc.cancelGoogleSignIn(), { ok: true }, 'safe with nothing waiting');
});

test('Settings shows "Cancel and try again" while waiting for Google', () => {
  assert(index.includes('id="btn-google-cancel"') && index.includes('Closed the browser by mistake?'));
  assert(/cc\('cancelGoogleSignIn'\)/.test(renderer));
});

test('Create account: no username box; eye buttons, confirm password and strength meter', () => {
  assert(!index.includes('id="su-username"'), 'username is not asked at sign-up');
  for (const id of ['su-password2', 'su-strength', 'su-match']) assert(index.includes('id="' + id + '"'), id);
  for (const id of ['si-password', 'su-password', 'su-password2']) assert(index.includes('data-eye="' + id + '"'), 'eye for ' + id);
  assert(/The two passwords don\\'t match/.test(renderer));
  const src = renderer.match(/function passwordStrength\(pw\) \{[\s\S]*?\n\}/)[0];
  const passwordStrength = new Function(src + '; return passwordStrength;')();
  assert.strictEqual(passwordStrength('short').label, 'Too short');
  assert.strictEqual(passwordStrength('password123').label, 'Weak');
  assert.strictEqual(passwordStrength('abcdefgh').score, 1);
  assert(passwordStrength('Tr3xpanda!2026-Long').score === 4);
  assert(!/#d93025|#e5484d|red/i.test(index.match(/\.pw-s1[^\n]*/)[0]), 'red is only for errors');
});

test('signUp without a username makes one from the email', async () => {
  let sent = null;
  const c = fake();
  c.auth.signUp = async (args) => { sent = args; return { data: { session: null }, error: null }; };
  const svc = service(c);
  const res = await svc.signUp({ email: 'Jordan.Lee+x@example.test', password: 'longenough1', ageConfirmed: true });
  assert.deepStrictEqual(res, { needsConfirmation: true, email: 'Jordan.Lee+x@example.test' });
  assert.strictEqual(sent.options.data.username, 'jordan.lee');
});

test('Upgrade errors are plain words, never the raw server message', async () => {
  const c = fake();
  const mk = (status, body) => ({ message: 'Edge Function returned a non-2xx status code', context: { status, json: async () => body } });
  c.functions = { invoke: async () => ({ data: null, error: mk(400, { error: 'Invalid API Key provided: sk_live_x' }) }) };
  const svc = service(c);
  await assert.rejects(svc.startCheckout(), (e) => /isn't available right now/.test(e.message) && !/Edge Function|API Key|sk_/.test(e.message));
  c.functions.invoke = async () => ({ data: null, error: mk(409, { error: 'You already have Trexpanda Pro. Use Manage billing to change it.' }) });
  await assert.rejects(svc.startCheckout(), /already have Trexpanda Pro/);
  c.functions.invoke = async () => ({ data: null, error: mk(500, null) });
  await assert.rejects(svc.openBillingPortal(), (e) => /can't be opened right now/.test(e.message));
});

test('Email address row shows the email with no Change button', () => {
  assert(index.includes('id="me-email-row"'));
  const row = index.match(/<b>Email address<\/b>[\s\S]*?<\/div>/)[0];
  assert(!/<button/.test(row), 'no button in the email row');
});

test('Friend requests: badge on Friends, a note for new ones, checked every few minutes', () => {
  assert(index.includes('id="friends-badge"'));
  const src = renderer.match(/let seenRequestIds = null;[\s\S]*?\nfunction updateFriendsBadge[\s\S]*?\n\}/)[0];
  const els = { 'friends-badge': { textContent: '', style: {} } };
  const toasts = [];
  const run = new Function('$', 'toast', src + '; return updateFriendsBadge;');
  const update = run((id) => els[id], (m) => toasts.push(m));
  update([{ friendshipId: 'a', profile: { display_name: 'Sam' } }]);
  assert.strictEqual(els['friends-badge'].textContent, '1');
  assert.strictEqual(toasts.length, 0, 'requests already there on start don\'t pop a note');
  update([{ friendshipId: 'a' }, { friendshipId: 'b', profile: { username: 'jo' } }]);
  assert.strictEqual(els['friends-badge'].textContent, '2');
  assert.deepStrictEqual(toasts, ['@jo sent you a friend request. Open Friends to answer.']);
  update([]);
  assert.strictEqual(els['friends-badge'].style.display, 'none');
  assert(/setInterval\(checkFriendRequests, 5 \* 60 \* 1000\)/.test(renderer));
});

test('Sign-up asks for 18+ and the Terms (FilesBolt wording), matching the Terms page', async () => {
  const terms = fs.readFileSync(path.join(__dirname, '../docs/terms.html'), 'utf8');
  const privacy = fs.readFileSync(path.join(__dirname, '../docs/privacy.html'), 'utf8');
  assert(/18 or older to create or use an account/.test(terms), 'Terms say 18');
  assert(!/13 years|under 13/.test(terms + privacy), 'no 13+ left on the website');
  assert(index.includes('id="su-age"') && /I'm 18 or older, and I accept the/.test(index));
  assert(/Continuing with Google creates your account\. You confirm you're 18 or older/.test(index), 'Google sign-in note');
  assert(!/13 or older/.test(index + renderer));
  assert(/\$\('su-age'\)\.checked/.test(renderer));
  let sent = null;
  const c = fake();
  c.auth.signUp = async (args) => { sent = args; return { data: { session: null }, error: null }; };
  const svc = service(c);
  await assert.rejects(svc.signUp({ email: 'a@b.test', password: 'longenough1' }), /Tick the box to confirm you're 18 or older/);
  assert.strictEqual(sent, null, 'nothing sent without the confirmation');
  await svc.signUp({ email: 'a@b.test', password: 'longenough1', ageConfirmed: true });
  const d = sent.options.data;
  assert(d.age_confirmed_at && d.terms_accepted_at && d.terms_accepted === 'https://trexpanda.com/terms.html');
  assert.strictEqual(d.terms_version, TERMS_VERSION);
});

test('Signed-in users who have not accepted the current Terms are asked once', async () => {
  assert.strictEqual(CloudService.termsAcceptedBy(USER), false, 'older account');
  assert.strictEqual(CloudService.termsAcceptedBy({ user_metadata: { terms_version: TERMS_VERSION } }), true);
  assert.strictEqual(CloudService.termsAcceptedBy({ user_metadata: { terms_version: '2000-01-01' } }), false, 'Terms changed');
  const c = fake();
  const svc = service(c);
  await assert.rejects(svc.acceptTerms({}), /18 or older/);
  assert(!c.calls.some((x) => x[0] === 'updateUser'));
  const r = await svc.acceptTerms({ ageConfirmed: true });
  assert.strictEqual(r.version, TERMS_VERSION);
  const upd = c.calls.find((x) => x[0] === 'updateUser')[1];
  assert.strictEqual(upd.data.terms_version, TERMS_VERSION);
  assert(upd.data.age_confirmed_at);
  // The dialog: Accept needs the 18+ box, Escape can't dismiss it, Sign out is offered.
  for (const id of ['dlg-terms', 'terms-age', 'terms-accept', 'terms-signout', 'terms-error']) assert(index.includes('id="' + id + '"'), id);
  assert(/Please accept our Terms/.test(index));
  assert(/s\.termsAccepted === false/.test(renderer));
  assert(/dlg-terms'\)\.classList\.contains\('show'\)\) return;/.test(renderer), 'Escape ignored');
  assert(/cc\('acceptTerms', \{ ageConfirmed: true \}\)/.test(renderer));
});

test('Google sign-in records the Terms (the note says continuing confirms 18+)', async () => {
  const c = fake();
  const svc = service(c);
  svc._oauthImpl = async () => {};
  assert.deepStrictEqual(await svc.signInWithGoogle(), { ok: true });
  assert.strictEqual(c.calls.find((x) => x[0] === 'updateUser')[1].data.terms_version, TERMS_VERSION);
  const c2 = fake({ user: { ...USER, user_metadata: { terms_version: TERMS_VERSION } } });
  const svc2 = service(c2);
  svc2._oauthImpl = async () => {};
  await svc2.signInWithGoogle();
  assert(!c2.calls.some((x) => x[0] === 'updateUser'), 'already accepted: nothing written');
});

Promise.all(pending).then(() => console.log(`\naccount: ${passed} passed`));
