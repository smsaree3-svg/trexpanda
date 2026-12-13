-- Two-step sign-in is enforced by RLS (20261212b_two_step_required.sql).
-- Synthetic users only. Every check raises on failure.

-- An account WITHOUT an authenticator works at aal1 exactly as before.
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000ee',true);
select set_config('request.jwt.claim.aal','aal1',true);
set local role authenticated;
do $$ begin
  if (select count(*) from public.profiles) <> 1 then
    raise exception 'TS1 FAIL: account without two-step lost access to its own profile';
  end if;
  raise notice 'TS1 ok: no authenticator, aal1 still works';
end $$;
rollback;

-- With a verified authenticator, aal1 sees nothing and can change nothing.
begin;
insert into auth.mfa_factors(user_id, status) values ('00000000-0000-0000-0000-0000000000ee', 'verified');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000ee',true);
select set_config('request.jwt.claim.aal','aal1',true);
set local role authenticated;
do $$
declare n int;
begin
  if (select count(*) from public.profiles) <> 0 then
    raise exception 'TS2 FAIL: aal1 session read a two-step account''s profile';
  end if;
  update public.profiles set display_name = 'x' where id = auth.uid();
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'TS2 FAIL: aal1 session changed the profile'; end if;
  raise notice 'TS2 ok: with an authenticator, aal1 is locked out';
end $$;
rollback;

-- ...and after the code (aal2) everything is back.
begin;
insert into auth.mfa_factors(user_id, status) values ('00000000-0000-0000-0000-0000000000ee', 'verified');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000ee',true);
select set_config('request.jwt.claim.aal','aal2',true);
set local role authenticated;
do $$ begin
  if (select count(*) from public.profiles) <> 1 then
    raise exception 'TS3 FAIL: aal2 session could not read its own profile';
  end if;
  raise notice 'TS3 ok: aal2 has normal access';
end $$;
rollback;

-- An unfinished setup (unverified factor) does not lock anyone out.
begin;
insert into auth.mfa_factors(user_id, status) values ('00000000-0000-0000-0000-0000000000ee', 'unverified');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000ee',true);
select set_config('request.jwt.claim.aal','aal1',true);
set local role authenticated;
do $$ begin
  if (select count(*) from public.profiles) <> 1 then
    raise exception 'TS4 FAIL: an unverified factor locked the account';
  end if;
  raise notice 'TS4 ok: unverified factor is ignored';
end $$;
rollback;

-- Every RLS table has the policy.
do $$
declare missing text;
begin
  select string_agg(c.relname, ', ') into missing
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
    and not exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'two_step_required');
  if missing is not null then raise exception 'TS5 FAIL: tables without two_step_required: %', missing; end if;
  raise notice 'TS5 ok: every RLS table is covered';
end $$;

do $$ begin raise notice 'ALL TWO-STEP TESTS PASSED'; end $$;
