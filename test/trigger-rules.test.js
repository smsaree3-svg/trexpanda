'use strict';

// "Dear Joey," + Enter inserted the ",,," snippet. Ordinary punctuation must not
// open the suggestion popup on its own, Enter must only pick a deliberate choice,
// and new triggers can't start with punctuation used in normal writing.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Expander } = require('../src/expander');
const { SuggestNav } = require('../src/suggest-nav');
const { WRITING_PUNCTUATION, shouldSuggest, enterPicks, triggerProblem } = require('../src/trigger-rules');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ': ' + e.message); }
}
const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'src', 'renderer', 'renderer.js'), 'utf8');
const popup = fs.readFileSync(path.join(root, 'src', 'renderer', 'suggest.html'), 'utf8');

test('a lone comma, full stop, ! or ? never opens the popup', () => {
  for (const t of [',', '.', '!', '?', '"', "'", ')', '…']) assert.strictEqual(shouldSuggest(t), false, t);
});
test('"Dear Joey," then a click and a comma does not offer ",,,"', () => {
  const eng = new Expander([{ trigger: ',,,', replacement: 'x' }, { trigger: ';addr', replacement: 'y' }]);
  for (const ch of 'Dear Joey') eng.onChar(ch);
  eng.reset(); // a click (or anything that breaks the typing context)
  eng.onChar(',');
  const s = eng.suggestions(50);
  assert.deepStrictEqual(s.items.map((i) => i.trigger), [',,,']); // the engine would match...
  assert.strictEqual(shouldSuggest(s.token), false);               // ...but the popup stays shut
});
test('"Joey," without a break never matches a comma trigger', () => {
  const eng = new Expander([{ trigger: ',,,', replacement: 'x' }]);
  let fired = null;
  for (const ch of 'Dear Joey,') fired = eng.onChar(ch) || fired;
  assert.strictEqual(fired, null);
  assert.strictEqual(eng.suggestions(50).items.length, 0);
});
test('two punctuation characters are deliberate: ",," still shows ",,,"', () => {
  assert.strictEqual(shouldSuggest(',,'), true);
  const eng = new Expander([{ trigger: ',,,', replacement: 'x' }]);
  eng.onChar(','); eng.onChar(',');
  assert.deepStrictEqual(eng.suggestions(50).items.map((i) => i.trigger), [',,,']);
});
test('existing ",,," still expands when typed in full', () => {
  const eng = new Expander([{ trigger: ',,,', replacement: 'x' }]);
  let r = null;
  for (const ch of ',,,') r = eng.onChar(ch) || r;
  assert.ok(r && r.trigger === ',,,');
});
test('deliberate prefixes still open from the first character; words need two', () => {
  for (const t of [';', '/', '#', ':', '@']) assert.strictEqual(shouldSuggest(t), true, t);
  assert.strictEqual(shouldSuggest('a'), false);
  assert.strictEqual(shouldSuggest('ad'), true);
  assert.strictEqual(shouldSuggest(''), false);
});
test('Enter picks only after 2+ characters or an arrow press', () => {
  assert.strictEqual(enterPicks(';', false), false);
  assert.strictEqual(enterPicks(';a', false), true);
  assert.strictEqual(enterPicks(';', true), true);
  assert.strictEqual(enterPicks('', false), false);
});
test('the arrow-moved flag is cleared when the typed token changes', () => {
  const nav = new SuggestNav();
  nav.set(';', [{ trigger: ';a' }, { trigger: ';b' }]);
  assert.strictEqual(nav.moved, false);
  nav.move(1);
  assert.strictEqual(nav.moved, true);
  nav.set(';', [{ trigger: ';a' }, { trigger: ';b' }]); // same token refreshed (e.g. sync)
  assert.strictEqual(nav.moved, true);
  nav.set(';a', [{ trigger: ';a' }]);
  assert.strictEqual(nav.moved, false);
  nav.move(1); nav.clear();
  assert.strictEqual(nav.moved, false);
});
test('main.js registers Enter only through syncEnterKey, never with the other popup keys', () => {
  assert.match(main, /require\('\.\/trigger-rules'\)/);
  assert.match(main, /NAV_ACCELERATORS\.pick\.filter\(\(acc\) => acc !== 'Enter'\)/);
  assert.match(main, /const want = enterPicks\(suggestNav\.token, suggestNav\.moved\);/);
  assert.match(main, /registerNavKeys\(\);\s*syncEnterKey\(\);/);
  assert.ok(!/function shouldSuggest/.test(main), 'old shouldSuggest removed from main.js');
});
test('popup footer says Tab until Enter would insert', () => {
  assert.match(popup, /\(enter \? 'Enter' : 'Tab'\)/);
});
test('new triggers cannot start with writing punctuation', () => {
  assert.ok(triggerProblem(',,,'));
  assert.ok(triggerProblem('.sig'));
  assert.match(triggerProblem(',sig'), /like ;sig\./);
  assert.strictEqual(triggerProblem(';addr'), '');
  assert.strictEqual(triggerProblem('/new'), '');
  assert.strictEqual(triggerProblem('addr'), '');
});
test('an existing ",,," can still be saved unchanged', () => {
  assert.strictEqual(triggerProblem(',,,', ',,,'), '');
  assert.ok(triggerProblem(',,,,', ',,,'));
});
test('the snippet editor uses the same punctuation list', () => {
  const m = renderer.match(/const WRITING_PUNCTUATION = '((?:[^'\\]|\\.)*)';/);
  assert.ok(m, 'renderer defines WRITING_PUNCTUATION');
  assert.strictEqual(m[1].replace(/\\'/g, "'"), WRITING_PUNCTUATION);
  assert.match(renderer, /WRITING_PUNCTUATION\.includes\(trigger\[0\]\) && trigger !== String\(priorTrigger/);
});
console.log(`Trigger rules: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
