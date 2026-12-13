-- Two-step sign-in, enforced by the database (2026-12-12).
--
-- WAIT BEFORE APPLYING: the Android and iPhone apps do not ask for the
-- authenticator code yet. Once this is applied, an account with two-step on
-- that signs in on a phone gets an aal1 session and sees no data. Apply it
-- only after the phone apps can enter the code.
--
-- The desktop app lets people turn on two-step sign-in with an authenticator app
-- (Supabase TOTP factors). The app already asks for the 6-digit code, but a
-- password alone still gives a session at assurance level aal1, which could
-- read the account's data straight from the API. This adds one RESTRICTIVE
-- policy to every public table with row-level security:
--
--   accounts WITHOUT a verified authenticator: unchanged (aal1 is enough);
--   accounts WITH one: rows are only visible/changeable from an aal2 session,
--   i.e. after the 6-digit code was entered.
--
-- Restrictive policies are ANDed with the existing ones, so nothing becomes
-- MORE open. The service role bypasses RLS as before. Functions marked
-- SECURITY DEFINER are not covered by RLS; they keep their own checks.
-- Tables created later need this policy too: re-run this file after adding one.
--
-- Apply by hand in the Supabase SQL editor (CI never applies migrations).
-- Safe to run more than once. Compatible with the admin console migration
-- (20261212_admin_console.sql), which reads the same "aal" claim.

-- True when the current session may see two-step-protected rows.
create or replace function public.two_step_ok()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'aal',
                  nullif(current_setting('request.jwt.claim.aal', true), ''), '') = 'aal2'
      or not exists (
        select 1 from auth.mfa_factors f
        where f.user_id = auth.uid() and f.status = 'verified'
      );
$$;

revoke all on function public.two_step_ok() from public;
grant execute on function public.two_step_ok() to anon, authenticated, service_role;

do $$
declare
  t record;
begin
  for t in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
  loop
    execute format('drop policy if exists two_step_required on public.%I', t.relname);
    execute format(
      'create policy two_step_required on public.%I as restrictive for all to authenticated '
      'using (public.two_step_ok()) with check (public.two_step_ok())', t.relname);
  end loop;
end $$;
