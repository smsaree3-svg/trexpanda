'use strict';

const { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut, nativeTheme, clipboard, nativeImage, shell, dialog, screen, Notification, systemPreferences, powerMonitor } = require('electron');
const autoUpdate = require('./auto-update');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { exec } = require('child_process');

const { Expander } = require('./expander');
const { takeInstallerChoices } = require('./installer-choices');
const { Store, mergeSnippetsForSync, planSnippetPull, buildSnippetSyncCache, combineUsage, safeFileName, genSnippetId, addsNewSnippets } = require('./store');
const { charFor, isShortcutChord, K, CAPS_LOCK } = require('./keymap');
const selection = require('./selection');
const shellInt = require('./shell-integration');
const inject = require('./inject');
const { SuggestNav, isNavKey, registerNavBindings, NAV_ACCELERATORS } = require('./suggest-nav');
const { shouldSuggest, enterPicks } = require('./trigger-rules');
const { CaretLocator, placePopup } = require('./caret');
const { fetchTeamLibrary, writeTeamLibrary } = require('./sync');
const { CloudService } = require('./cloud');
const entitlements = require('./entitlements');
const { ErrorMonitor } = require('./support/monitor');
const { redact } = require('./support/redact');
const { ticketMarkdown, claudePrompt } = require('./support/markdown');

// electron-store and uiohook are loaded lazily/defensively so a build issue in
// one native module doesn't take down the whole app.
let ElectronStore = null;
try { ElectronStore = require('electron-store'); } catch (_) {}
let uIOhook = null;
let uiohookError = null;
try { ({ uIOhook } = require('uiohook-napi')); } catch (err) { uiohookError = err; }

let store, expander, tray, win;
let suggestWin = null; // live autocomplete popup
const suggestNav = new SuggestNav(); // highlighted row in the popup
const caret = new CaretLocator(); // where the text cursor is (Windows)
let suggestAnchor = null; // caret rect (DIPs) the open popup is anchored to
let suggestSeq = 0;       // bumps on every show/hide so a stale caret lookup is dropped
let navKeysActive = false; // Up/Down/Enter/Tab/Esc are routed to the popup
let navKeysRegistered = new Set(); // the popup keys we actually own right now
let fillWin = null;    // fill-in fields prompt (modal-ish, focusable)
let fillResolve = null; // resolver for the in-flight fill prompt, if any
let cloud = null;
let storeBackend = null;
let planRaw = null; // last-known RAW entitlement snapshot (see currentPlan)
let hookRunning = false;
let syncTimer = null;
let cloudSyncTimer = null;
let remoteUsage = []; // other devices' usage rows (cloud)
let usagePushTimer = null;
let stats = {
  expansionsThisSession: 0,
  lastSyncAt: null,
  lastSyncError: null,
  lastCloudSyncAt: null,
  lastCloudSyncError: null,
};

// Shift / Caps Lock tracking for the global hook.
const SHIFT_CODES = new Set([42, 54]);
let shiftDown = false;
// Modifier keys the user is holding right now (uiohook keycodes), so "Create
// snippet from selection" can wait for the shortcut keys to be released.
const MODIFIER_CODES = new Set([29, 3613, 42, 54, 56, 3640, 3675, 3676]);
const heldModifiers = new Set();
let capsOn = false;
// True while WE are injecting keystrokes (Backspaces + paste). The global hook
// also captures our synthetic events; without this guard those re-enter
// onKeyDown, corrupt the buffer, and can pop spurious suggestions or re-fire.
let injecting = false;
// True while the fill-in prompt window is open and focused. The user is typing
// values INTO our own window, so those keystrokes must not reach the engine.
let prompting = false;

// ---------------------------------------------------------------------------
// Automatic error monitor (support center). Significant errors from the main
// process, the windows, insertions and cloud calls are grouped by fingerprint
// and sent, redacted, as support incidents. Users can switch this off in Settings.
const monitor = new ErrorMonitor({
  send: async (batch) => {
    if (!cloud || !cloud.configured()) throw new Error('cloud not configured');
    return cloud.supportReportIncidents(batch);
  },
  enabled: () => !store || store.getSettings().sendErrorReports !== false,
  meta: { app_version: app.getVersion(), platform: { win32: 'windows', darwin: 'mac' }[process.platform] || process.platform,
          os: process.platform + ' ' + os.release() + ' ' + process.arch },
});
process.on('uncaughtException', (err) => { console.error('Uncaught exception:', err); monitor.captureError('main', err); });
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
  monitor.captureError('main', reason instanceof Error ? reason : new Error(String(reason)));
});
app.on('render-process-gone', (_e, wc, details) => {
  if (details && details.reason !== 'clean-exit') {
    monitor.capture({ kind: 'crash', message: 'Window process gone: ' + details.reason, context: { exitCode: details.exitCode } });
  }
});
app.on('child-process-gone', (_e, details) => {
  if (details && !['clean-exit', 'killed'].includes(details.reason)) {
    monitor.capture({ kind: 'crash', message: details.type + ' process gone: ' + details.reason, context: { exitCode: details.exitCode } });
  }
});

// ---------------------------------------------------------------------------

function initStore() {
  const backend = ElectronStore
    ? new ElectronStore({ name: 'trexpanda' })
    : memoryBackend();
  storeBackend = backend;
  store = new Store(backend);
}

// Fallback backend if electron-store is unavailable (keeps app usable).
function memoryBackend() {
  const data = {};
  return {
    get: (k, d) => (k in data ? data[k] : d),
    set: (k, v) => { data[k] = v; },
  };
}

function rebuildEngine() {
  const snippets = store.effectiveSnippets();
  if (!expander) expander = new Expander(snippets);
  else expander.setSnippets(snippets);
}

// ---------------------------------------------------------------------------
// Plan / entitlement (Free vs Pro)
// ---------------------------------------------------------------------------

/**
 * The current access descriptor, computed fresh against the clock from the
 * last-known RAW snapshot (trial is time-based, so it must be recomputed rather
 * than cached). Signed-out / unknown until the first cloud resolve.
 */
function currentPlan() {
  const raw = planRaw || store.getPlanRaw();
  if (!raw) return entitlements.unknown();
  return entitlements.computeAccess({ ...raw, now: Date.now(), freeUsesToday: store.getDailyUsage().count });
}

/**
 * Refresh the RAW entitlement snapshot from the cloud and cache it. On an
 * offline/cloud hiccup, keeps the last-known snapshot (still recomputed with the
 * current clock, so a paid user keeps access and a trial can still lapse).
 */
async function resolveEntitlement() {
  try {
    if (cloud && cloud.configured()) {
      const st = await cloud.status();
      if (st && st.signedIn) {
        planRaw = await cloud.getEntitlement();
        store.setPlanRaw(planRaw);
        await reconcileFreeUsage(); // sync the account-linked daily counter
        syncPersonal().catch(() => {}); // pull this account's snippets on sign-in
        pushState();
        return currentPlan();
      }
    }
    // Cloud off or signed out — nothing is unlocked.
    planRaw = { signedIn: false };
    store.setPlanRaw(planRaw);
  } catch (_) {
    const cached = store.getPlanRaw();
    if (cached) planRaw = cached; // keep last-known; recomputed with current time
  }
  pushState();
  return currentPlan();
}

/**
 * Reconcile the account-linked free-tier counter with the server: adopt the
 * server's authoritative count (catches usage from another device or a cleared
 * local store), then flush any uses this device made offline. Best-effort; an
 * error just leaves the local buffer to flush on the next sync.
 */
async function reconcileFreeUsage() {
  if (!cloud || !cloud.configured()) return;
  try {
    const server = await cloud.getFreeUsage();
    store.setServerUsage(server);
    const delta = store.pendingFreeDelta();
    if (delta > 0) {
      const updated = await cloud.bumpFreeUsage(delta);
      store.setServerUsage(updated);
    }
  } catch (_) { /* offline or transient, retry on next resolve */ }
}

// ---------------------------------------------------------------------------
// Global keyboard hook
// ---------------------------------------------------------------------------

let hookWired = false;

// macOS: reading keystrokes system-wide and typing snippets both need the
// Accessibility permission. Without it the hook "starts" but receives nothing,
// so check first, ask once (system prompt + open the settings pane), and start
// the hook automatically the moment the user switches Trexpanda on there.
let macTrusted = process.platform !== 'darwin';
let macTrustPoll = null;
let macPrompted = false;

function macAccessibilityTrusted(prompt) {
  if (process.platform !== 'darwin') return true;
  try { return systemPreferences.isTrustedAccessibilityClient(!!prompt); } catch (_) { return false; }
}

function openMacAccessibilitySettings() {
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility').catch(() => {});
}

function ensureMacAccessibility() {
  macTrusted = macAccessibilityTrusted(false);
  if (macTrusted) return true;
  if (!macPrompted) {
    macPrompted = true;
    macAccessibilityTrusted(true); // system "would like to control this computer" prompt
    openMacAccessibilitySettings();
    try {
      new Notification({ title: 'Allow Trexpanda in Accessibility',
        body: 'System Settings → Privacy & Security → Accessibility: switch Trexpanda on. Expansion starts automatically.' }).show();
    } catch (_) {}
  }
  if (!macTrustPoll) {
    macTrustPoll = setInterval(() => {
      if (!macAccessibilityTrusted(false)) return;
      clearInterval(macTrustPoll); macTrustPoll = null;
      macTrusted = true;
      uiohookError = null;
      if (store.getSettings().enabled) { stopHook(); startHook(); }
      pushState();
    }, 1500);
  }
  pushState();
  return false;
}

