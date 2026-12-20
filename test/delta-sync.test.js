'use strict';

// Delta pulls for personal snippet sync (store.planSnippetPull / buildSnippetSyncCache)
// and the quota-safe fetch that keeps people signed in when the backend refuses service.
const assert = require('assert');
const { mergeSnippetsForSync, planSnippetPull, buildSnippetSyncCache, SYNC_FULL_EVERY_MS } = require('../src/store');

let passed = 0;
const pending = [];
function test(name, fn) {
  const done = () => { passed++; console.log('  ok  ' + name); };
  try {
    const r = fn();
    if (r && r.then) { pending.push(r.then(done).catch((e) => { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; })); return; }
    done();
  } catch (e) { console.error('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
}

const UID = 'user-1';

/** A fake cloud table plus one device, running the same steps as main.js syncPersonal. */
function makeDevice(cloud) {
  const dev = { live: [], tombs: [], cache: null, pulledFull: 0 };
  dev.sync = (now) => {
    const index = cloud.rows.map((r) => ({ id: r.id, updated_at: r.updated_at, deleted_at: r.deleted_at }));
    const plan = planSnippetPull({ index, cache: dev.cache, uid: UID, now, live: dev.live, tombstones: dev.tombs });
    const want = new Set(plan.fetchIds);
    const remote = cloud.rows.filter((r) => want.has(r.id)).map((r) => ({ ...r }));
    dev.pulledFull += remote.length;
    const merged = mergeSnippetsForSync({ live: plan.live, tombstones: plan.tombstones, remote, now });
    dev.live = plan.keepLive.concat(merged.live);
    dev.tombs = plan.keepTombs.concat(merged.tombstones);
    for (const row of merged.push) {
      const i = cloud.rows.findIndex((r) => r.id === row.id);
      if (i >= 0) cloud.rows[i] = { ...row }; else cloud.rows.push({ ...row });
    }
    dev.cache = buildSnippetSyncCache({ uid: UID, index, pushed: merged.push, live: dev.live, tombstones: dev.tombs,
      fullAt: plan.full ? now : dev.cache.fullAt });
    return { plan, pulled: remote.length, pushed: merged.push.length };
  };
  return dev;
}

const T0 = Date.parse('2026-12-20T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const snip = (id, trigger, text, ms, extra = {}) => ({ id, trigger, replacement: text, label: trigger, enabled: true, origin: 'personal', updatedAt: iso(ms), ...extra });
const byTrigger = (list) => list.map((s) => s.trigger + '=' + s.replacement).sort();

test('first sync is a full pull; an unchanged second sync downloads nothing', () => {
  const cloud = { rows: [
    { id: 'a', trigger: ';a', replacement: 'A', label: ';a', html: null, attachment: { type: 'image', name: 'big.png', data: 'x'.repeat(1000) }, enabled: true, updated_at: '2026-12-19T10:00:00+00:00', deleted_at: null },
    { id: 'b', trigger: ';b', replacement: 'B', label: ';b', html: null, attachment: null, enabled: true, updated_at: '2026-12-19T11:00:00.000+00:00', deleted_at: null },
  ] };
  const d = makeDevice(cloud);
  const first = d.sync(T0);
  assert.strictEqual(first.plan.full, true);
  assert.strictEqual(first.pulled, 2);
  assert.deepStrictEqual(byTrigger(d.live), [';a=A', ';b=B']);
  const second = d.sync(T0 + 30 * 60 * 1000);
  assert.strictEqual(second.plan.full, false);
  assert.strictEqual(second.pulled, 0, 'nothing changed, so no rows (and no images) are downloaded');
  assert.strictEqual(second.pushed, 0);
  assert.deepStrictEqual(byTrigger(d.live), [';a=A', ';b=B']);
  assert.ok(d.live.find((s) => s.id === 'a').attachment, 'kept snippets keep their attachment');
});

test('timestamps compare as instants, not strings (server and client format them differently)', () => {
  const cloud = { rows: [] };
  const d = makeDevice(cloud);
  d.live = [snip('a', ';a', 'A', T0 - 1000)];
  d.sync(T0); // pushes with a ...Z timestamp
  // The server hands the same instant back in its own format.
  cloud.rows = cloud.rows.map((r) => ({ ...r, updated_at: r.updated_at.replace('.000Z', '+00:00') }));
  const again = d.sync(T0 + 1000);
  assert.strictEqual(again.pulled, 0);
  assert.strictEqual(again.pushed, 0);
});

test('only rows changed elsewhere are downloaded, and the change lands', () => {
  const cloud = { rows: [] };
  const pc = makeDevice(cloud);
  const phone = makeDevice(cloud);
  pc.live = [snip('a', ';a', 'A', T0 - 5000), snip('b', ';b', 'B', T0 - 5000), snip('c', ';c', 'C', T0 - 5000)];
  pc.sync(T0);
  phone.sync(T0 + 1);
  // Phone edits b and deletes c.
  phone.live = phone.live.map((s) => (s.id === 'b' ? { ...s, replacement: 'B2', updatedAt: iso(T0 + 100) } : s)).filter((s) => s.id !== 'c');
  phone.tombs = [{ id: 'c', trigger: ';c', deletedAt: iso(T0 + 100) }];
  const ph = phone.sync(T0 + 200);
  assert.strictEqual(ph.pushed, 2);
  const r = pc.sync(T0 + 300);
  assert.strictEqual(r.pulled, 2, 'just the edited and the deleted row');
  assert.deepStrictEqual(byTrigger(pc.live), [';a=A', ';b=B2']);
  assert.ok(pc.tombs.some((t) => t.id === 'c'));
});

test('a local edit is pushed and its row is fetched for the merge', () => {
  const cloud = { rows: [] };
  const d = makeDevice(cloud);
  d.live = [snip('a', ';a', 'A', T0 - 5000), snip('b', ';b', 'B', T0 - 5000)];
  d.sync(T0);
  d.live = d.live.map((s) => (s.id === 'a' ? { ...s, replacement: 'A2', updatedAt: iso(T0 + 50) } : s));
  const r = d.sync(T0 + 100);
  assert.strictEqual(r.pulled, 1);
  assert.strictEqual(r.pushed, 1);
  assert.strictEqual(cloud.rows.find((x) => x.id === 'a').replacement, 'A2');
});

test('delta sync ends in the same state as a full sync', () => {
  const run = (useCache) => {
    const cloud = { rows: [] };
    const pc = makeDevice(cloud);
    const phone = makeDevice(cloud);
    const step = (dev, now) => { if (!useCache) dev.cache = null; return dev.sync(now); };
    pc.live = [snip('a', ';a', 'A', T0 - 9000), snip('b', ';b', 'B', T0 - 9000)];
    step(pc, T0);
    phone.live = [snip('p', ';p', 'P', T0 + 10)];
    step(phone, T0 + 20);
    step(pc, T0 + 30);
    pc.live = pc.live.map((s) => (s.id === 'p' ? { ...s, replacement: 'P-pc', updatedAt: iso(T0 + 40) } : s));
    phone.live = phone.live.map((s) => (s.id === 'a' ? { ...s, replacement: 'A-phone', updatedAt: iso(T0 + 45) } : s));
    step(pc, T0 + 50);
    step(phone, T0 + 60);
    step(pc, T0 + 70);
    return { pc: byTrigger(pc.live), phone: byTrigger(phone.live), cloud: cloud.rows.map((r) => r.id + ':' + r.replacement).sort(), pulled: pc.pulledFull + phone.pulledFull };
  };
  const full = run(false);
  const delta = run(true);
  assert.deepStrictEqual(delta.pc, full.pc);
  assert.deepStrictEqual(delta.phone, full.phone);
  assert.deepStrictEqual(delta.cloud, full.cloud);
  assert.deepStrictEqual(delta.pc, [';a=A-phone', ';b=B', ';p=P-pc']);
  assert.ok(delta.pulled < full.pulled, `delta pulled ${delta.pulled} rows, full pulled ${full.pulled}`);
});

test('a different account, a missing cache or a day-old cache means a full pull', () => {
  const index = [{ id: 'a', updated_at: iso(T0), deleted_at: null }];
  const live = [snip('a', ';a', 'A', T0)];
  const cache = buildSnippetSyncCache({ uid: UID, index, live, tombstones: [], fullAt: T0 });
  assert.strictEqual(planSnippetPull({ index, cache, uid: UID, live, now: T0 + 1000 }).fetchIds.length, 0);
  assert.strictEqual(planSnippetPull({ index, cache, uid: 'someone-else', live, now: T0 + 1000 }).full, true);
  assert.strictEqual(planSnippetPull({ index, cache: null, uid: UID, live, now: T0 + 1000 }).full, true);
  assert.strictEqual(planSnippetPull({ index, cache, uid: UID, live, now: T0 + SYNC_FULL_EVERY_MS + 1 }).full, true);
});

test('an expired local tombstone does not make its deleted row download every time', () => {
  const index = [{ id: 'gone', updated_at: iso(T0), deleted_at: iso(T0) }];
  const cache = buildSnippetSyncCache({ uid: UID, index, live: [], tombstones: [], fullAt: T0 });
  assert.deepStrictEqual(planSnippetPull({ index, cache, uid: UID, live: [], tombstones: [], now: T0 + 1000 }).fetchIds, []);
});

test('quotaSafeFetch reports a 402 (service restricted) as 503 and leaves other answers alone', async () => {
  const realFetch = global.fetch;
  try {
    const client = require('../src/cloud/client');
    global.fetch = async () => new Response('{"message":"restricted"}', { status: 402, headers: { 'content-type': 'application/json' } });
    const r = await client.quotaSafeFetch('https://example.test/auth/v1/token');
    assert.strictEqual(r.status, 503);
    assert.strictEqual(await r.text(), '{"message":"restricted"}');
    assert.strictEqual(r.headers.get('content-type'), 'application/json');
    global.fetch = async () => new Response('{"error":"invalid_grant"}', { status: 400 });
    assert.strictEqual((await client.quotaSafeFetch('https://example.test/auth/v1/token')).status, 400);
  } finally {
    global.fetch = realFetch;
  }
});

Promise.all(pending).then(() => {
  console.log(`\n${passed} delta-sync tests passed`);
});
