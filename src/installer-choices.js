// Windows: the installer's options page writes installer-choices.txt next to
// Trexpanda.exe (build/installer.nsh). On the first start after a fresh install
// the app copies those choices into its Settings and deletes the file.
const fs = require('fs');
const path = require('path');

const FILE = 'installer-choices.txt';

/** Parse "key=1|0" lines into the Settings they set. Unknown keys are ignored. */
function parseChoices(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(launchAtLogin|explorerMenu|autoUpdate)\s*=\s*([01])\s*$/.exec(line);
    if (m) out[m[1]] = m[2] === '1';
  }
  return out;
}

/**
 * Read and remove the installer's choices. Returns the Settings to apply, or
 * null when there is no file (not a fresh install, Mac, or already applied).
 */
function takeInstallerChoices(exePath, fsImpl = fs) {
  const file = path.join(path.dirname(exePath), FILE);
  let text;
  try { text = fsImpl.readFileSync(file, 'utf8'); } catch (_) { return null; }
  try { fsImpl.unlinkSync(file); } catch (_) {}
  const choices = parseChoices(text);
  return Object.keys(choices).length ? choices : null;
}

module.exports = { parseChoices, takeInstallerChoices, FILE };
