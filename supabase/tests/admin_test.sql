-- Admin console + email system regression tests (migration 20261212_admin_console.sql).
-- Loaded by run.sh after support_test.sql. Synthetic users only. Every check raises on failure.
-- alice = ...0a, bob = ...0b (admin), mallory = ...ee (not an admin).

insert into public.admins(user_id) values ('00000000-0000-0000-0000-00000000000b') on conflict do nothing;
select set_config('request.jwt.claim.aal', '', false);   -- start every block at aal1

-- A1: an admin WITHOUT two-step is refused everywhere -----------------------------------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
select set_config('request.jwt.claim.aal','aal1',true);
set local role authenticated;
do $$ declare m jsonb; begin
  m := public.admin_me();
  if not (m->>'is_admin')::boolean or (m->>'aal2')::boolean then raise exception 'A1 FAIL: admin_me %', m; end if;
  begin perform public.admin_overview(); raise exception 'A1 FAIL: overview without two-step';
  exception when insufficient_privilege then null; end;
  begin perform public.admin_list_users(10, 0); raise exception 'A1 FAIL: old admin function without two-step';
  exception when insufficient_privilege then null; end;
  begin perform public.support_admin_list('all', null, 10); raise exception 'A1 FAIL: support desk without two-step';
  exception when insufficient_privilege then null; end;
  begin perform public.desk_list('unsolved', null, 10); raise exception 'A1 FAIL: desk without two-step';
  exception when insufficient_privilege then null; end;
  raise notice 'A1 ok: admin tools refuse a session without two-step';
end $$;
rollback;

-- A2: non-admins are refused even with two-step; tables are closed ----------------------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000ee',true);
select set_config('request.jwt.claim.aal','aal2',true);
set local role authenticated;
do $$ begin
  if (public.admin_me()->>'is_admin')::boolean then raise exception 'A2 FAIL: mallory is admin'; end if;
  begin perform public.admin_accounts(null, 10); raise exception 'A2 FAIL: non-admin listed accounts';
  exception when insufficient_privilege then null; end;
  begin perform count(*) from public.email_queue; raise exception 'A2 FAIL: read email_queue';
  exception when insufficient_privilege then null; end;
  begin perform count(*) from public.account_notes; raise exception 'A2 FAIL: read account_notes';
  exception when insufficient_privilege then null; end;
  begin perform public.email_claim(5); raise exception 'A2 FAIL: user claimed emails';
  exception when insufficient_privilege then null; end;
  begin perform public.desk_ingest_email('{}'); raise exception 'A2 FAIL: user ingested email';
  exception when insufficient_privilege then null; end;
  raise notice 'A2 ok: non-admins refused, tables and sender functions closed';
end $$;
rollback;

-- A3: account events queue emails (welcome once, password, email change) -----------------------
insert into auth.users(id, email, encrypted_password) values ('00000000-0000-0000-0000-0000000ad0ac', 'carol@example.test', 'x');
update auth.users set email_confirmed_at = now() where id = '00000000-0000-0000-0000-0000000ad0ac';
update auth.users set email_confirmed_at = now() where id = '00000000-0000-0000-0000-0000000ad0ac';
update auth.users set encrypted_password = 'y' where id = '00000000-0000-0000-0000-0000000ad0ac';
update auth.users set email = 'carol2@example.test' where id = '00000000-0000-0000-0000-0000000ad0ac';
do $$ begin
  if (select count(*) from public.email_queue where user_id = '00000000-0000-0000-0000-0000000ad0ac' and kind = 'welcome') <> 1 then
    raise exception 'A3 FAIL: welcome count'; end if;
  if not exists (select 1 from public.email_queue where kind = 'password_changed' and user_id = '00000000-0000-0000-0000-0000000ad0ac') then
    raise exception 'A3 FAIL: password_changed'; end if;
  if not exists (select 1 from public.email_queue where kind = 'email_changed_old' and to_email = 'carol@example.test')
     or not exists (select 1 from public.email_queue where kind = 'email_changed_new' and to_email = 'carol2@example.test') then
    raise exception 'A3 FAIL: email change'; end if;
  if (select news from public.email_prefs where user_id = '00000000-0000-0000-0000-0000000ad0ac') then
    raise exception 'A3 FAIL: news must be opt-in'; end if;
  raise notice 'A3 ok: welcome once, password and email change emails, news off by default';
