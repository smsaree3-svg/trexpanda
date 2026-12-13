'use strict';

/**
 * Keyboard navigation state for the live suggestion popup (pure, no Electron).
 *
 * Type "/new" and the popup lists every snippet whose trigger starts with it.
 * Up/Down move the highlighted row (wrapping at the ends), Enter or Tab inserts
 * the highlighted snippet, Escape closes the popup. main.js owns the OS keys;
 * this class only tracks which row is highlighted so it can be unit-tested.
 */

// uiohook-napi keycodes for the keys the popup takes over while it is open.
const NAV_KEYCODES = {
  ArrowUp: 57416,   // 0xE048
  ArrowDown: 57424, // 0xE050
  Enter: 28,
  NumpadEnter: 3612, // 0x0E1C
  Tab: 15,
  Escape: 1,
};
const NAV_KEYCODE_SET = new Set(Object.values(NAV_KEYCODES));

// Electron accelerators registered (as global shortcuts) while the popup is open.
// A registered global shortcut is consumed by the OS, so the arrow does not also
// move the caret in the app the user is typing in, and Enter does not add a new
// line there. They are released as soon as the popup hides.
const NAV_ACCELERATORS = { up: 'Up', down: 'Down', pick: ['Enter', 'Tab'], close: 'Escape' };

class SuggestNav {
  constructor() {
    this.token = '';
    this.items = [];
    this.index = 0;
  }

  /**
   * Replace the list. When the typed token is unchanged (for example the list was
   * refreshed after a library sync) the same trigger stays highlighted; a new
   * token starts again from the best (first) match.
   */
  set(token, items) {
    const list = Array.isArray(items) ? items : [];
    const prev = this.current();
    let index = 0;
    if (token === this.token && prev) {
      const keep = list.findIndex((it) => it && it.trigger === prev.trigger);
      if (keep !== -1) index = keep;
    }
    this.token = token || '';
    this.items = list;
    this.index = list.length ? index : 0;
    return this.index;
  }

  /** Move the highlight by delta rows, wrapping around the ends. */
  move(delta) {
    const n = this.items.length;
    if (!n) return 0;
    this.index = (((this.index + delta) % n) + n) % n;
    return this.index;
  }

  /** Highlight a specific row (e.g. on mouse hover). Out-of-range is ignored. */
  select(i) {
    if (Number.isInteger(i) && i >= 0 && i < this.items.length) this.index = i;
    return this.index;
  }

  /** The highlighted item, or null when the list is empty. */
  current() {
    return this.items.length ? this.items[this.index] || null : null;
  }

  clear() {
    this.token = '';
    this.items = [];
    this.index = 0;
  }
}

/**
 * True when a raw keydown should be left to the popup's global shortcuts instead
 * of resetting the typing buffer. Shifted keys (Shift+Enter, Shift+Tab) are not
 * taken over, so they still reach the app and break the typing context as before.
 */
function isNavKey(keycode, shiftDown) {
  return !shiftDown && NAV_KEYCODE_SET.has(keycode);
}

module.exports = { SuggestNav, isNavKey, NAV_KEYCODES, NAV_ACCELERATORS };
