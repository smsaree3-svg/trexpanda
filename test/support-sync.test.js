'use strict';

// Who may talk to the support center from GitHub Actions (supabase/functions/support-sync/claims.mjs).
const assert = require('assert');

(async () => {
  const { checkClaims, TICKET_REF } = await import('../supabase/functions/support-sync/claims.mjs');
  const REPO = 'smsaree3-svg/trexpanda';
  const good = { repository: REPO, ref: 'refs/heads/main', workflow_ref: REPO + '/.github/workflows/support-sync.yml@refs/heads/main', event_name: 'schedule' };
  const cases = [
    ['the scheduled sync on main', good, null],
    ['a manual run', Object.assign({}, good, { event_name: 'workflow_dispatch' }), null],
    ['another repository (fork)', Object.assign({}, good, { repository: 'evil/trexpanda' }), 'wrong repository'],
    ['another branch', Object.assign({}, good, { ref: 'refs/heads/fix/tx-abc234' }), 'wrong branch'],
    ['another workflow', Object.assign({}, good, { workflow_ref: REPO + '/.github/workflows/ci.yml@refs/heads/main' }), 'wrong workflow'],
    ['the sync file from a PR branch', Object.assign({}, good, { workflow_ref: REPO + '/.github/workflows/support-sync.yml@refs/pull/9/merge' }), 'wrong workflow'],
    ['a pull_request event', Object.assign({}, good, { event_name: 'pull_request' }), 'wrong event'],
    ['no claims', null, 'no claims'],
  ];
  let n = 0;
  for (const [name, claims, want] of cases) {
    assert.strictEqual(checkClaims(claims, REPO), want, name);
    console.log('  ok  ' + name + (want ? ' → refused (' + want + ')' : ' → allowed'));
    n++;
  }
  assert(TICKET_REF.test('TX-ABC234') && !TICKET_REF.test('TX-ABC23') && !TICKET_REF.test('TX-ABC2340') && !TICKET_REF.test('SL-ABC234'));
  const fs = require('fs');
  const idx = fs.readFileSync(require('path').join(__dirname, '../supabase/functions/support-sync/index.ts'), 'utf8');
  const inlined = idx.split('// BEGIN claims.mjs')[1].split('\n').slice(1).join('\n').split('// END claims.mjs')[0].replace('(c: any, repo: string)', '(c, repo)').trim();
  const source = fs.readFileSync(require('path').join(__dirname, '../supabase/functions/support-sync/claims.mjs'), 'utf8').replace(/export (function|const)/g, '$1').trim();
  assert.strictEqual(inlined, source, 'index.ts must inline claims.mjs exactly');
  console.log('  ok  the deployed function uses exactly the tested claim rules');
  console.log(`\nsupport-sync claims: ${n + 2} passed`);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
