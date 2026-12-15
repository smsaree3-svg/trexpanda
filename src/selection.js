'use strict';

/**
 * "Create snippet from selection": grab whatever text is selected in the app
 * the user is in, so it can become a new snippet.
 *
 * Windows has no system-wide right-click menu for selected text (each app owns
 * its own menu), so this runs from a global shortcut instead. We copy the
 * selection the same way the user would (Ctrl+C / Cmd+C), read it, and put the
 * user's clipboard back exactly as it was.
 *
 * Privacy: the selected text only ever goes to our own snippet editor. It is
 * never logged or sent anywhere.
 */

// Shortcut choices offered in Settings. Ctrl+Shift combos avoid Alt, because a
// lone Alt release after an Alt shortcut opens the menu bar in many Windows apps.
const HOTKEYS = ['CommandOrControl+Shift+Y', 'CommandOrControl+Shift+K', 'CommandOrControl+Shift+J'];
const DEFAULT_HOTKEY = HOTKEYS[0];

/** The accelerator to register for a settings value ('' / 'off' means none). */
function hotkeyFor(setting) {
  if (setting === undefined || setting === null) return DEFAULT_HOTKEY;
  if (setting === '' || setting === 'off') return '';
  return HOTKEYS.includes(setting) ? setting : DEFAULT_HOTKEY;
}

/** "Ctrl+Shift+Y" (Windows) / "⌘⇧Y" (Mac), for menus and hints. */
function hotkeyLabel(accel, platform) {
  if (!accel) return '';
  const parts = accel.split('+');
  if (platform === 'darwin') {
    const map = { CommandOrControl: '⌘', Shift: '⇧', Alt: '⌥', Control: '⌃' };
    return parts.map((p) => map[p] || p).join('');
  }
  return parts.map((p) => (p === 'CommandOrControl' ? 'Ctrl' : p)).join('+');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Copy the current selection and return { text, html } (both '' when nothing
 * was selected). The user's clipboard is restored before this returns.
 *
 * deps:
 *   clipboard      Electron clipboard (readText/readHTML/readImage/write/writeText/writeImage/clear)
 *   sendCopy()     async, presses Ctrl+C (Cmd+C on Mac)
 *   modifiersDown() -> boolean, true while the user still holds the shortcut's keys
 *                   (null when unknown, then we just wait a moment)
 *   fallbackCopy() optional async, a second way to copy, tried once when the first
 *                  copy gave nothing (macOS: System Events, when the synthetic
 *                  Cmd+C was dropped)
 *   wait(ms)       optional sleep, for tests
 */
async function captureSelection(deps) {
  const { clipboard, sendCopy } = deps;
  const wait = deps.wait || sleep;
  const modifiersDown = deps.modifiersDown || (() => null);

  // The shortcut fires while Ctrl+Shift are still held. Pressing Ctrl+C now
  // would send Ctrl+Shift+C (DevTools in browsers), so wait for the release.
  const known = modifiersDown();
  if (known === null) {
    await wait(250);
  } else {
    for (let t = 0; t < 1500 && modifiersDown(); t += 25) await wait(25);
  }

  const snap = snapshot(clipboard);
  try {
    // Empty the clipboard first so we can tell "copied nothing" from "copied".
    try { clipboard.clear(); } catch (_) {}
    await sendCopy();
    let got = await pollClipboard(clipboard, wait);
    if (!got && deps.fallbackCopy) {
      try { clipboard.clear(); } catch (_) {}
      try { await deps.fallbackCopy(); } catch (_) {}
      got = await pollClipboard(clipboard, wait);
    }
    return got || { text: '', html: '' };
  } finally {
    restore(clipboard, snap);
  }
}

/** Wait up to ~0.6 s for the copied text to land; null when nothing arrived. */
async function pollClipboard(clipboard, wait) {
  let text = '';
  let html = '';
  for (let t = 0; t < 600; t += 30) {
    await wait(30);
    try { text = clipboard.readText() || ''; } catch (_) { text = ''; }
    try { html = clipboard.readHTML() || ''; } catch (_) { html = ''; }
    if (text || html) break;
  }
  if (!text.trim() && !htmlHasContent(html)) return null;
  return { text, html };
}

/**
 * macOS: AppleScript that presses Cmd+C through System Events. Used only as a
 * fallback when our own synthetic keystroke did not copy anything. `keystroke
 * "c"` follows the keyboard layout, like the real shortcut does.
 */
const MAC_COPY_SCRIPT = 'tell application "System Events" to keystroke "c" using {command down}';

function htmlHasContent(html) {
  return !!String(html || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
}

function snapshot(clipboard) {
  const snap = { text: '', html: '', image: null };
  try { snap.text = clipboard.readText(); } catch (_) {}
  try { snap.html = clipboard.readHTML(); } catch (_) {}
  try { const img = clipboard.readImage(); if (img && !img.isEmpty()) snap.image = img; } catch (_) {}
  return snap;
}

function restore(clipboard, snap) {
  try {
    if (snap.image) clipboard.writeImage(snap.image);
    else if (snap.html) clipboard.write({ text: snap.text || '', html: snap.html });
    else if (snap.text) clipboard.writeText(snap.text);
    else clipboard.clear();
  } catch (_) {}
}

/** Text already on the clipboard (tray menu: "New snippet from copied text"). */
function readClipboard(clipboard) {
  let text = '';
  let html = '';
  try { text = clipboard.readText() || ''; } catch (_) {}
  try { html = clipboard.readHTML() || ''; } catch (_) {}
  if (!text.trim() && !htmlHasContent(html)) return { text: '', html: '' };
  return { text, html };
}

module.exports = { MAC_COPY_SCRIPT, HOTKEYS, DEFAULT_HOTKEY, hotkeyFor, hotkeyLabel, captureSelection, readClipboard, htmlHasContent };