end $$;

-- A4: tickets: received + alert, reply emails, status lifecycle -------------------------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.support_create_ticket('{"kind":"question","title":"How do I share a library?"}');
  perform set_config('test.dref', r->>'ref', false);
end $$;
commit;
do $$ begin
  if not exists (select 1 from public.email_queue where kind = 'ticket_received' and payload->>'ref' = current_setting('test.dref'))
     or not exists (select 1 from public.email_queue where kind = 'ticket_alert' and payload->>'ref' = current_setting('test.dref')) then
    raise exception 'A4 FAIL: ticket emails'; end if;
end $$;
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
select set_config('request.jwt.claim.aal','aal2',true);
set local role authenticated;
do $$ declare t jsonb; begin
  if (public.desk_counts()->>'new')::int < 1 then raise exception 'A4 FAIL: counts'; end if;
  t := public.desk_reply(current_setting('test.dref'), 'Open Library, then Share.', false, null);
  if t->>'desk_status' <> 'pending' then raise exception 'A4 FAIL: reply did not set pending: %', t->>'desk_status'; end if;
  if t->>'assignee' <> 'bob@example.test' then raise exception 'A4 FAIL: reply did not assign'; end if;
  t := public.desk_reply(current_setting('test.dref'), 'internal: check docs', true, 'on_hold');
  if t->>'desk_status' <> 'on_hold' then raise exception 'A4 FAIL: submit as on_hold'; end if;
  t := public.desk_update(current_setting('test.dref'), '{"priority":"urgent","tags":["Sharing"," library "],"ticket_type":"task"}');
  if t->>'priority' <> 'urgent' or not (t->'tags' ? 'sharing') then raise exception 'A4 FAIL: update %', t; end if;
  begin perform public.desk_update(current_setting('test.dref'), '{"desk_status":"bogus"}'); raise exception 'A4 FAIL: bad status';
  exception when invalid_parameter_value then null; end;
  if (public.desk_bulk(array[current_setting('test.dref')], '{"desk_status":"pending"}')->>'updated')::int <> 1 then
    raise exception 'A4 FAIL: bulk'; end if;
end $$;
commit;
do $$ begin
  if (select count(*) from public.email_queue where kind = 'ticket_reply' and payload->>'ref' = current_setting('test.dref')) <> 1 then
    raise exception 'A4 FAIL: exactly one reply email (internal notes are not emailed)'; end if;
end $$;
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
set local role authenticated;
select public.support_add_comment(current_setting('test.dref'), 'Thanks, still stuck');
commit;
do $$ begin
  if (select desk_status from public.support_tickets where ref = current_setting('test.dref')) <> 'open' then
    raise exception 'A4 FAIL: customer reply should reopen'; end if;
  -- sweep: pending 48 h -> solved, solved 24 h -> closed
  update public.support_tickets set desk_status = 'pending', desk_status_at = now() - interval '49 hours' where ref = current_setting('test.dref');
  perform public.desk_sweep();
  if (select desk_status from public.support_tickets where ref = current_setting('test.dref')) <> 'solved' then raise exception 'A4 FAIL: sweep solve'; end if;
  update public.support_tickets set desk_status_at = now() - interval '25 hours' where ref = current_setting('test.dref');
  perform public.desk_sweep();
  if (select desk_status from public.support_tickets where ref = current_setting('test.dref')) <> 'closed' then raise exception 'A4 FAIL: sweep close'; end if;
  raise notice 'A4 ok: ticket emails, reply/note, submit-as, tags, bulk, reopen, sweep';
end $$;

