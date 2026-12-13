'use strict';

// Design system checks for the desktop windows (light/dark theme, plain-words
// UI, in-app dialogs). Static checks: the UI itself is exercised by screenshots.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Store } = require('../src/store');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
}
const read = (f) => fs.readFileSync(path.join(__dirname, '../src', f), 'utf8');
const index = read('renderer/index.html');
const renderer = read('renderer/renderer.js');
const support = read('renderer/support.js');
const main = read('main.js');

test('theme defaults to following the system', () => {
  const data = {};
  const store = new Store({ get: (k, d) => (k in data ? data[k] : d), set: (k, v) => { data[k] = v; } });
  assert.strictEqual(store.getSettings().theme, 'system');
  store.setSettings({ theme: 'dark' });
  assert.strictEqual(store.getSettings().theme, 'dark');
});

test('main process applies the theme to every window via nativeTheme', () => {
  assert(/function applyTheme\(theme\)[\s\S]*?nativeTheme\.themeSource/.test(main));
  assert(/applyTheme\(store\.getSettings\(\)\.theme\)/.test(main), 'applied at startup');
  assert(/if \(typeof s\.theme === 'string'\) applyTheme\(s\.theme\)/.test(main), 'applied on save');
});

test('every window has a light palette and a dark one', () => {
  for (const f of ['renderer/index.html', 'renderer/suggest.html', 'renderer/fill.html']) {
    const html = read(f);
    assert(html.includes('@media (prefers-color-scheme: dark)'), f + ' has a dark palette');
    assert(/--accent:\s*#007AFF/i.test(html), f + ' uses the single blue accent');
  }
});

test('the bundled Inter font files exist', () => {
  for (const f of ['inter-latin-wght-normal.woff2', 'inter-latin-ext-wght-normal.woff2', 'Inter-LICENSE.txt']) {
    assert(fs.existsSync(path.join(__dirname, '../src/renderer/fonts', f)), f);
  }
});

test('no browser confirm/alert pop-ups: in-app dialogs instead', () => {
  for (const [name, js] of [['renderer.js', renderer], ['support.js', support]]) {
    assert(!/window\.(confirm|alert)\(/.test(js), name + ' uses window.confirm/alert');
  }
  assert(index.includes('id="confirm"') && index.includes('id="toast"'));
});

test('no technical status words in the sidebar', () => {
  assert(!/keyboard hook|inject ✓|System status/.test(index + renderer));
});

test('on/off lives in Settings, not the sidebar; paused shows a calm banner', () => {
  assert(!index.includes('id="status-toggle"') && !index.includes('id="sb-status"'));
  assert(index.includes('id="set-enabled"') && /Trexpanda is on/.test(index));
  assert(/banner info[\s\S]{0,200}Trexpanda is paused/.test(renderer));
});

test('window shortcuts are wired and listed', () => {
  for (const k of ["k === 'n'", "k === 'f'", "k === ','", "e.key === 'F1'", "e.key === 'Escape'"]) assert(renderer.includes(k), k);
  for (const k of ['Ctrl+N', 'Ctrl+F', 'Ctrl+Enter', 'F1']) assert(index.includes(k), 'shortcut list shows ' + k);
});

test('snippet editor offers an Insert menu for tokens and fields', () => {
  for (const t of ['{date}', '{time}', '{datetime}', '$|']) assert(index.includes('data-insert="' + t + '"'), t);
  assert(index.includes('id="rt-insert-field"'));
  assert(/'\{\{' \+ name \+ '\}\}'/.test(renderer), 'fill-in field inserts {{name}}');
});

test('no menu bar on Windows; Check for updates in Settings and the tray', () => {
  assert(/if \(process\.platform !== 'darwin'\) \{ Menu\.setApplicationMenu\(null\)/.test(main));
  assert(/label: 'Check for updates…', click: \(\) => sendMenuAction\('check-updates'\)/.test(main), 'tray item');
  assert(main.includes("ipcMain.handle('check-updates'") && main.includes("ipcMain.handle('install-update'"));
  assert(index.includes('id="btn-check-updates"') && index.includes('id="btn-install-update"'));
});

test('update check compares versions correctly', () => {
  const m = main.match(/function isNewerVersion[\s\S]*?\n\}/)[0];
  const isNewerVersion = new Function(m + '; return isNewerVersion;')();
  assert.strictEqual(isNewerVersion('0.3.27', '0.3.26'), true);
  assert.strictEqual(isNewerVersion('0.3.26', '0.3.26'), false);
  assert.strictEqual(isNewerVersion('0.3.10', '0.3.9'), true);
  assert.strictEqual(isNewerVersion('v0.4.0', '0.3.99'), true);
  assert.strictEqual(isNewerVersion('0.3.25', '0.3.26'), false);
});

test('red is only for errors: plan reminders are info/warn; no "sync error" without a team source', () => {
  assert(!/default:\s*return \{ text: 'Sign in to start trial', cls: 'bad' \}/.test(renderer));
  assert(renderer.includes("banner.className = 'banner info'"));
  assert(index.includes('.banner.info'));
  assert(!main.includes("stats.lastSyncError = 'No team source configured.'"));
  assert(renderer.includes("if (!(state.settings && state.settings.teamSource))"));
});

test('snippets table fits the window: "Expands to" shrinks, Uses stays visible', () => {
  const html = read('renderer/index.html');
  assert.match(html, /td\.repl \{ width: 100%; max-width: 0; \}/);
  assert.doesNotMatch(html, /\.repl \{[^}]*max-width: 420px/);
});

test('support form: any description is accepted, a missing one is a nudge (not red)', () => {
  const js = read('renderer/support.js');
  assert.doesNotMatch(js, /description\.length < 5/);
  assert.match(js, /if \(!description\) \{ supMsg\('.*', 'warn'\)/);
  assert.match(read('renderer/index.html'), /\.pill\.warn \{/);
});

console.log(`\ndesign: ${passed} passed`);
