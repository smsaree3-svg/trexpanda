// ===========================================================================
// support-sync — the only door between GitHub Actions and the support center.
//
// Called by .github/workflows/support-sync.yml (support/sync.js). There is no
// stored secret: the job presents GitHub's short-lived OIDC token, which this
// function verifies (signature, issuer, audience, repository, branch, workflow,
// event). It then calls the support_sync_* database functions as service_role.
// Those functions can only record facts — report uploaded, PR state, test
// results, release published. Approving a fix or authorizing a release is only
// possible for an admin in the app.
//
// Deploy WITHOUT Supabase JWT verification (the caller is GitHub, not a user):
//   supabase functions deploy support-sync --no-verify-jwt
// Optional secret: SUPPORT_GITHUB_REPO (default smsaree3-svg/trexpanda)
// Auto-provided by Supabase: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// ===========================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';
import { createRemoteJWKSet, jwtVerify } from 'https://esm.sh/jose@5.9.6';
// BEGIN claims.mjs (inlined so the dashboard editor can deploy one file; test/support-sync.test.js keeps them identical)
// Which GitHub Actions jobs may talk to the support center.
// Pure function so it can be unit-tested outside Deno (test/support-sync.test.js).
//
// Only the support-sync workflow, on the main branch of the Trexpanda repository,
// triggered by its schedule or by a person (workflow_dispatch). A pull request,
// a fork, another branch or another workflow is refused — so code under review
// can never act on tickets.
function checkClaims(c: any, repo: string) {
  if (!c || typeof c !== 'object') return 'no claims';
  if (c.repository !== repo) return 'wrong repository';
  if (c.ref !== 'refs/heads/main') return 'wrong branch';
  const wf = String(c.workflow_ref || '');
  if (wf !== repo + '/.github/workflows/support-sync.yml@refs/heads/main') return 'wrong workflow';
  if (!['schedule', 'workflow_dispatch'].includes(String(c.event_name || ''))) return 'wrong event';
  return null;
}

const TICKET_REF = /^TX-[A-Z2-9]{6}$/;
// END claims.mjs

const ISSUER = 'https://token.actions.githubusercontent.com';
const AUDIENCE = 'trexpanda-support';
const REPO = Deno.env.get('SUPPORT_GITHUB_REPO') ?? 'smsaree3-svg/trexpanda';
const JWKS = createRemoteJWKSet(new URL(ISSUER + '/.well-known/jwks'));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : null);

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  let claims: Record<string, unknown>;
  try {
    ({ payload: claims } = await jwtVerify(token, JWKS, { issuer: ISSUER, audience: AUDIENCE }));
  } catch (_) {
    return json({ error: 'invalid token' }, 401);
  }
  const why = checkClaims(claims, REPO);
  if (why) return json({ error: 'forbidden: ' + why }, 403);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch (_) { return json({ error: 'bad json' }, 400); }
  const op = String(body.op ?? '');
  const ref = str(body.ref, 16);
  if (op !== 'state' && !(ref && TICKET_REF.test(ref))) return json({ error: 'bad ticket ref' }, 400);

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });
  const call = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await db.rpc(fn, args);
    if (error) return json({ error: error.message }, 500);
    return json(data);
  };

  switch (op) {
    case 'state':
      return call('support_sync_state', {});
    case 'report':
      return call('support_sync_report', { p_ref: ref, p_body: str(body.body, 100000), p_gitref: str(body.gitref, 64) });
    case 'pr':
      return call('support_sync_pr', {
        p_ref: ref, p_url: str(body.url, 300), p_state: str(body.state, 10), p_head: str(body.head, 64),
        p_tests: str(body.tests, 10), p_merge: str(body.merge, 64), p_detail: str(body.detail, 8000), p_diff: str(body.diff, 200000),
      });
    case 'tagged':
      return call('support_sync_tagged', { p_ref: ref, p_tag: str(body.tag, 40) });
    case 'released':
      return call('support_sync_released', { p_ref: ref, p_version: str(body.version, 40), p_tag: str(body.tag, 40) });
    case 'rollback':
      return call('support_sync_rollback', { p_ref: ref, p_url: str(body.url, 300) });
    default:
      return json({ error: 'unknown op' }, 400);
  }
});