function startHook() {
  if (!uIOhook || hookRunning) return;
  if (!ensureMacAccessibility()) return;
  // Attach listeners ONCE: re-adding them on every Off/On toggle made each key
  // count twice, so no trigger could ever match.
  if (!hookWired) {
    uIOhook.on('keydown', onKeyDown);
    uIOhook.on('keyup', onKeyUp);
    uIOhook.on('mousedown', onMouseDown);
    hookWired = true;
  }
  try {
    uIOhook.start();
    hookRunning = true;
  } catch (e) {
    // e.g. macOS Accessibility not granted yet: report it, keep the app running.
    uiohookError = e;
    pushState();
  }
}

// A click elsewhere means the typing context is gone — reset the buffer and
// dismiss the suggestion popup. Clicks that land inside the popup are ignored
// here so the renderer can handle the selection.
function onMouseDown(e) {
  if (suggestWin && !suggestWin.isDestroyed() && suggestWin.isVisible()) {
    const b = suggestWin.getBounds();
    // uiohook reports PHYSICAL pixels on Windows, while window bounds are in DIPs.
    // Without converting, on a scaled display (125%/150%) a click on the popup
    // looked like a click elsewhere: the buffer was reset before the pick, so
    // the typed partial trigger was never deleted.
    let p = e ? { x: e.x, y: e.y } : null;
    if (p && process.platform === 'win32' && typeof screen.screenToDipPoint === 'function') {
      try { p = screen.screenToDipPoint(p); } catch (_) {}
    }
    if (p && p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height) {
      return; // inside the popup — let the click become a selection
    }
  }
  expander.reset();
  hideSuggest();
}

function stopHook() {
  if (!uIOhook || !hookRunning) return;
  try { uIOhook.stop(); } catch (_) {}
  hookRunning = false;
}

/** Start or stop the OS keyboard hook to match the current enabled setting. */
function reconcileHook() {
  if (store.getSettings().enabled) startHook();
  else stopHook();
}

function onKeyUp(e) {
  if (MODIFIER_CODES.has(e.keycode)) heldModifiers.delete(e.keycode);
  if (SHIFT_CODES.has(e.keycode)) shiftDown = false;
}

async function onKeyDown(e) {
  lastKeyAt = Date.now();
  if (MODIFIER_CODES.has(e.keycode)) heldModifiers.add(e.keycode);
  // Ignore the synthetic keystrokes we inject during an expansion so they don't
  // re-enter the engine and corrupt the buffer / re-fire triggers.
  if (injecting) return;
  // While the fill-in prompt is open, the user is typing into OUR window; never
  // feed those keystrokes to the engine.
  if (prompting) return;

  const settings = store.getSettings();
  if (!settings.enabled) return;

  // Track modifier/lock state even while gated, so it's correct the moment
  // access resumes. Caps Lock toggles on each keydown of the Caps key.
  if (SHIFT_CODES.has(e.keycode)) { shiftDown = true; return; }
  if (e.keycode === CAPS_LOCK) { capsOn = !capsOn; return; }

  // Expansion is gated on access: unlimited while trialing/paid, and after the
  // trial it drops to the metered free tier (a few expansions per day). Blocked
  // only when signed out or the day's free allowance is spent.
  const plan = currentPlan();
  if (!plan.hasAccess) return;

  // Ctrl/Alt/Cmd chords are shortcuts, not typing (Ctrl+C, Cmd+V, Ctrl+Backspace
  // deletes a word...). Feeding them to the engine let shortcuts "type" a
  // trigger and fire an expansion; treat them as a context break instead.
  if (isShortcutChord(e)) { expander.reset(); hideSuggest(); return; }

  // While the popup is open, Up/Down/Enter/Tab/Esc belong to it: the global
  // shortcuts registered in registerNavKeys() handle them (and stop them from
  // reaching the app). Don't treat them as a context break here.
  if (navKeysActive && isNavKey(e.keycode, shiftDown, navKeysRegistered)) return;

  // Keys that break/adjust the typing context.
  if (e.keycode === K.Backspace) { expander.onBackspace(); refreshSuggestions(settings); return; }
  if (e.keycode === K.Enter || e.keycode === K.Tab || e.keycode === K.Escape) {
    expander.reset();
    hideSuggest();
    return;
  }

  const ch = charFor(e.keycode, shiftDown, capsOn);
  if (ch == null) { expander.reset(); hideSuggest(); return; }

  const action = expander.onChar(ch);
  if (!action) { refreshSuggestions(settings); return; }

  // Expansion matched — inject the replacement.
  hideSuggest();
  if (!inject.available()) return;

  // Fill-in fields: if the snippet has `{{field}}` placeholders, ask the user for
  // their values first, then re-render the template with them. A snippet with no
  // fields takes the fast path unchanged.
  let finalAction = action;
  if (action.fields && action.fields.length) {
    const values = await promptFields(action);
    if (values == null) return; // user cancelled; leave the typed trigger in place
    const rendered = expander.render(action.template, values);
    finalAction = Object.assign({}, action, {
      replacement: rendered.text,
      caretBack: rendered.caretBack,
      html: action.html ? expander.renderHtml(action.template, values) : null,
    });
  }

  // Count the free-tier use BEFORE the async injection so a burst of fast
  // expansions can't all read the pre-bump count and slip past the daily cap.
  if (plan.state === 'expired') store.bumpDailyUsage();
  injecting = true;
  const injectStarted = Date.now();
  const injectMode = finalAction.attachment ? 'attachment' : finalAction.html ? 'html' : 'text';
  try {
    if (finalAction.attachment) {
      await expandAttachment(finalAction);
    } else if (finalAction.html) {
      await inject.expandHtml(finalAction, clipboard);
    } else {
      await inject.expand(finalAction, clipboard);
    }
    stats.expansionsThisSession++;
    recordExpansion(finalAction);
    pushState();
    if (Date.now() - injectStarted > 2500) {
      monitor.capture({ kind: 'perf', message: 'Slow snippet insertion (' + injectMode + ') over 2.5 seconds',
        context: { mode: injectMode, ms: Date.now() - injectStarted } });
    }
  } catch (err) {
    console.error('Injection failed:', err);
    // Never the snippet text: only what failed and how.
    monitor.captureError('inject', err, { mode: injectMode });
  } finally {
    // Keep the guard a hair longer to swallow trailing synthetic key events.
    setTimeout(() => { injecting = false; }, 30);
  }
}

/**
 * Expand a snippet that carries an image or file attachment.
 *  - image: place the image on the clipboard and paste it inline.
 *  - file:  write it to a temp file and copy that file onto the OS clipboard so
 *           it can be pasted as an attachment (email, chat, file dialogs).
 * Any accompanying replacement text is pasted first.
 */
async function expandAttachment(action) {
  const att = action.attachment;
  // Snapshot ALL clipboard flavors once and restore after (overlap-safe).
  inject.beginExpansion(clipboard);
  try {
    // Delete the typed trigger first.
    await inject.pressBackspaces(action.backspaces);
    await delay(40);

    // The image/file goes FIRST, then the text. Chat apps (WhatsApp, Slack,
    // Teams, Telegram) open a preview with a caption box when an image or file
    // is pasted, so the text then lands as its caption — the same result the
    // phone apps give. Everywhere else the text simply follows the image.
    //
    // Each paste gets time for the target app to actually READ the clipboard
    // before it is replaced: apps consume Cmd/Ctrl+V asynchronously, and the old
    // 60 ms gap meant the image overwrote the text before it was pasted, so the
    // text (or part of it) went missing.
    const buffer = Buffer.from(att.data, 'base64');
    let pastedAttachment = false;
    if (att.type === 'image') {
      const img = nativeImage.createFromBuffer(buffer);
      if (!img.isEmpty()) {
        clipboard.writeImage(img);
        await delay(60);
        await inject.paste();
        pastedAttachment = true;
      }
    } else {
      // Write to a stable temp path and copy the FILE to the clipboard.
      const dir = path.join(os.tmpdir(), 'trexpanda');
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
      // Never trust the stored name: it can come from a friend's shared library.
      const filePath = path.join(dir, safeFileName(att.name));
      fs.writeFileSync(filePath, buffer);
      const copied = await copyFileToClipboard(filePath);
      if (copied) {
        await delay(80);
        await inject.paste();
        pastedAttachment = true;
      } else {
        // Fallback: paste the file path as text so the user still gets something.
        clipboard.writeText(filePath);
        await delay(40);
        await inject.paste();
        await delay(400);
      }
    }

    if (action.replacement) {
      // Let the app take the image/file and open its preview/caption box.
      if (pastedAttachment) await delay(900);
      clipboard.writeText(action.replacement);
      await delay(60);
      await inject.paste();
    }
  } finally {
    // Restore the user's previous clipboard only once the last paste has been read.
    inject.endExpansion(clipboard, 600);
  }
}

function combinedUsage() {
  try { return combineUsage(store.getUsageStats(), remoteUsage, store.getDeviceId()); }
  catch (_) { return store.getUsageStats(); }
}

/** Upload this device's usage and fetch the other devices', so counts and time saved add up everywhere. */
async function syncUsage() {
  if (!cloud || !cloud.configured()) return;
  try {
    const st = await cloud.status();
    if (!st || !st.signedIn) { remoteUsage = []; return; }
    const u = store.getUsageStats();
    await cloud.pushUsage({ deviceId: store.getDeviceId(), platform: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : process.platform, byKey: u.byKey, totals: u.totals });
    remoteUsage = await cloud.pullUsage();
    pushState();
  } catch (err) {
    console.error('Usage sync failed:', err.message || err);
  }
}