-- A5: inbound email becomes a ticket; a reply with [TX-...] threads; duplicates ignored ---------
do $$ declare r jsonb; r2 jsonb; begin
  r := public.desk_ingest_email('{"message_id":"<m1@x>","from_email":"Stranger@Example.test","from_name":"Sam","subject":"Pricing question","body":"Hi"}');
  if not (r->>'created')::boolean then raise exception 'A5 FAIL: create %', r; end if;
  if not (public.desk_ingest_email('{"message_id":"<m1@x>","from_email":"stranger@example.test","subject":"x","body":"x"}')->>'duplicate')::boolean then
    raise exception 'A5 FAIL: duplicate'; end if;
  r2 := public.desk_ingest_email(jsonb_build_object('message_id','<m2@x>','from_email','stranger@example.test',
          'subject','Re: Trexpanda support [' || (r->>'ref') || '] Pricing','body','more'));
  if not coalesce((r2->>'reply')::boolean, false) then raise exception 'A5 FAIL: thread %', r2; end if;
  -- someone else can't post into that ticket by quoting its ref
  r2 := public.desk_ingest_email(jsonb_build_object('message_id','<m3@x>','from_email','other@example.test',
          'subject','[' || (r->>'ref') || ']','body','hijack'));
  if coalesce((r2->>'reply')::boolean, false) then raise exception 'A5 FAIL: stranger threaded into ticket'; end if;
  if not exists (select 1 from public.email_queue where kind = 'ticket_received' and to_email = 'stranger@example.test') then
    raise exception 'A5 FAIL: email requester not acknowledged'; end if;
  perform set_config('test.eref', r->>'ref', false);
  raise notice 'A5 ok: email tickets, threading by ref + sender, duplicates ignored';
end $$;

-- A6: sender claims and marks; failures retry then stop ---------------------------------------
begin;
set local role service_role;
do $$ declare c jsonb; v_id bigint; begin
  c := public.email_claim(100, 100);
  if jsonb_array_length(c) < 5 then raise exception 'A6 FAIL: claimed %', jsonb_array_length(c); end if;
  if exists (select 1 from jsonb_array_elements(c) e where coalesce(e->>'to', '') = '' and e->>'kind' <> 'ticket_alert') then
    raise exception 'A6 FAIL: a claimed email has no recipient'; end if;
  v_id := (c->0->>'id')::bigint;
  perform public.email_mark(v_id, true, null);
  if (select status from public.email_queue where id = v_id) <> 'sent' then raise exception 'A6 FAIL: mark sent'; end if;
  v_id := (c->1->>'id')::bigint;
  perform public.email_mark(v_id, false, 'boom');
  if (select status from public.email_queue where id = v_id) <> 'queued' then raise exception 'A6 FAIL: retry'; end if;
  if jsonb_array_length(public.email_claim(100, 100)) <> 1 then raise exception 'A6 FAIL: only the retried one is claimable'; end if;
end $$;
commit;
update public.email_queue set status = 'sent' where status in ('sending','queued');
do $$ begin raise notice 'A6 ok: claim, mark sent, retry on failure'; end $$;

-- A7: email choices by token (anon), consent history, newsletter goes only to opt-ins ---------
do $$ begin perform set_config('test.tok', (select token::text from public.email_prefs where user_id = '00000000-0000-0000-0000-0000000ad0ac'), false); end $$;
begin;
set local role anon;
do $$ declare p jsonb; begin
  p := public.email_prefs_by_token(current_setting('test.tok')::uuid);
  if p->>'email' like 'carol2@%' then raise exception 'A7 FAIL: full address shown'; end if;
  p := public.email_set_prefs_by_token(current_setting('test.tok')::uuid, '{"news":true,"monthly":false}');
  if not (p->>'news')::boolean or (p->>'monthly')::boolean then raise exception 'A7 FAIL: set %', p; end if;
  begin perform public.email_prefs_by_token(gen_random_uuid()); raise exception 'A7 FAIL: random token';
  exception when no_data_found then null; end;
end $$;
commit;
do $$ begin
  if (select count(*) from public.consent_log where user_id = '00000000-0000-0000-0000-0000000ad0ac' and source = 'email_link') <> 2 then
    raise exception 'A7 FAIL: consent log'; end if;
end $$;
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
select set_config('request.jwt.claim.aal','aal2',true);
set local role authenticated;
do $$ begin
  begin perform public.admin_campaign_audience(); raise exception 'A7 FAIL: plain admin used super-only tool';
  exception when insufficient_privilege then null; end;
