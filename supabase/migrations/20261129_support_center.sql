-- ===========================================================================
-- Trexpanda Support Center: tickets, automatic error monitor, Claude Code
-- investigation queue, admin approval center, release tracking, self-healing.
--
-- Safe to re-run. Run after billing.sql (needs public.admins / public.is_admin).
--
-- Access model
--   * Clients never touch the tables directly (RLS on, no policies, privileges
--     revoked). Everything goes through the SECURITY DEFINER functions below.
--   * Users: create tickets, read and comment on THEIR OWN tickets.
--   * Any client (signed in or not): report a redacted automatic incident,
--     de-duplicated by fingerprint and rate-limited.
--   * Admins (public.admins): see everything, approve / reject / authorize.
--   * The support-sync job (GitHub Actions, verified by the support-sync Edge
--     Function with GitHub's OIDC token) calls the support_sync_* functions as
--     service_role. It can only record FACTS (report uploaded, PR state, tests,
--     release published). It can never approve a fix or authorize a deploy.
--   * Nothing here executes ticket text. Ticket text is data.
-- ===========================================================================

create extension if not exists pgcrypto;

-- --- tables ----------------------------------------------------------------
create table if not exists public.support_tickets (
  id                 uuid primary key default gen_random_uuid(),
  ref                text not null unique,
  user_id            uuid references auth.users(id) on delete set null,
  kind               text not null default 'bug',
  source             text not null default 'user',
  title              text not null,
  description        text not null default '',
  steps              text not null default '',
  severity           text not null default 'medium',
  status             text not null default 'open',      -- what the reporter sees
  eng_status         text not null default 'new',       -- engineering pipeline
  platform           text,
  app_version        text,
  os                 text,
  diagnostics        text not null default '',
  fingerprint        text,
  occurrences        integer not null default 1,
  first_seen         timestamptz not null default now(),
  last_seen          timestamptz not null default now(),
  needs_reply        boolean not null default false,
  report_md          text,
  report_ref         text,
  report_at          timestamptz,
  approved_by        uuid,
  approved_at        timestamptz,
  approved_report_ref text,
  pr_url             text,
  pr_state           text,
  head_sha           text,
  tests              text,
  tests_detail       text,
  pr_diff            text,
  deploy_auth_by     uuid,
  deploy_auth_at     timestamptz,
  deploy_auth_sha    text,
  merge_sha          text,
  release_tag        text,
  released_version   text,
  released_at        timestamptz,
  monitor_until      timestamptz,
  rollback_requested boolean not null default false,
  rollback_pr_url    text,
  resolution         text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint support_tickets_kind_ck   check (kind in ('bug','feature','question','auto')),
  constraint support_tickets_source_ck check (source in ('user','auto')),
  constraint support_tickets_sev_ck    check (severity in ('low','medium','high','critical')),
  constraint support_tickets_status_ck check (status in ('open','in_progress','resolved','closed')),
  constraint support_tickets_eng_ck    check (eng_status in ('new','queued','investigated','changes_requested','approved',
                                                          'fix_ready','fix_failed','deploy_authorized','monitoring',
                                                          'resolved','rejected','closed'))
);
create index if not exists support_tickets_user_idx on public.support_tickets(user_id, created_at desc);
create index if not exists support_tickets_eng_idx  on public.support_tickets(eng_status, updated_at desc);
create unique index if not exists support_tickets_fp_idx on public.support_tickets(fingerprint) where source = 'auto';

create table if not exists public.support_comments (
  id         bigserial primary key,
  ticket_id  uuid not null references public.support_tickets(id) on delete cascade,
  author_id  uuid,
  role       text not null,                 -- user | support | system
  internal   boolean not null default false, -- admin-only note (also handed to Claude Code)
  body       text not null,
  created_at timestamptz not null default now(),
  constraint support_comments_role_ck check (role in ('user','support','system'))
);
create index if not exists support_comments_ticket_idx on public.support_comments(ticket_id, id);

create table if not exists public.support_attachments (
  id          bigserial primary key,
  ticket_id   uuid not null references public.support_tickets(id) on delete cascade,
  path        text not null unique,          -- object path in the private 'support-files' bucket
  name        text not null,
  mime        text not null,
  size        integer not null,
  uploaded_by uuid,
  created_at  timestamptz not null default now()
);

create table if not exists public.support_audit (
  id         bigserial primary key,
  ticket_id  uuid references public.support_tickets(id) on delete cascade,
  actor_id   uuid,
  actor_kind text not null,                  -- user | admin | sync | system
  action     text not null,
  detail     jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists support_audit_ticket_idx on public.support_audit(ticket_id, id);

create table if not exists public.support_rate (
  bucket timestamptz primary key,
  n      integer not null default 0
);

-- re-runs on an existing table pick up columns added later
alter table public.support_tickets add column if not exists pr_diff text;

alter table public.support_tickets     enable row level security;
alter table public.support_comments    enable row level security;
alter table public.support_attachments enable row level security;
alter table public.support_audit       enable row level security;
alter table public.support_rate        enable row level security;
revoke all on public.support_tickets, public.support_comments, public.support_attachments,
              public.support_audit, public.support_rate from anon, authenticated;
revoke all on sequence public.support_comments_id_seq, public.support_attachments_id_seq,
                       public.support_audit_id_seq from anon, authenticated;

-- --- helpers (internal) ----------------------------------------------------

-- Remove anything that could identify a person or unlock an account.
-- Mirrors src/support/redact.js (keep the two in step).
create or replace function public.support_redact(t text)
  returns text language sql immutable as $$
  select left(
    regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(coalesce(t, ''),
      '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[email]', 'g'),
      'eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(\.[A-Za-z0-9_-]+)?', '[token]', 'g'),
      '(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}', '\1 [token]', 'gi'),
      '((api[_-]?key|apikey|token|secret|password|passwd|pwd|access[_-]?key|authorization|signature|sig|code|otp)["'']?\s*[:=]\s*["'']?)[^\s"''&,;]+', '\1[redacted]', 'gi'),
      '(sk|pk|rk|whsec)_(live|test)_[A-Za-z0-9]{6,}', '[key]', 'g'),
      '\+\d{10,15}', '[phone]', 'g'),
      '\(?\m\d{3}\)?[ .-]\d{3}[ .-]\d{4}\M', '[phone]', 'g'),
      '([A-Za-z]:\\Users\\)[^\\\s"'']+', '\1[user]', 'g'),
      '/(Users|home)/[^/\s"'']+', '/\1/[user]', 'g'),
      '\m[A-Fa-f0-9]{32,}\M', '[hex]', 'g'),
    20000);