/** Push usage shortly after expansions (batched, so typing bursts make one request). */
function scheduleUsagePush() {
  if (usagePushTimer) return;
  usagePushTimer = setTimeout(() => { usagePushTimer = null; syncUsage(); }, 60 * 1000);
}

/** Count a use of the snippet behind `action` and the characters it saved. */
function recordExpansion(action) {
  try {
    const trig = String(action.trigger || '');
    const lc = trig.toLowerCase();
    const own = (store.getPersonal() || []).find((x) => x && x.trigger && x.trigger.toLowerCase() === lc);
    const key = own && own.id ? own.id : 't:' + trig;
    const typed = Number(action.backspaces) || trig.length;
    const out = String(action.replacement || '').length;
    store.recordUse(key, typed, out);
    scheduleUsagePush();
  } catch (err) {
    console.error('Usage stats not recorded:', err);
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Put an actual file on the OS clipboard (so paste attaches the file). */
function copyFileToClipboard(filePath) {
  return new Promise((resolve) => {
    // No shell: arguments are passed directly, and the path travels as an
    // argument / environment variable, never spliced into a command string.
    const { execFile } = require('child_process');
    if (process.platform === 'darwin') {
      execFile('osascript', [
        '-e', 'on run argv',
        '-e', 'set the clipboard to POSIX file (item 1 of argv)',
        '-e', 'end run',
        filePath,
      ], (err) => resolve(!err));
    } else if (process.platform === 'win32') {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:TX_FILE'],
        { env: { ...process.env, TX_FILE: filePath } }, (err) => resolve(!err));
    } else {
      resolve(false); // Linux file-clipboard varies; fall back to path text.
    }
  });
}


// ---------------------------------------------------------------------------
// Team sync
// ---------------------------------------------------------------------------

async function syncNow() {
  const settings = store.getSettings();
  if (!settings.teamSource) {
    // Not an error: most people never set a team source. Nothing to sync.
    stats.lastSyncError = null;
    pushState();
    return { ok: true, skipped: true };
  }
  try {
    const { snippets, fetchedAt } = await fetchTeamLibrary(settings.teamSource);
    store.setTeamCache(snippets);
    stats.lastSyncAt = fetchedAt;
    stats.lastSyncError = null;
    rebuildEngine();
    pushState();
    return { ok: true, count: snippets.length };
  } catch (err) {
    stats.lastSyncError = String(err.message || err);
    pushState();
    return { ok: false, error: stats.lastSyncError };
  }
}

/**
 * Pull snippets from the cloud libraries the user has subscribed to (libraries
 * friends have shared with them) into the local cloud cache, then rebuild the
 * engine. No-op / clears the cache when cloud isn't configured or signed out.
 */
async function syncCloud() {
  if (!cloud || !cloud.configured()) return { ok: false, error: 'Cloud not configured.' };
  let signedIn = false;
  try {
    const st = await cloud.status();
    signedIn = st.signedIn;
    // Switch to this account's own snippets BEFORE anything is published.
    if (signedIn && st.user && store.adoptForAccount(st.user.id)) { rebuildEngine(); pushState(); }
  } catch (_) {
    // Offline: keep friends' shared snippets cached and try again later.
    return { ok: false, error: 'Cloud unreachable.' };
  }
  if (!signedIn) {
    store.setCloudCache([]);
    rebuildEngine();
    pushState();
    return { ok: false, error: 'Not signed in.' };
  }
  const settings = store.getSettings();
  try {
    if (settings.publishToCloud) {
      try { await cloud.publishSnippets(store.getPersonal()); } catch (_) {}
    }
    const ids = settings.cloudSubscriptions || [];
    const snippets = ids.length ? await cloud.fetchLibrarySnippets(ids) : [];
    store.setCloudCache(snippets);
    stats.lastCloudSyncAt = new Date().toISOString();
    stats.lastCloudSyncError = null;
    rebuildEngine();
    pushState();
    return { ok: true, count: snippets.length };
  } catch (err) {
    stats.lastCloudSyncError = String(err.message || err);
    pushState();
    return { ok: false, error: stats.lastCloudSyncError };
  }
}

/**
 * Cross-device sync of the user's OWN personal snippets. Pulls the cloud rows,
 * merges them with local (last-write-wins per snippet, deletions via tombstones),
 * writes the merged set back locally, and pushes anything this device changed.
 * Best-effort: offline/transient failures just retry on the next sync. This is
 * the foundation the Android app will share.
 */
// One personal sync at a time: start-up, sign-in and edits can all ask at once,
// and overlapping runs would each pull and push the same rows.
// A request that arrives mid-run (say, an edit) gets one more run right after,
// so nothing changed during the first run is left unsynced.
let personalSyncInFlight = null;
let personalSyncAgain = null;
function syncPersonal() {
  if (!personalSyncInFlight) {
    personalSyncInFlight = syncPersonalOnce().finally(() => { personalSyncInFlight = null; });
    return personalSyncInFlight;
  }
  if (!personalSyncAgain) {
    personalSyncAgain = personalSyncInFlight.catch(() => {}).then(() => {
      personalSyncAgain = null;
      return syncPersonal();
    });
  }
  return personalSyncAgain;
}

async function syncPersonalOnce() {
  if (!cloud || !cloud.configured()) return { ok: false, error: 'Cloud not configured.' };
  let st = null;
  try { st = await cloud.status(); } catch (_) {}
  if (!st || !st.signedIn) return { ok: false, error: 'Not signed in.' };
  try {
    store.ensurePersonalIds(); // older snippets have no id and would never upload
    // A different account signed in: put the previous account's snippets aside
    // and load this account's own, so nothing crosses between accounts.
    if (store.adoptForAccount(st.user && st.user.id)) { rebuildEngine(); pushState(); }
    // Pull a small index first and download only rows that changed since the
    // last sync (see planSnippetPull in store.js), instead of every image and
    // file on every sync.
    const uid = (st.user && st.user.id) || '';
    const now = Date.now();
    const index = await cloud.pullSnippetIndex();
    const prevCache = store.getSnippetSyncCache();
    const plan = planSnippetPull({
      index, cache: prevCache, uid, now,
      live: store.getPersonal(),
      tombstones: store.getSnippetTombstones(),
    });
    const remote = await cloud.pullSnippetsByIds(plan.fetchIds);
    const merged = mergeSnippetsForSync({ live: plan.live, tombstones: plan.tombstones, remote, now });
    const finalLive = plan.keepLive.concat(merged.live);
    const finalTombs = plan.keepTombs.concat(merged.tombstones);
    store.applySyncedPersonal(finalLive, finalTombs);
    // Forget the cache until the push lands, so a failed push is retried in full.
    store.setSnippetSyncCache(null);
    if (merged.push.length) await cloud.pushSnippets(merged.push);
    store.setSnippetSyncCache(buildSnippetSyncCache({
      uid, index, pushed: merged.push, live: finalLive, tombstones: finalTombs,
      fullAt: plan.full ? now : (prevCache && prevCache.fullAt) || now,
    }));
    stats.lastCloudSyncAt = new Date().toISOString();
    rebuildEngine();
    pushState();
    syncUsage(); // combined use counts / time saved across devices
    return { ok: true, pulled: remote.length, pushed: merged.push.length };
  } catch (err) {
    stats.lastCloudSyncError = String(err.message || err);
    pushState();
    return { ok: false, error: stats.lastCloudSyncError };
  }
}

function scheduleSync() {
  if (syncTimer) clearInterval(syncTimer);
  if (cloudSyncTimer) clearInterval(cloudSyncTimer);
  const settings = store.getSettings();
  const mins = Math.max(1, Number(settings.syncIntervalMin) || 30);
  if (settings.teamSource) {
    syncNow();
    syncTimer = setInterval(syncNow, mins * 60 * 1000);
  }
  if (cloud && cloud.configured()) {
    syncCloud();
    syncPersonal();
    // Also re-resolve entitlement on the interval so the account-linked free
    // counter reconciles with the server even while the app sits in the tray.
    // resolveEntitlement() runs syncPersonal() itself when signed in, so the
    // tick doesn't call it a second time (that doubled every snippet pull).
    cloudSyncTimer = setInterval(() => {
      syncCloud();
      resolveEntitlement().catch(() => {});
    }, mins * 60 * 1000);
  }
}

// ---------------------------------------------------------------------------
// Live autocomplete popup
// ---------------------------------------------------------------------------

// Fixed metrics — kept in sync with src/renderer/suggest.html.
// maxRows rows are visible at once; up to maxItems matches can be scrolled through
// with the arrow keys.
const SUGGEST = { width: 440, rowH: 50, headH: 32, footH: 26, pad: 10, maxRows: 6, maxItems: 50 };

// The popup is a transparent window. After sleep, a screen being added or
// removed, or a restart of the graphics process, Windows can leave such a
// window drawing nothing: it "shows" but stays invisible, so the popup seems
// gone until the app restarts (seen on 0.3.27 overnight). Throw it away at those
// moments; the next keystroke builds a fresh one.
function resetSuggestWindow() {
  hideSuggest();
  if (suggestWin && !suggestWin.isDestroyed()) { try { suggestWin.destroy(); } catch (_) {} }
  suggestWin = null;
}

function watchSuggestWindowHealth() {
  try {
    powerMonitor.on('resume', resetSuggestWindow);
    powerMonitor.on('unlock-screen', resetSuggestWindow);
  } catch (_) {}
  try {
    screen.on('display-added', resetSuggestWindow);
    screen.on('display-removed', resetSuggestWindow);
    screen.on('display-metrics-changed', resetSuggestWindow);
  } catch (_) {}
  app.on('child-process-gone', (_e, d) => { if (d && d.type === 'GPU') { popupDiag('gpu-gone', { reason: d.reason }); resetSuggestWindow(); } });
}

function createSuggestWindow() {
  if (suggestWin && !suggestWin.isDestroyed() && suggestWin.webContents.isCrashed()) resetSuggestWindow();
  if (suggestWin && !suggestWin.isDestroyed()) return suggestWin;
  suggestWin = new BrowserWindow({
    width: SUGGEST.width,
    height: 200,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false, // never steal focus from the app the user is typing in
    alwaysOnTop: true,
    hasShadow: false,
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, 'suggest-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  suggestWin.setAlwaysOnTop(true, 'screen-saver');
  try { suggestWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (_) {}
  suggestWin.loadFile(path.join(__dirname, 'renderer', 'suggest.html'));
  const win = suggestWin;
  win.on('closed', () => { if (suggestWin === win) suggestWin = null; });
  win.webContents.on('render-process-gone', (_e, d) => { popupDiag('popup-gone', { reason: d && d.reason }); if (suggestWin === win) resetSuggestWindow(); });
  win.webContents.on('did-fail-load', (_e, code) => popupDiag('popup-load-failed', { code }));
  win.webContents.on('preload-error', () => popupDiag('popup-preload-error'));
  return suggestWin;
}

/** Size the popup for `count` rows and place it under the caret (or near the mouse). */
function positionSuggest(count) {
  const w = SUGGEST.width;
  const h = SUGGEST.headH + Math.min(count, SUGGEST.maxRows) * SUGGEST.rowH + SUGGEST.footH + SUGGEST.pad;
  let mouse;
  try { mouse = screen.getCursorScreenPoint(); } catch (_) { mouse = { x: 300, y: 300 }; }
  const ref = suggestAnchor || mouse;
  const area = screen.getDisplayNearestPoint({ x: Math.round(ref.x), y: Math.round(ref.y) }).workArea;
  const { x, y } = placePopup({ anchor: suggestAnchor, mouse, width: w, height: h, area });
  suggestWin.setBounds({ x, y, width: w, height: Math.round(h) });
}

/**
 * The caret's rect in DIPs (window coordinates), or null. The helper reports
 * physical pixels; on a scaled display (125%/150%) they must be converted, or
 * the popup lands far from the caret.
 */
async function caretAnchor() {
  const c = await caret.query();
  if (!c) return null;
  let p = { x: c.x, y: c.y };
  let scale = 1;
  if (process.platform === 'win32' && typeof screen.screenToDipPoint === 'function') {
    try { p = screen.screenToDipPoint(p); } catch (_) {}
    try { scale = screen.getDisplayNearestPoint({ x: Math.round(p.x), y: Math.round(p.y) }).scaleFactor || 1; } catch (_) {}
  }
  return { x: p.x, y: p.y, h: c.h / scale };
}

async function showSuggest(sugg) {
  createSuggestWindow();
  const seq = ++suggestSeq;
  // Anchor once, when the popup opens, so it stays put while the user types.
  if (!suggestWin.isVisible()) {
    const anchor = await caretAnchor();
    if (seq !== suggestSeq || !suggestWin || suggestWin.isDestroyed()) return; // hidden or superseded meanwhile
    suggestAnchor = anchor;
  }
  positionSuggest(sugg.items.length);
  const active = suggestNav.set(sugg.token, sugg.items);
  registerNavKeys();
  syncEnterKey();
  suggestWin.webContents.send('suggest-data', Object.assign({}, sugg, { active, keyboard: navKeysActive, enter: enterActive() }));
  const wasVisible = suggestWin.isVisible();
  if (!wasVisible) suggestWin.showInactive(); // show WITHOUT focusing
  if (!wasVisible) popupDiag('show', { rows: sugg.items.length, anchor: !!suggestAnchor });
}

// Popup diagnostics: one line per popup open, written to popup-diag.log in the
// app data folder (removed on uninstall). Never contains typed or snippet text:
// only counts, window bounds, display info and window state.
function popupDiag(event, extra) {
  try {
    const w = suggestWin && !suggestWin.isDestroyed() ? suggestWin : null;
    const b = w ? w.getBounds() : null;
    let disp = null;
    if (b) { try { const d = screen.getDisplayMatching(b); disp = { id: d.id, scale: d.scaleFactor, area: d.workArea }; } catch (_) {} }
    const line = JSON.stringify(Object.assign({
      t: new Date().toISOString(), event, bounds: b, display: disp,
      visible: w ? w.isVisible() : null, crashed: w ? w.webContents.isCrashed() : null,
      loading: w ? w.webContents.isLoading() : null, opacity: w ? w.getOpacity() : null,
      gpu: (() => { try { return app.getGPUFeatureStatus().gpu_compositing; } catch (_) { return null; } })(),
    }, extra || {})) + '\n';
    const file = path.join(app.getPath('userData'), 'popup-diag.log');
    try { if (fs.statSync(file).size > 200 * 1024) fs.writeFileSync(file, ''); } catch (_) {}
    fs.appendFileSync(file, line);
  } catch (_) {}
}

function hideSuggest() {
  suggestSeq++;
  suggestAnchor = null;
  unregisterNavKeys();
  suggestNav.clear();
  if (suggestWin && !suggestWin.isDestroyed() && suggestWin.isVisible()) suggestWin.hide();
}

function sendActive() {
  syncEnterKey(); // an arrow press makes Enter a deliberate pick
  if (suggestWin && !suggestWin.isDestroyed()) suggestWin.webContents.send('suggest-active', suggestNav.index, { enter: enterActive() });
}

function pickHighlighted() {
  const it = suggestNav.current();
  if (it) insertSuggestion(it.trigger); else hideSuggest();
}

function enterActive() { return navKeysActive && navKeysRegistered.has('Enter'); }

/**
 * Enter is only ours when the pick is deliberate (two or more characters typed,
 * or an arrow pressed); see enterPicks in trigger-rules.js. Otherwise Enter is
 * left to the app, so "Dear Joey," + Enter makes a new line and the typing hook
 * closes the popup. Tab and a click always insert.
 */
function syncEnterKey() {
  if (!navKeysActive) return;
  const want = enterPicks(suggestNav.token, suggestNav.moved);
  const have = navKeysRegistered.has('Enter');
  if (want && !have) {
    let ok = false;
    try { ok = globalShortcut.register('Enter', pickHighlighted); } catch (_) { ok = false; }
    if (ok) { navKeysRegistered = new Set(navKeysRegistered); navKeysRegistered.add('Enter'); }
  } else if (!want && have) {
    try { globalShortcut.unregister('Enter'); } catch (_) {}
    navKeysRegistered = new Set(navKeysRegistered); navKeysRegistered.delete('Enter');
  }
}

/**
 * Take over Up/Down/Enter/Tab/Esc while the popup is open, so the user can pick
 * a snippet from the keyboard (type "/new", arrow to "/newnan", press Enter).
 * The popup never takes focus, so these are global shortcuts: the OS hands the
 * key to us instead of the app being typed in. If any key can't be registered
 * (another app holds it), keyboard picking is skipped and clicking still works.
 */
function registerNavKeys() {
  if (navKeysActive) return;
  const bindings = [
    [NAV_ACCELERATORS.up, () => { suggestNav.move(-1); sendActive(); }],
    [NAV_ACCELERATORS.down, () => { suggestNav.move(1); sendActive(); }],
    // Enter is added separately by syncEnterKey(), only when the pick is deliberate.
    ...NAV_ACCELERATORS.pick.filter((acc) => acc !== 'Enter').map((acc) => [acc, pickHighlighted]),
    [NAV_ACCELERATORS.close, () => { expander.reset(); hideSuggest(); }],
  ];
  const r = registerNavBindings(bindings,
    (acc, fn) => globalShortcut.register(acc, fn),
    (acc) => globalShortcut.unregister(acc));
  navKeysActive = r.active;
  navKeysRegistered = r.registered;
  if (!r.active) console.warn('Suggestion keyboard navigation unavailable: could not register', r.missing);
}

function unregisterNavKeys() {
  if (!navKeysActive) return;
  navKeysActive = false;
  for (const acc of navKeysRegistered) { try { globalShortcut.unregister(acc); } catch (_) {} }
  navKeysRegistered = new Set();
}

// shouldSuggest (when the popup may open) lives in trigger-rules.js.

// ---------------------------------------------------------------------------
// Fill-in fields prompt
// ---------------------------------------------------------------------------
// When a snippet contains `{{field}}` placeholders, we pop a small focusable
// window so the user can fill them in, then inject the completed text. Unlike the
// suggestion popup this window MUST take focus (the user types into it); the
// global hook is muted via `prompting` while it is open, and focus returns to the
// original app when it closes so the paste lands there.
const FILL = { width: 380, maxHeight: 460 };

function createFillWindow() {
  if (fillWin && !fillWin.isDestroyed()) return fillWin;
  fillWin = new BrowserWindow({
    width: FILL.width,
    height: 200,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    webPreferences: {
      preload: path.join(__dirname, 'fill-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  fillWin.setAlwaysOnTop(true, 'screen-saver');
  try { fillWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (_) {}
  fillWin.loadFile(path.join(__dirname, 'renderer', 'fill.html'));
  fillWin.on('closed', () => { fillWin = null; });
  return fillWin;
}

/**
 * Show the fill-in prompt for a matched action and resolve with a
 * { label: value } map, or null if the user cancelled. One prompt per label; the
 * renderer pre-fills each input with the field's default.
 */
function promptFields(action) {
  return new Promise((resolve) => {
    // If a prompt is somehow already open, cancel it first.
    if (fillResolve) { try { fillResolve(null); } catch (_) {} fillResolve = null; }

    hideSuggest();
    const w = createFillWindow();
    const fields = action.fields.map((f) => ({ name: f.name, default: f.default || '' }));
    // Size: a header + one row per field, clamped.
    const rows = fields.length;
    const h = Math.min(FILL.maxHeight, 78 + rows * 66 + 56);
    let pt;
    try { pt = screen.getCursorScreenPoint(); } catch (_) { pt = { x: 400, y: 400 }; }
    const area = screen.getDisplayNearestPoint(pt).workArea;
    const x = Math.round(area.x + (area.width - FILL.width) / 2);
    const y = Math.round(area.y + (area.height - h) / 3);
    w.setBounds({ x, y, width: FILL.width, height: Math.round(h) });

    prompting = true;
    fillResolve = (values) => {
      fillResolve = null;
      prompting = false;
      if (fillWin && !fillWin.isDestroyed()) fillWin.hide();
      // Give focus a moment to return to the original app before the caller injects.
      setTimeout(() => resolve(values), 120);
    };

    const send = () => w.webContents.send('fill-data', { trigger: action.trigger, fields });
    if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send);
    else send();
    w.show();
    w.focus();
  });
}

function refreshSuggestions(settings) {
  if (!settings || settings.showSuggestions === false) { hideSuggest(); return; }
  const sugg = expander.suggestions(SUGGEST.maxItems);
  if (!sugg.items.length || !shouldSuggest(sugg.token)) { hideSuggest(); return; }
  showSuggest(sugg).catch((err) => console.error('Suggestion popup failed:', err));
}

/** Insert the snippet the user clicked in the popup. */
async function insertSuggestion(trigger) {
  const token = (expander.suggestions(1).token) || '';
  const snippet = expander.map.get(trigger);
  hideSuggest();
  expander.reset();
  if (!snippet || !inject.available()) return;
  const plan = currentPlan();
  if (!plan.hasAccess) return; // free-tier allowance spent (or signed out)

  const template = snippet.replacement || '';
  const fields = expander.parseFields(template);
  // Fill-in fields: prompt the user, then render with their values.
  let values;
  if (fields.length) {
    values = await promptFields({ trigger, fields });
    if (values == null) return; // cancelled
  }
  const rendered = expander.render(template, values);
  const action = {
    trigger,
    replacement: rendered.text,
    html: snippet.html ? expander.renderHtml(snippet.html, values) : null,
    backspaces: token.length, // delete only what the user has typed so far
    caretBack: rendered.caretBack,
    attachment: snippet.attachment || null,
  };
  if (plan.state === 'expired') store.bumpDailyUsage(); // count before the async inject (cap safety)
  injecting = true;
  try {
    if (action.attachment) await expandAttachment(action);
    else if (action.html) await inject.expandHtml(action, clipboard);
    else await inject.expand(action, clipboard);
    stats.expansionsThisSession++;
    recordExpansion(action);
    pushState();
  } catch (err) {
    console.error('Suggestion insert failed:', err);
  } finally {
    setTimeout(() => { injecting = false; }, 30);
  }
}

// ---------------------------------------------------------------------------
// Windows & tray
// ---------------------------------------------------------------------------

/** Start with Windows/macOS sign-in, hidden in the tray (no window popping up). */
function applyLoginItem(enabled) {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled, openAsHidden: true, args: ['--hidden'] });
  } catch (err) {
    console.error('Login item not set:', err);
  }
}

/** First time the window is closed, say where Trexpanda went (it keeps running). */
function hintStillRunning() {
  try {
    if (store.backend.get('trayHintShown', false)) return;
    store.backend.set('trayHintShown', true);
    new Notification({
      title: 'Trexpanda is still running',
      body: process.platform === 'darwin'
        ? 'Your snippets keep expanding. Open Trexpanda from the panda icon in the menu bar.'
        : 'Your snippets keep expanding. Open Trexpanda from the panda icon in the taskbar tray (click ^ if you don\'t see it).',
    }).show();
  } catch (_) {}
}

/**
 * Appearance: 'system' (default) follows the OS, or force 'light' / 'dark'.
 * Setting nativeTheme.themeSource makes `prefers-color-scheme` in every window
 * (main, suggestion popup, fill-in prompt) follow the choice, so the CSS needs
 * only one light and one dark palette.
 */
function applyTheme(theme) {
  try { nativeTheme.themeSource = ['light', 'dark'].includes(theme) ? theme : 'system'; } catch (_) {}
}

function createWindow() {
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return; }
  win = new BrowserWindow({
    width: 920,
    height: 680,
    show: true,
    title: 'Trexpanda',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    // Match the page background so the window doesn't flash before it paints.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1E1E1E' : '#FFFFFF',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // The window only ever shows our own page: no navigating away (e.g. a dropped
  // link or file) and no pop-ups, so window.api is never exposed to other pages.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; hintStillRunning(); });
  win.webContents.on('did-finish-load', () => { pushState(); flushPrefill(); });
}

// ---------------------------------------------------------------------------
// Create snippet from selection (global shortcut) / from copied text (tray)
// ---------------------------------------------------------------------------

let pendingPrefill = null; // { text, html } waiting for the window to load
let registeredHotkey = '';
let capturing = false;

function flushPrefill() {
  if (!pendingPrefill || !win || win.isDestroyed() || win.webContents.isLoading()) return;
  win.webContents.send('prefill-snippet', pendingPrefill);
  pendingPrefill = null;
}

/** Open the New snippet editor with this text filled in as what it expands to. */
function openNewSnippetWith(sel, hint) {
  pendingPrefill = { text: sel.text || '', html: sel.html || '', attachment: sel.attachment || null, hint: hint || sel.hint || '' };
  createWindow();
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  flushPrefill();
}

async function createSnippetFromSelection() {
  if (capturing) return;
  capturing = true;
  try {
    let sel = { text: '', html: '' };
    const label = selection.hotkeyLabel(registeredHotkey, process.platform);
    // macOS: copying from another app needs the Accessibility permission.
    // Without it the Cmd+C we send is silently dropped and the editor opened
    // empty, which looked like "the shortcut only opens the app".
    if (process.platform === 'darwin' && !macAccessibilityTrusted(false)) {
      macAccessibilityTrusted(true);
      openMacAccessibilitySettings();
      openNewSnippetWith(sel, 'Trexpanda needs the Accessibility permission to copy your selected text. '
        + 'Turn Trexpanda on in System Settings > Privacy & Security > Accessibility, then select text and press ' + label + ' again.');
      return;
    }
    if (inject.available()) {
      injecting = true; // our Ctrl+C must not reach the expansion engine
      try {
        sel = await selection.captureSelection({
          clipboard,
          sendCopy: () => inject.copy(),
          fallbackCopy: process.platform === 'darwin' ? macSystemEventsCopy : null,
          modifiersDown: () => (hookRunning ? heldModifiers.size > 0 : null),
        });
      } finally {
        injecting = false;
        expander.reset();
      }
    }
    openNewSnippetWith(sel, sel.text || sel.html ? ''
      : 'No selected text was found. Select text in any app, then press ' + label + ', or paste it here.');
  } catch (err) {
    console.error('Create snippet from selection failed:', err && err.message);
  } finally {
    capturing = false;
  }
}

/** macOS fallback copy: Cmd+C through System Events (see selection.MAC_COPY_SCRIPT). */
function macSystemEventsCopy() {
  return new Promise((resolve) => {
    const { execFile } = require('child_process');
    execFile('osascript', ['-e', selection.MAC_COPY_SCRIPT], { timeout: 3000 }, () => resolve());
  });
}

function createSnippetFromClipboard() {
  const sel = selection.readClipboard(clipboard);
  openNewSnippetWith(sel, sel.text || sel.html ? '' : 'Nothing is copied right now. Type or paste what this snippet should insert.');
}

/**
 * Act on how Trexpanda was launched: Explorer's "Create snippet from this file",
 * a trexpanda:// link from the browser extension, or "Open Trexpanda".
 */
function handleLaunch(req) {
  if (!req) return false;
  if (req.kind === 'file') openNewSnippetWith(shellInt.fileToPrefill(req.path));
  else if (req.kind === 'link') openNewSnippetWith({ text: req.text || '' });
  else if (req.kind === 'clipboard') createSnippetFromClipboard();
  else createWindow();
  return true;
}

/** Add (or remove) the "Trexpanda" submenu in File Explorer's right-click menu. */
function applyExplorerMenu() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const { execFile } = require('child_process');
  const cmds = store.getSettings().explorerMenu === false
    ? [shellInt.explorerMenuRemoveCommand()]
    : shellInt.explorerMenuCommands(process.execPath);
  (function next(i) {
    if (i >= cmds.length) return;
    execFile('reg', cmds[i], { windowsHide: true }, () => next(i + 1));
  })(0);
}

/** Opt-in (Windows 11): full right-click menu for the whole PC, then restart Explorer. */
function applyFullMenu(on) {
  if (!shellInt.isWindows11(process.platform, os.release())) return;
  const { execFile, spawn } = require('child_process');
  const [cmd] = shellInt.fullMenuCommands(on);
  execFile('reg', cmd, { windowsHide: true }, () => {
    execFile('taskkill', ['/f', '/im', 'explorer.exe'], { windowsHide: true }, () => {
      setTimeout(() => {
        try { spawn('explorer.exe', [], { detached: true, stdio: 'ignore' }).unref(); } catch (_) {}
      }, 800);
    });
  });
}

function registerProtocol() {
  try {
    if (process.platform === 'win32' && !app.isPackaged) return; // dev runs would register electron.exe
    if (!app.isDefaultProtocolClient(shellInt.PROTOCOL)) app.setAsDefaultProtocolClient(shellInt.PROTOCOL);
  } catch (err) {
    console.error('Could not register trexpanda links:', err && err.message);
  }
}

/** Register (or re-register) the "Create snippet from selection" shortcut. */
function applyCreateHotkey() {
  const want = selection.hotkeyFor(store.getSettings().createHotkey);
  if (want === registeredHotkey) return;
  if (registeredHotkey) { try { globalShortcut.unregister(registeredHotkey); } catch (_) {} }
  registeredHotkey = '';
  if (!want) return;
  try {
    if (globalShortcut.register(want, () => { createSnippetFromSelection(); })) registeredHotkey = want;
    else console.error('Create-snippet shortcut is in use by another app:', want);
  } catch (err) {
    console.error('Could not register create-snippet shortcut:', err && err.message);
  }
}

function trayIcon() {
  // Windows: the full-colour panda in the taskbar tray. macOS: a one-colour
  // "template" image, so the menu bar draws it like the system icons (black on a
  // light bar, white on a dark one). The @2x file is picked up automatically.
  // Fall back to a tiny transparent image if the asset is missing.
  const isMac = process.platform === 'darwin';
  const p = path.join(__dirname, '..', 'assets', isMac ? 'trayTemplate.png' : 'tray.png');
  const img = nativeImage.createFromPath(p);
  if (!img.isEmpty()) {
    if (isMac) img.setTemplateImage(true);
    return img;
  }
  return nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
  );
}

function buildTray() {
  tray = new Tray(trayIcon());
  refreshTrayMenu();
  // No hover tooltip on the Mac: macOS can leave a menu bar item's tooltip
  // floating in the middle of the screen (it stays put and then follows the
  // pointer). Mac menu bar icons don't normally have one. Windows keeps it.
  if (process.platform !== 'darwin') tray.setToolTip('Trexpanda — Type Less. Do More.');
  tray.on('click', () => createWindow());
}

let pendingUpdate = null; // version downloaded and waiting to install
let lastKeyAt = Date.now();

/**
 * Install the downloaded update and reopen Trexpanda. hidden=true (a silent
 * install while the computer is idle): if no window was open, Trexpanda comes
 * back quietly in the tray instead of opening its window.
 */
function installUpdateNow({ hidden = false } = {}) {
  try {
    const { autoUpdater } = require('electron-updater');
    const windowOpen = !!(win && !win.isDestroyed() && win.isVisible());
    store.backend.set('updateRelaunch', autoUpdate.relaunchFlag(hidden && !windowOpen));
    stopHook();
    autoUpdater.quitAndInstall(true, true); // silent install, then reopen Trexpanda
  } catch (err) {
    console.error('Update install failed:', err);
    // The hook was stopped for the install; if it didn't happen, turn expansion
    // back on instead of leaving it silently dead (the idle timer retries).
    reconcileHook();
  }
}

/**
 * "Check for updates" (Settings, Help menu, tray). Same channel as the automatic
 * check; a found update downloads in the background and the result says so.
 * Returns { status: 'latest' | 'downloading' | 'ready' | 'unavailable' | 'error', version?, message? }.
 */
let updateCheckInFlight = null;
async function checkForUpdatesNow() {
  const current = app.getVersion();
  if (pendingUpdate) return { status: 'ready', version: pendingUpdate, current };
  if (!app.isPackaged) return { status: 'unavailable', current, message: 'Updates are only checked in the installed app.' };
  let autoUpdater;
  try { ({ autoUpdater } = require('electron-updater')); } catch (_) {
    return { status: 'unavailable', current, message: 'Updating is not available in this copy. Download the latest version from trexpanda.com.' };
  }
  autoUpdater.allowPrerelease = false; // see applyAutoUpdateSetting
  try {
    // A check that never answers (seen on the Mac: the button stayed on
    // "Checking…") must not hang the button, or every later click that reuses it.
    updateCheckInFlight = updateCheckInFlight || withTimeout(autoUpdater.checkForUpdates(), UPDATE_CHECK_TIMEOUT_MS);
    const r = await updateCheckInFlight;
    const latest = r && r.updateInfo && r.updateInfo.version;
    if (pendingUpdate) return { status: 'ready', version: pendingUpdate, current };
    if (latest && isNewerVersion(latest, current)) {
      // Automatic updates off: the person asked, so download it now; it waits
      // for "Restart to update".
      if (!autoUpdater.autoDownload) autoUpdater.downloadUpdate().catch(() => {});
      return { status: 'downloading', version: latest, current };
    }
    return { status: 'latest', current };
  } catch (err) {
    return { status: 'error', current, message: 'Could not check for updates. Check your internet connection and try again.' };
  } finally {
    updateCheckInFlight = null;
  }
}

const UPDATE_CHECK_TIMEOUT_MS = 30 * 1000;
/** Rejects if p has not settled within ms. */
function withTimeout(p, ms) {
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error('Update check timed out')), ms); }),
  ]);
}

