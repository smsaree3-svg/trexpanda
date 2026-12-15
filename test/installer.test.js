// The Windows installer must close a running Trexpanda by itself instead of
// stopping with "Trexpanda cannot be closed" (build/installer.nsh).
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ': ' + e.message); }
}

const root = path.join(__dirname, '..');
const nsh = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
const pkg = require(path.join(root, 'package.json'));

test('custom app-running check replaces the default one', () => {
  assert.match(nsh, /!macro customCheckAppRunning[\s\S]*!macroend/);
});
test('force-closes the whole process tree', () => {
  assert.match(nsh, /taskkill \/f \/t \/im "\$\{APP_EXECUTABLE_FILENAME\}"/);
});
const ps1 = fs.readFileSync(path.join(root, 'build', 'trex-close.ps1'), 'utf8');
test('installer embeds and runs the close script with the install folder', () => {
  assert.match(nsh, /File "\/oname=\$PLUGINSDIR\\trex-close\.ps1" "\$\{BUILD_RESOURCES_DIR\}\\trex-close\.ps1"/);
  assert.match(nsh, /-File "\$PLUGINSDIR\\trex-close\.ps1" -InstDir "\$INSTDIR"/);
});
test('close script closes Trexpanda by name and anything in the install folder, never the installer', () => {
  assert.match(ps1, /\$_.Name -like 'trexpanda\*\.exe'/);
  assert.match(ps1, /-notlike '\*setup\*'/);
  assert.match(ps1, /ExecutablePath\.StartsWith\(\$dir \+ '\\'/);
  assert.match(ps1, /\$_.ProcessId -ne \$parent/);
});
test('if a process survives, asks Windows once for admin rights (not every round)', () => {
  assert.match(ps1, /-Verb RunAs/);
  assert.strictEqual((nsh.match(/ -Elevate`/g) || []).length, 1);
  assert.match(nsh, /\$\{if\} \$R1 == 2/);
});
test('moves the old Trexpanda.exe aside (Explorer keeps it open for the right-click menu icon)', () => {
  assert.match(nsh, /Rename "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" "\$TEMP\\trexpanda-old-\$R3\.exe"/);
  assert.ok(!/REBOOTOK/.test(nsh), 'never asks for a restart');
  assert.match(nsh, /Delete "\$TEMP\\trexpanda-old-\$R3\.exe"/);
});
test('log holds process names and ids only', () => {
  assert.match(ps1, /trexpanda-install\.log/);
  assert.doesNotMatch(ps1, /CommandLine/);
});
test('retries for a while before asking the user', () => {
  assert.match(nsh, /\$\{if\} \$R1 < 10/);
  assert.match(nsh, /MessageBox MB_RETRYCANCEL[^\n]*IDRETRY trexCloseLoop/);
});
test('every label used is defined once', () => {
  const used = [...nsh.matchAll(/(?:Goto|IDRETRY) (\w+)/g)].map((m) => m[1]);
  for (const l of used) assert.strictEqual((nsh.match(new RegExp('^\\s*' + l + ':', 'm')) || []).length, 1, l);
});
test('electron-builder finds it (default build resources folder)', () => {
  const dir = (pkg.build.directories && pkg.build.directories.buildResources) || 'build';
  assert.strictEqual(dir, 'build');
  assert.ok(!(pkg.build.nsis && pkg.build.nsis.include), 'nsis.include would override build/installer.nsh');
});
test('caret helper does not run inside the install folder', () => {
  const src = fs.readFileSync(path.join(root, 'src', 'caret.js'), 'utf8');
  assert.match(src, /cwd: require\('os'\)\.tmpdir\(\)/);
});

// Uninstall = complete uninstall (maintainer, Dec 2026): a reinstall must start
// signed out, with no cached snippets or settings. Updates keep everything.
const unin = (nsh.match(/!macro customUnInstall([\s\S]*?)!macroend/) || [])[1] || '';
test('uninstall removes the app data folder (sign-in session, snippets, settings, logs)', () => {
  assert.match(unin, /RMDir \/r "\$APPDATA\\\$\{PRODUCT_NAME\}"/);
  assert.strictEqual(pkg.build.productName || pkg.productName, 'Trexpanda');
});
test('uninstall removes the update cache, temp attachments and the install log', () => {
  assert.match(unin, /RMDir \/r "\$LOCALAPPDATA\\trexpanda-updater"/);
  assert.match(unin, /RMDir \/r "\$TEMP\\trexpanda"/);
  assert.match(unin, /Delete "\$TEMP\\trexpanda-install\.log"/);
});
test('uninstall removes start-with-Windows, right-click menu and trexpanda:// links', () => {
  assert.match(unin, /DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "\$\{APP_ID\}"/);
  assert.match(unin, /StartupApproved\\Run" "\$\{APP_ID\}"/);
  assert.match(unin, /DeleteRegKey HKCU "Software\\Classes\\\*\\shell\\Trexpanda"/);
  assert.match(unin, /DeleteRegKey HKCU "Software\\Classes\\trexpanda"/);
});
test('uninstall cleanup is skipped for updates and uses the user\'s own folders', () => {
  assert.match(unin, /^\s*\$\{ifNot\} \$\{isUpdated\}/);
  assert.match(unin, /SetShellVarContext current[\s\S]*RMDir[\s\S]*SetShellVarContext all/);
  assert.ok(!pkg.build.nsis.deleteAppDataOnUninstall, 'handled in customUnInstall instead');
});
test('the app keeps its session in the app data folder (so uninstall removes it)', () => {
  const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
  assert.ok(!/setPath\('userData'/.test(main), 'userData must stay the default folder');
});

test('an automatic update that gives up starts the current version again', () => {
  assert.match(nsh, /IDRETRY trexCloseLoop\s*\n(?:\s*;[^\n]*\n)*\s*\$\{if\} \$trexUpdating == 1\s*\n\s*\$\{andIf\} \$\{FileExists\} "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"\s*\n\s*Exec '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --hidden'/);
});

console.log(`Installer: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
