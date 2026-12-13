'use strict';

/**
 * Was Trexpanda started by the computer at sign-in (so it should stay quietly
 * in the tray / menu bar with no window)?
 *
 * - Windows: the login item passes --hidden.
 * - macOS: login items get no arguments, and wasOpenedAtLogin is not reported
 *   for macOS 13+ login items. So also treat "login item on and the Mac signed
 *   in moments ago" as a login start.
 */
function startedAtLogin({ argv = [], platform = process.platform, loginItem = {}, uptimeSec = Infinity } = {}) {
  if (argv.includes('--hidden')) return true;
  if (platform !== 'darwin') return false;
  if (loginItem.wasOpenedAtLogin) return true;
  return !!loginItem.openAtLogin && uptimeSec < 180;
}

module.exports = { startedAtLogin };
