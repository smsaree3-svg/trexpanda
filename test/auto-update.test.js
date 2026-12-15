// Silent background updates: when they install, the setting, the installer
// box, no UAC prompt, and coming back hidden in the tray.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const au = require('../src/auto-update');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ': ' + e.message); }
}
const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const nsh = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
const store = fs.readFileSync(path.join(root, 'src', 'store.js'), 'utf8');

const idle = { pending: '0.3.28', autoUpdate: true, silentOk: true, systemIdleSec: 11 * 60, msSinceKey: 11 * 60 * 1000, windowFocused: false };

test('setting is on by default and only off when turned off', () => {
  assert.strictEqual(au.autoUpdateEnabled({}), true);
  assert.strictEqual(au.autoUpdateEnabled(undefined), true);
  assert.strictEqual(au.autoUpdateEnabled({ autoUpdate: true }), true);
  assert.strictEqual(au.autoUpdateEnabled({ autoUpdate: false }), false);
  assert.match(store, /autoUpdate: true,/);
});
test('installs when the whole computer has been idle 10 minutes', () => {
  assert.strictEqual(au.shouldInstallNow(idle), true);
});
test('never installs while someone is typing or using the mouse', () => {
  assert.strictEqual(au.shouldInstallNow({ ...idle, systemIdleSec: 30 }), false, 'mouse/keys in use elsewhere');
  assert.strictEqual(au.shouldInstallNow({ ...idle, msSinceKey: 60 * 1000 }), false, 'typed a minute ago');
  assert.strictEqual(au.shouldInstallNow({ ...idle, windowFocused: true }), false, 'Trexpanda window in use');
});
test('nothing to install, setting off, or would need admin rights: no silent install', () => {
  assert.strictEqual(au.shouldInstallNow({ ...idle, pending: null }), false);
  assert.strictEqual(au.shouldInstallNow({ ...idle, autoUpdate: false }), false);
  assert.strictEqual(au.shouldInstallNow({ ...idle, silentOk: false }), false);
});
test('unknown system idle time falls back to the key timer', () => {
  assert.strictEqual(au.shouldInstallNow({ ...idle, systemIdleSec: -1 }), true);
  assert.strictEqual(au.shouldInstallNow({ ...idle, systemIdleSec: -1, msSinceKey: 1000 }), false);
});
test('updater options: off means no background download and no install on quit', () => {
  assert.deepStrictEqual(au.updaterOptions(true, true), { autoDownload: true, autoInstallOnAppQuit: true });
  assert.deepStrictEqual(au.updaterOptions(false, true), { autoDownload: false, autoInstallOnAppQuit: false });
  assert.deepStrictEqual(au.updaterOptions(true, false), { autoDownload: true, autoInstallOnAppQuit: false }, 'protected folder: no UAC on quit');
});
test('silent install only where the app folder is writable (no UAC)', () => {
  const ok = { accessSync: () => {} };
  const denied = { accessSync: () => { throw new Error('EACCES'); } };
  assert.strictEqual(au.canInstallSilently('C:\\Users\\a\\AppData\\Local\\Programs\\Trexpanda\\Trexpanda.exe', 'win32', ok), true);
  assert.strictEqual(au.canInstallSilently('C:\\Program Files\\Trexpanda\\Trexpanda.exe', 'win32', denied), false);
  assert.strictEqual(au.canInstallSilently('/Applications/Trexpanda.app/x', 'darwin', denied), true);
});
test('comes back hidden in the tray only after a recent idle install with no window open', () => {
  const now = 1_000_000_000;
  assert.strictEqual(au.startHiddenAfterUpdate(au.relaunchFlag(true, now), now + 20000), true);
  assert.strictEqual(au.startHiddenAfterUpdate(au.relaunchFlag(false, now), now + 20000), false);
  assert.strictEqual(au.startHiddenAfterUpdate(au.relaunchFlag(true, now), now + au.RELAUNCH_FLAG_MAX_AGE_MS + 1), false, 'stale flag');
  assert.strictEqual(au.startHiddenAfterUpdate(null, now), false);
});
test('main process wires it up: idle install hidden, flag read once at start, setting applied on save', () => {
  assert.match(main, /installUpdateNow\(\{ hidden: true \}\)/);
  assert.match(main, /powerMonitor\.getSystemIdleTime\(\)/);
  assert.match(main, /startHiddenAfterUpdate\(store\.backend\.get\('updateRelaunch'/);
  assert.match(main, /store\.backend\.set\('updateRelaunch', null\)/);
  assert.match(main, /if \(typeof s\.autoUpdate === 'boolean'\) applyAutoUpdateSetting\(\)/);
  assert.match(main, /if \(!autoUpdater\.autoDownload\) autoUpdater\.downloadUpdate\(\)/, 'manual check still downloads when off');
  assert.ok(!/autoUpdater\.autoDownload = true/.test(main), 'no hard-coded background download');
});
test('Settings toggle and installer box', () => {
  assert.match(html, /id="set-autoupdate"/);
  assert.match(html, /Keep Trexpanda up to date automatically/);
  assert.match(nsh, /FileWrite \$0 "autoUpdate=1\$\\r\$\\n"/);
  assert.match(nsh, /FileWrite \$0 "autoUpdate=0\$\\r\$\\n"/);
});
test('installer never asks for admin rights during an automatic update', () => {
  assert.match(nsh, /\$\{if\} \$R1 == 2\s*\n\s*\$\{andIf\} \$trexUpdating == 0/);
  assert.match(nsh, /\$\{if\} \$\{isUpdated\}[\s\S]*?StrCpy \$trexUpdating 1/);
});

test('Check for updates gives up after 30 s instead of staying on "Checking…"', () => {
  assert.match(main, /withTimeout\(autoUpdater\.checkForUpdates\(\), UPDATE_CHECK_TIMEOUT_MS\)/);
  assert.match(main, /const UPDATE_CHECK_TIMEOUT_MS = 30 \* 1000;/);
  assert.match(main, /finally \{\s*updateCheckInFlight = null;/, 'a stuck check is not reused');
});

// Run the real withTimeout from main.js.
const src = main.match(/function withTimeout\(p, ms\) \{[\s\S]*?\n\}/)[0];
const withTimeout = new Function(src + '; return withTimeout;')();
(async () => {
  let ok = 0;
  try { await withTimeout(new Promise(() => {}), 20); } catch (e) { if (/timed out/.test(e.message)) ok++; }
  if (await withTimeout(Promise.resolve(7), 1000) === 7) ok++;
  if (ok === 2) { passed++; console.log('  ok  withTimeout rejects a check that never answers, passes a quick one'); }
  else { failed++; console.log('  FAIL withTimeout'); }
  console.log(`Auto-update: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