end $$;
rollback;
update public.admins set role = 'super' where user_id = '00000000-0000-0000-0000-00000000000b';
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
select set_config('request.jwt.claim.aal','aal2',true);
set local role authenticated;
do $$ declare v_id bigint; n int; begin
  n := public.admin_campaign_audience();
  if n <> 1 then raise exception 'A7 FAIL: audience %', n; end if;
  v_id := (public.admin_campaign_save(null, 'Trexpanda tips', 'Hi {first_name}')->>'id')::bigint;
  perform public.admin_campaign_test(v_id);
  begin perform public.admin_campaign_send(v_id, 99); raise exception 'A7 FAIL: wrong confirm number accepted';
  exception when invalid_parameter_value then null; end;
  if (public.admin_campaign_send(v_id, n)->>'recipients')::int <> 1 then raise exception 'A7 FAIL: send'; end if;
  perform public.admin_campaign_control(v_id, 'pause');
  perform public.admin_campaign_control(v_id, 'cancel');
  begin perform public.admin_remove_admin('00000000-0000-0000-0000-00000000000b'); raise exception 'A7 FAIL: removed super';
  exception when insufficient_privilege then null; end;
  begin perform public.admin_add_admin('nobody@example.test', 'admin'); raise exception 'A7 FAIL: added unknown';
  exception when no_data_found then null; end;
  perform public.admin_add_admin('alice@example.test', 'admin');
  perform public.admin_remove_admin('00000000-0000-0000-0000-00000000000a');
end $$;
commit;
do $$ begin
  if exists (select 1 from public.email_queue where kind = 'newsletter' and payload ? 'test' is false
             and user_id <> '00000000-0000-0000-0000-0000000ad0ac') then raise exception 'A7 FAIL: newsletter to non-opt-in'; end if;
  if exists (select 1 from public.email_queue where kind = 'newsletter' and status in ('queued','held') and not payload ? 'test') then
    raise exception 'A7 FAIL: cancel left mail waiting'; end if;
  if not exists (select 1 from public.admins where user_id = '00000000-0000-0000-0000-00000000000b') then raise exception 'A7 FAIL: super gone'; end if;
  if (select count(*) from public.admin_activity where action in ('admin_added','admin_removed','campaign_sent')) < 3 then
    raise exception 'A7 FAIL: activity log'; end if;
  raise notice 'A7 ok: token link, consent, opt-in newsletter with typed confirm, super admin protected, activity';
end $$;

-- A8: trial reminders and monthly summary ------------------------------------------------------
insert into auth.users(id, email, email_confirmed_at, created_at) values
  ('00000000-0000-0000-0000-0000000ad0a5', 'd5@example.test', now(), now() - interval '25 days 12 hours'),
  ('00000000-0000-0000-0000-0000000ad0a1', 'd1@example.test', now(), now() - interval '29 days 12 hours'),
  ('00000000-0000-0000-0000-0000000ad0a3', 'd3@example.test', now(), now() - interval '27 days');
insert into public.usage_stats(user_id, device_id, platform, by_key, totals) values
  ('00000000-0000-0000-0000-00000000000a', 'device-aaaa-1', 'windows', '{";secret-trigger":5}', '{"expansions":120,"savedChars":9000}');
do $$ declare p jsonb; begin
  perform public.email_schedule_daily(); perform public.email_schedule_daily();
  if (select count(*) from public.email_queue where kind = 'trial_5_days' and user_id = '00000000-0000-0000-0000-0000000ad0a5') <> 1
     or (select count(*) from public.email_queue where kind = 'trial_last_day' and user_id = '00000000-0000-0000-0000-0000000ad0a1') <> 1
     or exists (select 1 from public.email_queue where user_id = '00000000-0000-0000-0000-0000000ad0a3' and kind like 'trial%') then
    raise exception 'A8 FAIL: trial reminders'; end if;
  perform public.email_schedule_monthly();
  select payload into p from public.email_queue where kind = 'monthly_summary' and user_id = '00000000-0000-0000-0000-00000000000a';
  if (p->>'expansions')::int <> 120 then raise exception 'A8 FAIL: monthly %', p; end if;
  if p::text like '%secret-trigger%' then raise exception 'A8 FAIL: monthly leaked a trigger name'; end if;
  raise notice 'A8 ok: trial reminders (5 days, last day, once) and monthly summary with counts only';
end $$;

