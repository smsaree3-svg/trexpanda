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
test('also closes anything still running from the install folder', () => {
  assert.match(nsh, /ExecutablePath\.StartsWith\(\$\$d/);
  assert.match(nsh, /\$\$d = '\$INSTDIR\\'/);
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

console.log(`Installer: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
