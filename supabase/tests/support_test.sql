-- Admin tools need two-step sign-in (20261212_admin_console.sql); these tests act as aal2 sessions.
select set_config('request.jwt.claim.aal','aal2',false);
-- Support Center regression tests (migration 20261129_support_center.sql).
-- Loaded by run.sh after every migration. Synthetic users only. Every check raises on failure.
-- alice = ...0a (reporter), bob = ...0b (made admin below), mallory = ...ee (another user).

insert into public.admins(user_id) values ('00000000-0000-0000-0000-00000000000b') on conflict do nothing;

-- S1: anonymous visitors cannot open tickets or read anything --------------------------------
begin;
set local role anon;
do $$ begin
  begin perform public.support_create_ticket('{"title":"hello there"}'); raise exception 'S1 FAIL: anon created a ticket';
  exception when insufficient_privilege then null; end;
  begin perform count(*) from public.support_tickets; raise exception 'S1 FAIL: anon read the tickets table';
  exception when insufficient_privilege then null; end;
  begin perform public.support_sync_state(); raise exception 'S1 FAIL: anon called the sync';
  exception when insufficient_privilege then null; end;
  raise notice 'S1 ok: anon cannot create, read or sync';
end $$;
rollback;

-- S2: a user opens a ticket; diagnostics are redacted ------------------------------------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
set local role authenticated;
do $$ declare r jsonb; t jsonb; begin
  r := public.support_create_ticket(jsonb_build_object(
        'kind','bug','title','Snippet does not expand in Outlook','description','Typing ;sig does nothing',
        'steps','1. open Outlook 2. type ;sig','platform','windows','app_version','0.3.26',
        'diagnostics','user alice@example.test token=abc123secret Bearer abcdefghijklmnop C:\Users\alice\AppData path +14155550123'));
  if (r->>'ref') !~ '^TX-[A-Z2-9]{6}$' then raise exception 'S2 FAIL: bad ref %', r; end if;
  perform set_config('test.ref1', r->>'ref', false);
  t := public.support_ticket(r->>'ref');
  if t->>'status_label' <> 'Received — waiting for review' then raise exception 'S2 FAIL: label %', t->>'status_label'; end if;
  if jsonb_array_length(public.support_my_tickets()) <> 1 then raise exception 'S2 FAIL: my_tickets'; end if;
  begin perform count(*) from public.support_tickets; raise exception 'S2 FAIL: direct table read allowed';
  exception when insufficient_privilege then null; end;
  raise notice 'S2 ok: ticket created, own ticket readable, table closed';
end $$;
commit;

do $$ declare d text; begin
  select diagnostics into d from public.support_tickets where ref = current_setting('test.ref1');
  if d ~ 'alice@example|abc123secret|abcdefghijklmnop|Users\\alice|4155550123' then
    raise exception 'S2 FAIL: diagnostics not redacted: %', d;
  end if;
  raise notice 'S2 ok: email, token, bearer, user folder and phone redacted';
end $$;

-- S3: other users cannot see or touch it; non-admins cannot use admin or sync functions ------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-0000000000ee',true);
set local role authenticated;
do $$ begin
  begin perform public.support_ticket(current_setting('test.ref1')); raise exception 'S3 FAIL: read another user''s ticket';
  exception when insufficient_privilege then null; end;
  begin perform public.support_add_comment(current_setting('test.ref1'), 'hi'); raise exception 'S3 FAIL: commented on another user''s ticket';
  exception when insufficient_privilege then null; end;
  if jsonb_array_length(public.support_my_tickets()) <> 0 then raise exception 'S3 FAIL: saw others in my_tickets'; end if;
  begin perform public.support_admin_list('all', null, 10); raise exception 'S3 FAIL: non-admin listed tickets';
  exception when insufficient_privilege then null; end;
  begin perform public.support_admin_action(current_setting('test.ref1'), 'approve'); raise exception 'S3 FAIL: non-admin acted';
  exception when insufficient_privilege then null; end;
  begin perform public.support_sync_report(current_setting('test.ref1'), repeat('x', 50), 'abc'); raise exception 'S3 FAIL: user posted a report';
  exception when insufficient_privilege then null; end;
  begin perform public.support_add_attachment(current_setting('test.ref1'), '00000000-0000-0000-0000-0000000000ee/x/a.png', 'a.png', 'image/png', 10);
        raise exception 'S3 FAIL: attached to another user''s ticket';
  exception when insufficient_privilege then null; end;
  raise notice 'S3 ok: tickets private; admin and sync functions refuse users';
