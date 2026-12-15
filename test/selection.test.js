'use strict';

// "Create snippet from selection": copy the selection, hand it to the editor,
// and always give the user their clipboard back untouched.
const assert = require('assert');
const sel = require('../src/selection');

function fakeClipboard(init) {
  const c = { text: init.text || '', html: init.html || '', image: init.image || null, writes: 0 };
  return {
    state: c,
    readText: () => c.text,
    readHTML: () => c.html,
    readImage: () => (c.image ? { isEmpty: () => false, id: c.image } : { isEmpty: () => true }),
    writeText: (t) => { c.text = t; c.html = ''; c.image = null; c.writes++; },
    write: (o) => { c.text = o.text || ''; c.html = o.html || ''; c.image = null; c.writes++; },
    writeImage: (img) => { c.image = img.id; c.text = ''; c.html = ''; c.writes++; },
    clear: () => { c.text = ''; c.html = ''; c.image = null; },
  };
}
const noWait = () => Promise.resolve();
let n = 0;
async function t(name, fn) { await fn(); n++; console.log('  ok  ' + name); }

(async () => {
  await t('copies the selected text and restores the old clipboard', async () => {
    const cb = fakeClipboard({ text: 'old stuff' });
    const out = await sel.captureSelection({ clipboard: cb, wait: noWait, modifiersDown: () => false,
      sendCopy: async () => { cb.state.text = 'Hello,\nThanks for reaching out.'; } });
    assert.strictEqual(out.text, 'Hello,\nThanks for reaching out.');
    assert.strictEqual(cb.state.text, 'old stuff');
  });

  await t('keeps rich text (HTML) from the selection', async () => {
    const cb = fakeClipboard({ text: 'x' });
    const out = await sel.captureSelection({ clipboard: cb, wait: noWait, modifiersDown: () => false,
      sendCopy: async () => { cb.state.text = 'Bold'; cb.state.html = '<b>Bold</b>'; } });
    assert.strictEqual(out.html, '<b>Bold</b>');
    assert.strictEqual(cb.state.text, 'x');
    assert.strictEqual(cb.state.html, '');
  });

  await t('nothing selected returns empty and leaves the clipboard as it was', async () => {
    const cb = fakeClipboard({ text: 'keep me', html: '<i>keep me</i>' });
    const out = await sel.captureSelection({ clipboard: cb, wait: noWait, modifiersDown: () => false, sendCopy: async () => {} });
    assert.deepStrictEqual(out, { text: '', html: '' });
    assert.strictEqual(cb.state.text, 'keep me');
    assert.strictEqual(cb.state.html, '<i>keep me</i>');
  });

  await t('tries the fallback copy once when the first copy gave nothing (macOS)', async () => {
    const cb = fakeClipboard({ text: 'old' });
    let fallbacks = 0;
    const out = await sel.captureSelection({ clipboard: cb, wait: noWait, modifiersDown: () => false,
      sendCopy: async () => {}, fallbackCopy: async () => { fallbacks++; cb.state.text = 'Selected on Mac'; } });
    assert.strictEqual(out.text, 'Selected on Mac');
    assert.strictEqual(fallbacks, 1);
    assert.strictEqual(cb.state.text, 'old');
  });

  await t('skips the fallback copy when the first copy worked', async () => {
    const cb = fakeClipboard({});
    let fallbacks = 0;
    await sel.captureSelection({ clipboard: cb, wait: noWait, modifiersDown: () => false,
      sendCopy: async () => { cb.state.text = 'ok'; }, fallbackCopy: async () => { fallbacks++; } });
    assert.strictEqual(fallbacks, 0);
  });

  await t('macOS: checks Accessibility, falls back to System Events, and is entitled to', async () => {
    const fs = require('fs'); const path = require('path');
    const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
    const fn = main.slice(main.indexOf('async function createSnippetFromSelection'), main.indexOf('function createSnippetFromClipboard'));
    assert.ok(/darwin' && !macAccessibilityTrusted\(false\)/.test(fn), 'asks for Accessibility first');
    assert.ok(/fallbackCopy: process.platform === 'darwin' \? macSystemEventsCopy/.test(fn));
    assert.ok(/System Events/.test(sel.MAC_COPY_SCRIPT) && /command down/.test(sel.MAC_COPY_SCRIPT));
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
    const ent = fs.readFileSync(path.join(__dirname, '..', pkg.build.mac.entitlements), 'utf8');
    assert.ok(ent.includes('com.apple.security.automation.apple-events'));
    assert.ok(ent.includes('com.apple.security.cs.allow-jit'));
  });

  await t('the shortcut closes Settings so the new snippet is not hidden behind it', async () => {
    const r = require('fs').readFileSync(require('path').join(__dirname, '../src/renderer/renderer.js'), 'utf8');
    const h = r.slice(r.indexOf('window.api.onPrefillSnippet'));
    assert.ok(h.indexOf('closeSettings()') > 0 && h.indexOf('closeSettings()') < h.indexOf('openEditor(-1)'));
  });

  await t('restores a copied image', async () => {
    const cb = fakeClipboard({ image: 'IMG1' });
    await sel.captureSelection({ clipboard: cb, wait: noWait, modifiersDown: () => false,
      sendCopy: async () => { cb.state.text = 'abc'; } });
    assert.strictEqual(cb.state.image, 'IMG1');
  });

  await t('waits for the shortcut keys to be released before copying', async () => {
    const cb = fakeClipboard({});
    let held = 3; let copiedWhileHeld = null;
    await sel.captureSelection({ clipboard: cb, wait: noWait, modifiersDown: () => held-- > 0,
      sendCopy: async () => { copiedWhileHeld = held > 0; cb.state.text = 'a'; } });
    assert.strictEqual(copiedWhileHeld, false);
  });

  await t('does not wait forever if a key release was missed', async () => {
    const cb = fakeClipboard({});
    let waits = 0;
    const out = await sel.captureSelection({ clipboard: cb, wait: async () => { waits++; }, modifiersDown: () => true,
      sendCopy: async () => { cb.state.text = 'a'; } });
    assert.strictEqual(out.text, 'a');
    assert(waits < 100, 'bounded wait');
  });

  await t('still restores the clipboard when copying throws', async () => {
    const cb = fakeClipboard({ text: 'safe' });
    await assert.rejects(sel.captureSelection({ clipboard: cb, wait: noWait, modifiersDown: () => false,
      sendCopy: async () => { cb.state.text = 'partial'; throw new Error('boom'); } }));
    assert.strictEqual(cb.state.text, 'safe');
  });

  await t('shortcut setting: default, off, and unknown values', async () => {
    assert.strictEqual(sel.hotkeyFor(undefined), 'CommandOrControl+Shift+Y');
    assert.strictEqual(sel.hotkeyFor('off'), '');
    assert.strictEqual(sel.hotkeyFor('CommandOrControl+Shift+K'), 'CommandOrControl+Shift+K');
    assert.strictEqual(sel.hotkeyFor('Alt+F4'), 'CommandOrControl+Shift+Y');
    assert.strictEqual(sel.hotkeyLabel('CommandOrControl+Shift+Y', 'win32'), 'Ctrl+Shift+Y');
    assert.strictEqual(sel.hotkeyLabel('CommandOrControl+Shift+Y', 'darwin'), '⌘⇧Y');
  });

  await t('tray "New snippet from copied text" reads the clipboard', async () => {
    assert.strictEqual(sel.readClipboard(fakeClipboard({ text: 'hi' })).text, 'hi');
    assert.deepStrictEqual(sel.readClipboard(fakeClipboard({ text: '   ' })), { text: '', html: '' });
  });

  await t('settings offer exactly the supported shortcuts', async () => {
    const html = require('fs').readFileSync(require('path').join(__dirname, '../src/renderer/index.html'), 'utf8');
    const opts = [...html.matchAll(/<select id="set-hotkey">([\s\S]*?)<\/select>/g)][0][1];
    const values = [...opts.matchAll(/value="([^"]+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(values, [...sel.HOTKEYS, 'off']);
  });

  console.log(`\nselection: ${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
