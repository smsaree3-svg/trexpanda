// The suggestion popup must come back by itself after sleep, a screen change or
// a graphics-process restart (0.3.27: popup gone until the app was restarted).
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ': ' + e.message); }
}
const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');

test('a crashed popup window is replaced before use', () => {
  assert.match(main, /suggestWin\.webContents\.isCrashed\(\)\) resetSuggestWindow\(\)/);
  assert.match(main, /win\.webContents\.on\('render-process-gone'/);
});
test('popup is rebuilt after sleep, unlock and screen changes', () => {
  for (const ev of ["powerMonitor.on('resume'", "powerMonitor.on('unlock-screen'", "screen.on('display-added'",
    "screen.on('display-removed'", "screen.on('display-metrics-changed'"]) assert.ok(main.includes(ev + ', resetSuggestWindow)'), ev);
});
test('popup is rebuilt when the graphics process restarts', () => {
  assert.match(main, /d\.type === 'GPU'\)[^\n]*resetSuggestWindow\(\)/);
});
test('the watcher is started when the app is ready', () => {
  assert.match(main, /app\.whenReady\(\)\.then\(\(\) => \{\s*watchSuggestWindowHealth\(\);/);
});
test('an old window closing never clears the new one', () => {
  assert.match(main, /win\.on\('closed', \(\) => \{ if \(suggestWin === win\) suggestWin = null; \}\)/);
});
test('popup diagnostics never log typed or snippet text', () => {
  const fn = (main.match(/function popupDiag[\s\S]*?\n\}\n/) || [''])[0];
  assert.ok(fn, 'popupDiag exists');
  assert.ok(!/token|items\b|trigger|replacement|text/.test(fn.replace(/typed or snippet text/, '')), 'no text fields');
  assert.match(main, /popupDiag\('show', \{ rows: sugg\.items\.length, anchor: !!suggestAnchor \}\)/);
});
console.log(`Suggest window: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