end $$;
rollback;

-- S4: attachments are checked ------------------------------------------------------------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
set local role authenticated;
do $$ declare ref text := current_setting('test.ref1'); begin
  perform public.support_add_attachment(ref, '00000000-0000-0000-0000-00000000000a/' || ref || '/shot.png', 'shot.png', 'image/png', 2048);
  begin perform public.support_add_attachment(ref, '00000000-0000-0000-0000-00000000000b/' || ref || '/x.png', 'x.png', 'image/png', 10);
        raise exception 'S4 FAIL: path outside own folder accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.support_add_attachment(ref, '00000000-0000-0000-0000-00000000000a/' || ref || '/x.exe', 'x.exe', 'application/x-msdownload', 10);
        raise exception 'S4 FAIL: executable accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.support_add_attachment(ref, '00000000-0000-0000-0000-00000000000a/' || ref || '/big.png', 'big.png', 'image/png', 20000000);
        raise exception 'S4 FAIL: 20 MB accepted';
  exception when invalid_parameter_value then null; end;
  raise notice 'S4 ok: own-folder, allowed types and size enforced';
end $$;
commit;

-- S5: the queue hand-off and an honest status ---------------------------------------------------
begin;
set local role service_role;
do $$ declare s jsonb; r jsonb; begin
  s := public.support_sync_state();
  if not exists (select 1 from jsonb_array_elements(s->'queue') q where q->>'ref' = current_setting('test.ref1')) then
    raise exception 'S5 FAIL: ticket not in Claude queue: %', s;
  end if;
  if (s->'queue'->0) ? 'user_id' or (s->'queue'->0)::text ~ 'alice@example' then raise exception 'S5 FAIL: reporter identity leaked to queue'; end if;
  r := public.support_sync_pr(current_setting('test.ref1'), 'https://example.test/pull/1', 'open', 'aaaaaaa', 'passed');
  if r->>'ignored' is null then raise exception 'S5 FAIL: PR before approval was accepted: %', r; end if;
  r := public.support_sync_report(current_setting('test.ref1'), 'short', 'r1');
  if (r->>'ok')::boolean then raise exception 'S5 FAIL: empty report accepted'; end if;
  r := public.support_sync_report(current_setting('test.ref1'), '## Summary' || repeat(' Outlook blocks synthetic paste.', 5), 'r1');
  if not (r->>'uploaded')::boolean then raise exception 'S5 FAIL: report not uploaded: %', r; end if;
  r := public.support_sync_report(current_setting('test.ref1'), '## Summary' || repeat(' Outlook blocks synthetic paste.', 5), 'r1');
  if not coalesce((r->>'duplicate')::boolean, false) then raise exception 'S5 FAIL: duplicate not detected: %', r; end if;
  begin perform public.support_admin_action(current_setting('test.ref1'), 'approve'); raise exception 'S5 FAIL: the sync approved a fix';
  exception when insufficient_privilege then null; end;
  raise notice 'S5 ok: queued, no identity, PR before approval ignored, report uploaded once, sync cannot approve';
end $$;
commit;

begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
set local role authenticated;
do $$ begin
  if public.support_ticket(current_setting('test.ref1'))->>'status_label' <> 'Being investigated' then
    raise exception 'S5 FAIL: label after report = %', public.support_ticket(current_setting('test.ref1'))->>'status_label';
  end if;
  raise notice 'S5 ok: reporter sees "Being investigated" only after a real report';
end $$;
rollback;