$$;

-- Harmless browser / network chatter that is not a bug in Trexpanda.
create or replace function public.support_is_noise(msg text)
  returns boolean language sql immutable as $$
  select coalesce(msg, '') = ''
      or msg ~* '(ResizeObserver loop|Script error\.?$|net::ERR_INTERNET_DISCONNECTED|net::ERR_NETWORK_CHANGED|NetworkError when attempting|Failed to fetch$|Load failed$|AbortError|The user aborted|cancelled by user|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|offline)';
$$;

create or replace function public.support_version_gte(a text, b text)
  returns boolean language plpgsql immutable as $$
declare x int[]; y int[];
begin
  if coalesce(a, '') = '' or coalesce(b, '') = '' then return false; end if;
  x := string_to_array(substring(a from '[0-9]+(?:\.[0-9]+)*'), '.')::int[];
  y := string_to_array(substring(b from '[0-9]+(?:\.[0-9]+)*'), '.')::int[];
  return x >= y;
exception when others then return false;
end $$;

create or replace function public.support_gen_ref()
  returns text language plpgsql as $$
declare alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; r text; i int;
begin
  loop
    r := 'TX-';
    for i in 1..6 loop r := r || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1); end loop;
    exit when not exists (select 1 from public.support_tickets where ref = r);
  end loop;
  return r;
end $$;

-- Plain-language status for the person who reported the problem. Honest by design:
-- "Being investigated" only appears once an investigation report really exists.
create or replace function public.support_status_label(t public.support_tickets)
  returns text language sql stable as $$
  select case
    when t.eng_status in ('new','queued','changes_requested') and t.report_md is null then 'Received — waiting for review'
    when t.eng_status in ('new','queued','changes_requested','investigated','approved') then 'Being investigated'
    when t.eng_status in ('fix_ready','fix_failed','deploy_authorized') then 'Fix in progress'
    when t.eng_status = 'monitoring' and t.released_version ~ '^[0-9]' then 'Fixed in version ' || t.released_version || ' — confirming'
    when t.eng_status = 'monitoring' then 'Fixed — confirming'
    when t.eng_status = 'resolved' or t.status = 'resolved' then 'Resolved'
    else 'Closed'
  end;
$$;

create or replace function public.support_audit_add(p_ticket uuid, p_kind text, p_action text, p_detail jsonb default '{}'::jsonb)
  returns void language sql security definer set search_path = public as $$
  insert into public.support_audit(ticket_id, actor_id, actor_kind, action, detail)
  values (p_ticket, auth.uid(), p_kind, p_action, coalesce(p_detail, '{}'::jsonb));
$$;

create or replace function public.support_note(p_ticket uuid, p_role text, p_body text, p_internal boolean default false)
  returns void language sql security definer set search_path = public as $$
  insert into public.support_comments(ticket_id, author_id, role, internal, body)
  values (p_ticket, case when p_role = 'system' then null else auth.uid() end, p_role, p_internal, left(p_body, 8000));
$$;

-- What the reporter may see about their own ticket.
create or replace function public.support_public_json(t public.support_tickets)
  returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'ref', t.ref, 'kind', t.kind, 'title', t.title, 'description', t.description, 'steps', t.steps,
    'severity', t.severity, 'status', t.status, 'status_label', public.support_status_label(t),
    'platform', t.platform, 'app_version', t.app_version, 'released_version', t.released_version,
    'created_at', t.created_at, 'updated_at', t.updated_at,
    'comments', coalesce((select jsonb_agg(jsonb_build_object('role', c.role, 'body', c.body, 'created_at', c.created_at) order by c.id)
                 from public.support_comments c where c.ticket_id = t.id and not c.internal), '[]'::jsonb),
    'attachments', coalesce((select jsonb_agg(jsonb_build_object('path', a.path, 'name', a.name, 'mime', a.mime, 'size', a.size) order by a.id)
                 from public.support_attachments a where a.ticket_id = t.id), '[]'::jsonb));
$$;

