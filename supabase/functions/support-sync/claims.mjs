// Which GitHub Actions jobs may talk to the support center.
// Pure function so it can be unit-tested outside Deno (test/support-sync.test.js).
//
// Only the support-sync workflow, on the main branch of the Trexpanda repository,
// triggered by its schedule or by a person (workflow_dispatch). A pull request,
// a fork, another branch or another workflow is refused — so code under review
// can never act on tickets.
export function checkClaims(c, repo) {
  if (!c || typeof c !== 'object') return 'no claims';
  if (c.repository !== repo) return 'wrong repository';
  if (c.ref !== 'refs/heads/main') return 'wrong branch';
  const wf = String(c.workflow_ref || '');
  if (wf !== repo + '/.github/workflows/support-sync.yml@refs/heads/main') return 'wrong workflow';
  if (!['schedule', 'workflow_dispatch'].includes(String(c.event_name || ''))) return 'wrong event';
  return null;
}

export const TICKET_REF = /^TX-[A-Z2-9]{6}$/;