-- S6: approval, tests, deploy authorization pinned to a commit -----------------------------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
set local role authenticated;
do $$ declare t jsonb; begin
  if (public.support_admin_counts()->>'approval')::int < 1 then raise exception 'S6 FAIL: approval bucket empty'; end if;
  begin perform public.support_admin_action(current_setting('test.ref1'), 'authorize_deploy', null, 'aaaaaaa');
        raise exception 'S6 FAIL: authorized before a fix existed';
  exception when invalid_parameter_value then null; end;
  t := public.support_admin_action(current_setting('test.ref1'), 'approve', 'Looks right');
  if t->>'eng_status' <> 'approved' or t->>'approved_report_ref' <> 'r1' then raise exception 'S6 FAIL: approve %', t->>'eng_status'; end if;
  if t ? 'approved_by' then raise exception 'S6 FAIL: admin id exposed'; end if;
  raise notice 'S6 ok: admin approved the investigation';
end $$;
commit;

begin;
set local role service_role;
do $$ declare r jsonb; begin
  r := public.support_sync_pr(current_setting('test.ref1'), 'https://example.test/pull/2', 'open', 'bbbbbbb', 'failed', null, 'test/expander.test.js failed');
  if r->>'eng_status' <> 'fix_failed' then raise exception 'S6 FAIL: failing tests -> %', r; end if;
  if not exists (select 1 from jsonb_array_elements(public.support_sync_state()->'queue') q where q->>'ref' = current_setting('test.ref1')) then
    raise exception 'S6 FAIL: failed fix not back in queue';
  end if;
  r := public.support_sync_pr(current_setting('test.ref1'), 'https://example.test/pull/2', 'open', 'ccccccc', 'passed', null, null, E'--- a/src/inject.js\n+++ b/src/inject.js\n-old\n+new');
  if r->>'eng_status' <> 'fix_ready' then raise exception 'S6 FAIL: passing tests -> %', r; end if;
  raise notice 'S6 ok: failing tests return to the queue; passing tests make it ready';
end $$;
commit;

begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
set local role authenticated;
do $$ declare t jsonb; begin
  begin perform public.support_admin_action(current_setting('test.ref1'), 'authorize_deploy', null, 'bbbbbbb');
        raise exception 'S6 FAIL: authorized a commit that is not the reviewed head';
  exception when invalid_parameter_value then null; end;
  t := public.support_admin_action(current_setting('test.ref1'), 'authorize_deploy', null, 'ccccccc');
  if t->>'eng_status' <> 'deploy_authorized' or t->>'deploy_auth_sha' <> 'ccccccc' then raise exception 'S6 FAIL: authorize %', t; end if;
  raise notice 'S6 ok: deployment authorization pinned to the reviewed commit';
end $$;
commit;

begin;
set local role service_role;
do $$ declare r jsonb; s jsonb; begin
  s := public.support_sync_state();
  if jsonb_array_length(s->'authorized') <> 1 then raise exception 'S7 FAIL: authorized list %', s->'authorized'; end if;
  r := public.support_sync_pr(current_setting('test.ref1'), 'https://example.test/pull/2', 'open', 'ddddddd', 'pending');
  if not coalesce((r->>'voided')::boolean, false) then raise exception 'S7 FAIL: new commit did not void authorization: %', r; end if;
  if jsonb_array_length(public.support_sync_state()->'authorized') <> 0 then raise exception 'S7 FAIL: still authorized after change'; end if;
  raise notice 'S7 ok: a new commit after authorization voids it';
end $$;
commit;

-- re-review: tests pass on the new commit, admin authorizes again, sync merges and a release ships
begin;
set local role service_role;
select public.support_sync_pr(current_setting('test.ref1'), 'https://example.test/pull/2', 'open', 'ddddddd', 'passed');
commit;
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
set local role authenticated;
select public.support_admin_action(current_setting('test.ref1'), 'authorize_deploy', null, 'ddddddd');
select public.support_add_comment(current_setting('test.ref1'), 'Internal: watch Outlook 2016 too', true);
select public.support_add_comment(current_setting('test.ref1'), 'Thanks! A fix is on its way.', false);
commit;
begin;
set local role service_role;
do $$ declare r jsonb; begin
  r := public.support_sync_pr(current_setting('test.ref1'), 'https://example.test/pull/2', 'merged', 'ddddddd', 'passed', 'eeeeeee');
  if not (r->>'merged')::boolean then raise exception 'S8 FAIL: merge %', r; end if;
  perform public.support_sync_tagged(current_setting('test.ref1'), 'v0.3.27');
  r := public.support_sync_released(current_setting('test.ref1'), '0.3.27', 'v0.3.27');
  if not (r->>'ok')::boolean or r ? 'ignored' then raise exception 'S8 FAIL: release %', r; end if;
  raise notice 'S8 ok: merge and release recorded';