-- Everything, for admins and for the Claude Code hand-off (no reporter identity here).
create or replace function public.support_full_json(t public.support_tickets)
  returns jsonb language sql stable security definer set search_path = public as $$
  select to_jsonb(t) - 'user_id' - 'approved_by' - 'deploy_auth_by'
    || jsonb_build_object(
      'status_label', public.support_status_label(t),
      'comments', coalesce((select jsonb_agg(jsonb_build_object('role', c.role, 'internal', c.internal, 'body', c.body, 'created_at', c.created_at) order by c.id)
                   from public.support_comments c where c.ticket_id = t.id), '[]'::jsonb),
      'attachments', coalesce((select jsonb_agg(jsonb_build_object('path', a.path, 'name', a.name, 'mime', a.mime, 'size', a.size) order by a.id)
                   from public.support_attachments a where a.ticket_id = t.id), '[]'::jsonb));
$$;

-- --- users: tickets --------------------------------------------------------
create or replace function public.support_create_ticket(p jsonb)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_kind text := coalesce(p->>'kind', 'bug');
  v_title text := btrim(coalesce(p->>'title', ''));
  v_sev text := coalesce(p->>'severity', 'medium');
  v_t public.support_tickets;
begin
  if v_uid is null then raise exception 'Sign in to contact support' using errcode = '42501'; end if;
  if v_kind not in ('bug','feature','question') then v_kind := 'bug'; end if;
  if v_sev not in ('low','medium','high') then v_sev := 'medium'; end if;
  if length(v_title) < 3 then raise exception 'Please add a short title' using errcode = '22023'; end if;
  if (select count(*) from public.support_tickets where user_id = v_uid and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Too many tickets in the last hour. Please try again later.' using errcode = '54000';
  end if;
  insert into public.support_tickets(ref, user_id, kind, source, title, description, steps, severity,
                                     platform, app_version, os, diagnostics)
  values (public.support_gen_ref(), v_uid, v_kind, 'user',
          left(v_title, 140),
          left(coalesce(p->>'description', ''), 8000),
          left(coalesce(p->>'steps', ''), 4000),
          v_sev,
          left(coalesce(p->>'platform', ''), 20),
          left(coalesce(p->>'app_version', ''), 32),
          left(coalesce(p->>'os', ''), 80),
          public.support_redact(left(coalesce(p->>'diagnostics', ''), 20000)))
  returning * into v_t;
  perform public.support_audit_add(v_t.id, 'user', 'created', jsonb_build_object('kind', v_kind));
  return jsonb_build_object('ok', true, 'ref', v_t.ref);
end $$;

create or replace function public.support_add_attachment(p_ref text, p_path text, p_name text, p_mime text, p_size integer)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid(); v_t public.support_tickets;
begin
  select * into v_t from public.support_tickets where ref = p_ref;
  if v_uid is null or not found or v_t.user_id is distinct from v_uid then
    raise exception 'Ticket not found' using errcode = '42501';
  end if;
  if p_path is null or p_path not like v_uid::text || '/' || p_ref || '/%' or p_path like '%..%' then
    raise exception 'Invalid file path' using errcode = '22023';
  end if;
  if p_mime not in ('image/png','image/jpeg','image/gif','image/webp','application/pdf','text/plain','application/json','text/csv') then
    raise exception 'That file type is not accepted' using errcode = '22023';
  end if;
  if coalesce(p_size, 0) <= 0 or p_size > 10485760 then raise exception 'Files must be 10 MB or smaller' using errcode = '22023'; end if;
  if (select count(*) from public.support_attachments where ticket_id = v_t.id) >= 5 then
    raise exception 'A ticket can have at most 5 files' using errcode = '22023';
  end if;
  insert into public.support_attachments(ticket_id, path, name, mime, size, uploaded_by)
  values (v_t.id, p_path, left(regexp_replace(coalesce(p_name, 'file'), '[\\/]', '_', 'g'), 120), p_mime, p_size, v_uid);
  perform public.support_audit_add(v_t.id, 'user', 'attachment', jsonb_build_object('name', p_name, 'size', p_size));
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.support_my_tickets()
  returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'ref', t.ref, 'kind', t.kind, 'title', t.title, 'status', t.status,
           'status_label', public.support_status_label(t), 'created_at', t.created_at, 'updated_at', t.updated_at)
         order by t.created_at desc), '[]'::jsonb)
  from public.support_tickets t where t.user_id = auth.uid() and auth.uid() is not null;
$$;

create or replace function public.support_ticket(p_ref text)
  returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_t public.support_tickets;
begin
  select * into v_t from public.support_tickets where ref = p_ref;
  if not found or auth.uid() is null or v_t.user_id is distinct from auth.uid() then
    raise exception 'Ticket not found' using errcode = '42501';
  end if;
  return public.support_public_json(v_t);
end $$;