/** True when version a (e.g. "0.3.28") is newer than b. Pre-release tags are ignored. */
function isNewerVersion(a, b) {
  const parse = (v) => String(v || '').replace(/^v/, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const x = parse(a); const y = parse(b);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}

/** Match the updater to Settings → "Keep Trexpanda up to date automatically". */
function applyAutoUpdateSetting() {
  if (!app.isPackaged) return;
  try {
    const { autoUpdater } = require('electron-updater');
    const o = autoUpdate.updaterOptions(autoUpdate.autoUpdateEnabled(store.getSettings()), autoUpdate.canInstallSilently(process.execPath));
    autoUpdater.autoDownload = o.autoDownload;
    autoUpdater.autoInstallOnAppQuit = o.autoInstallOnAppQuit;
    // Test builds are versioned 0.3.27-test.N. electron-updater then looks for a
    // "test" channel that releases never have, and every check failed ("Could
    // not check for updates"). Always follow the normal release channel.
    autoUpdater.allowPrerelease = false;
  } catch (_) {}
}

/** Open the main window and ask it to do something (from the menu or tray). */
function sendMenuAction(action) {
  createWindow();
  const go = () => { if (win && !win.isDestroyed()) win.webContents.send('menu-action', action); };
  if (win && win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(go, 150));
  else go();
}

/**
 * Windows/Linux: no File/Edit/View/Window/Help bar; it added nothing (copy,
 * paste, undo and select-all work in text boxes without it). Check for
 * updates lives in Settings and the tray menu. macOS keeps a minimal menu
 * because Cmd+C / Cmd+V / Cmd+Q only work through the menu there.
 */
function buildAppMenu() {
  if (process.platform !== 'darwin') { Menu.setApplicationMenu(null); return; }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' },
    { label: 'Help', submenu: [
      { label: 'Check for updates…', click: () => sendMenuAction('check-updates') },
      { label: 'Keyboard shortcuts', click: () => sendMenuAction('shortcuts') },
      { label: 'Report a problem…', click: () => sendMenuAction('support') },
    ] },
  ]));
}

