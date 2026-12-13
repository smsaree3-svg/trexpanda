#!/usr/bin/env bash
# Runs the RLS regression tests against a THROWAWAY database on a LOCAL Postgres (15+).
# Usage:  PGHOST=/var/run/postgresql PGUSER=postgres supabase/tests/run.sh
# It creates a temporary database, loads the schema and tests, then drops it.
# It refuses to run against anything that looks like a hosted Supabase project.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"

case "${PGHOST:-localhost}" in
  *supabase.co*|*supabase.com*|*pooler*) echo "Refusing: PGHOST points at a hosted project. Use a local Postgres." >&2; exit 2 ;;
esac

db="trexpanda_rls_test_$$"
psql -X -q -v ON_ERROR_STOP=1 -d postgres -c "create database $db" >/dev/null
trap 'psql -X -q -d postgres -c "drop database if exists $db" >/dev/null 2>&1 || true' EXIT

run() { psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f "$1" >/dev/null 2>&1 || { echo "FAILED loading $1" >&2; psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f "$1" >&2; exit 1; }; }
run "$here/00_supabase_stub.sql"
run "$root/schema.sql"
run "$here/10_fixtures.sql"      # users exist BEFORE billing.sql, so an email-matched admin seed would fire
run "$root/billing.sql"
run "$root/migrations/20261017_security_hardening.sql"
run "$root/migrations/20261017_security_hardening.sql"   # idempotent
run "$root/migrations/20261026_account_deletion.sql"
run "$root/migrations/20261026_account_deletion.sql"     # idempotent
run "$root/migrations/20261026b_audit_fixes.sql"
run "$root/migrations/20261026b_audit_fixes.sql"         # idempotent
run "$root/migrations/20261030_audit_fixes.sql"
run "$root/migrations/20261030_audit_fixes.sql"          # idempotent
run "$root/migrations/20261129_support_center.sql"
run "$root/migrations/20261129_support_center.sql"   # idempotent
run "$root/migrations/20261028_usage_stats.sql"           # the admin console reads usage counts
run "$root/migrations/20261212_admin_console.sql"
run "$root/migrations/20261212_admin_console.sql"    # idempotent
run "$root/migrations/20261213_support_status.sql"
run "$root/schema.sql"           # re-running the base files must not undo the hardening
run "$root/billing.sql"
run "$root/migrations/20261213_account_features.sql"
run "$root/migrations/20261213_account_features.sql"     # idempotent
run "$root/migrations/20261214_friend_request_email.sql"
run "$root/migrations/20261214_friend_request_email.sql"  # idempotent
run "$root/migrations/20261212b_two_step_required.sql"   # last: covers every table
run "$root/migrations/20261212b_two_step_required.sql"   # idempotent
out="$(psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f "$here/rls_test.sql" 2>&1)"; echo "$out" | grep -E "ok:|FAIL|PASSED|ERROR"
echo "$out" | grep -q "ALL RLS TESTS PASSED" || exit 1
out="$(psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f "$here/support_test.sql" 2>&1)"; echo "$out" | grep -E "ok:|FAIL|PASSED|ERROR"
echo "$out" | grep -q "ALL SUPPORT TESTS PASSED" || exit 1
out="$(psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f "$here/two_step_test.sql" 2>&1)"; echo "$out" | grep -E "ok:|FAIL|PASSED|ERROR"
echo "$out" | grep -q "ALL TWO-STEP TESTS PASSED" || exit 1
out="$(psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f "$here/admin_test.sql" 2>&1)" || { echo "$out" | grep -E "ok:|ERROR|FAIL" | tail -5; exit 1; }; echo "$out" | grep -E "ok:|FAIL|PASSED|ERROR"
echo "$out" | grep -q "ALL ADMIN TESTS PASSED" || exit 1
out="$(psql -X -q -v ON_ERROR_STOP=1 -d "$db" -f "$here/account_test.sql" 2>&1)" || { echo "$out" | grep -E "ok:|ERROR|FAIL" | tail -5; exit 1; }; echo "$out" | grep -E "ok:|FAIL|PASSED|ERROR"
echo "$out" | grep -q "ALL ACCOUNT TESTS PASSED" || exit 1