-- Reporter or admin adds a message. Admins may add internal notes (never shown to the reporter).
create or replace function public.support_add_comment(p_ref text, p_body text, p_internal boolean default false)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid(); v_t public.support_tickets; v_admin boolean;
begin
  if v_uid is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  if length(btrim(coalesce(p_body, ''))) = 0 then raise exception 'Message is empty' using errcode = '22023'; end if;
  select * into v_t from public.support_tickets where ref = p_ref for update;
  if not found then raise exception 'Ticket not found' using errcode = '42501'; end if;
  v_admin := public.is_admin(v_uid);
  if v_t.user_id is distinct from v_uid and not v_admin then raise exception 'Ticket not found' using errcode = '42501'; end if;
  if v_t.user_id = v_uid and not v_admin then
    if (select count(*) from public.support_comments where author_id = v_uid and created_at > now() - interval '1 hour') >= 30 then
      raise exception 'Too many messages. Please try again later.' using errcode = '54000';
    end if;
    perform public.support_note(v_t.id, 'user', p_body, false);
    update public.support_tickets set needs_reply = true, updated_at = now(),
      status = case when status in ('resolved','closed') then 'open' else status end
      where id = v_t.id;
    perform public.support_audit_add(v_t.id, 'user', 'comment');
  else
    perform public.support_note(v_t.id, 'support', p_body, coalesce(p_internal, false));
    if not coalesce(p_internal, false) then
      update public.support_tickets set needs_reply = false, updated_at = now() where id = v_t.id;
    end if;
    perform public.support_audit_add(v_t.id, 'admin', case when p_internal then 'internal_note' else 'reply' end);
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- --- automatic error monitor ------------------------------------------------
-- Any client may report an incident; it is redacted, de-duplicated by fingerprint,
-- rate-limited, and harmless noise is dropped. A recurrence on a version that
-- should contain the fix reopens the ticket (self-healing loop).
create or replace function public.support_report_incident(p jsonb)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_fp   text := lower(left(coalesce(p->>'fingerprint', ''), 64));
  v_kind text := coalesce(p->>'kind', 'renderer');
  v_msg  text := public.support_redact(left(coalesce(p->>'message', ''), 1000));
  v_ver  text := left(coalesce(p->>'app_version', ''), 32);
  v_n    integer;
  v_rate integer;
  v_sev  text;
  v_t    public.support_tickets;
begin
  if v_fp !~ '^[a-f0-9]{8,64}$' then raise exception 'Invalid fingerprint' using errcode = '22023'; end if;
  begin v_n := greatest(1, least(coalesce((p->>'count')::int, 1), 1000)); exception when others then v_n := 1; end;
  if v_kind not in ('main','renderer','crash','cloud','inject','perf','android','ios','web') then v_kind := 'renderer'; end if;
  if public.support_is_noise(v_msg) then return jsonb_build_object('ok', true, 'ignored', 'noise'); end if;

  insert into public.support_rate(bucket, n) values (date_trunc('minute', now()), 1)
    on conflict (bucket) do update set n = public.support_rate.n + 1 returning n into v_rate;
  if v_rate > 600 then return jsonb_build_object('ok', true, 'ignored', 'rate'); end if;

  select * into v_t from public.support_tickets where source = 'auto' and fingerprint = v_fp for update;
  if found then
    update public.support_tickets set
      occurrences = occurrences + v_n,
      last_seen = now(),
      app_version = case when public.support_version_gte(v_ver, coalesce(app_version, '0')) then v_ver else app_version end,
      severity = case
        when severity = 'critical' then 'critical'
        when occurrences + v_n >= 500 then 'critical'
        when occurrences + v_n >= 50 and severity in ('low','medium') then 'high'
        else severity end,
      updated_at = now()
    where id = v_t.id;
    if v_t.eng_status in ('monitoring','resolved') and v_t.released_version is not null
       and public.support_version_gte(v_ver, v_t.released_version) then
      update public.support_tickets set eng_status = 'queued', status = 'open', monitor_until = null, resolution = null
       where id = v_t.id;
      perform public.support_note(v_t.id, 'system',
        'The error happened again on version ' || v_ver || ', which includes the fix released in ' || v_t.released_version
        || '. Reopened and returned to the investigation queue.', true);
      perform public.support_audit_add(v_t.id, 'system', 'recurrence_reopened', jsonb_build_object('version', v_ver));
      return jsonb_build_object('ok', true, 'ref', v_t.ref, 'reopened', true);
    end if;
    return jsonb_build_object('ok', true, 'ref', v_t.ref, 'updated', true);
  end if;

  v_sev := case when v_kind in ('crash','main') then 'high' when v_kind = 'perf' then 'low' else 'medium' end;
  insert into public.support_tickets(ref, user_id, kind, source, title, description, severity, platform, app_version, os,
                                     diagnostics, fingerprint, occurrences)
  values (public.support_gen_ref(), auth.uid(), 'auto', 'auto',
          left(initcap(v_kind) || ' error: ' || split_part(v_msg, E'\n', 1), 140),
          v_msg, v_sev,
          left(coalesce(p->>'platform', ''), 20), v_ver, left(coalesce(p->>'os', ''), 80),
          public.support_redact(left(coalesce(p->>'stack', '') || E'\n\n' || coalesce((p->'context')::text, ''), 16000)),
          v_fp, v_n)
  returning * into v_t;
  perform public.support_audit_add(v_t.id, 'system', 'incident_detected', jsonb_build_object('kind', v_kind));
  return jsonb_build_object('ok', true, 'ref', v_t.ref, 'created', true);
end $$;