function refreshTrayMenu() {
  const settings = store.getSettings();
  const menu = Menu.buildFromTemplate([
    { label: 'Open Snippet Manager', click: () => createWindow() },
    { label: 'New snippet from copied text', click: () => createSnippetFromClipboard() },
    { type: 'separator' },
    {
      label: settings.enabled ? 'Expansion: On' : 'Expansion: Off',
      type: 'checkbox',
      checked: settings.enabled,
      click: () => { store.setSettings({ enabled: !settings.enabled }); reconcileHook(); refreshTrayMenu(); pushState(); },
    },
    { label: 'Sync team library now', click: () => syncNow() },
    { label: 'Check for updates…', click: () => sendMenuAction('check-updates') },
    ...(pendingUpdate ? [{ type: 'separator' }, { label: `Restart to update to ${pendingUpdate}`, click: () => installUpdateNow() }] : []),
    { type: 'separator' },
    { label: 'Quit', click: () => { stopHook(); app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

// ---------------------------------------------------------------------------
// State push to renderer
// ---------------------------------------------------------------------------

/**
 * What a support ticket carries about this computer. Counts and switches only —
 * never snippet text, typed text, folder paths or account details — and redacted.
 */
function supportDiagnostics() {
  const st = store ? store.getSettings() : {};
  let plan = {};
  try { plan = currentPlan() || {}; } catch (_) {}
  const lines = [
    'Trexpanda ' + app.getVersion() + (app.isPackaged ? '' : ' (development)'),
    'OS: ' + monitor.meta.os + ' · locale ' + app.getLocale(),
    'Electron ' + process.versions.electron + ' · Chrome ' + process.versions.chrome + ' · Node ' + process.versions.node,
    'Uptime: ' + Math.round(process.uptime() / 60) + ' min',
    'Expansion enabled: ' + !!st.enabled + ' · keyboard hook: ' + (uIOhook ? (hookRunning ? 'running' : 'stopped') : 'unavailable')
      + (uiohookError ? ' (' + String(uiohookError.message || uiohookError) + ')' : ''),
    'Insertion engine: ' + (inject.available() ? 'available' : 'unavailable') + (inject.getLoadError() ? ' (' + inject.getLoadError() + ')' : ''),
    'macOS accessibility: ' + (process.platform === 'darwin' ? String(macTrusted) : 'n/a'),
    'Cloud configured: ' + !!(cloud && cloud.configured()) + ' · plan: ' + (plan.state || 'unknown'),
    'Snippets: ' + (store ? store.getPersonal().length : 0) + ' personal, ' + (store ? store.getTeamCache().length : 0) + ' team',
    'Team library source set: ' + !!st.teamSource + ' · suggestions: ' + !!st.showSuggestions + ' · launch at login: ' + !!st.launchAtLogin,
    'Expansions this session: ' + stats.expansionsThisSession,
    'Last team sync: ' + (stats.lastSyncAt || 'never') + (stats.lastSyncError ? ' · error: ' + stats.lastSyncError : ''),
    'Last cloud sync: ' + (stats.lastCloudSyncAt || 'never') + (stats.lastCloudSyncError ? ' · error: ' + stats.lastCloudSyncError : ''),
    'Update waiting: ' + (pendingUpdate || 'no'),
  ];
  const recent = monitor.recentErrors();
  if (recent.length) {
    lines.push('', 'Recent errors:');
    for (const r of recent.slice(-10)) lines.push('- ' + r.at + ' [' + r.kind + '] ' + r.message);
  }
  return redact(lines.join('\n'), 16000);
}

function pushState() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('state', {
    personal: store.getPersonal(),
    team: store.getTeamCache(),
    settings: store.getSettings(),
    version: app.getVersion(),
    pendingUpdate,
    stats,
    plan: currentPlan(),
    usage: combinedUsage(),
    created: store.ensureSnippetCreated(),
    engine: {
      injectionAvailable: inject.available(),
      injectionError: inject.getLoadError(),
      hookAvailable: !!uIOhook,
      hookError: uiohookError ? String(uiohookError.message || uiohookError) : null,
      macAccessibility: macTrusted,
      cloudConfigured: !!(cloud && cloud.configured()),
      createHotkey: registeredHotkey ? selection.hotkeyLabel(registeredHotkey, process.platform) : '',
      windows11: shellInt.isWindows11(process.platform, os.release()),
    },
  });
}

// ---------------------------------------------------------------------------
// IPC (renderer -> main)
// ---------------------------------------------------------------------------

function registerIpc() {
  ipcMain.handle('open-accessibility-settings', () => { macAccessibilityTrusted(true); openMacAccessibilitySettings(); return true; });

  ipcMain.handle('get-state', () => ({
    personal: store.getPersonal(),
    team: store.getTeamCache(),
    settings: store.getSettings(),
    stats,
    plan: currentPlan(),
    usage: combinedUsage(),
    created: store.ensureSnippetCreated(),
    engine: {
      injectionAvailable: inject.available(),
      injectionError: inject.getLoadError(),
      hookAvailable: !!uIOhook,
      hookError: uiohookError ? String(uiohookError.message || uiohookError) : null,
      macAccessibility: macTrusted,
      cloudConfigured: !!(cloud && cloud.configured()),
      createHotkey: registeredHotkey ? selection.hotkeyLabel(registeredHotkey, process.platform) : '',
      windows11: shellInt.isWindows11(process.platform, os.release()),
    },
  }));

  ipcMain.handle('save-personal', (_e, list) => {
    // Only plain objects with a string trigger are snippets; anything else from
    // the renderer would be stored and synced as a junk row.
    const next = (Array.isArray(list) ? list : [])
      .filter((s) => s && typeof s === 'object' && typeof s.trigger === 'string' && s.trigger.trim());
    const plan = currentPlan();
    // Block ADDING new snippets when the user has no access (signed out, or the
    // trial has expired with no subscription/coupon). Editing (incl. renaming a
    // trigger) and deleting what they already have stays allowed so nobody is
    // locked out of their own data. See addsNewSnippets in store.js.
    const addsNew = addsNewSnippets(store.getPersonal() || [], next);
    if (addsNew && !plan.canAdd) {
      return { ok: false, error: 'locked', state: plan.state };
    }
    store.setPersonal(next);
    rebuildEngine();
    pushState();
    syncPersonal().catch(() => {}); // push this edit to the user's other devices
    return { ok: true };
  });

  ipcMain.handle('check-updates', () => checkForUpdatesNow());
  ipcMain.handle('install-update', () => { if (pendingUpdate) installUpdateNow(); return { ok: !!pendingUpdate }; });

  ipcMain.handle('save-settings', (_e, next) => {
    const s = next && typeof next === 'object' ? next : {};
    const fullMenuBefore = !!store.getSettings().fullContextMenu;
    store.setSettings(s);
    if (typeof s.theme === 'string') applyTheme(s.theme);
    rebuildEngine();
    reconcileHook(); // start/stop the keyboard hook to match the new enabled state
    refreshTrayMenu();
    applyCreateHotkey();
    if (typeof s.explorerMenu === 'boolean') applyExplorerMenu();
    if (typeof s.fullContextMenu === 'boolean' && s.fullContextMenu !== fullMenuBefore) applyFullMenu(s.fullContextMenu);
    scheduleSync();
    if (typeof s.launchAtLogin === 'boolean') {
      applyLoginItem(s.launchAtLogin);
    }
    if (typeof s.autoUpdate === 'boolean') applyAutoUpdateSetting();
    pushState();
    return { ok: true };
  });

  ipcMain.handle('sync-now', async () => {
    const res = await syncNow();
    await syncCloud();
    await syncPersonal(); // pull/push this account's snippets across devices
    await resolveEntitlement(); // pick up plan changes on sign-in/out/sync
    return res;
  });

  // ---- Cloud (accounts / friends / sharing) -------------------------------
  // A few methods are handled locally because they touch the on-disk settings
  // and the expansion engine; the rest are forwarded to the CloudService.
  const cloudLocal = {
    getSubscriptions: () => store.getSettings().cloudSubscriptions || [],
    setSubscriptions: async (ids) => {
      store.setSettings({ cloudSubscriptions: Array.isArray(ids) ? ids : [] });
      return syncCloud();
    },
    setPublishToCloud: async (on) => {
      store.setSettings({ publishToCloud: !!on });
      return syncCloud();
    },
    syncCloud: () => syncCloud(),
    // Publish the user's current personal snippets to their cloud library.
    publishPersonal: () => cloud.publishSnippets(store.getPersonal()),

    // -- billing -----------------------------------------------------------
    // Re-check Pro status from the cloud and update the cached plan.
    refreshEntitlement: () => resolveEntitlement(),
    // Start Stripe Checkout: get the URL from the Edge Function and open it in
    // the user's default browser (payment must happen outside the app).
    startCheckout: async () => {
      const { url } = await cloud.startCheckout();
      if (url) shell.openExternal(url);
      return { url, opened: !!url };
    },
    // -- account -----------------------------------------------------------
    // Invite codes are tied to this computer so one PC can't farm rewards.
    useReferralCode: (code) => cloud.useReferralCode(code, store.getDeviceId()),
    // Download my data: what the server keeps, plus what's on this computer.
    downloadMyData: async () => {
      let server = null;
      try { server = await cloud.exportMyData(); } catch (err) { server = { error: String((err && err.message) || err) }; }
      const settings = { ...store.getSettings() };
      return {
        app: 'Trexpanda', version: app.getVersion(), exported_at: new Date().toISOString(),
        account: server,
        on_this_computer: { snippets: store.getPersonal(), settings, usage: store.getUsageStats() },
      };
    },
    // -- support center ----------------------------------------------------
    supportDiagnostics: () => supportDiagnostics(),
    // Open a ticket with diagnostics attached automatically (redacted here and again in the database).
    supportSubmit: async (ticket = {}, attachments = []) => {
      const t = Object.assign({}, ticket);
      if (t.includeDiagnostics !== false) t.diagnostics = supportDiagnostics();
      delete t.includeDiagnostics;
      t.platform = monitor.meta.platform; t.app_version = app.getVersion(); t.os = monitor.meta.os;
      return cloud.supportCreateTicket(t, attachments);
    },
    // A picture of the Trexpanda window (never the rest of the screen).
    supportScreenshot: async () => {
      if (!win || win.isDestroyed()) throw new Error('Open the Trexpanda window first.');
      const img = await win.webContents.capturePage();
      return { name: 'trexpanda-window.png', mime: 'image/png', data: img.toPNG().toString('base64') };
    },
    supportCopy: (text) => { clipboard.writeText(String(text || '')); return true; },
    supportOpenUrl: (url) => {
      const u = String(url || '');
      if (!/^https:\/\/([a-z0-9-]+\.supabase\.co|github\.com)\//.test(u)) throw new Error('Link not allowed.');
      shell.openExternal(u);
      return true;
    },
    supportMarkdown: async (ref) => {
      const t = await cloud.supportAdminTicket(ref);
      return { name: ref + '.md', text: ticketMarkdown(t) };
    },
    supportPrompt: async (ref) => {
      const t = await cloud.supportAdminTicket(ref);
      const text = claudePrompt(t);
      clipboard.writeText(text);
      return text;
    },
    supportSaveTicket: async (ref) => {
      const t = await cloud.supportAdminTicket(ref);
      const res = await dialog.showSaveDialog(win, { defaultPath: ref + '.md', filters: [{ name: 'Markdown', extensions: ['md'] }] });
      if (res.canceled || !res.filePath) return { saved: false };
      fs.writeFileSync(res.filePath, ticketMarkdown(t), 'utf8');
      return { saved: true };
    },

    // Open the Stripe Customer Portal (manage/cancel) in the browser.
    openBillingPortal: async () => {
      const { url } = await cloud.openBillingPortal();
      if (url) shell.openExternal(url);
      return { url, opened: !!url };
    },
  };

  // Only genuine CloudService methods are callable — its OWN prototype methods,
  // excluding private (_-prefixed) ones and inherited Object members like
  // `constructor`/`toString`. This stops a compromised renderer from reaching
  // prototype internals through the generic cloud.call bridge.
  function cloudMethodAllowed(method) {
    if (!cloud || typeof method !== 'string' || method[0] === '_' || method === 'constructor') return false;
    const proto = Object.getPrototypeOf(cloud);
    return Object.getOwnPropertyNames(proto).includes(method) && typeof cloud[method] === 'function';
  }

  ipcMain.handle('cloud', async (_e, payload) => {
    const { method, args = [] } = payload || {};
    const callArgs = Array.isArray(args) ? args : [];
    try {
      if (typeof method === 'string' && Object.prototype.hasOwnProperty.call(cloudLocal, method)
          && typeof cloudLocal[method] === 'function') {
        return { ok: true, data: await cloudLocal[method](...callArgs) };
      }
      if (cloudMethodAllowed(method)) {
        const data = await cloud[method](...callArgs);
        // After Google sign-in in the browser, bring the app back to the front.
        if (method === 'signInWithGoogle' && data && data.ok) createWindow();
        return { ok: true, data };
      }
      return { ok: false, error: 'Unknown cloud method: ' + method };
    } catch (err) {
      const msg = String((err && err.message) || err);
      if ((err && /^(TypeError|ReferenceError|RangeError|SyntaxError)$/.test(err.name)) || /\b50[0-4]\b|Internal Server Error|unexpected/i.test(msg)) {
        if (!/^support/.test(String(method))) monitor.captureError('cloud', err, { method: String(method).slice(0, 40) });
      }
      return { ok: false, error: msg };
    }
  });

  // Errors from the app windows (forwarded by the preload scripts).
  ipcMain.on('support-error', (_e, p) => {
    if (!p || typeof p !== 'object') return;
    monitor.capture({ kind: p.kind === 'crash' ? 'crash' : 'renderer',
      message: String(p.message || '').slice(0, 1000), stack: String(p.stack || '').slice(0, 8000),
      context: { source: String(p.source || '').replace(/^.*[\\/]/, '').slice(0, 60) } });
  });

  // Team owner: publish current personal snippets to a shared folder.
  ipcMain.handle('publish-library', async (_e, folder) => {
    if (typeof folder !== 'string' || !folder.trim()) return { ok: false, error: 'Choose a folder first.' };
    try {
      const target = writeTeamLibrary(folder, store.getPersonal());
      return { ok: true, target };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('choose-folder', async () => {
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return res.canceled ? null : res.filePaths[0];
  });

  // Live autocomplete popup: renderer tells us which suggestion was clicked.
  ipcMain.on('suggest-pick', (_e, trigger) => { insertSuggestion(trigger); });
  ipcMain.on('suggest-dismiss', () => { expander.reset(); hideSuggest(); });
  ipcMain.on('suggest-hover', (_e, i) => { suggestNav.select(i); });

  // Fill-in fields prompt: the renderer returns the filled values or cancels.
  ipcMain.on('fill-submit', (_e, values) => { if (fillResolve) fillResolve(values || {}); });
  ipcMain.on('fill-cancel', () => { if (fillResolve) fillResolve(null); });
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let appReady = false;
let launchRequest = null; // how this launch was started (file, link), handled once ready
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (!appReady) return;
    if (!handleLaunch(shellInt.parseLaunch(argv))) createWindow();
  });
  // Mac: trexpanda:// links arrive as an event (possibly before the app is ready).
  app.on('open-url', (e, url) => {
    e.preventDefault();
    const req = shellInt.parseLink(url);
    if (appReady) handleLaunch(req); else launchRequest = req;
  });

  app.whenReady().then(() => {
    watchSuggestWindowHealth();
    initStore();
    applyTheme(store.getSettings().theme);
    try { buildAppMenu(); } catch (err) { console.error('Menu failed:', err); }
    try { cloud = new CloudService(storeBackend); } catch (err) { console.error('Cloud init failed:', err); cloud = null; }
    if (!cloud || !cloud.configured()) {
      // Expansion, sign-in, and the trial all require the cloud config. If a
      // build ships without it, fail loudly in the log (and via a renderer
      // banner) instead of silently doing nothing.
      console.error('Trexpanda: cloud is NOT configured, so sign-in, trial, and expansion are unavailable.',
        cloud ? cloud.unavailableReason() : 'CloudService failed to construct.');
    }
    monitor.meta.app_version = app.getVersion();
    setInterval(() => { monitor.flush(); }, 30 * 1000);
    rebuildEngine();
    registerIpc();
    buildTray();
    applyCreateHotkey();
    // Fresh Windows install: apply the installer's options page (start with
    // Windows, right-click menu) before anything below reads those Settings.
    if (process.platform === 'win32' && app.isPackaged) {
      const picked = takeInstallerChoices(process.execPath);
      if (picked) {
        store.setSettings(picked);
        store.backend.set('loginDefaultApplied', true);
      }
    }
    applyExplorerMenu();
    registerProtocol();
    // Start with the computer by default (once for existing installs too; the
    // user can still switch it off in Settings), and when started that way stay
    // quietly in the tray instead of opening the window.
    if (!store.backend.get('loginDefaultApplied', false)) {
      store.backend.set('loginDefaultApplied', true);
      store.setSettings({ launchAtLogin: true });
    }
    applyLoginItem(store.getSettings().launchAtLogin);
    let startedAtLogin = process.argv.includes('--hidden');
    try {
      startedAtLogin = require('./login-start').startedAtLogin({
        argv: process.argv, platform: process.platform,
        loginItem: process.platform === 'darwin' ? app.getLoginItemSettings() : {},
        uptimeSec: require('os').uptime(),
      });
    } catch (_) {}
    // Restarted by a silent update while Trexpanda was only in the tray: stay there.
    if (autoUpdate.startHiddenAfterUpdate(store.backend.get('updateRelaunch', null))) startedAtLogin = true;
    store.backend.set('updateRelaunch', null);
    appReady = true;
    if (!launchRequest) launchRequest = shellInt.parseLaunch(process.argv);
    if (launchRequest) { handleLaunch(launchRequest); launchRequest = null; }
    else if (!startedAtLogin) createWindow();
    createSuggestWindow(); // pre-warm the popup so first show is instant
    caret.start(); // Windows: caret-position helper, so the popup opens at the text cursor

    if (store.getSettings().enabled) startHook();
    scheduleSync();
    resolveEntitlement().catch(() => {}); // resolve Free/Pro in the background

    // Updates. Trexpanda lives in the tray for days, so it checks at start-up
    // and then every hour. With "Keep Trexpanda up to date automatically" on
    // (the default), a new version downloads in the background and installs
    // by itself once the computer has been idle (no keys, no mouse, no
    // Trexpanda window in use) for 10 minutes, or when Trexpanda quits; it
    // comes back in the tray with expansion on. Off: only "Check for updates"
    // downloads, and only "Restart to update" installs. See src/auto-update.js.
    try {
      // macOS only installs updates to code-signed apps; unsigned Mac builds get
      // new versions from the website instead.
      if (process.platform !== 'darwin' || app.isPackaged) {
        const { autoUpdater } = require('electron-updater');
        applyAutoUpdateSetting();
        let notified = false;
        autoUpdater.on('update-downloaded', (info) => {
          pendingUpdate = info.version;
          refreshTrayMenu();
          pushState(); // Settings then offers Restart to update
          if (notified) return; // once, not every check
          notified = true;
          const auto = autoUpdate.autoUpdateEnabled(store.getSettings()) && autoUpdate.canInstallSilently(process.execPath);
          try {
            const n = new Notification({ title: 'Trexpanda update ready',
              body: auto
                ? `Version ${info.version} installs by itself when you're not using your computer. Click to restart now.`
                : `Version ${info.version} is downloaded. Click to restart Trexpanda and finish.` });
            n.on('click', () => installUpdateNow());
            n.show();
          } catch (_) {}
        });
        setInterval(() => {
          const st = store.getSettings();
          let systemIdleSec = -1;
          try { systemIdleSec = powerMonitor.getSystemIdleTime(); } catch (_) {}
          const focused = BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isFocused());
          if (autoUpdate.shouldInstallNow({
            pending: pendingUpdate,
            autoUpdate: autoUpdate.autoUpdateEnabled(st),
            silentOk: autoUpdate.canInstallSilently(process.execPath),
            systemIdleSec,
            msSinceKey: Date.now() - lastKeyAt,
            windowFocused: focused,
          })) installUpdateNow({ hidden: true });
        }, 60 * 1000);
        const check = () => {
          if (!autoUpdate.autoUpdateEnabled(store.getSettings())) return; // off: only on request
          autoUpdater.checkForUpdates().catch(() => {});
        };
        check();
        setInterval(check, 60 * 60 * 1000);
      }
    } catch (_) {}
  });

  app.on('window-all-closed', (e) => {
    // Keep running in the tray; do not quit when the manager window closes.
    e.preventDefault?.();
  });

  app.on('activate', () => createWindow());
  app.on('before-quit', () => { caret.stop(); unregisterNavKeys(); stopHook(); monitor.flush(); if (cloud) cloud.cancelGoogleSignIn(); });
  app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch (_) {} });
}
