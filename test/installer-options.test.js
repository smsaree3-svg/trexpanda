// Windows installer: Welcome page and Additional tasks page (start with Windows,
// right-click menu, desktop shortcut), and the app applying those choices.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { parseChoices, takeInstallerChoices } = require('../src/installer-choices');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ': ' + e.message); }
}
const root = path.join(__dirname, '..');
const nsh = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');

test('no Terms page in the installer (Terms are accepted in the app); Welcome page shown', () => {
  assert.ok(!fs.existsSync(path.join(root, 'build', 'license.txt')) && !fs.existsSync(path.join(root, 'build', 'eula.txt')));
  assert.match(nsh, /!macro customWelcomePage\s*\n\s*!insertmacro MUI_PAGE_WELCOME/);
});
test('options page asks four questions, all ticked by default, skipped on auto-update', () => {
  assert.match(nsh, /!macro customPageAfterChangeDir/);
  assert.match(nsh, /Start Trexpanda in the background when Windows starts/);
  assert.match(nsh, /right-click menu/);
  assert.match(nsh, /Create a Desktop shortcut/);
  assert.match(nsh, /Keep Trexpanda up to date automatically/);
  assert.strictEqual((nsh.match(/\$\{NSD_Check\}/g) || []).length, 4);
  assert.match(nsh, /Function trexOptionsShow[\s\S]*?\$\{if\} \$\{isUpdated\}\s*Abort/);
});
test('choices reach the app and an unticked desktop shortcut is removed (fresh installs only)', () => {
  assert.match(nsh, /!macro customInstall\s*\n\s*\$\{ifNot\} \$\{isUpdated\}/);
  assert.match(nsh, /"\$INSTDIR\\installer-choices\.txt"/);
  assert.match(nsh, /Delete "\$newDesktopLink"/);
  assert.match(main, /takeInstallerChoices\(process\.execPath\)/);
  assert.ok(main.indexOf('takeInstallerChoices(process.execPath)') < main.indexOf('    applyExplorerMenu();\n    registerProtocol();'),
    'choices applied before the menu and login item are set up');
});
test('parseChoices reads 1/0 for known keys only', () => {
  assert.deepStrictEqual(parseChoices('launchAtLogin=0\r\nexplorerMenu=1\r\nautoUpdate=0\r\nother=1\r\n'), { launchAtLogin: false, explorerMenu: true, autoUpdate: false });
  assert.deepStrictEqual(parseChoices(''), {});
});
test('takeInstallerChoices reads then deletes the file; none means null', () => {
  const files = { [path.join('C:', 'T', 'installer-choices.txt')]: 'launchAtLogin=1\nexplorerMenu=0\n' };
  const fake = {
    readFileSync: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; },
    unlinkSync: (f) => { delete files[f]; },
  };
  const exe = path.join('C:', 'T', 'Trexpanda.exe');
  assert.deepStrictEqual(takeInstallerChoices(exe, fake), { launchAtLogin: true, explorerMenu: false });
  assert.strictEqual(takeInstallerChoices(exe, fake), null);
});

console.log(`Installer options: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