-- --- admin: dashboard + approval center ------------------------------------
create or replace function public.support_require_admin()
  returns uuid language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null or not public.is_admin(auth.uid()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return auth.uid();
end $$;

create or replace function public.support_in_bucket(t public.support_tickets, b text)
  returns boolean language sql stable as $$
  select case coalesce(b, 'all')
    when 'new'        then t.eng_status = 'new'
    when 'user_bugs'  then t.source = 'user' and t.kind = 'bug' and t.eng_status not in ('resolved','rejected','closed')
    when 'auto'       then t.source = 'auto' and t.eng_status not in ('resolved','rejected','closed')
    when 'critical'   then t.severity in ('critical','high') and t.eng_status not in ('resolved','rejected','closed')
    when 'queue'      then t.eng_status in ('new','queued','changes_requested','fix_failed')
    when 'approval'   then t.eng_status in ('investigated','fix_ready')
    when 'in_progress' then t.eng_status in ('approved','deploy_authorized')
    when 'failed'     then t.eng_status = 'fix_failed'
    when 'releases'   then t.merge_sha is not null
    when 'monitoring' then t.eng_status = 'monitoring'
    when 'resolved'   then t.eng_status in ('resolved') or t.status = 'resolved'
    when 'reply'      then t.needs_reply
    when 'closed'     then t.eng_status in ('rejected','closed')
    else true end;
$$;

create or replace function public.support_admin_counts()
  returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v jsonb := '{}'::jsonb; b text;
begin
  perform public.support_require_admin();
  foreach b in array array['all','new','user_bugs','auto','critical','queue','approval','in_progress','failed','releases','monitoring','resolved','reply','closed'] loop
    v := v || jsonb_build_object(b, (select count(*) from public.support_tickets t where public.support_in_bucket(t, b)));
  end loop;
  return v;
end $$;

-- p_search doubles as the incident knowledge base: it matches titles, descriptions,
-- investigation reports and resolutions.
create or replace function public.support_admin_list(p_bucket text default 'all', p_search text default null, p_limit integer default 200)
  returns jsonb language plpgsql stable security definer set search_path = public as $$
declare q text := nullif(btrim(coalesce(p_search, '')), '');
begin
  perform public.support_require_admin();
  return coalesce((select jsonb_agg(x order by (x->>'updated_at') desc) from (
    select jsonb_build_object('ref', t.ref, 'kind', t.kind, 'source', t.source, 'title', t.title, 'severity', t.severity,
             'eng_status', t.eng_status, 'status', t.status, 'occurrences', t.occurrences, 'needs_reply', t.needs_reply,
             'platform', t.platform, 'app_version', t.app_version, 'released_version', t.released_version,
             'pr_url', t.pr_url, 'tests', t.tests, 'created_at', t.created_at, 'updated_at', t.updated_at) x
    from public.support_tickets t
    where public.support_in_bucket(t, p_bucket)
      and (q is null or t.ref ilike q or t.title ilike '%' || q || '%' or t.description ilike '%' || q || '%'
           or coalesce(t.report_md, '') ilike '%' || q || '%' or coalesce(t.resolution, '') ilike '%' || q || '%')
    order by t.updated_at desc
    limit greatest(1, least(coalesce(p_limit, 200), 500))) s), '[]'::jsonb);
end $$;

create or replace function public.support_admin_ticket(p_ref text)
  returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_t public.support_tickets;
begin
  perform public.support_require_admin();
  select * into v_t from public.support_tickets where ref = p_ref;
  if not found then raise exception 'Ticket not found' using errcode = 'P0002'; end if;
  return public.support_full_json(v_t) || jsonb_build_object(
    'reporter_email', (select u.email from auth.users u where u.id = v_t.user_id),
    'audit', coalesce((select jsonb_agg(jsonb_build_object('actor_kind', a.actor_kind, 'action', a.action, 'detail', a.detail,
                         'created_at', a.created_at,
                         'actor_email', (select u.email from auth.users u where u.id = a.actor_id and a.actor_kind = 'admin')) order by a.id)
              from public.support_audit a where a.ticket_id = v_t.id), '[]'::jsonb));
end $$;

create or replace function public.support_admin_action(p_ref text, p_action text, p_note text default null, p_sha text default null)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid; v_t public.support_tickets; v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  v_uid := public.support_require_admin();
  select * into v_t from public.support_tickets where ref = p_ref for update;
  if not found then raise exception 'Ticket not found' using errcode = 'P0002'; end if;

  if p_action = 'approve' then
    if v_t.eng_status <> 'investigated' or v_t.report_md is null then
      raise exception 'Only an investigated ticket with a report can be approved' using errcode = '22023';
    end if;
    update public.support_tickets set eng_status = 'approved', approved_by = v_uid, approved_at = now(),
      approved_report_ref = report_ref, updated_at = now() where id = v_t.id;

  elsif p_action = 'reject' then
    if v_t.eng_status in ('deploy_authorized') and v_t.merge_sha is not null then
      raise exception 'This fix has already been merged. Request a rollback instead.' using errcode = '22023';
    end if;
    update public.support_tickets set eng_status = 'rejected', status = 'closed', deploy_auth_sha = null,
      deploy_auth_by = null, deploy_auth_at = null, updated_at = now() where id = v_t.id;

  elsif p_action = 'request_changes' then
    if v_t.eng_status not in ('investigated','approved','fix_ready','fix_failed') then
      raise exception 'Changes can be requested on an investigation or a fix' using errcode = '22023';
    end if;
    if v_note is null then raise exception 'Say what should change' using errcode = '22023'; end if;
    update public.support_tickets set eng_status = 'changes_requested', approved_by = null, approved_at = null,
      approved_report_ref = null, updated_at = now() where id = v_t.id;

  elsif p_action = 'investigate_more' then
    if v_t.eng_status in ('deploy_authorized','monitoring') then
      raise exception 'A fix is on its way to users; request a rollback first' using errcode = '22023';
    end if;
    update public.support_tickets set eng_status = 'queued', approved_by = null, approved_at = null,
      approved_report_ref = null, status = case when status = 'closed' then 'open' else status end,
      updated_at = now() where id = v_t.id;

  elsif p_action = 'authorize_deploy' then
    if v_t.eng_status <> 'fix_ready' or v_t.tests is distinct from 'passed' then
      raise exception 'Only a fix with passing tests can be authorized' using errcode = '22023';
    end if;
    if p_sha is null or v_t.head_sha is null or p_sha <> v_t.head_sha then
      raise exception 'The fix changed since you reviewed it. Review the latest commit and authorize again.' using errcode = '22023';
    end if;
    update public.support_tickets set eng_status = 'deploy_authorized', deploy_auth_by = v_uid, deploy_auth_at = now(),
      deploy_auth_sha = p_sha, updated_at = now() where id = v_t.id;

  elsif p_action = 'revoke_deploy' then
    if v_t.eng_status <> 'deploy_authorized' or v_t.merge_sha is not null then
      raise exception 'Nothing to revoke (not authorized, or already merged)' using errcode = '22023';
    end if;
    update public.support_tickets set eng_status = 'fix_ready', deploy_auth_by = null, deploy_auth_at = null,
      deploy_auth_sha = null, updated_at = now() where id = v_t.id;

  elsif p_action = 'request_rollback' then
    if v_t.merge_sha is null then raise exception 'There is no merged fix to roll back' using errcode = '22023'; end if;
    update public.support_tickets set rollback_requested = true, updated_at = now() where id = v_t.id;

  elsif p_action = 'resolve' then
    update public.support_tickets set eng_status = 'resolved', status = 'resolved', resolution = coalesce(v_note, resolution, 'Resolved by support'),
      updated_at = now() where id = v_t.id;

  elsif p_action = 'close' then
    update public.support_tickets set eng_status = 'closed', status = 'closed', updated_at = now() where id = v_t.id;

  elsif p_action = 'reopen' then
    if v_t.eng_status not in ('resolved','closed','rejected') then raise exception 'Ticket is not closed' using errcode = '22023'; end if;
    update public.support_tickets set eng_status = 'queued', status = 'open', monitor_until = null, updated_at = now() where id = v_t.id;

  elsif p_action = 'set_severity' then
    if v_note not in ('low','medium','high','critical') then raise exception 'Unknown severity' using errcode = '22023'; end if;
    update public.support_tickets set severity = v_note, updated_at = now() where id = v_t.id;
    v_note := null;

  else
    raise exception 'Unknown action %', p_action using errcode = '22023';
  end if;

  if v_note is not null then perform public.support_note(v_t.id, 'support', v_note, true); end if;
  perform public.support_audit_add(v_t.id, 'admin', p_action, jsonb_strip_nulls(jsonb_build_object('note', v_note, 'sha', p_sha)));
  return public.support_admin_ticket(p_ref);
end $$;

-- --- support-sync (service_role only; called by the support-sync Edge Function) ---

-- Self-healing sweep: a fix that stayed quiet for its monitoring window is resolved.
create or replace function public.support_monitor_sweep()
  returns integer language plpgsql security definer set search_path = public as $$
declare r record; n integer := 0;
begin
  for r in select * from public.support_tickets where eng_status = 'monitoring' and monitor_until < now() for update loop
    update public.support_tickets set eng_status = 'resolved', status = 'resolved',
      resolution = coalesce(resolution, 'Fixed in ' || coalesce(released_version, 'a release') || '; no recurrence during monitoring.'),
      updated_at = now() where id = r.id;
    perform public.support_note(r.id, 'system', 'This problem is fixed' ||
      case when r.released_version ~ '^[0-9]' then ' in Trexpanda ' || r.released_version else '' end ||
      ' and has not come back since. Thanks for reporting it.', false);
    perform public.support_audit_add(r.id, 'system', 'resolved_after_monitoring');
    n := n + 1;
  end loop;
  delete from public.support_rate where bucket < now() - interval '1 day';
  return n;
end $$;

-- Hands new tickets to the Claude Code queue and returns everything the sync job needs.
create or replace function public.support_sync_state()
  returns jsonb language plpgsql security definer set search_path = public as $$
declare r record;
begin
  perform public.support_monitor_sweep();
  for r in select id from public.support_tickets where eng_status = 'new' for update loop
    update public.support_tickets set eng_status = 'queued', updated_at = now() where id = r.id;
    perform public.support_audit_add(r.id, 'sync', 'queued_for_claude');
  end loop;
  return jsonb_build_object(
    'queue', coalesce((select jsonb_agg(public.support_full_json(t) order by
                 case t.severity when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, t.created_at)
               from public.support_tickets t where t.eng_status in ('queued','changes_requested','fix_failed')), '[]'::jsonb),
    'tracking', coalesce((select jsonb_agg(jsonb_build_object('ref', t.ref, 'eng_status', t.eng_status, 'pr_url', t.pr_url,
                   'head_sha', t.head_sha, 'deploy_auth_sha', t.deploy_auth_sha, 'merge_sha', t.merge_sha,
                   'release_tag', t.release_tag, 'released_version', t.released_version,
                   'rollback_requested', t.rollback_requested, 'rollback_pr_url', t.rollback_pr_url))
               from public.support_tickets t
               where t.eng_status in ('approved','fix_ready','fix_failed','deploy_authorized','monitoring','resolved')
                 and (t.eng_status <> 'resolved' or (t.rollback_requested and t.rollback_pr_url is null))), '[]'::jsonb),
    'authorized', coalesce((select jsonb_agg(jsonb_build_object('ref', t.ref, 'pr_url', t.pr_url, 'deploy_auth_sha', t.deploy_auth_sha))
               from public.support_tickets t where t.eng_status = 'deploy_authorized' and t.merge_sha is null), '[]'::jsonb));
end $$;

create or replace function public.support_sync_report(p_ref text, p_body text, p_gitref text)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t public.support_tickets;
begin
  select * into v_t from public.support_tickets where ref = p_ref for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'unknown ticket'); end if;
  if v_t.report_ref is not distinct from p_gitref and v_t.report_md is not distinct from left(p_body, 100000) then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  if v_t.eng_status not in ('new','queued','changes_requested','fix_failed') then
    return jsonb_build_object('ok', true, 'ignored', 'ticket is ' || v_t.eng_status);
  end if;
  if length(btrim(coalesce(p_body, ''))) < 40 then return jsonb_build_object('ok', false, 'error', 'report too short'); end if;
  update public.support_tickets set report_md = left(p_body, 100000), report_ref = p_gitref, report_at = now(),
    eng_status = 'investigated', status = case when status = 'open' then 'in_progress' else status end, updated_at = now()
  where id = v_t.id;
  perform public.support_audit_add(v_t.id, 'sync', 'investigation_uploaded', jsonb_build_object('ref', p_gitref));
  return jsonb_build_object('ok', true, 'uploaded', true);
