-- Account features (20261213_account_features.sql): delete with an emailed
-- code, refer a friend, download my data. Synthetic users only.

-- D1: delete needs a session made from an emailed code in the last 15 minutes.
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
select set_config('request.jwt.claims', json_build_object('sub','00000000-0000-0000-0000-00000000000a','aal','aal1',
  'amr', json_build_array(json_build_object('method','password','timestamp', extract(epoch from now())::bigint)))::text, true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.delete_my_account_confirmed();
  if r->>'error' <> 'code_needed' then raise exception 'D1 FAIL: password session deleted the account: %', r; end if;
  raise notice 'D1 ok: a password session alone cannot delete the account';
end $$;
rollback;

begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
select set_config('request.jwt.claims', json_build_object('sub','00000000-0000-0000-0000-00000000000a','aal','aal1',
  'amr', json_build_array(json_build_object('method','otp','timestamp', extract(epoch from now())::bigint - 3600)))::text, true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.delete_my_account_confirmed();
  if r->>'error' <> 'code_needed' then raise exception 'D2 FAIL: an hour-old code still worked: %', r; end if;
  raise notice 'D2 ok: an old emailed code does not count';
end $$;
rollback;

begin;
insert into auth.mfa_factors(user_id, status) values ('00000000-0000-0000-0000-00000000000a', 'verified');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
select set_config('request.jwt.claims', json_build_object('sub','00000000-0000-0000-0000-00000000000a','aal','aal1',
  'amr', json_build_array(json_build_object('method','otp','timestamp', extract(epoch from now())::bigint)))::text, true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.delete_my_account_confirmed();
  if r->>'error' <> 'two_step_needed' then raise exception 'D3 FAIL: two-step account deleted without the app code: %', r; end if;
  raise notice 'D3 ok: with two-step on, the authenticator code is needed too';
end $$;
rollback;

begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
select set_config('request.jwt.claims', json_build_object('sub','00000000-0000-0000-0000-00000000000a','aal','aal1',
  'amr', json_build_array(json_build_object('method','otp','timestamp', extract(epoch from now())::bigint - 60)))::text, true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.delete_my_account_confirmed();
  if (r->>'ok')::boolean is not true then raise exception 'D4 FAIL: fresh code did not delete: %', r; end if;
  raise notice 'D4 ok: a fresh emailed code deletes the account';
end $$;
reset role;
do $$ begin
  if exists (select 1 from auth.users where id = '00000000-0000-0000-0000-00000000000a') then raise exception 'D4 FAIL: user still there'; end if;
end $$;
rollback;

-- R: refer a friend.
begin;
insert into auth.users(id, email, email_confirmed_at, created_at) values
  ('00000000-0000-0000-0000-0000000000c1','carol@example.test', now(), now() - interval '30 days');
insert into public.usage_stats(user_id, device_id, platform) values
  ('00000000-0000-0000-0000-00000000000b','DEVICE-BOB-0001','windows');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-00000000000a","aal":"aal1"}',true);
set local role authenticated;
create temp table t_code as select public.my_referral()->>'code' as code;
do $$ declare c text := (select code from t_code); r jsonb; begin
  if c !~ '^ALIC[0-9]{5}$' then raise exception 'R1 FAIL: code looks wrong: %', c; end if;
  if (public.my_referral()->>'code') <> c then raise exception 'R1 FAIL: code changed on second call'; end if;
  r := public.use_referral_code(c, 'DEVICE-ALICE-01');
  if (r->>'ok')::boolean then raise exception 'R1 FAIL: own code accepted'; end if;
  raise notice 'R1 ok: one stable invite code per account; your own code is refused';
end $$;
-- bob on a device carol never used: alice earns 30 days
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-00000000000b","aal":"aal1"}',true);
do $$ declare c text := (select code from t_code); r jsonb; begin
  r := public.use_referral_code(lower(c), 'DEVICE-BOB-0001');
  if (r->>'ok')::boolean is not true then raise exception 'R2 FAIL: friend could not use the code: %', r; end if;
  r := public.use_referral_code(c, 'DEVICE-BOB-0001');
  if (r->>'ok')::boolean then raise exception 'R2 FAIL: second code accepted'; end if;
  raise notice 'R2 ok: a new account uses a friend''s code once';
end $$;
reset role;
do $$ declare u timestamptz; begin
  select unlocked_until into u from public.grants where user_id = '00000000-0000-0000-0000-00000000000a';
  if u is null or u < now() + interval '29 days' or u > now() + interval '31 days' then raise exception 'R3 FAIL: reward was %', u; end if;
  raise notice 'R3 ok: the inviter got 1 month of Pro';
end $$;
-- carol: account too old; and a device used by another account
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000c1',true);
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-0000000000c1","aal":"aal1"}',true);
set local role authenticated;
do $$ declare c text := (select code from t_code); r jsonb; begin
  r := public.use_referral_code(c, 'DEVICE-CAROL-01');
  if (r->>'ok')::boolean or r->>'error' not like '%14 days%' then raise exception 'R4 FAIL: old account: %', r; end if;
  raise notice 'R4 ok: codes only work in the first 14 days';
end $$;
reset role;
update auth.users set created_at = now() where id = '00000000-0000-0000-0000-0000000000c1';
set local role authenticated;
do $$ declare c text := (select code from t_code); r jsonb; begin
  r := public.use_referral_code(c, 'DEVICE-BOB-0001');
  if (r->>'ok')::boolean or r->>'error' not like '%another Trexpanda account%' then raise exception 'R5 FAIL: reused device: %', r; end if;
  if (public.my_referral()->>'can_use_code')::boolean is not true then raise exception 'R5 FAIL: can_use_code'; end if;
  raise notice 'R5 ok: a computer used by another account can''t use a code';
end $$;
rollback;

-- R6: the reward stops at 12 months a year.
begin;
insert into public.referral_codes(user_id, code) values ('00000000-0000-0000-0000-00000000000a','ALIC12345');
insert into public.referrals(referrer_id, code, reward_days) select '00000000-0000-0000-0000-00000000000a','ALIC12345',30 from generate_series(1,12);
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-00000000000b","aal":"aal1"}',true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.use_referral_code('ALIC12345', null);
  if (r->>'ok')::boolean is not true then raise exception 'R6 FAIL: %', r; end if;
end $$;
reset role;
do $$ begin
  if exists (select 1 from public.grants where user_id = '00000000-0000-0000-0000-00000000000a' and source = 'referral') then
    raise exception 'R6 FAIL: reward past the yearly cap';
  end if;
  raise notice 'R6 ok: rewards stop at 12 months a year';
end $$;
rollback;

-- R7: the tables are not readable directly.
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
set local role authenticated;
do $$ begin
  begin perform 1 from public.referrals; raise exception 'R7 FAIL: referrals readable';
  exception when insufficient_privilege then null; end;
  begin perform 1 from public.referral_codes; raise exception 'R7 FAIL: referral_codes readable';
  exception when insufficient_privilege then null; end;
  raise notice 'R7 ok: referral tables are only reachable through the functions';
end $$;
rollback;

-- E: download my data.
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-00000000000a","aal":"aal1"}',true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.my_account_export();
  if r#>>'{account,email}' <> 'alice@example.test' then raise exception 'E1 FAIL: %', r; end if;
  if r#>>'{profile,username}' <> 'alice.real' then raise exception 'E1 FAIL: profile %', r->'profile'; end if;
  if r::text like '%token%' or r::text like '%stripe_customer%' then raise exception 'E1 FAIL: internal fields leaked'; end if;
  if r::text like '%bob@example.test%' then raise exception 'E1 FAIL: another person''s email in the export'; end if;
  raise notice 'E1 ok: the export has your account and nothing internal';
end $$;
rollback;

begin;
insert into auth.mfa_factors(user_id, status) values ('00000000-0000-0000-0000-00000000000a', 'verified');
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-00000000000a","aal":"aal1"}',true);
set local role authenticated;
do $$ begin
  begin perform public.my_account_export(); raise exception 'E2 FAIL: export without two-step code';
  exception when insufficient_privilege then null; end;
  raise notice 'E2 ok: with two-step on, the export needs the code';
end $$;
rollback;

-- F: a friend request emails the person who was added (once).
begin;
insert into auth.users(id, email, email_confirmed_at, created_at) values
  ('00000000-0000-0000-0000-0000000000c2','dave@example.test', now(), now());
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
select set_config('request.jwt.claims','{"sub":"00000000-0000-0000-0000-00000000000a","aal":"aal1"}',true);
set local role authenticated;
insert into public.friendships(requester_id, addressee_id)
  values ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000c2');
reset role;
do $$ declare n int; p jsonb; begin
  select count(*), max(payload::text)::jsonb into n, p from public.email_queue
   where kind = 'friend_request' and user_id = '00000000-0000-0000-0000-0000000000c2';
  if n <> 1 then raise exception 'F1 FAIL: % friend_request emails queued', n; end if;
  if p->>'from_username' <> 'alice.real' then raise exception 'F1 FAIL: payload %', p; end if;
  raise notice 'F1 ok: a friend request queues one email to the person added';
end $$;
rollback;

do $$ begin raise notice 'ALL ACCOUNT TESTS PASSED'; end $$;
