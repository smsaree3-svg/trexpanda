'use strict';

// The web admin console (docs/console-07661f9816/) and the "choose your emails" page (docs/emails/).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(name) { n++; console.log('  ok  ' + name); }

const js = read('docs/console-07661f9816/admin.js'), html = read('docs/console-07661f9816/index.html');
const ejs = read('docs/emails/emails.js'), ehtml = read('docs/emails/index.html');
for (const [name, src] of [['admin.js', js], ['emails.js', ejs], ['email-templates.js', read('docs/console-07661f9816/email-templates.js')]]) {
  new vm.Script(src, { filename: name });
}
ok('scripts parse');

// Every database function the pages call exists and is callable by signed-in admins (or anon for the email page).
const sql = read('supabase/billing.sql') + read('supabase/migrations/20261212_admin_console.sql');
const called = new Set([...js.matchAll(/rpc\('([a-z_]+)'/g)].map((m) => m[1]));
for (const f of called) {
  assert(new RegExp('create or replace function public\\.' + f + '\\(').test(sql), 'admin.js calls missing function ' + f);
  assert(new RegExp("(grant execute on function public\\." + f + "\\(|'public\\." + f + "\\()").test(sql), f + ' is never granted');
}
for (const f of [...ejs.matchAll(/rpc\('([a-z_]+)'/g)].map((m) => m[1])) {
  assert(/email_prefs_by_token|email_set_prefs_by_token/.test(f), 'emails page may only use the token functions, not ' + f);
}
ok(called.size + ' database functions used by the console exist and are granted');

// Every server action the console asks for exists in the function's rules.
const rules = read('supabase/functions/admin-actions/rules.mjs');
const acts = new Set([...js.matchAll(/act\('([a-z_]+)'/g)].map((m) => m[1]).concat([...js.matchAll(/data-[rd]="([a-z_]+)"/g)].map((m) => m[1])));
for (const a of acts) assert(new RegExp('\\b' + a + ':').test(rules), 'admin.js uses unknown action ' + a);
ok(acts.size + ' server actions used by the console are known to the function');

// Fixed element ids the script reads exist in the page.
const fixed = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const made = new Set([...js.matchAll(/id="([^"]+)"/g)].map((m) => m[1]).concat([...js.matchAll(/id="' \+ ?'?([a-z-]+)/g)].map((m) => m[1])));
for (const id of new Set([...js.matchAll(/\$\('([a-z0-9-]+)'\)/g)].map((m) => m[1]))) {
  assert(fixed.has(id) || made.has(id) || /^mg-e-/.test(id), 'admin.js reads #' + id + ' that nothing creates');
}
for (const id of new Set([...ejs.matchAll(/\$\('([a-z0-9-]+)'\)/g)].map((m) => m[1]))) assert(ehtml.includes('id="' + id + '"'), 'emails page lacks #' + id);
ok('element ids used by the scripts exist');

// Rule 1: no provider names where people can see them (visible text of both pages and the console's strings).
const visible = (s) => s.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ');
const strings = (s) => [...s.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '').matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]).filter((x) => !/^https:\/\/[a-z]+\.supabase\.co$/.test(x)).join(' ');
for (const [name, text] of [['admin page', visible(html)], ['emails page', visible(ehtml)], ['admin.js strings', strings(js)], ['emails.js strings', strings(ejs)]]) {
  assert(!/supabase|github|render\.com|azure|apps script/i.test(text), name + ' names a provider');
}
ok('no provider names in what people see');

// Safety: no secrets; untrusted text is escaped; the page is not indexed; no third-party scripts.
for (const s of [js, ejs, html, ehtml]) {
  assert(!/sb_secret_|service_role|eyJhbGci/.test(s), 'secret-looking value in a page');
  assert(!/<script[^>]+src="https?:/.test(s), 'third-party script');
}
assert(/noindex/.test(html) && /noindex/.test(ehtml));
assert(!/innerHTML\s*=\s*[a-z]+\.(body|description|title|steps)\b/.test(js), 'ticket text must go through esc()');
assert(/sessionStorage/.test(js) && !/localStorage/.test(js), 'the admin session stays in this tab only');
ok('no secrets or third-party scripts, not indexed, tab-only session');

// Admins are signed out 12 hours after signing in. Only a new sign-in restarts the clock; token refreshes and two-step keep it.
assert(/MAX_SESSION_MS = 12 \* 60 \* 60 \* 1000/.test(js), 'console must sign admins out after 12 hours');
assert(/grant_type=password[^\n]*\), true\);/.test(js), 'a password sign-in must start the 12-hour clock');
assert(/type: 'recovery'[^\n]*\), true\);/.test(js), 'a reset-code sign-in must start the 12-hour clock');
assert(/factors\/' \+ factorId \+ '\/verify'[^\n]*\}\)\);/.test(js), 'two-step must not restart the 12-hour clock');
assert(/if \(!session \|\| checkTimeout\(\)\)/.test(js), 'every server call checks the 12-hour limit');
assert(/if \(!checkTimeout\(\)\) route\(\);/.test(js), 'opening the page checks the 12-hour limit');
ok('admins are signed out 12 hours after signing in');

// Sign in with Google: a new sign-in (starts the 12-hour clock), read before the 12-hour check, and two-step still asked.
assert(/id="b-google"/.test(html), 'sign-in page has the Google button');
assert(/provider=google/.test(js), 'Google button goes to Google sign-in');
assert(/keep\(\{ access_token: q\.get\('access_token'\)[^;]*\}, true\);/.test(js), 'Google sign-in starts the 12-hour clock');
assert(/history\.replaceState\(null, '', location\.pathname\)/.test(js), 'the sign-in details are taken out of the address');
assert(/takeRedirect\(\);\s*if \(!checkTimeout\(\)\) route\(\);/.test(js), 'Google return is read before the 12-hour check and routing');
ok('Sign in with Google starts a fresh 12-hour sign-in');

console.log('admin page: ' + n + ' passed');

// The console has no guessable address: no docs/admin, and no public page links to it.
{
  const consoleDir = path.basename(path.dirname(path.join(root, 'docs/console-07661f9816/index.html')));
  assert(!fs.existsSync(path.join(root, 'docs/admin')), 'docs/admin must not exist (console lives at an unlisted address)');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === consoleDir ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]);
  for (const f of walk(path.join(root, 'docs')).filter((f) => /\.(html|js|xml|txt)$/.test(f))) {
    assert(!fs.readFileSync(f, 'utf8').includes(consoleDir), path.relative(root, f) + ' links to the admin console');
  }
  console.log('  ok  console address is unlisted');
}

// The two-step QR code shows whether the auth server sends plain SVG or a data: URL.
{
  const m = js.match(/function qrSrc\(q\) \{[\s\S]*?\n  \}/);
  assert(m, 'qrSrc missing');
  const qrSrc = new Function(m[0] + '; return qrSrc;')();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect fill="#000" width="1" height="1"/></svg>';
  assert.strictEqual(qrSrc(svg), 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
  assert(!/#/.test(qrSrc('data:image/svg+xml;utf-8,' + svg)), 'raw # in a data URL cuts the image');
  assert.strictEqual(qrSrc('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  console.log('  ok  two-step QR code works with plain SVG and data: URLs');
}