end $$;

create or replace function public.support_sync_pr(p_ref text, p_url text, p_state text, p_head text,
                                                  p_tests text default null, p_merge text default null, p_detail text default null,
                                                  p_diff text default null)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t public.support_tickets; v_new text;
begin
  select * into v_t from public.support_tickets where ref = p_ref for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'unknown ticket'); end if;
  if v_t.eng_status not in ('approved','fix_ready','fix_failed','deploy_authorized') then
    return jsonb_build_object('ok', true, 'ignored', 'not approved for a fix');   -- PRs before approval are ignored
  end if;

  if p_state = 'merged' then
    if v_t.merge_sha is not null then return jsonb_build_object('ok', true, 'duplicate', true); end if;
    update public.support_tickets set pr_url = coalesce(p_url, pr_url), pr_state = 'merged', merge_sha = p_merge,
      eng_status = 'deploy_authorized', updated_at = now() where id = v_t.id;
    perform public.support_audit_add(v_t.id, 'sync',
      case when v_t.eng_status = 'deploy_authorized' then 'merged' else 'merged_outside_approval_center' end,
      jsonb_build_object('merge_sha', p_merge));
    return jsonb_build_object('ok', true, 'merged', true);
  end if;

  if p_state = 'closed' then
    update public.support_tickets set pr_state = 'closed', eng_status = 'approved', deploy_auth_sha = null,
      deploy_auth_by = null, deploy_auth_at = null, tests = null, updated_at = now() where id = v_t.id;
    perform public.support_audit_add(v_t.id, 'sync', 'pr_closed', jsonb_build_object('url', p_url));
    return jsonb_build_object('ok', true, 'closed', true);
  end if;

  -- open PR
  if v_t.eng_status = 'deploy_authorized' and p_head is distinct from v_t.deploy_auth_sha then
    update public.support_tickets set eng_status = case when p_tests = 'failed' then 'fix_failed' when p_tests = 'passed' then 'fix_ready' else 'approved' end,
      head_sha = p_head, tests = p_tests, tests_detail = p_detail, pr_diff = coalesce(left(p_diff, 200000), pr_diff),
      deploy_auth_sha = null, deploy_auth_by = null, deploy_auth_at = null, updated_at = now() where id = v_t.id;
    perform public.support_note(v_t.id, 'system', 'The fix changed after deployment was authorized (new commit ' || left(coalesce(p_head, ''), 7)
      || '). The authorization was voided; review the new commit and authorize again.', true);
    perform public.support_audit_add(v_t.id, 'sync', 'authorization_voided', jsonb_build_object('head', p_head, 'authorized', v_t.deploy_auth_sha));
    return jsonb_build_object('ok', true, 'voided', true);
  end if;
  if v_t.eng_status = 'deploy_authorized' then
    update public.support_tickets set tests = coalesce(p_tests, tests), updated_at = now() where id = v_t.id;
    return jsonb_build_object('ok', true);
  end if;

  v_new := case when p_tests = 'passed' then 'fix_ready' when p_tests = 'failed' then 'fix_failed' else 'approved' end;
  update public.support_tickets set pr_url = p_url, pr_state = 'open', head_sha = p_head, tests = p_tests,
    tests_detail = left(p_detail, 8000), pr_diff = coalesce(left(p_diff, 200000), pr_diff),
    eng_status = v_new, updated_at = now() where id = v_t.id;
  if v_new is distinct from v_t.eng_status or p_head is distinct from v_t.head_sha then
    perform public.support_audit_add(v_t.id, 'sync', 'pr_' || coalesce(p_tests, 'pending'), jsonb_build_object('url', p_url, 'head', p_head));
    if v_new = 'fix_failed' and v_t.eng_status <> 'fix_failed' then
      perform public.support_note(v_t.id, 'system', 'Automated tests failed for ' || left(coalesce(p_head, ''), 7) || '. Returned to the investigation queue.'
        || coalesce(E'\n\n' || left(p_detail, 4000), ''), true);
    end if;
  end if;
  return jsonb_build_object('ok', true, 'eng_status', v_new);
