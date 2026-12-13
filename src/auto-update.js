'use strict';

/**
 * Silent background updates (like Windows and phone apps).
 *
 * With "Keep Trexpanda up to date automatically" on (Settings → Updates, and a
 * ticked box in the Windows installer), a new release downloads in the
 * background and installs by itself when nobody is using the computer, or when
 * Trexpanda quits. It never interrupts typing. Turned off, nothing downloads
 * until the person clicks "Check for updates", and nothing installs until they
 * click "Restart to update".
 *
 * Pure helpers so the rules can be unit-tested without Electron.
 */
const fs = require('fs');
const path = require('path');

/** Minutes of no keyboard or mouse input (whole computer) before a silent install. */
const IDLE_MINUTES = 10;
/** A hidden relaunch flag older than this is ignored (the install never happened). */
const RELAUNCH_FLAG_MAX_AGE_MS = 15 * 60 * 1000;

/** On unless the person turned it off. */
function autoUpdateEnabled(settings) {
  return !settings || settings.autoUpdate !== false;
}

/**
 * Can an update install here without asking Windows for admin rights (UAC)?
 * The installer is per-user (AppData\Local\Programs), so normally yes. If
 * someone installed into a protected folder (e.g. Program Files), a silent
 * update would pop up a UAC prompt, so it waits for "Restart to update".
 */
function canInstallSilently(exePath, platform = process.platform, fsImpl = fs) {
  if (platform !== 'win32') return true;
  try { fsImpl.accessSync(path.dirname(exePath), fs.constants.W_OK); return true; } catch (_) { return false; }
}

/**
 * Install a downloaded update right now? Only when the setting is on, the
 * install can't raise a UAC prompt, the whole computer has been idle (no keys,
 * no mouse) for IDLE_MINUTES, nothing was typed through Trexpanda in that time,
 * and no Trexpanda window is in use.
 */
function shouldInstallNow({ pending, autoUpdate, silentOk, systemIdleSec, msSinceKey, windowFocused }) {
  if (!pending || !autoUpdate || !silentOk || windowFocused) return false;
  const idleMs = IDLE_MINUTES * 60 * 1000;
  // systemIdleSec is unknown (-1) on some Linux desktops: rely on Trexpanda's own key timer then.
  const systemIdle = systemIdleSec < 0 ? true : systemIdleSec * 1000 >= idleMs;
  return systemIdle && msSinceKey >= idleMs;
}

/** What the updater library should do for a given setting. */
function updaterOptions(autoUpdate, silentOk) {
  return {
    autoDownload: !!autoUpdate,
    // When off, a quit never installs anything the person didn't ask for.
    autoInstallOnAppQuit: !!autoUpdate && !!silentOk,
  };
}

/** Before a silent install: remember whether to come back hidden in the tray. */
function relaunchFlag(hidden, now = Date.now()) {
  return { hidden: !!hidden, at: now };
}

/** After a restart: should Trexpanda stay in the tray because an idle update restarted it? */
function startHiddenAfterUpdate(flag, now = Date.now()) {
  return !!(flag && flag.hidden && typeof flag.at === 'number' && now - flag.at >= 0 && now - flag.at < RELAUNCH_FLAG_MAX_AGE_MS);
}

module.exports = {
  IDLE_MINUTES, RELAUNCH_FLAG_MAX_AGE_MS,
  autoUpdateEnabled, canInstallSilently, shouldInstallNow, updaterOptions,
  relaunchFlag, startHiddenAfterUpdate,
};
