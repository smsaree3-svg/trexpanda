'use strict';

// Who may run the admin console's server actions (supabase/functions/admin-actions/rules.mjs).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

(async () => {
  const { deny, discountParams, jwtClaims, toMinor, ACTIONS } = await import('../supabase/functions/admin-actions/rules.mjs');
  const admin = { id: 'a1', aal: 'aal2', role: 'admin' };
  const sup = { id: 's1', aal: 'aal2', role: 'super' };
  const user = { id: 'u1', role: null };
  const cases = [
    ['admin with two-step lists payments', 'payments_list', admin, null, null],
    ['admin without two-step', 'payments_list', Object.assign({}, admin, { aal: 'aal1' }), null, 'Two-step sign-in is required for admin tools.'],
    ['not an admin', 'payments_list', { id: 'x', aal: 'aal2', role: null }, null, 'Not authorized.'],
    ['nobody signed in', 'payments_list', null, null, 'Not authorized.'],
    ['unknown action', 'drop_database', sup, null, 'Unknown action.'],
    ['admin deactivates a user', 'account_deactivate', admin, user, null],
    ['account action without a target', 'account_deactivate', admin, null, 'Pick an account.'],
    ['plain admin deletes an account', 'account_delete', admin, user, 'Only the super admin can do this.'],
    ['super deletes an account', 'account_delete', sup, user, null],
    ['admin deactivates the super admin', 'account_deactivate', admin, { id: 's1', role: 'super' }, "The super admin account can't be changed here."],
    ['admin turns off the super admin\'s two-step', 'account_reset_two_step', admin, { id: 's1', role: 'super' }, "The super admin account can't be changed here."],
    ['admin deactivates themself', 'account_deactivate', admin, { id: 'a1', role: 'admin' }, "You can't do this to your own account."],
    ['admin sends a reset link to the super admin', 'account_send_reset', admin, { id: 's1', role: 'super' }, null],
  ];
  for (const [name, action, caller, target, want] of cases) {
    assert.strictEqual(deny(action, caller, target), want, name);
    console.log('  ok  ' + name + (want ? ' → refused' : ' → allowed'));
  }
  assert(Object.keys(ACTIONS).every((k) => /^[a-z_]+$/.test(k)));

  const tok = 'x.' + Buffer.from(JSON.stringify({ sub: 'u', aal: 'aal2' })).toString('base64url') + '.y';
  assert.deepStrictEqual(jwtClaims(tok), { sub: 'u', aal: 'aal2' });
  assert.deepStrictEqual(jwtClaims('garbage'), {});
  console.log('  ok  reads JWT claims, garbage gives none');

  assert.strictEqual(toMinor('4.99'), 499);
  assert.strictEqual(toMinor(''), null);
  assert(Number.isNaN(toMinor('-3')));
  let d = discountParams({ code: 'launch20', percent_off: 20, duration: 'repeating', months: 3, max_redemptions: 100, first_time: true });
  assert(d.ok && d.coupon.percent_off === 20 && d.coupon.duration_in_months === 3 && d.promo.code === 'LAUNCH20' && d.promo.restrictions.first_time_transaction);
  d = discountParams({ code: 'FIVE', amount_off: '5', duration: 'once' });
  assert(d.ok && d.coupon.amount_off === 500 && d.coupon.currency === 'usd');
  assert(!discountParams({ code: 'x', percent_off: 10 }).ok);
  assert(!discountParams({ code: 'GOOD', percent_off: 150 }).ok);
  assert(!discountParams({ code: 'GOOD' }).ok);
  assert(!discountParams({ code: 'GOOD', percent_off: 10, expires_at: '2001-01-01' }).ok);
  console.log('  ok  discount code form validation');

  // The deployed single file carries exactly these rules.
  const { build } = require('../scripts/inline-admin-rules.js');
  const file = path.join(__dirname, '../supabase/functions/admin-actions/index.ts');
  const idx = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); // Windows checkouts use CRLF
  assert.strictEqual(build(idx), idx, 'admin-actions/index.ts is out of date: run node scripts/inline-admin-rules.js');
  assert(!/from '\.\.\/_shared|from '\.\/rules/.test(idx), 'admin-actions must stay one file');
  console.log('  ok  the deployed function uses exactly the tested rules');
  console.log('admin-actions: ' + (cases.length + 3) + ' passed');
})().catch((e) => { console.error(e); process.exit(1); });
