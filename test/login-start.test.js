// At computer sign-in Trexpanda runs in the tray only; no window opens.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { startedAtLogin } = require('../src/login-start');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ': ' + e.message); }
}

test('Windows login item (--hidden) starts quietly', () => {
  assert.strictEqual(startedAtLogin({ argv: ['Trexpanda.exe', '--hidden'], platform: 'win32' }), true);
});
test('Windows: opening the app yourself shows the window', () => {
  assert.strictEqual(startedAtLogin({ argv: ['Trexpanda.exe'], platform: 'win32', uptimeSec: 10 }), false);
});
test('Mac: older login items report wasOpenedAtLogin', () => {
  assert.strictEqual(startedAtLogin({ platform: 'darwin', loginItem: { wasOpenedAtLogin: true } }), true);
});
test('Mac 13+: login item on and just signed in counts as a login start', () => {
  assert.strictEqual(startedAtLogin({ platform: 'darwin', loginItem: { openAtLogin: true }, uptimeSec: 40 }), true);
});
test('Mac: opened later, or login item off, shows the window', () => {
  assert.strictEqual(startedAtLogin({ platform: 'darwin', loginItem: { openAtLogin: true }, uptimeSec: 3600 }), false);
  assert.strictEqual(startedAtLogin({ platform: 'darwin', loginItem: { openAtLogin: false }, uptimeSec: 40 }), false);
});
test('main.js registers the login item with --hidden and skips the window at login', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  assert.match(main, /setLoginItemSettings\(\{ openAtLogin: !!enabled, openAsHidden: true, args: \['--hidden'\] \}\)/);
  assert.match(main, /require\('\.\/login-start'\)\.startedAtLogin/);
  assert.match(main, /else if \(!startedAtLogin\) createWindow\(\);/);
});

console.log(`Login start: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
