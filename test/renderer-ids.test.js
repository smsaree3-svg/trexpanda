'use strict';

// Every element the desktop window's scripts look up by id must exist in index.html
// (or be created by that script). A redesign that drops one would otherwise break the
// screen at runtime — e.g. Settings failing to load or save.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '../src/renderer');
const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
let checked = 0;
for (const f of ['renderer.js', 'support.js']) {
  const js = fs.readFileSync(path.join(dir, f), 'utf8');
  const used = [...new Set([...js.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]))];
  const madeHere = new Set([...js.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]));
  const missing = used.filter((id) => !html.includes('id="' + id + '"') && !madeHere.has(id));
  assert.deepStrictEqual(missing, [], f + ' uses ids missing from index.html: ' + missing.join(', '));
  assert(html.includes('<script src="' + f + '"></script>'), 'index.html must load ' + f);
  checked += used.length;
  console.log('  ok  ' + f + ': ' + used.length + ' element ids present');
}
console.log(`\nrenderer ids: ${checked} checked`);