end $$;

create or replace function public.support_sync_tagged(p_ref text, p_tag text)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  update public.support_tickets set release_tag = p_tag, updated_at = now()
   where ref = p_ref and eng_status = 'deploy_authorized' and merge_sha is not null returning id into v_id;
  if v_id is null then return jsonb_build_object('ok', true, 'ignored', true); end if;
  perform public.support_audit_add(v_id, 'sync', 'release_started', jsonb_build_object('tag', p_tag));
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.support_sync_released(p_ref text, p_version text, p_tag text default null)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_t public.support_tickets;
begin
  select * into v_t from public.support_tickets where ref = p_ref for update;
  if not found or v_t.eng_status <> 'deploy_authorized' or v_t.merge_sha is null then
    return jsonb_build_object('ok', true, 'ignored', true);
  end if;
  update public.support_tickets set eng_status = 'monitoring', released_version = p_version, released_at = now(),
    release_tag = coalesce(p_tag, release_tag), monitor_until = now() + interval '7 days',
    status = 'in_progress', updated_at = now() where id = v_t.id;
  if v_t.source = 'user' then
    perform public.support_note(v_t.id, 'system',
      case when p_version ~ '^[0-9]' then 'A fix for this is included in Trexpanda ' || p_version
           || '. The app updates itself; we will keep watching to confirm the problem is gone.'
           else 'A fix for this is live. We will keep watching to confirm the problem is gone.' end, false);
  end if;
  perform public.support_audit_add(v_t.id, 'sync', 'released', jsonb_build_object('version', p_version, 'tag', p_tag));
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.support_sync_rollback(p_ref text, p_url text)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  update public.support_tickets set rollback_pr_url = p_url, updated_at = now()
   where ref = p_ref and rollback_requested and rollback_pr_url is null returning id into v_id;
  if v_id is null then return jsonb_build_object('ok', true, 'ignored', true); end if;
  perform public.support_note(v_id, 'system', 'Rollback proposed: ' || p_url || ' (review and merge it to roll back).', true);
  perform public.support_audit_add(v_id, 'sync', 'rollback_pr_opened', jsonb_build_object('url', p_url));
  return jsonb_build_object('ok', true);
