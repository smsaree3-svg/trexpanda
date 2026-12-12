// Time-range filter for the "time saved" figures (src/renderer/usage-range.js).
const assert = require('assert');
const UR = require('../src/renderer/usage-range');
const { combineUsage, Store } = require('../src/store');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ': ' + e.message); }
}
const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
const now = at(2026, 12, 12);

function sample() {
  const t = { expansions: 0, savedChars: 0, typedChars: 0 };
  const add = (ms, saved) => { t.expansions++; t.savedChars += saved; t.typedChars += 3; UR.recordDated(t, saved, 3, ms); };
  add(at(2025, 10, 5), 1000);   // 14 months ago
  add(at(2026, 3, 1), 100);     // ~9 months ago
  add(at(2026, 11, 20), 50);    // 22 days ago
  add(at(2026, 12, 1), 20);     // 11 days ago, this month
  add(at(2026, 12, 8), 7);      // 4 days ago
  add(at(2026, 12, 12, 9), 3);  // today
  return t;
}

test('Lifetime = all totals', () => {
  const r = UR.usageInRange(sample(), 'all', now);
  assert.deepStrictEqual([r.expansions, r.savedChars], [6, 1180]);
});
test('Last 7 days counts today and the 6 days before', () => {
  const r = UR.usageInRange(sample(), '7d', now);
  assert.deepStrictEqual([r.expansions, r.savedChars], [2, 10]);
});
test('Last 30 days', () => {
  const r = UR.usageInRange(sample(), '30d', now);
  assert.deepStrictEqual([r.expansions, r.savedChars], [4, 80]);
});
test('This month (calendar month)', () => {
  const r = UR.usageInRange(sample(), 'month', now);
  assert.deepStrictEqual([r.expansions, r.savedChars], [3, 30]);
});
test('Last 12 months (this month + 11 before)', () => {
  const r = UR.usageInRange(sample(), '12m', now);
  assert.deepStrictEqual([r.expansions, r.savedChars], [5, 180]);
});
test('buckets stay small enough for the synced row (35 days, 13 months)', () => {
  const t = { expansions: 0 };
  for (let i = 0; i < 800; i++) UR.recordDated(t, 10, 2, now - (800 - i) * 86400000);
  assert.ok(Object.keys(t.d).length <= 35);
  assert.ok(Object.keys(t.m).length <= 13);
  assert.ok(JSON.stringify(t).length < 2000, 'totals JSON ' + JSON.stringify(t).length);
});
test('first dated day is kept and earliest across devices wins', () => {
  const a = sample(); const b = { expansions: 1 }; UR.recordDated(b, 5, 1, at(2026, 12, 10));
  assert.strictEqual(a.df, '2025-10-05');
  const c = combineUsage({ byKey: {}, totals: b }, [{ device_id: 'other', by_key: {}, totals: a }], 'me');
  assert.strictEqual(c.totals.df, '2025-10-05');
  assert.deepStrictEqual(c.totals.d['2026-12-10'], [1, 5, 1]);
  assert.strictEqual(UR.usageInRange(c.totals, '7d', now).expansions, 3);
});
test('note: shown only when a range reaches back before dated counting began', () => {
  const t = { expansions: 50, savedChars: 5000 }; // older, undated use
  assert.strictEqual(UR.rangeIncomplete(t, '7d', now), true);
  UR.recordDated(t, 10, 2, at(2026, 12, 11)); t.expansions++;
  assert.strictEqual(UR.rangeIncomplete(t, '7d', now), true);   // range starts Dec 6 < Dec 11
  assert.strictEqual(UR.rangeIncomplete(t, 'all', now), false);
  const later = at(2026, 12, 25);
  assert.strictEqual(UR.rangeIncomplete(t, '7d', later), false); // range starts Dec 19 > Dec 11
  const fresh = { expansions: 0 }; UR.recordDated(fresh, 1, 1, at(2026, 1, 1)); fresh.expansions = 1;
  assert.strictEqual(UR.rangeIncomplete(fresh, '12m', now), false); // everything is dated
});
test('Store.recordUse fills the dated buckets', () => {
  const mem = {}; const backend = { get: (k, d) => (k in mem ? mem[k] : d), set: (k, v) => { mem[k] = v; } };
  const s = new Store(backend);
  s.recordUse('id1', 3, 30, now);
  const u = s.getUsageStats();
  assert.deepStrictEqual(u.totals.d['2026-12-12'], [1, 27, 3]);
  assert.deepStrictEqual(u.totals.m['2026-12'], [1, 27, 3]);
});
test('the window loads usage-range.js before renderer.js and has the range menu', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.indexOf('src="usage-range.js"') > 0 && html.indexOf('src="usage-range.js"') < html.indexOf('src="renderer.js"'));
  for (const v of UR.RANGES) assert.match(html, new RegExp('<option value="' + v + '"'));
});

console.log(`Usage range: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
