'use strict';

// Two-step sign-in (authenticator app / TOTP) in CloudService, with a fake
// Supabase client. No network, no Electron.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { CloudService } = require('../src/cloud/index');

let passed = 0;
const pending = [];
function test(name, fn) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log('  ok  ' + name); },
    (e) => { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }));
}

function fakeClient({ factors = [], level = { currentLevel: 'aal1', nextLevel: 'aal1' }, verifyError = null } = {}) {
  const calls = { verify: [], unenroll: [], enroll: [], refresh: 0, profile: 0 };
  const client = {
    calls,
    from: () => { const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { username: 'harshil', display_name: 'Harshil' } }),
      insert: async () => { calls.profile++; return { error: null }; }, upsert: async () => { calls.profile++; return { error: null }; } }; return q; },
    rpc: async () => ({ data: null, error: null }),
    auth: {
      getSession: async () => ({ data: { session: { user: { id: 'u1', email: 'h@example.com', user_metadata: {} } } } }),
      getUser: async () => ({ data: { user: { id: 'u1', user_metadata: {} } } }),
      signInWithPassword: async () => ({ data: { user: { id: 'u1', user_metadata: { username: 'harshil' } } }, error: null }),
      refreshSession: async () => { calls.refresh++; return {}; },
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({ data: level, error: null }),
        listFactors: async () => ({ data: { all: factors, totp: factors.filter((f) => f.factor_type === 'totp') }, error: null }),
        enroll: async (opts) => { calls.enroll.push(opts); return { data: { id: 'new-f', totp: { qr_code: 'data:image/svg+xml;utf-8,<svg/>', secret: 'ABCDEFGHIJKLMNOP' } }, error: null }; },
        challengeAndVerify: async (opts) => { calls.verify.push(opts); return { data: {}, error: verifyError }; },
        unenroll: async (opts) => { calls.unenroll.push(opts); return { data: {}, error: null }; },
      },
    },
  };
  return client;
}

function service(client) {
  const mem = {};
  const svc = new CloudService({ get: (k, d) => (k in mem ? mem[k] : d), set: (k, v) => { mem[k] = v; } });
  svc.client = client;
  svc._requireClient = () => client;
  svc.configured = () => true;
  return svc;
}

const verified = { id: 'f1', factor_type: 'totp', status: 'verified' };

test('without two-step, status is signed in and twoStep is off', async () => {
  const st = await service(fakeClient()).status();
  assert.strictEqual(st.signedIn, true);
  assert.strictEqual(st.twoStep, false);
});

test('with two-step on, a password sign-in is not "signed in" until the code', async () => {
  const c = fakeClient({ factors: [verified], level: { currentLevel: 'aal1', nextLevel: 'aal2' } });
  const svc = service(c);
  const r = await svc.signIn({ email: 'h@example.com', password: 'x' });
  assert.deepStrictEqual(r, { ok: true, needsTwoStep: true });
  assert.strictEqual(c.calls.profile, 0, 'profile is not touched before the code');
  const st = await svc.status();
  assert.strictEqual(st.signedIn, false);
  assert.strictEqual(st.needsTwoStep, true);
  assert.strictEqual(st.user.email, 'h@example.com');
});

test('after the code (aal2) the account is signed in with twoStep on', async () => {
  const st = await service(fakeClient({ factors: [verified], level: { currentLevel: 'aal2', nextLevel: 'aal2' } })).status();
  assert.strictEqual(st.signedIn, true);
  assert.strictEqual(st.twoStep, true);
});

test('twoStepVerify checks the code against the verified factor', async () => {
  const c = fakeClient({ factors: [verified] });
  await service(c).twoStepVerify(' 123 456 ');
  assert.deepStrictEqual(c.calls.verify, [{ factorId: 'f1', code: '123456' }]);
});

test('codes must be 6 digits; a wrong code gets a plain-words error', async () => {
  await assert.rejects(service(fakeClient({ factors: [verified] })).twoStepVerify('12345'), /6-digit code/);
  const c = fakeClient({ factors: [verified], verifyError: { message: 'Invalid TOTP code entered' } });
  await assert.rejects(service(c).twoStepVerify('000000'), /didn't work/);
});

test('setup returns a QR code and key, clearing an unfinished earlier setup', async () => {
  const c = fakeClient({ factors: [{ id: 'old', factor_type: 'totp', status: 'unverified' }] });
  const r = await service(c).twoStepStart();
  assert.deepStrictEqual(c.calls.unenroll, [{ factorId: 'old' }]);
  assert.strictEqual(c.calls.enroll[0].factorType, 'totp');
  assert.strictEqual(c.calls.enroll[0].issuer, 'Trexpanda');
  assert.deepStrictEqual(r, { factorId: 'new-f', qr: 'data:image/svg+xml;utf-8,<svg/>', secret: 'ABCDEFGHIJKLMNOP' });
});

test('setup refuses when two-step is already on', async () => {
  await assert.rejects(service(fakeClient({ factors: [verified] })).twoStepStart(), /already on/);
});

test('confirming setup verifies the first code', async () => {
  const c = fakeClient();
  await service(c).twoStepConfirm('new-f', '654321');
  assert.deepStrictEqual(c.calls.verify, [{ factorId: 'new-f', code: '654321' }]);
});

test('turning off needs a valid code, then removes the factor', async () => {
  const c = fakeClient({ factors: [verified], level: { currentLevel: 'aal2', nextLevel: 'aal2' } });
  await service(c).twoStepDisable('111222');
  assert.deepStrictEqual(c.calls.verify, [{ factorId: 'f1', code: '111222' }]);
  assert.deepStrictEqual(c.calls.unenroll, [{ factorId: 'f1' }]);
  const bad = fakeClient({ factors: [verified], verifyError: { message: 'Invalid TOTP code' } });
  await assert.rejects(service(bad).twoStepDisable('111222'));
  assert.deepStrictEqual(bad.calls.unenroll, [], 'nothing removed after a wrong code');
});

test('if support reset two-step meanwhile, verifying lets the user in', async () => {
  const c = fakeClient({ factors: [] });
  assert.deepStrictEqual(await service(c).twoStepVerify('123456'), { ok: true });
});

test('the app shows the code step and the Two-step card', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  for (const id of ['twostep-panel', 'ts-code', 'btn-ts-verify', 'twostep-card', 'ts-qr', 'ts-secret', 'btn-ts-on', 'btn-ts-off']) {
    assert(html.includes('id="' + id + '"'), id);
  }
});

Promise.all(pending).then(() => console.log(`\ntwo-step: ${passed} passed`));