end $$;

-- --- privileges ------------------------------------------------------------
do $$
declare f text;
begin
  -- internal helpers and sync functions: nobody but the owner / service_role
  foreach f in array array[
    'public.support_audit_add(uuid,text,text,jsonb)', 'public.support_note(uuid,text,text,boolean)',
    'public.support_public_json(public.support_tickets)', 'public.support_full_json(public.support_tickets)',
    'public.support_gen_ref()', 'public.support_require_admin()', 'public.support_monitor_sweep()',
    'public.support_sync_state()', 'public.support_sync_report(text,text,text)',
    'public.support_sync_pr(text,text,text,text,text,text,text,text)', 'public.support_sync_tagged(text,text)',
    'public.support_sync_released(text,text,text)', 'public.support_sync_rollback(text,text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['public.support_sync_state()', 'public.support_sync_report(text,text,text)',
    'public.support_sync_pr(text,text,text,text,text,text,text,text)', 'public.support_sync_tagged(text,text)',
    'public.support_sync_released(text,text,text)', 'public.support_sync_rollback(text,text)',
    'public.support_monitor_sweep()'] loop
    execute format('grant execute on function %s to service_role', f);
  end loop;
  -- signed-in users (admin functions check public.admins themselves)
  foreach f in array array['public.support_create_ticket(jsonb)', 'public.support_add_attachment(text,text,text,text,integer)',
    'public.support_my_tickets()', 'public.support_ticket(text)', 'public.support_add_comment(text,text,boolean)',
    'public.support_admin_counts()', 'public.support_admin_list(text,text,integer)', 'public.support_admin_ticket(text)',
    'public.support_admin_action(text,text,text,text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  -- the error monitor works signed in or out
  revoke all on function public.support_report_incident(jsonb) from public;
  grant execute on function public.support_report_incident(jsonb) to anon, authenticated;
end $$;

-- --- attachments: private storage bucket ------------------------------------
-- Uploads go to support-files/<user id>/<ticket ref>/<file>. Only the uploader and
-- admins can read them; nobody can overwrite or delete through the API.
do $$
begin
  if exists (select 1 from information_schema.tables where table_schema = 'storage' and table_name = 'buckets') then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('support-files', 'support-files', false, 10485760,
            array['image/png','image/jpeg','image/gif','image/webp','application/pdf','text/plain','application/json','text/csv'])
    on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
                                   allowed_mime_types = excluded.allowed_mime_types;
    execute 'drop policy if exists support_files_insert on storage.objects';
    execute $p$create policy support_files_insert on storage.objects for insert to authenticated
             with check (bucket_id = 'support-files' and (storage.foldername(name))[1] = auth.uid()::text)$p$;
    execute 'drop policy if exists support_files_select on storage.objects';
    execute $p$create policy support_files_select on storage.objects for select to authenticated
             using (bucket_id = 'support-files' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()))$p$;
  end if;
end $$;
