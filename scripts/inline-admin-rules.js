#!/usr/bin/env node
'use strict';
// Copies supabase/functions/admin-actions/rules.mjs into index.ts between the
// BEGIN/END markers, so the function is ONE file (it can be pasted into the
// dashboard editor, like support-sync). test/admin-actions.test.js fails if the
// copy is out of date. Run: node scripts/inline-admin-rules.js
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '../supabase/functions/admin-actions');

function inlined() {
  const src = fs.readFileSync(path.join(dir, 'rules.mjs'), 'utf8').replace(/\r\n/g, '\n');
  return src
    .split('\n').filter((l) => !/^\/\/ (Pure access rules|imports, so the|Node tests)/.test(l)).join('\n')
    .replace(/^export (function|const)/gm, '$1')
    .replace(/^function (\w+)\(([^)]*)\)/gm, (_m, name, params) =>
      'function ' + name + '(' + params.split(',').map((p) => p.trim()).filter(Boolean).map((p) => p + ': any').join(', ') + '): any')
    .replace(/^const ACTIONS = /m, 'const ACTIONS: Record<string, { super: boolean; target?: boolean }> = ')
    .trim();
}

function build(index) {
  const [head, rest] = index.split('// BEGIN rules.mjs\n');
  const tail = rest.split('// END rules.mjs')[1];
  return head + '// BEGIN rules.mjs\n' + inlined() + '\n// END rules.mjs' + tail;
}

module.exports = { build, inlined };
if (require.main === module) {
  const file = path.join(dir, 'index.ts');
  fs.writeFileSync(file, build(fs.readFileSync(file, 'utf8')));
  console.log('admin-actions/index.ts updated');
}
