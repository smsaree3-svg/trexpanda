// "Check for updates" must never stay on "Checking..." (Mac, 0.3.28).
const fs = require('fs');
const path = require('path');
const assert = require('assert');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ': ' + e.message); }
}
const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
const ren = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'renderer.js'), 'utf8');
test('the update check gives up after a time limit', () => {
  assert.match(main, /const UPDATE_CHECK_TIMEOUT_MS = 30 \* 1000;/);
  assert.match(main, /Promise\.race\(\[updateCheckInFlight, timeout\]\)/);
});
test('a timed-out check reports an error and clears the in-flight check', () => {
  const fn = (main.match(/async function checkForUpdatesNow[\s\S]*?\n\}\n/) || [''])[0];
  assert.match(fn, /catch \(err\) \{\s*return \{ status: 'error'/);
  assert.match(fn, /finally \{\s*updateCheckInFlight = null;/);
});
test('the button always comes back, even if the call fails', () => {
  assert.match(ren, /catch \(_\) \{ r = \{ status: 'error' \}; \}\s*finally \{ b\.disabled = false; b\.textContent = 'Check for updates'; \}/);
});
console.log(`Update check: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
