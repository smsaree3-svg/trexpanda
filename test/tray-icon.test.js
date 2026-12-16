'use strict';

// Mac menu bar icon: a one-colour template image (like the system icons), so
// macOS tints it for light and dark menu bars. Windows keeps the colour panda.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
}
const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');

/** Width, height, colour type of a PNG from its IHDR header. */
function png(file) {
  const b = fs.readFileSync(path.join(root, 'assets', file));
  assert.strictEqual(b.toString('ascii', 1, 4), 'PNG', file + ' is a PNG');
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), colorType: b[25] };
}

test('template icons exist at 1x and 2x with transparency', () => {
  const a = png('trayTemplate.png');
  const b = png('trayTemplate@2x.png');
  assert.deepStrictEqual([a.w, a.h], [18, 18]);
  assert.deepStrictEqual([b.w, b.h], [36, 36]);
  // 6 = RGBA, 4 = grey + alpha: macOS uses only the alpha of a template image.
  assert(a.colorType === 6 || a.colorType === 4, '1x has alpha');
  assert(b.colorType === 6 || b.colorType === 4, '2x has alpha');
});

test('Mac uses the template image, Windows the colour tray icon', () => {
  assert(/isMac \? 'trayTemplate\.png' : 'tray\.png'/.test(main), 'picks per platform');
  assert(/if \(isMac\) img\.setTemplateImage\(true\)/.test(main), 'marked as template');
  assert(fs.existsSync(path.join(root, 'assets/tray.png')), 'Windows icon kept');
});

test('no menu bar tooltip on the Mac (it can get stuck mid-screen); Windows keeps it', () => {
  assert(/if \(process\.platform !== 'darwin'\) tray\.setToolTip\(/.test(main), 'tooltip only off the Mac');
  assert.strictEqual((main.match(/setToolTip\(/g) || []).length, 1, 'no other tooltip calls');
});

console.log(`\ntray-icon: ${passed} passed`);
