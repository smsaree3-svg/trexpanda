'use strict';

// The suggestion popup opens under the text cursor (caret), not by the mouse.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { CaretLocator, parseCaretLine, placePopup, PS_SCRIPT } = require('../src/caret');

let passed = 0;
const pending = [];
function test(name, fn) {
  const run = async () => {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
  };
  pending.push(run);
}

const area = { x: 0, y: 0, width: 1920, height: 1040 };

test('parses helper replies; rejects junk and absurd sizes', () => {
  assert.deepStrictEqual(parseCaretLine('120 340 20 gui'), { x: 120, y: 340, h: 20, source: 'gui' });
  assert.deepStrictEqual(parseCaretLine('-1800 90 18 acc\r'), { x: -1800, y: 90, h: 18, source: 'acc' });
  assert.strictEqual(parseCaretLine(''), null);
  assert.strictEqual(parseCaretLine('0 0 0 gui'), null);
  assert.strictEqual(parseCaretLine('10 10 900 acc'), null);
  assert.strictEqual(parseCaretLine('hello'), null);
});

test('popup opens just under the caret, left-aligned with it', () => {
  // Notepad, caret at the top-left of the page (the reported bug).
  const p = placePopup({ anchor: { x: 140, y: 380, h: 20 }, mouse: { x: 980, y: 760 }, width: 440, height: 400, area });
  assert.deepStrictEqual(p, { x: 140, y: 406 });
});

test('near the bottom of the screen it flips above the caret line', () => {
  const p = placePopup({ anchor: { x: 300, y: 900, h: 20 }, mouse: { x: 0, y: 0 }, width: 440, height: 400, area });
  assert.deepStrictEqual(p, { x: 300, y: 494 });
});

test('near the right edge it stays on screen', () => {
  const p = placePopup({ anchor: { x: 1800, y: 100, h: 20 }, mouse: { x: 0, y: 0 }, width: 440, height: 300, area });
  assert.strictEqual(p.x, 1920 - 440 - 8);
});

test('without a caret it falls back to the mouse, as before', () => {
  const p = placePopup({ anchor: null, mouse: { x: 500, y: 300 }, width: 440, height: 300, area });
  assert.deepStrictEqual(p, { x: 514, y: 320 });
});

test('works on a second monitor to the left (negative coordinates)', () => {
  const left = { x: -1920, y: 0, width: 1920, height: 1040 };
  const p = placePopup({ anchor: { x: -1800, y: 90, h: 18 }, mouse: { x: 0, y: 0 }, width: 440, height: 300, area: left });
  assert.deepStrictEqual(p, { x: -1800, y: 114 });
});

// A fake PowerShell process speaking the helper's line protocol.
function fakeSpawn(replies, opts = {}) {
  const calls = [];
  const spawnFn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stdout.setEncoding = () => {};
    proc.stdin = new EventEmitter();
    proc.stdin.write = () => {
      const r = replies.shift();
      if (r !== undefined && !opts.silent) setImmediate(() => proc.stdout.emit('data', r + '\r\n'));
      return true;
    };
    proc.kill = () => proc.emit('exit', 0);
    setImmediate(() => proc.stdout.emit('data', 'ready\r\n'));
    return proc;
  };
  return { spawnFn, calls };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('only runs on Windows; elsewhere the answer is "unknown"', async () => {
  const f = fakeSpawn(['1 2 3 gui']);
  const loc = new CaretLocator({ platform: 'darwin', spawnFn: f.spawnFn });
  loc.start();
  assert.strictEqual(f.calls.length, 0);
  assert.strictEqual(await loc.query(), null);
});

test('starts a hidden PowerShell helper and answers caret queries', async () => {
  const f = fakeSpawn(['140 380 20 gui', '', '7 8 16 acc']);
  const loc = new CaretLocator({ platform: 'win32', spawnFn: f.spawnFn });
  loc.start();
  await tick();
  assert.strictEqual(f.calls[0].cmd, 'powershell.exe');
  assert.strictEqual(f.calls[0].options.windowsHide, true);
  assert(f.calls[0].args.includes('-EncodedCommand'));
  assert.deepStrictEqual(await loc.query(), { x: 140, y: 380, h: 20, source: 'gui' });
  assert.strictEqual(await loc.query(), null, 'empty reply = no caret found');
  assert.deepStrictEqual(await loc.query(), { x: 7, y: 8, h: 16, source: 'acc' });
});

test('a slow helper never holds the popup: times out to null', async () => {
  const f = fakeSpawn(['1 2 3 gui'], { silent: true });
  const loc = new CaretLocator({ platform: 'win32', spawnFn: f.spawnFn });
  loc.start();
  await tick();
  const t0 = Date.now();
  assert.strictEqual(await loc.query(30), null);
  assert(Date.now() - t0 < 500);
});

test('if the helper dies, queries resolve null and it is not respawned in a loop', async () => {
  const f = fakeSpawn([]);
  const loc = new CaretLocator({ platform: 'win32', spawnFn: f.spawnFn });
  loc.start();
  await tick();
  loc.proc.emit('exit', 1);
  assert.strictEqual(await loc.query(), null);
  loc.start();
  assert.strictEqual(f.calls.length, 1);
});

test('the helper script reads only the caret position and is DPI-aware', () => {
  assert(PS_SCRIPT.includes('GetGUIThreadInfo') && PS_SCRIPT.includes('accLocation'));
  assert(PS_SCRIPT.includes('SetProcessDpiAwarenessContext'));
  assert(!/accValue|accName|GetWindowText|WM_GETTEXT/.test(PS_SCRIPT), 'must not read any text');
  assert(/TypeDefinition @'\n/.test(PS_SCRIPT) && /\n'@\n/.test(PS_SCRIPT), 'literal here-string, no $ expansion');
});

test('main process anchors the popup at the caret when it opens', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  assert(/caret\.start\(\)/.test(main));
  assert(/async function showSuggest[\s\S]*?await caretAnchor\(\)/.test(main));
  assert(/placePopup\(\{ anchor: suggestAnchor/.test(main));
  assert(/screenToDipPoint/.test(main.slice(main.indexOf('async function caretAnchor'))), 'converts physical px to DIPs');
});

(async () => {
  for (const run of pending) await run();
  console.log(`\ncaret: ${passed} passed`);
})();
