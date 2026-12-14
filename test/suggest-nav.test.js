'use strict';

// Keyboard navigation for the live suggestion popup ("/new" -> arrow -> Enter).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Expander } = require('../src/expander');
const { SuggestNav, isNavKey, registerNavBindings, NAV_KEYCODES, NAV_ACCELERATORS } = require('../src/suggest-nav');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
}
const items = (...t) => t.map((trigger) => ({ trigger }));

test('typing a prefix lists every matching macro, shortest first', () => {
  const eng = new Expander([
    { trigger: '/newnan', replacement: 'A whole paragraph for new nannies.' },
    { trigger: '/newsletter', replacement: 'Thanks for subscribing.' },
    { trigger: '/new', replacement: 'New!' },
    { trigger: '/refund', replacement: 'Refund text' },
  ]);
  for (const ch of '/ne') eng.onChar(ch);
  assert.deepStrictEqual(eng.suggestions(50).items.map((i) => i.trigger), ['/new', '/newnan', '/newsletter']);
});

test('works for any prefix symbol, not just "/"', () => {
  const eng = new Expander([
    { trigger: ';addr', replacement: 'a' }, { trigger: ';address2', replacement: 'b' },
    { trigger: ':sig', replacement: 'c' }, { trigger: '#thanks', replacement: 'd' }, { trigger: '/newnan', replacement: 'e' },
  ]);
  for (const [typed, want] of [[';ad', [';addr', ';address2']], [':s', [':sig']], ['#t', ['#thanks']]]) {
    eng.reset();
    for (const ch of typed) eng.onChar(ch);
    assert.deepStrictEqual(eng.suggestions(50).items.map((i) => i.trigger), want, typed);
  }
  // main.js shows the popup from the first character for any symbol-led token.
  const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  assert(main.includes('const startsWithSymbol = /^[^\\p{L}\\p{N}\\s]/u.test(token);'));
});

test('more than six matches are all available to scroll through', () => {
  const snippets = [];
  for (let i = 0; i < 12; i++) snippets.push({ trigger: '/m' + String(i).padStart(2, '0'), replacement: 'x' });
  const eng = new Expander(snippets);
  eng.onChar('/'); eng.onChar('m');
  assert.strictEqual(eng.suggestions(50).items.length, 12);
});

test('starts on the first match; Down and Up move and wrap', () => {
  const nav = new SuggestNav();
  assert.strictEqual(nav.set('/new', items('/new', '/newnan', '/newsletter')), 0);
  assert.strictEqual(nav.move(1), 1);
  assert.strictEqual(nav.current().trigger, '/newnan');
  assert.strictEqual(nav.move(1), 2);
  assert.strictEqual(nav.move(1), 0, 'Down on the last row wraps to the top');
  assert.strictEqual(nav.move(-1), 2, 'Up on the first row wraps to the bottom');
});

test('typing another character starts again from the best match', () => {
  const nav = new SuggestNav();
  nav.set('/ne', items('/new', '/newnan'));
  nav.move(1);
  assert.strictEqual(nav.set('/new', items('/new', '/newnan')), 0);
});

test('a refresh with the same token keeps the highlighted macro', () => {
  const nav = new SuggestNav();
  nav.set('/new', items('/new', '/newnan', '/newsletter'));
  nav.move(2);
  assert.strictEqual(nav.set('/new', items('/newnan', '/newsletter')), 1);
  assert.strictEqual(nav.current().trigger, '/newsletter');
});

test('mouse hover selects a row; out-of-range is ignored', () => {
  const nav = new SuggestNav();
  nav.set('/n', items('/a', '/b', '/c'));
  assert.strictEqual(nav.select(2), 2);
  assert.strictEqual(nav.select(9), 2);
  assert.strictEqual(nav.select(-1), 2);
});

test('empty list is safe', () => {
  const nav = new SuggestNav();
  nav.set('/zz', []);
  assert.strictEqual(nav.move(1), 0);
  assert.strictEqual(nav.current(), null);
  nav.set('/a', items('/a'));
  nav.clear();
  assert.strictEqual(nav.current(), null);
});

test('arrows, Enter, Tab and Esc are popup keys; shifted ones are not', () => {
  for (const k of Object.values(NAV_KEYCODES)) assert.strictEqual(isNavKey(k, false), true);
  assert.strictEqual(isNavKey(NAV_KEYCODES.Enter, true), false, 'Shift+Enter still reaches the app');
  assert.strictEqual(isNavKey(30 /* a */, false), false);
  assert.strictEqual(isNavKey(14 /* Backspace */, false), false);
});

test('main process registers the popup keys only while it is open', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  assert.deepStrictEqual(NAV_ACCELERATORS, { up: 'Up', down: 'Down', pick: ['Enter', 'Tab'], close: 'Escape' });
  assert(/function showSuggest[\s\S]*?registerNavKeys\(\)/.test(main), 'showSuggest registers the keys');
  assert(/function hideSuggest\(\) \{[^}]*?unregisterNavKeys\(\)/.test(main), 'hideSuggest releases the keys');
  assert(/navKeysActive && isNavKey\(e\.keycode, shiftDown, navKeysRegistered\)/.test(main), 'onKeyDown leaves only the popup keys we own alone');
  assert(main.includes("ipcMain.on('suggest-hover'"), 'hover IPC handled');
});

test('a key another program holds (Escape) no longer switches keyboard picking off', () => {
  const noop = () => {};
  const binds = [['Up', noop], ['Down', noop], ['Enter', noop], ['Tab', noop], ['Escape', noop]];
  const freed = [];
  const r = registerNavBindings(binds, (acc) => acc !== 'Escape', (acc) => freed.push(acc));
  assert.strictEqual(r.active, true);
  assert.deepStrictEqual([...r.registered], ['Up', 'Down', 'Enter', 'Tab']);
  assert.deepStrictEqual(freed, []);
  // Escape not owned: its keydown goes to the typing hook, which closes the popup
  assert.strictEqual(isNavKey(NAV_KEYCODES.Escape, false, r.registered), false);
  assert.strictEqual(isNavKey(NAV_KEYCODES.ArrowDown, false, r.registered), true);
  assert.strictEqual(isNavKey(NAV_KEYCODES.NumpadEnter, false, r.registered), true);
});

test('without Up, Down or Enter, keyboard picking stays off and nothing stays registered', () => {
  const noop = () => {};
  const binds = [['Up', noop], ['Down', noop], ['Enter', noop], ['Tab', noop], ['Escape', noop]];
  const freed = [];
  const r = registerNavBindings(binds, (acc) => acc !== 'Down', (acc) => freed.push(acc));
  assert.strictEqual(r.active, false);
  assert.strictEqual(r.missing, 'Down');
  assert.deepStrictEqual(freed, ['Up']);
});

test('updates follow the release channel even in test builds (0.3.27-test.N)', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  assert((main.match(/autoUpdater\.allowPrerelease = false/g) || []).length >= 2);
});

test('popup page and bridge support the highlighted row', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/suggest.html'), 'utf8');
  const pre = fs.readFileSync(path.join(__dirname, '../src/suggest-preload.js'), 'utf8');
  assert(html.includes('id="list"') && html.includes('id="foot"'));
  assert(html.includes('window.suggest.onActive(setActive)'));
  assert(pre.includes("'suggest-active'") && pre.includes("'suggest-hover'"));
});

console.log(`\nsuggest-nav: ${passed} passed`);
