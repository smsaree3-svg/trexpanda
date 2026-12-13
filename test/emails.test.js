'use strict';

// Trexpanda emails (docs/console-07661f9816/email-templates.js) and the copies that must match it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const T = require('../docs/console-07661f9816/email-templates.js');
let n = 0;
function ok(name) { n++; console.log('  ok  ' + name); }

// 1. The sender runs exactly the templates the console previews.
assert.strictEqual(fs.readFileSync(path.join(root, 'automation/apps-script/Templates.js'), 'utf8'),
  fs.readFileSync(path.join(root, 'docs/console-07661f9816/email-templates.js'), 'utf8'),
  'automation/apps-script/Templates.js must be a copy of docs/console-07661f9816/email-templates.js');
ok('Apps Script templates are identical to the console\'s');

// 2. The sign-in templates in git are up to date.
const { files, dir } = require('../scripts/build-auth-templates.js');
for (const [name, body] of Object.entries(files())) {
  assert.strictEqual(fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n'), body, name + ' is out of date: run node scripts/build-auth-templates.js');
}
const auth = T.authTemplates();
assert(auth['reset-password'].html.includes('{{ .SiteURL }}/reset-password/?token_hash={{ .TokenHash }}&amp;type=recovery'), 'reset link must keep the token-hash flow');
// Sign-up and delete account use a 6-digit code typed into the app, never a link.
assert(auth['confirm-signup'].html.includes('{{ .Token }}') && !auth['confirm-signup'].html.includes('{{ .ConfirmationURL }}'), 'sign-up email sends a code, not a link');
for (const k of ['confirm-signup', 'reset-password', 'reauthentication', 'magic-link']) {
  // FilesBolt layout: code in the subject, big code box, "15 minutes, once", warning panel, help footer.
  assert(/This code works for 15 minutes and can only be used once\./.test(auth[k].html), k + ': 15 minutes, once');
  assert(/^Your Trexpanda [a-z -]+ code: \{\{ \.Token \}\}$/.test(auth[k].subject), k + ': code in the subject');
  assert(auth[k].html.includes('letter-spacing:10px'), k + ': big spaced code');
  assert(auth[k].html.includes('Didn\'t ask for this?') && auth[k].html.includes('Never share this code.'), k + ': warning panel');
  assert(auth[k].html.includes('Need help? <a href="https://trexpanda.com/support/"'), k + ': footer');
  assert(!/#DC2626|#B91C1C|#FEE2E2|#EF4444/i.test(auth[k].html), k + ': no red (red is only for errors)');
}
assert(auth['reset-password'].html.includes('{{ .Token }}') && /15 minutes/.test(auth['reset-password'].html), 'reset code: 15 minutes');
assert(auth['magic-link'].html.includes('{{ .Token }}'), 'delete-account code email');
assert(auth.reauthentication.html.includes('{{ .Token }}'));
assert(auth['change-email'].html.includes('{{ .NewEmail }}'));
ok('sign-in templates generated and carry the right placeholders');

// 3. Every queued kind renders, with subject, html, text and a known sender.
const QUEUED = ['welcome', 'trial_5_days', 'trial_last_day', 'monthly_summary', 'coupon_active', 'password_changed', 'friend_request',
  'email_changed_old', 'email_changed_new', 'ticket_received', 'ticket_reply', 'ticket_alert', 'newsletter'];
const sql = ['20261212_admin_console.sql', '20261214_friend_request_email.sql']
  .map((f) => fs.readFileSync(path.join(root, 'supabase/migrations', f), 'utf8')).join('\n');
for (const k of QUEUED) {
  assert(T.kinds.includes(k), 'missing template ' + k);
  assert(sql.includes("'" + k + "'"), 'the database never queues ' + k);
}
for (const k of T.kinds) {
  const r = T.render(k, JSON.parse(JSON.stringify(T.samples[k] || {})));
  assert(r.subject && r.subject.length < 200, k + ' subject');
  assert(/^<!DOCTYPE html>/.test(r.html) && r.html.includes('max-width:440px') && r.html.includes('#F2F3F5'), k + ' uses the shared card');
  assert(r.html.includes('https://trexpanda.com/icon.png'), k + ' has the logo');
  assert(r.text.length > 40 && !/<[a-z]/i.test(r.text), k + ' plain text');
  assert(['noreply', 'support', 'updates', 'internal'].includes(r.from), k + ' sender');
  assert(!/supabase|render\.com|azure|github/i.test(r.html + r.text + r.subject), k + ' names a provider');
}
ok(T.kinds.length + ' emails render with the shared card, logo, plain text and sender');

// 4. Marketing-type emails carry a choose-your-emails link; account mail doesn't need it.
for (const k of ['trial_5_days', 'trial_last_day', 'monthly_summary', 'newsletter']) {
  const r = T.render(k, JSON.parse(JSON.stringify(T.samples[k])));
  assert(r.unsubscribe && r.html.includes('trexpanda.com/emails/?t=sample') && r.text.includes('/emails/?t=sample'), k + ' unsubscribe');
}
ok('trial, monthly and newsletter emails have an unsubscribe link');

// 5. Everything from the database or an admin is escaped.
const evil = '<script>alert(1)</script>"><img src=x onerror=alert(1)>';
for (const [k, d] of [
  ['ticket_reply', { first_name: evil, payload: { ref: 'TX-AAAAAA', title: evil, body: evil + '\n\n' + evil } }],
  ['ticket_received', { first_name: evil, payload: { ref: evil, title: evil } }],
  ['email_changed_old', { payload: { old_email: evil, new_email: evil, at: 'x' } }],
  ['coupon_active', { payload: { code: evil } }],
  ['newsletter', { first_name: evil, campaign_subject: evil, campaign_body: evil + ' {first_name}' }],
  ['ticket_alert', { payload: { ref: evil, title: evil, channel: evil } }],
]) {
  const r = T.render(k, d);
  assert(!/<script|<img src=x/i.test(r.html), k + ' did not escape');
}
ok('names, titles, codes and admin text are HTML-escaped');

// 6. Content checks.
let r = T.render('newsletter', { first_name: 'Ana', payload: { test: true }, campaign_subject: 'Hi {first_name}', campaign_body: 'Hello {first_name}\n\nSecond' });
assert(r.subject === '[Test] Hi Ana' && r.html.includes('Hello Ana') && r.from === 'updates');
r = T.render('monthly_summary', { payload: { month: 'May 2027', expansions: 10, saved_chars: 1750, total_expansions: 10, total_saved_chars: 1750 } });
assert(/about 10 minutes saved/.test(r.subject), r.subject);   // 1750 chars / 5 / 35 wpm = 10 min
r = T.render('ticket_reply', T.samples.ticket_reply);
assert(r.text.includes('Trexpanda support · Ticket TX-7KQ2MX') && /\[TX-7KQ2MX\]/.test(r.subject), 'reply footer + ref let replies thread');
assert.throws(() => T.render('nope', {}));
ok('placeholders, time saved, ticket threading, unknown kinds refused');

// 7. The sender script holds no secrets and reads them from Script properties.
const code = fs.readFileSync(path.join(root, 'automation/apps-script/Code.js'), 'utf8');
assert(!/eyJ[A-Za-z0-9_-]{20,}|sb_secret_|service_role"/.test(code) && code.includes("prop_('SERVICE_KEY')"));
ok('Apps Script keeps the key in Script properties');

console.log('emails: ' + n + ' passed');