end $$;
commit;

begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
set local role authenticated;
do $$ declare t jsonb; begin
  t := public.support_ticket(current_setting('test.ref1'));
  if t->>'status_label' <> 'Fixed in version 0.3.27 — confirming' then raise exception 'S8 FAIL: label %', t->>'status_label'; end if;
  if t::text ~ 'watch Outlook 2016' then raise exception 'S8 FAIL: internal note shown to reporter'; end if;
  if t::text !~ 'A fix is on its way' or t::text !~ 'included in Trexpanda 0.3.27' then raise exception 'S8 FAIL: replies missing'; end if;
  perform public.support_add_comment(current_setting('test.ref1'), 'Still broken for me');
  raise notice 'S8 ok: reporter sees replies and release note, never internal notes';
end $$;
commit;

do $$ begin
  if not (select needs_reply from public.support_tickets where ref = current_setting('test.ref1')) then
    raise exception 'S8 FAIL: reporter reply not flagged';
  end if;
  update public.support_tickets set monitor_until = now() - interval '1 minute' where ref = current_setting('test.ref1');
end $$;

begin;
set local role service_role;
select 1 from (select public.support_sync_state()) s;
commit;
do $$ begin
  if (select eng_status from public.support_tickets where ref = current_setting('test.ref1')) <> 'resolved' then
    raise exception 'S9 FAIL: quiet monitoring window did not resolve';
  end if;
  raise notice 'S9 ok: resolved after a quiet monitoring window';
end $$;

-- S10: automatic incidents: de-duplication, noise, recurrence reopens -----------------------------
begin;
set local role anon;
do $$ declare r jsonb; begin
  begin perform public.support_report_incident('{"fingerprint":"nothex!","message":"x"}'); raise exception 'S10 FAIL: bad fingerprint accepted';
  exception when invalid_parameter_value then null; end;
  r := public.support_report_incident('{"fingerprint":"0123abcd0123abcd","kind":"renderer","message":"ResizeObserver loop limit exceeded"}');
  if r->>'ignored' <> 'noise' then raise exception 'S10 FAIL: noise kept %', r; end if;
  r := public.support_report_incident('{"fingerprint":"feedfacefeedface","kind":"main","message":"TypeError: cannot read x of undefined at mail@corp.test","stack":"at f (C:\\Users\\bob\\app.js:1:2)","app_version":"0.3.26","platform":"windows"}');
  if not (r->>'created')::boolean then raise exception 'S10 FAIL: incident not created %', r; end if;
  perform set_config('test.ref2', r->>'ref', false);
  r := public.support_report_incident('{"fingerprint":"feedfacefeedface","kind":"main","message":"TypeError: cannot read x of undefined","count":4,"app_version":"0.3.26"}');
  if not (r->>'updated')::boolean then raise exception 'S10 FAIL: duplicate made a new ticket %', r; end if;
  raise notice 'S10 ok: bad input rejected, noise dropped, duplicates merged';
end $$;
commit;

do $$ declare t public.support_tickets; begin
  select * into t from public.support_tickets where ref = current_setting('test.ref2');
  if t.occurrences <> 5 or t.severity <> 'high' or t.source <> 'auto' then raise exception 'S10 FAIL: % % %', t.occurrences, t.severity, t.source; end if;
  if t.description ~ 'mail@corp' or t.diagnostics ~ 'Users\\bob' then raise exception 'S10 FAIL: incident not redacted'; end if;
  update public.support_tickets set eng_status = 'monitoring', released_version = '0.3.27', merge_sha = 'f00',
         monitor_until = now() + interval '7 days' where id = t.id;
end $$;