-- A9: overview, accounts, manage account (notes, plan, emails) --------------------------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
select set_config('request.jwt.claim.aal','aal2',true);
set local role authenticated;
do $$ declare o jsonb; a jsonb; begin
  o := public.admin_overview();
  if (o->>'accounts')::int < 6 or jsonb_array_length(o->'signups_30d') <> 30 then raise exception 'A9 FAIL: overview %', o; end if;
  if jsonb_array_length(public.admin_accounts('alice', 10)) <> 1 then raise exception 'A9 FAIL: search'; end if;
  perform public.admin_account_note('00000000-0000-0000-0000-00000000000a', 'VIP, early tester', true);
  perform public.admin_account_plan('00000000-0000-0000-0000-00000000000a', 'days', 30, null, 'thanks');
  perform public.admin_account_emails('00000000-0000-0000-0000-00000000000a', '{"trial":false}');
  a := public.admin_account('00000000-0000-0000-0000-00000000000a');
  if a->'plan'->>'plan' <> 'Pro (code)' or jsonb_array_length(a->'notes') <> 1 or (a->'emails'->>'trial')::boolean then
    raise exception 'A9 FAIL: account %', a; end if;
  if a::text like '%secret-trigger%' then raise exception 'A9 FAIL: account view leaked a trigger name'; end if;
  if (public.desk_ticket(current_setting('test.dref'))->'customer'->'notes'->0->>'body') <> 'VIP, early tester' then
    raise exception 'A9 FAIL: notes on ticket'; end if;
  perform public.admin_account_plan('00000000-0000-0000-0000-00000000000a', 'remove');
  if jsonb_array_length(public.admin_activity_list(50)) < 4 then raise exception 'A9 FAIL: activity'; end if;
end $$;
commit;
do $$ begin raise notice 'A9 ok: overview, account search, notes, plan, emails, history'; end $$;

-- A10: plan codes: one, many, "until a date", first day; redeeming honours them ---------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
select set_config('request.jwt.claim.aal','aal2',true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.admin_coupon_create('{"mode":"one","code":"until-test","kind":"until","until":"2099-01-01T00:00:00Z","note":"far"}');
  r := public.admin_coupon_create('{"mode":"one","code":"LATER","kind":"days","days":30,"starts_at":"2099-01-01T00:00:00Z"}');
  r := public.admin_coupon_create('{"mode":"many","prefix":"gift","count":3,"kind":"days","days":90}');
  if jsonb_array_length(r->'codes') <> 3 or (r->'codes'->>0) !~ '^GIFT-[A-Z2-9]{4}-[A-Z2-9]{4}$' then raise exception 'A10 FAIL: bulk %', r; end if;
  begin perform public.admin_coupon_create('{"mode":"one","code":"UNTIL-TEST","kind":"days","days":5}'); raise exception 'A10 FAIL: duplicate';
  exception when unique_violation then null; end;
  begin perform public.admin_coupon_create('{"mode":"one","kind":"until","until":"2001-01-01"}'); raise exception 'A10 FAIL: past until';
  exception when invalid_parameter_value then null; end;
  if (select count(*) from jsonb_array_elements(public.admin_coupons('gift'))) <> 3 then raise exception 'A10 FAIL: search'; end if;
  if (select max_redemptions from public.coupons where code = (r->'codes'->>0)) <> 1 then raise exception 'A10 FAIL: bulk codes work once'; end if;
end $$;
commit;
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000ee',true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.redeem_coupon('LATER');
  if (r->>'ok')::boolean then raise exception 'A10 FAIL: code worked before its first day'; end if;
  r := public.redeem_coupon('until-test');
  if not (r->>'ok')::boolean or (r->>'unlocked_until')::timestamptz <> '2099-01-01T00:00:00Z'::timestamptz then raise exception 'A10 FAIL: until %', r; end if;
end $$;
commit;
do $$ begin raise notice 'A10 ok: one/many codes, until-a-date, first day, search, redeem'; end $$;

-- A11: the customer's status label follows the desk until engineering work starts
do $$ declare t public.support_tickets; begin
  select * into t from public.support_tickets where ref = current_setting('test.dref');
  t.eng_status := 'new'; t.report_md := null;
  t.desk_status := 'pending'; if public.support_status_label(t) <> 'Replied — waiting for you' then raise exception 'A11 FAIL: pending'; end if;
  t.desk_status := 'solved';  if public.support_status_label(t) <> 'Solved' then raise exception 'A11 FAIL: solved'; end if;
  t.desk_status := 'new';     if public.support_status_label(t) <> 'Received — waiting for review' then raise exception 'A11 FAIL: new'; end if;
  t.eng_status := 'fix_ready'; t.desk_status := 'pending';
  if public.support_status_label(t) <> 'Fix in progress' then raise exception 'A11 FAIL: pipeline wins'; end if;
  raise notice 'A11 ok: customer status follows the desk';
end $$;

do $$ begin raise notice 'ALL ADMIN TESTS PASSED'; end $$;