begin;
set local role anon;
do $$ declare r jsonb; begin
  r := public.support_report_incident('{"fingerprint":"feedfacefeedface","kind":"main","message":"TypeError: cannot read x of undefined","app_version":"0.3.26"}');
  if coalesce((r->>'reopened')::boolean, false) then raise exception 'S10 FAIL: old version reopened the fix'; end if;
  r := public.support_report_incident('{"fingerprint":"feedfacefeedface","kind":"main","message":"TypeError: cannot read x of undefined","app_version":"0.3.27"}');
  if not coalesce((r->>'reopened')::boolean, false) then raise exception 'S10 FAIL: recurrence on fixed version did not reopen %', r; end if;
  raise notice 'S10 ok: recurrence on a fixed version reopens; old versions do not';
end $$;
commit;

do $$ begin
  if (select eng_status from public.support_tickets where ref = current_setting('test.ref2')) <> 'queued' then
    raise exception 'S10 FAIL: reopened ticket not queued';
  end if;
end $$;

-- S11: admin workflow guards, rollback and knowledge base --------------------------------------
begin;
select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
set local role authenticated;
do $$ declare t jsonb; begin
  begin perform public.support_admin_action(current_setting('test.ref2'), 'request_changes'); raise exception 'S11 FAIL: changes without a note';
  exception when invalid_parameter_value then null; end;
  begin perform public.support_admin_action(current_setting('test.ref2'), 'fly'); raise exception 'S11 FAIL: unknown action';
  exception when invalid_parameter_value then null; end;
  t := public.support_admin_action(current_setting('test.ref1'), 'request_rollback');
  if not (t->>'rollback_requested')::boolean then raise exception 'S11 FAIL: rollback flag'; end if;
  if jsonb_array_length(public.support_admin_list('all', 'Outlook blocks synthetic', 50)) <> 1 then
    raise exception 'S11 FAIL: knowledge base search did not find the report';
  end if;
  t := public.support_admin_ticket(current_setting('test.ref1'));
  if t->>'reporter_email' <> 'alice@example.test' or jsonb_array_length(t->'audit') < 8 then
    raise exception 'S11 FAIL: admin detail % audit %', t->>'reporter_email', jsonb_array_length(t->'audit');
  end if;
  if not exists (select 1 from jsonb_array_elements(t->'audit') a where a->>'action' = 'authorize_deploy' and a->>'actor_email' = 'bob@example.test') then
    raise exception 'S11 FAIL: authorization not attributed in the audit log';
  end if;
  raise notice 'S11 ok: guards hold; rollback requested; KB search; audit records who authorized';
end $$;
commit;

begin;
set local role service_role;
do $$ declare s jsonb; begin
  s := public.support_sync_state();
  if not exists (select 1 from jsonb_array_elements(s->'tracking') x where x->>'ref' = current_setting('test.ref1') and (x->>'rollback_requested')::boolean) then
    raise exception 'S11 FAIL: rollback request not handed to the sync';
  end if;
  perform public.support_sync_rollback(current_setting('test.ref1'), 'https://example.test/pull/3');
  raise notice 'S11 ok: rollback request reaches the sync, which records a revert PR';
end $$;
commit;

-- S12: privileges are exactly as designed -------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array['public.support_sync_state()', 'public.support_sync_report(text,text,text)',
      'public.support_sync_pr(text,text,text,text,text,text,text,text)', 'public.support_sync_released(text,text,text)',
      'public.support_audit_add(uuid,text,text,jsonb)', 'public.support_note(uuid,text,text,boolean)'] loop
    if has_function_privilege('authenticated', f, 'execute') or has_function_privilege('anon', f, 'execute') then
      raise exception 'S12 FAIL: client can execute %', f;
    end if;
  end loop;
  if has_function_privilege('anon', 'public.support_create_ticket(jsonb)', 'execute') then raise exception 'S12 FAIL: anon create'; end if;
  if not has_function_privilege('anon', 'public.support_report_incident(jsonb)', 'execute') then raise exception 'S12 FAIL: anon incident'; end if;
  raise notice 'S12 ok: function privileges';
end $$;

select 'ALL SUPPORT TESTS PASSED' as result;
