-- ===========================================================================
-- Trexpanda admin console + email system.
--
-- Run AFTER billing.sql (the Dec 2026 version: re-run it first) and 20261129_support_center.sql. Safe to re-run.
-- Applied by hand in the SQL editor, like every migration here.
--
-- What it adds
--   * Admin roles: 'admin' and 'super' (super sees Send an email + Admins and
--     can't be removed). Every admin action needs two-step sign-in (the session
--     must be at assurance level aal2, i.e. signed in with an authenticator code).
--     This also applies to the older admin_* and support_admin_* functions,
--     because they all go through is_admin(uuid).
--   * Activity log, private account notes, email choices + consent history.
--   * A Zendesk-style desk on top of support_tickets (status, priority, assignee,
--     type, tags, channel, email tickets), with views, bulk edit and a sweep.
--   * An email queue. Database events add rows; the sender (Apps Script, see
--     automation/apps-script/) claims them, sends them and marks them sent.
--     Snippet text and typed text never enter the queue: only names, codes,
--     counts, dates and the admin's own words.
--
-- Access model: tables have RLS on, no policies and no client privileges.
-- Clients reach them only through the SECURITY DEFINER functions below.
-- The sender uses the service_role key (stored only in Apps Script properties).
-- ===========================================================================

create extension if not exists pgcrypto;

-- --- admins: roles ----------------------------------------------------------
alter table public.admins add column if not exists role text not null default 'admin';
alter table public.admins add column if not exists added_by uuid;
do $$ begin
  alter table public.admins add constraint admins_role_ck check (role in ('admin','super'));
exception when duplicate_object then null; end $$;

-- Is the CURRENT session signed in with two-step (aal2)?
create or replace function public.admin_aal2()
  returns boolean language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'aal',
                  nullif(current_setting('request.jwt.claim.aal', true), ''), '') = 'aal2';
$$;

-- Internal. An admin only counts as an admin while signed in with two-step.
-- Every admin_* / support_admin_* function calls this, so the rule covers them all.
create or replace function public.is_admin(uid uuid)
  returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins a where a.user_id = uid) and public.admin_aal2();
$$;
revoke execute on function public.is_admin(uuid) from public, anon, authenticated;

-- Guard used by the console functions. Returns the caller's id.
create or replace function public.admin_require(p_super boolean default false)
  returns uuid language plpgsql stable security definer set search_path = public as $$
declare v_role text;
begin
  select a.role into v_role from public.admins a where a.user_id = auth.uid();
  if auth.uid() is null or v_role is null then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  if not public.admin_aal2() then
    raise exception 'Two-step sign-in is required for admin tools.' using errcode = '42501';
  end if;
  if p_super and v_role <> 'super' then
    raise exception 'Only the super admin can do this.' using errcode = '42501';
  end if;
  return auth.uid();
end $$;

-- Console bootstrap: who am I? Never raises, reveals only the caller's own status.
create or replace function public.admin_me()
  returns jsonb language sql stable security definer set search_path = public, auth as $$
  select jsonb_build_object(
    'is_admin', a.user_id is not null,
    'role', a.role,
    'aal2', public.admin_aal2(),
    'email', (select u.email from auth.users u where u.id = auth.uid()))
  from (select 1) one left join public.admins a on a.user_id = auth.uid();
$$;

-- --- tables -----------------------------------------------------------------
create table if not exists public.admin_activity (
  id          bigserial primary key,
  actor_id    uuid,
  action      text not null,
  target_user uuid,
  detail      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists admin_activity_created_idx on public.admin_activity(created_at desc);
create index if not exists admin_activity_target_idx on public.admin_activity(target_user, created_at desc);

create table if not exists public.account_notes (
  id         bigserial primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  author_id  uuid,
  body       text not null check (char_length(body) between 1 and 4000),
  pinned     boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists account_notes_user_idx on public.account_notes(user_id, created_at desc);

-- Which emails a person gets. news = tips, news and offers (opt-in, off by default).
create table if not exists public.email_prefs (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  news       boolean not null default false,
  trial      boolean not null default true,
  monthly    boolean not null default true,
  token      uuid not null unique default gen_random_uuid(),   -- for the "choose your emails" link
  updated_at timestamptz not null default now()
);

-- Legal record of what someone agreed to. Kept even if they change their mind.
create table if not exists public.consent_log (
  id         bigserial primary key,
  user_id    uuid references auth.users(id) on delete cascade,
  kind       text not null,        -- news | trial | monthly
  answer     boolean not null,
  source     text not null,        -- app | web | email_link | admin
  actor_id   uuid,
  created_at timestamptz not null default now()
);
create index if not exists consent_log_user_idx on public.consent_log(user_id, created_at desc);

create table if not exists public.email_campaigns (
  id          bigserial primary key,
  subject     text not null check (char_length(subject) between 1 and 200),
  body        text not null check (char_length(body) between 1 and 20000),
  status      text not null default 'draft',
  created_by  uuid,
  created_at  timestamptz not null default now(),
  started_at  timestamptz,
  recipients  integer not null default 0,
  constraint email_campaigns_status_ck check (status in ('draft','sending','paused','cancelled','done'))
);

create table if not exists public.email_queue (
  id          bigserial primary key,
  kind        text not null,
  user_id     uuid references auth.users(id) on delete cascade,
  to_email    text,                   -- null => look up from user_id (or the support inbox for internal kinds)
  payload     jsonb not null default '{}'::jsonb,
  campaign_id bigint references public.email_campaigns(id) on delete cascade,
  status      text not null default 'queued',
  attempts    integer not null default 0,
  error       text,
  dedupe      text unique,            -- one welcome per account, one reminder per trial, ...
  created_at  timestamptz not null default now(),
  claimed_at  timestamptz,
  sent_at     timestamptz,
  constraint email_queue_status_ck check (status in ('queued','held','sending','sent','failed','cancelled'))
);
create index if not exists email_queue_status_idx on public.email_queue(status, id);
create index if not exists email_queue_user_idx on public.email_queue(user_id, id desc);
create index if not exists email_queue_campaign_idx on public.email_queue(campaign_id, status);

-- Monthly summary: totals at the last summary, so the email can show "this month".
create table if not exists public.usage_snapshots (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  expansions  bigint not null default 0,
  saved_chars bigint not null default 0,
  taken_at    timestamptz not null default now()
);

-- Inbound email message ids already turned into tickets (so a re-run never duplicates).
create table if not exists public.desk_email_seen (
  message_id text primary key,
  ticket_id  uuid references public.support_tickets(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.admin_activity  enable row level security;
alter table public.account_notes   enable row level security;
alter table public.email_prefs     enable row level security;
alter table public.consent_log     enable row level security;
alter table public.email_campaigns enable row level security;
alter table public.email_queue     enable row level security;
alter table public.usage_snapshots enable row level security;
alter table public.desk_email_seen enable row level security;
revoke all on public.admin_activity, public.account_notes, public.email_prefs, public.consent_log,
              public.email_campaigns, public.email_queue, public.usage_snapshots, public.desk_email_seen
  from anon, authenticated;
revoke all on sequence public.admin_activity_id_seq, public.account_notes_id_seq, public.consent_log_id_seq,
                       public.email_campaigns_id_seq, public.email_queue_id_seq from anon, authenticated;

-- --- desk fields on tickets -----------------------------------------------------
alter table public.support_tickets add column if not exists desk_status text not null default 'new';
alter table public.support_tickets add column if not exists priority text not null default 'normal';
alter table public.support_tickets add column if not exists ticket_type text not null default 'question';
alter table public.support_tickets add column if not exists assignee uuid;
alter table public.support_tickets add column if not exists tags text[] not null default '{}';
alter table public.support_tickets add column if not exists channel text not null default 'app';
alter table public.support_tickets add column if not exists requester_email text;
alter table public.support_tickets add column if not exists requester_name text;
alter table public.support_tickets add column if not exists desk_status_at timestamptz not null default now();
do $$ begin
  alter table public.support_tickets add constraint support_tickets_desk_ck
    check (desk_status in ('new','open','pending','on_hold','solved','closed'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.support_tickets add constraint support_tickets_prio_ck check (priority in ('low','normal','high','urgent'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.support_tickets add constraint support_tickets_type_ck check (ticket_type in ('question','problem','incident','task'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.support_tickets add constraint support_tickets_channel_ck check (channel in ('app','web','email','auto'));
exception when duplicate_object then null; end $$;
create index if not exists support_tickets_desk_idx on public.support_tickets(desk_status, updated_at desc);

-- --- helpers ----------------------------------------------------------------------
create or replace function public.admin_log(p_action text, p_target uuid default null, p_detail jsonb default '{}'::jsonb)
  returns void language sql security definer set search_path = public as $$
  insert into public.admin_activity(actor_id, action, target_user, detail)
  values (auth.uid(), p_action, p_target, coalesce(p_detail, '{}'::jsonb));
$$;

create or replace function public.email_prefs_ensure(p_user uuid)
  returns public.email_prefs language plpgsql security definer set search_path = public as $$
declare r public.email_prefs;
begin
  insert into public.email_prefs(user_id) values (p_user) on conflict (user_id) do nothing;
  select * into r from public.email_prefs where user_id = p_user;
  return r;
end $$;

-- Queue one email. A repeated dedupe key is silently ignored.
create or replace function public.email_enqueue(p_kind text, p_user uuid, p_payload jsonb default '{}'::jsonb,
                                                p_dedupe text default null, p_to text default null,
                                                p_campaign bigint default null, p_status text default 'queued')
  returns bigint language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  insert into public.email_queue(kind, user_id, to_email, payload, dedupe, campaign_id, status)
  values (p_kind, p_user, p_to, coalesce(p_payload, '{}'::jsonb), p_dedupe, p_campaign, coalesce(p_status, 'queued'))
  on conflict (dedupe) do nothing
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.first_name_of(p_user uuid)
  returns text language sql stable security definer set search_path = public, auth as $$
  select nullif(split_part(btrim(coalesce(
           (select p.display_name from public.profiles p where p.id = p_user),
           u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name',
           u.raw_user_meta_data->>'display_name', '')), ' ', 1), '')
  from auth.users u where u.id = p_user;
$$;

-- Plan in plain words, for the console.
create or replace function public.plan_of(p_user uuid)
  returns jsonb language sql stable security definer set search_path = public, auth as $$
  select jsonb_build_object(
    'plan', case
      when s.status in ('active','trialing','past_due') then 'Pro'
      when g.user_id is not null and (g.unlocked_until is null or g.unlocked_until > now()) then
        case when g.unlocked_until is null then 'Pro (lifetime code)' else 'Pro (code)' end
      when u.created_at + interval '30 days' > now() then 'Trial'
      else 'Free' end,
    'trial_ends_at', u.created_at + interval '30 days',
    'sub_status', s.status, 'renews_at', s.current_period_end, 'cancel_at_period_end', s.cancel_at_period_end,
    'stripe_customer', s.stripe_customer_id is not null,
    'grant_until', g.unlocked_until, 'grant_source', g.source, 'has_grant', g.user_id is not null)
  from auth.users u
  left join public.subscriptions s on s.user_id = u.id
  left join public.grants g on g.user_id = u.id
  where u.id = p_user;
$$;

-- =========================================================================
-- Email triggers
-- =========================================================================

-- Account events: welcome, password changed, email changed. Never blocks sign-up.
create or replace function public.email_on_auth_user()
  returns trigger language plpgsql security definer set search_path = public, auth as $$
begin
  begin
    if new.email_confirmed_at is not null
       and (tg_op = 'INSERT' or old.email_confirmed_at is null) then
      perform public.email_prefs_ensure(new.id);
      perform public.email_enqueue('welcome', new.id,
        jsonb_build_object('platform', coalesce(new.raw_user_meta_data->>'signup_platform', '')),
        'welcome:' || new.id);
    end if;
    if tg_op = 'UPDATE' then
      if old.encrypted_password is not null and new.encrypted_password is distinct from old.encrypted_password then
        perform public.email_enqueue('password_changed', new.id, jsonb_build_object('at', now()));
      end if;
      if old.email is not null and new.email is distinct from old.email and old.email_confirmed_at is not null then
        perform public.email_enqueue('email_changed_old', new.id,
          jsonb_build_object('old_email', old.email, 'new_email', new.email, 'at', now()), null, old.email);
        perform public.email_enqueue('email_changed_new', new.id,
          jsonb_build_object('old_email', old.email, 'new_email', new.email, 'at', now()), null, new.email);
      end if;
    end if;
  exception when others then
    raise warning 'email_on_auth_user skipped: %', sqlerrm;
  end;
  return new;
end $$;
drop trigger if exists trexpanda_email_on_auth_user on auth.users;
create trigger trexpanda_email_on_auth_user
  after insert or update of email_confirmed_at, encrypted_password, email on auth.users
  for each row execute function public.email_on_auth_user();

-- Coupon redeemed -> "Your Trexpanda code is active".
create or replace function public.email_on_redemption()
  returns trigger language plpgsql security definer set search_path = public as $$
begin
  begin
    perform public.email_enqueue('coupon_active', new.user_id,
      jsonb_build_object('code', new.code,
        'until', (select g.unlocked_until from public.grants g where g.user_id = new.user_id),
        'lifetime', (select c.kind = 'lifetime' from public.coupons c where c.code = new.code)),
      'coupon:' || new.id);
  exception when others then raise warning 'email_on_redemption skipped: %', sqlerrm; end;
  return new;
end $$;
drop trigger if exists trexpanda_email_on_redemption on public.coupon_redemptions;
-- deferred to after the redeem function updated the grant
create constraint trigger trexpanda_email_on_redemption
  after insert on public.coupon_redemptions deferrable initially deferred
  for each row execute function public.email_on_redemption();

-- New ticket -> "We got your message" to the requester + an alert to the support inbox.
-- The alert carries the ref and title only; the full ticket is read in the console.
create or replace function public.desk_on_ticket()
  returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.source = 'auto' then
    new.channel := 'auto'; new.ticket_type := 'incident';
    return new;
  end if;
  if new.kind = 'bug' and new.ticket_type = 'question' then new.ticket_type := 'problem'; end if;
  if new.severity in ('high','critical') and new.priority = 'normal' then new.priority := 'high'; end if;
  return new;
end $$;
drop trigger if exists trexpanda_desk_on_ticket on public.support_tickets;
create trigger trexpanda_desk_on_ticket before insert on public.support_tickets
  for each row execute function public.desk_on_ticket();

create or replace function public.email_on_ticket()
  returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.source = 'auto' then return new; end if;
  begin
    perform public.email_enqueue('ticket_received', new.user_id,
      jsonb_build_object('ref', new.ref, 'title', new.title), 'ticket_received:' || new.id, new.requester_email);
    perform public.email_enqueue('ticket_alert', null,
      jsonb_build_object('ref', new.ref, 'title', new.title, 'kind', new.kind, 'channel', new.channel,
                         'platform', new.platform, 'app_version', new.app_version), 'ticket_alert:' || new.id);
  exception when others then raise warning 'email_on_ticket skipped: %', sqlerrm; end;
  return new;
end $$;
drop trigger if exists trexpanda_email_on_ticket on public.support_tickets;
create trigger trexpanda_email_on_ticket after insert on public.support_tickets
  for each row execute function public.email_on_ticket();

-- Comments: a public support reply is emailed to the requester; a requester reply reopens.
create or replace function public.desk_on_comment()
  returns trigger language plpgsql security definer set search_path = public as $$
declare v_t public.support_tickets;
begin
  select * into v_t from public.support_tickets where id = new.ticket_id;
  if not found then return new; end if;
  if new.role = 'support' and not new.internal then
    begin
      perform public.email_enqueue('ticket_reply', v_t.user_id,
        jsonb_build_object('ref', v_t.ref, 'title', v_t.title, 'body', new.body),
        'ticket_reply:' || new.id, case when v_t.user_id is null then v_t.requester_email end);
    exception when others then raise warning 'desk_on_comment email skipped: %', sqlerrm; end;
    if v_t.desk_status in ('new','open') then
      update public.support_tickets set desk_status = 'pending', desk_status_at = now() where id = v_t.id;
    end if;
  elsif new.role = 'user' then
    if v_t.desk_status in ('pending','solved','closed') then
      update public.support_tickets set desk_status = 'open', desk_status_at = now() where id = v_t.id;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trexpanda_desk_on_comment on public.support_comments;
create trigger trexpanda_desk_on_comment after insert on public.support_comments
  for each row execute function public.desk_on_comment();

-- =========================================================================
-- Sender + timers (service_role only: Apps Script)
-- =========================================================================

-- Claim up to p_limit account/ticket emails plus up to p_campaign_limit newsletter emails
-- (newsletters trickle out so a big send never uses up the daily sending limit).
-- Returns what the templates need; marks them 'sending'. Rows stuck in 'sending' for
-- 30 minutes (a crashed run) are retried.
drop function if exists public.email_claim(integer);
create or replace function public.email_claim(p_limit integer default 20, p_campaign_limit integer default 7)
  returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare v jsonb;
begin
  update public.email_queue set status = 'queued'
    where status = 'sending' and claimed_at < now() - interval '30 minutes' and attempts < 3;
  with acct as (
    select q.id from public.email_queue q
    where q.status = 'queued' and q.campaign_id is null
    order by q.id limit greatest(0, least(coalesce(p_limit, 20), 100))
    for update skip locked
  ), news as (
    select q.id from public.email_queue q
    where q.status = 'queued' and q.campaign_id is not null
    order by (q.payload ? 'test') desc, q.id limit greatest(0, least(coalesce(p_campaign_limit, 7), 100))
    for update skip locked
  ), picked as (
    select id from acct union all select id from news
  ), upd as (
    update public.email_queue q set status = 'sending', claimed_at = now(), attempts = attempts + 1
    from picked where q.id = picked.id
    returning q.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', u.id, 'kind', u.kind, 'payload', u.payload, 'campaign_id', u.campaign_id,
      'to', coalesce(u.to_email, au.email),
      'first_name', public.first_name_of(u.user_id),
      'prefs_token', ep.token,
      'campaign_subject', c.subject, 'campaign_body', c.body) order by u.id), '[]'::jsonb)
  into v
  from upd u
  left join auth.users au on au.id = u.user_id
  left join public.email_prefs ep on ep.user_id = u.user_id
  left join public.email_campaigns c on c.id = u.campaign_id;
  return v;
end $$;

create or replace function public.email_mark(p_id bigint, p_ok boolean, p_error text default null)
  returns void language plpgsql security definer set search_path = public as $$
begin
  update public.email_queue
     set status = case when p_ok then 'sent' when attempts >= 3 then 'failed' else 'queued' end,
         sent_at = case when p_ok then now() else sent_at end,
         error = case when p_ok then null else left(p_error, 500) end
   where id = p_id and status = 'sending';
  -- a finished campaign
  update public.email_campaigns c set status = 'done'
   where c.status = 'sending'
     and c.id = (select campaign_id from public.email_queue where id = p_id)
     and not exists (select 1 from public.email_queue q where q.campaign_id = c.id and q.status in ('queued','sending','held'));
end $$;

-- Daily (9:00): trial reminders 5 days before and the day before the 30-day trial ends.
create or replace function public.email_schedule_daily()
  returns integer language plpgsql security definer set search_path = public, auth as $$
declare r record; n integer := 0;
begin
  for r in
    select u.id, u.created_at + interval '30 days' as ends_at
    from auth.users u
    left join public.email_prefs p on p.user_id = u.id
    where u.email_confirmed_at is not null
      and coalesce(p.trial, true)
      and u.created_at + interval '30 days' > now()
      and u.created_at + interval '30 days' <= now() + interval '5 days'
      and not public.is_paid(u.id)
  loop
    if r.ends_at <= now() + interval '1 day' then
      if public.email_enqueue('trial_last_day', r.id, jsonb_build_object('ends_at', r.ends_at), 'trial1:' || r.id) is not null then n := n + 1; end if;
    elsif r.ends_at > now() + interval '4 days' then
      if public.email_enqueue('trial_5_days', r.id, jsonb_build_object('ends_at', r.ends_at), 'trial5:' || r.id) is not null then n := n + 1; end if;
    end if;
  end loop;
  return n;
end $$;

-- Monthly (1st, 10:00): "Your Trexpanda <Month>: about <time> saved". Counts only.
create or replace function public.email_schedule_monthly()
  returns integer language plpgsql security definer set search_path = public, auth as $$
declare r record; n integer := 0; v_month text := to_char(now() - interval '1 day', 'FMMonth YYYY');
begin
  for r in
    select u.id,
           coalesce(sum((s.totals->>'expansions')::bigint), 0) as exp,
           coalesce(sum((s.totals->>'savedChars')::bigint), 0) as chars,
           count(s.device_id) as devices
    from auth.users u
    join public.usage_stats s on s.user_id = u.id
    left join public.email_prefs p on p.user_id = u.id
    where coalesce(p.monthly, true) and u.email_confirmed_at is not null
    group by u.id
  loop
    declare v_prev public.usage_snapshots; v_exp bigint; v_chars bigint;
    begin
      select * into v_prev from public.usage_snapshots where user_id = r.id;
      v_exp := r.exp - coalesce(v_prev.expansions, 0);
      v_chars := r.chars - coalesce(v_prev.saved_chars, 0);
      insert into public.usage_snapshots(user_id, expansions, saved_chars, taken_at)
        values (r.id, r.exp, r.chars, now())
        on conflict (user_id) do update set expansions = excluded.expansions, saved_chars = excluded.saved_chars, taken_at = now();
      if v_exp > 0 then
        if public.email_enqueue('monthly_summary', r.id, jsonb_build_object(
             'month', v_month, 'expansions', v_exp, 'saved_chars', v_chars,
             'total_expansions', r.exp, 'total_saved_chars', r.chars, 'devices', r.devices),
             'monthly:' || to_char(now(), 'YYYY-MM') || ':' || r.id) is not null then n := n + 1; end if;
      end if;
    end;
  end loop;
  return n;
end $$;

-- Every 5 min: Pending 48 h with no reply -> Solved; Solved 24 h -> Closed.
create or replace function public.desk_sweep()
  returns jsonb language plpgsql security definer set search_path = public as $$
declare a integer; b integer;
begin
  update public.support_tickets set desk_status = 'solved', desk_status_at = now(), updated_at = now()
   where desk_status = 'pending' and desk_status_at < now() - interval '48 hours';
  get diagnostics a = row_count;
  update public.support_tickets set desk_status = 'closed', desk_status_at = now(), updated_at = now(),
         status = case when status in ('open','in_progress') then 'resolved' else status end
   where desk_status = 'solved' and desk_status_at < now() - interval '24 hours';
  get diagnostics b = row_count;
  return jsonb_build_object('solved', a, 'closed', b);
end $$;

-- An email to a support inbox becomes a ticket, or a reply on one ("[TX-ABC123]" in the subject).
-- Called by the sender for mail it read from Gmail. The body is untrusted data.
create or replace function public.desk_ingest_email(p jsonb)
  returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_mid text := left(btrim(coalesce(p->>'message_id', '')), 300);
  v_from text := lower(btrim(coalesce(p->>'from_email', '')));
  v_subject text := left(btrim(coalesce(p->>'subject', '')), 200);
  v_body text := left(coalesce(p->>'body', ''), 8000);
  v_ref text := substring(coalesce(p->>'subject', '') from '\[(TX-[A-Z2-9]{6})\]');
  v_uid uuid; v_t public.support_tickets;
begin
  if v_mid = '' or v_from !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    return jsonb_build_object('ok', false, 'error', 'bad message');
  end if;
  if exists (select 1 from public.desk_email_seen where message_id = v_mid) then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  select id into v_uid from auth.users where lower(email) = v_from limit 1;
  if v_ref is not null then
    select * into v_t from public.support_tickets where ref = v_ref;
    if found and (lower(coalesce(v_t.requester_email, '')) = v_from or v_t.user_id = v_uid) then
      insert into public.support_comments(ticket_id, author_id, role, internal, body)
        values (v_t.id, v_uid, 'user', false, v_body);
      update public.support_tickets set needs_reply = true, updated_at = now(),
        status = case when status in ('resolved','closed') then 'open' else status end where id = v_t.id;
      perform public.support_audit_add(v_t.id, 'user', 'email_reply');
      insert into public.desk_email_seen(message_id, ticket_id) values (v_mid, v_t.id);
      return jsonb_build_object('ok', true, 'ref', v_t.ref, 'reply', true);
    end if;
  end if;
  insert into public.support_tickets(ref, user_id, kind, source, title, description, channel,
                                     requester_email, requester_name, ticket_type)
  values (public.support_gen_ref(), v_uid, 'question', 'user',
          coalesce(nullif(v_subject, ''), '(no subject)'), v_body, 'email',
          v_from, left(nullif(btrim(coalesce(p->>'from_name', '')), ''), 120), 'question')
  returning * into v_t;
  perform public.support_audit_add(v_t.id, 'system', 'email_ticket', jsonb_build_object('inbox', left(coalesce(p->>'inbox', ''), 80)));
  insert into public.desk_email_seen(message_id, ticket_id) values (v_mid, v_t.id);
  return jsonb_build_object('ok', true, 'ref', v_t.ref, 'created', true);
end $$;

-- =========================================================================
-- People: their own email choices (apps) and the "choose your emails" link
-- =========================================================================
create or replace function public.email_set_prefs_internal(p_user uuid, p jsonb, p_source text)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare r public.email_prefs; k text;
begin
  r := public.email_prefs_ensure(p_user);
  foreach k in array array['news','trial','monthly'] loop
    if p ? k and jsonb_typeof(p->k) = 'boolean' then
      if (p->>k)::boolean is distinct from (to_jsonb(r)->>k)::boolean then
        insert into public.consent_log(user_id, kind, answer, source, actor_id)
          values (p_user, k, (p->>k)::boolean, p_source, auth.uid());
      end if;
    end if;
  end loop;
  update public.email_prefs set
    news = coalesce((p->>'news')::boolean, news),
    trial = coalesce((p->>'trial')::boolean, trial),
    monthly = coalesce((p->>'monthly')::boolean, monthly),
    updated_at = now()
  where user_id = p_user returning * into r;
  return jsonb_build_object('news', r.news, 'trial', r.trial, 'monthly', r.monthly);
end $$;

create or replace function public.my_email_prefs()
  returns jsonb language plpgsql security definer set search_path = public as $$
declare r public.email_prefs;
begin
  if auth.uid() is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  r := public.email_prefs_ensure(auth.uid());
  return jsonb_build_object('news', r.news, 'trial', r.trial, 'monthly', r.monthly);
end $$;

create or replace function public.set_my_email_prefs(p jsonb, p_source text default 'app')
  returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  return public.email_set_prefs_internal(auth.uid(), p,
    case when p_source in ('app','web') then p_source else 'app' end);
end $$;

-- The link in emails carries a random token, never the address.
create or replace function public.email_prefs_by_token(p_token uuid)
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
declare r public.email_prefs; v_email text;
begin
  select * into r from public.email_prefs where token = p_token;
  if not found then raise exception 'This link is not valid any more.' using errcode = 'P0002'; end if;
  select email into v_email from auth.users where id = r.user_id;
  return jsonb_build_object('news', r.news, 'trial', r.trial, 'monthly', r.monthly,
    'email', regexp_replace(coalesce(v_email, ''), '^(.).*(@.*)$', '\1•••\2'));
end $$;

create or replace function public.email_set_prefs_by_token(p_token uuid, p jsonb)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_user uuid;
begin
  select user_id into v_user from public.email_prefs where token = p_token;
  if v_user is null then raise exception 'This link is not valid any more.' using errcode = 'P0002'; end if;
  return public.email_set_prefs_internal(v_user, p, 'email_link');
end $$;

-- =========================================================================
-- Console: Overview, Accounts, Manage account
-- =========================================================================
create or replace function public.admin_overview()
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
begin
  perform public.admin_require();
  return jsonb_build_object(
    'accounts', (select count(*) from auth.users),
    'new_7d', (select count(*) from auth.users where created_at > now() - interval '7 days'),
    'new_30d', (select count(*) from auth.users where created_at > now() - interval '30 days'),
    'paying', (select count(*) from public.subscriptions where status in ('active','trialing','past_due')),
    'on_code', (select count(*) from public.grants where unlocked_until is null or unlocked_until > now()),
    'in_trial', (select count(*) from auth.users u where u.created_at > now() - interval '30 days' and not public.is_paid(u.id)),
    'active_7d', (select count(distinct user_id) from public.usage_stats where updated_at > now() - interval '7 days'),
    'active_30d', (select count(distinct user_id) from public.usage_stats where updated_at > now() - interval '30 days'),
    'expansions_total', (select coalesce(sum((totals->>'expansions')::bigint), 0) from public.usage_stats),
    'saved_chars_total', (select coalesce(sum((totals->>'savedChars')::bigint), 0) from public.usage_stats),
    'tickets_attention', (select count(*) from public.support_tickets where source = 'user' and desk_status in ('new','open')),
    'errors_24h', (select count(*) from public.support_tickets where source = 'auto' and last_seen > now() - interval '24 hours'),
    'emails_queued', (select count(*) from public.email_queue where status in ('queued','sending')),
    'emails_failed_7d', (select count(*) from public.email_queue where status = 'failed' and created_at > now() - interval '7 days'),
    'signups_30d', (select coalesce(jsonb_agg(jsonb_build_object('day', d::date, 'n',
                      (select count(*) from auth.users u where u.created_at::date = d::date)) order by d), '[]'::jsonb)
                    from generate_series(current_date - 29, current_date, interval '1 day') d),
    'active_by_month', (select coalesce(jsonb_agg(jsonb_build_object('month', m, 'n', n) order by m), '[]'::jsonb) from (
                        select to_char(date_trunc('month', updated_at), 'YYYY-MM') m, count(distinct user_id) n
                        from public.usage_stats where updated_at > now() - interval '6 months' group by 1) x),
    'platforms', (select coalesce(jsonb_object_agg(coalesce(platform, 'other'), n), '{}'::jsonb) from (
                  select platform, count(distinct user_id) n from public.usage_stats group by platform) x),
    'newest', (select coalesce(jsonb_agg(x order by x->>'created_at' desc), '[]'::jsonb) from (
               select jsonb_build_object('id', u.id, 'email', u.email, 'created_at', u.created_at) x
               from auth.users u order by u.created_at desc limit 8) y),
    'latest_errors', (select coalesce(jsonb_agg(x order by x->>'last_seen' desc), '[]'::jsonb) from (
               select jsonb_build_object('ref', t.ref, 'title', t.title, 'occurrences', t.occurrences,
                                         'app_version', t.app_version, 'platform', t.platform, 'last_seen', t.last_seen) x
               from public.support_tickets t where t.source = 'auto' order by t.last_seen desc limit 6) y));
end $$;

create or replace function public.admin_accounts(p_search text default null, p_limit integer default 100)
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
declare q text := nullif(btrim(coalesce(p_search, '')), '');
begin
  perform public.admin_require();
  return coalesce((select jsonb_agg(x order by x->>'created_at' desc) from (
    select jsonb_build_object(
      'id', u.id, 'email', u.email, 'name', coalesce(p.display_name, p.username),
      'username', p.username, 'created_at', u.created_at, 'last_sign_in_at', u.last_sign_in_at,
      'last_active', (select max(s.updated_at) from public.usage_stats s where s.user_id = u.id),
      'devices', (select count(*) from public.usage_stats s where s.user_id = u.id),
      'expansions', (select coalesce(sum((s.totals->>'expansions')::bigint), 0) from public.usage_stats s where s.user_id = u.id),
      'is_admin', exists (select 1 from public.admins a where a.user_id = u.id),
      'banned', u.banned_until is not null and u.banned_until > now()) || public.plan_of(u.id) x
    from auth.users u left join public.profiles p on p.id = u.id
    where q is null or u.email ilike '%' || q || '%' or p.username ilike '%' || q || '%'
       or p.display_name ilike '%' || q || '%' or u.id::text = q
    order by u.created_at desc
    limit greatest(1, least(coalesce(p_limit, 100), 500))) s), '[]'::jsonb);
end $$;

create or replace function public.admin_account(p_user uuid)
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
declare u auth.users; ep public.email_prefs;
begin
  perform public.admin_require();
  select * into u from auth.users where id = p_user;
  if not found then raise exception 'Account not found' using errcode = 'P0002'; end if;
  select * into ep from public.email_prefs where user_id = p_user;
  return jsonb_build_object(
    'id', u.id, 'email', u.email, 'created_at', u.created_at, 'confirmed_at', u.email_confirmed_at,
    'last_sign_in_at', u.last_sign_in_at, 'banned', u.banned_until is not null and u.banned_until > now(),
    'provider', u.raw_app_meta_data->>'provider',
    'name', (select coalesce(p.display_name, p.username) from public.profiles p where p.id = u.id),
    'username', (select p.username from public.profiles p where p.id = u.id),
    'is_admin', exists (select 1 from public.admins a where a.user_id = u.id),
    'admin_role', (select a.role from public.admins a where a.user_id = u.id),
    'plan', public.plan_of(u.id),
    'emails', jsonb_build_object('news', coalesce(ep.news, false), 'trial', coalesce(ep.trial, true), 'monthly', coalesce(ep.monthly, true)),
    -- counts only: never snippet text or trigger names
    'devices', coalesce((select jsonb_agg(jsonb_build_object('platform', s.platform, 'updated_at', s.updated_at,
                 'expansions', coalesce((s.totals->>'expansions')::bigint, 0),
                 'saved_chars', coalesce((s.totals->>'savedChars')::bigint, 0)) order by s.updated_at desc)
               from public.usage_stats s where s.user_id = u.id), '[]'::jsonb),
    'snippet_count', (select count(*) from public.snippets sn where sn.user_id = u.id and sn.deleted_at is null),
    'notes', coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'body', n.body, 'pinned', n.pinned, 'created_at', n.created_at,
                 'author', (select au.email from auth.users au where au.id = n.author_id)) order by n.pinned desc, n.id desc)
               from public.account_notes n where n.user_id = u.id), '[]'::jsonb),
    'tickets', coalesce((select jsonb_agg(jsonb_build_object('ref', t.ref, 'title', t.title, 'desk_status', t.desk_status,
                 'created_at', t.created_at) order by t.created_at desc)
               from public.support_tickets t where t.user_id = u.id), '[]'::jsonb),
    'consent', coalesce((select jsonb_agg(jsonb_build_object('kind', c.kind, 'answer', c.answer, 'source', c.source,
                 'created_at', c.created_at) order by c.id desc)
               from public.consent_log c where c.user_id = u.id), '[]'::jsonb),
    'emails_sent', coalesce((select jsonb_agg(jsonb_build_object('kind', q.kind, 'status', q.status, 'created_at', q.created_at,
                 'sent_at', q.sent_at) order by q.id desc)
               from (select * from public.email_queue where user_id = u.id order by id desc limit 30) q), '[]'::jsonb),
    'history', coalesce((select jsonb_agg(h order by h->>'at' desc) from (
        select jsonb_build_object('at', u.created_at, 'what', 'Account created') h
        union all select jsonb_build_object('at', u.email_confirmed_at, 'what', 'Email confirmed') where u.email_confirmed_at is not null
        union all select jsonb_build_object('at', r.redeemed_at, 'what', 'Redeemed code ' || r.code) from public.coupon_redemptions r where r.user_id = u.id
        union all select jsonb_build_object('at', t.created_at, 'what', 'Opened ticket ' || t.ref) from public.support_tickets t where t.user_id = u.id
        union all select jsonb_build_object('at', a.created_at, 'what', 'Admin: ' || a.action,
                    'by', (select au.email from auth.users au where au.id = a.actor_id))
                  from public.admin_activity a where a.target_user = u.id) x), '[]'::jsonb));
end $$;

create or replace function public.admin_account_note(p_user uuid, p_body text, p_pinned boolean default false)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  perform public.admin_require();
  insert into public.account_notes(user_id, author_id, body, pinned)
    values (p_user, auth.uid(), left(btrim(p_body), 4000), coalesce(p_pinned, false)) returning id into v_id;
  perform public.admin_log('note_added', p_user);
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.admin_note_update(p_id bigint, p_action text)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_user uuid;
begin
  perform public.admin_require();
  select user_id into v_user from public.account_notes where id = p_id;
  if v_user is null then raise exception 'Note not found' using errcode = 'P0002'; end if;
  if p_action = 'pin' then update public.account_notes set pinned = true where id = p_id;
  elsif p_action = 'unpin' then update public.account_notes set pinned = false where id = p_id;
  elsif p_action = 'delete' then delete from public.account_notes where id = p_id;
  else raise exception 'Unknown action' using errcode = '22023'; end if;
  perform public.admin_log('note_' || p_action, v_user);
  return jsonb_build_object('ok', true);
end $$;

-- Give Pro for N days, until a date, for life, or take a code/comp plan away.
create or replace function public.admin_account_plan(p_user uuid, p_mode text, p_days integer default null,
                                                     p_until timestamptz default null, p_note text default null)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_until timestamptz;
begin
  perform public.admin_require();
  if not exists (select 1 from auth.users where id = p_user) then raise exception 'Account not found' using errcode = 'P0002'; end if;
  if p_mode = 'remove' then
    delete from public.grants where user_id = p_user;
  else
    v_until := case p_mode
      when 'days' then now() + make_interval(days => greatest(1, coalesce(p_days, 30)))
      when 'until' then p_until
      when 'lifetime' then null
      else 'infinity'::timestamptz end;
    if v_until = 'infinity'::timestamptz then raise exception 'Unknown plan option' using errcode = '22023'; end if;
    if p_mode = 'until' and (p_until is null or p_until <= now()) then raise exception 'Pick a date in the future' using errcode = '22023'; end if;
    insert into public.grants(user_id, unlocked_until, source, note, updated_at)
      values (p_user, v_until, 'admin', coalesce(nullif(btrim(p_note), ''), 'admin grant'), now())
    on conflict (user_id) do update set unlocked_until = excluded.unlocked_until, source = 'admin', note = excluded.note, updated_at = now();
  end if;
  perform public.admin_log('plan_' || p_mode, p_user, jsonb_strip_nulls(jsonb_build_object('days', p_days, 'until', p_until)));
  return public.plan_of(p_user);
end $$;

create or replace function public.admin_account_emails(p_user uuid, p jsonb)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  perform public.admin_require();
  r := public.email_set_prefs_internal(p_user, p, 'admin');
  perform public.admin_log('emails_changed', p_user, p);
  return r;
end $$;

create or replace function public.admin_activity_list(p_limit integer default 200)
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
begin
  perform public.admin_require();
  return coalesce((select jsonb_agg(x order by (x->>'id')::bigint desc) from (
    select jsonb_build_object('id', a.id, 'action', a.action, 'detail', a.detail, 'created_at', a.created_at,
      'actor', (select u.email from auth.users u where u.id = a.actor_id),
      'target', (select u.email from auth.users u where u.id = a.target_user), 'target_id', a.target_user) x
    from public.admin_activity a order by a.id desc limit greatest(1, least(coalesce(p_limit, 200), 1000))) s), '[]'::jsonb);
end $$;

-- =========================================================================
-- Console: Coupons (plan codes). Creation reuses admin_create_coupon(s).
-- =========================================================================
create or replace function public.admin_coupon_update(p_code text, p_action text, p jsonb default '{}'::jsonb)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_code text := upper(btrim(coalesce(p_code, '')));
begin
  perform public.admin_require();
  if not exists (select 1 from public.coupons where code = v_code) then raise exception 'Code not found' using errcode = 'P0002'; end if;
  if p_action = 'pause' then update public.coupons set active = false where code = v_code;
  elsif p_action = 'resume' then update public.coupons set active = true where code = v_code;
  elsif p_action = 'delete' then delete from public.coupons where code = v_code;  -- grants already given stay
  elsif p_action = 'edit' then
    update public.coupons set
      max_redemptions = case when p ? 'max_redemptions' then nullif(p->>'max_redemptions', '')::integer else max_redemptions end,
      expires_at = case when p ? 'expires_at' then nullif(p->>'expires_at', '')::timestamptz else expires_at end,
      batch = case when p ? 'batch' then left(nullif(btrim(p->>'batch'), ''), 80) else batch end,
      note = case when p ? 'note' then left(nullif(btrim(p->>'note'), ''), 300) else note end
    where code = v_code;
  else raise exception 'Unknown action' using errcode = '22023'; end if;
  perform public.admin_log('coupon_' || p_action, null, jsonb_build_object('code', v_code));
  return jsonb_build_object('ok', true);
end $$;

-- One code or many. p: {mode:'one'|'many', code, prefix, count, kind:'days'|'until'|'lifetime',
-- days, until, max_redemptions, starts_at, expires_at, note}. Needs billing.sql (Dec 2026) columns.
create or replace function public.admin_coupon_create(p jsonb)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid; v_kind text := coalesce(p->>'kind', 'days'); v_many boolean := p->>'mode' = 'many';
  v_n integer := case when p->>'mode' = 'many' then coalesce(nullif(p->>'count', '')::integer, 0) else 1 end;
  v_days integer := nullif(p->>'days', '')::integer; v_until timestamptz := nullif(p->>'until', '')::timestamptz;
  v_max integer := nullif(p->>'max_redemptions', '')::integer;
  v_starts timestamptz := nullif(p->>'starts_at', '')::timestamptz; v_exp timestamptz := nullif(p->>'expires_at', '')::timestamptz;
  v_note text := left(nullif(btrim(coalesce(p->>'note', '')), ''), 300);
  v_prefix text := upper(regexp_replace(coalesce(p->>'prefix', ''), '[^A-Za-z0-9]', '', 'g'));
  v_code text; v_codes text[] := '{}'; i integer; tries integer;
begin
  v_uid := public.admin_require();
  if v_kind not in ('days','until','lifetime') then raise exception 'Pick what the code gives' using errcode = '22023'; end if;
  if v_kind = 'days' and (v_days is null or v_days < 1 or v_days > 3650) then raise exception 'Days must be 1 to 3650' using errcode = '22023'; end if;
  if v_kind = 'until' and (v_until is null or v_until <= now()) then raise exception 'Pick an end date in the future' using errcode = '22023'; end if;
  if v_n < 1 or v_n > 500 then raise exception 'Make 1 to 500 codes at a time' using errcode = '22023'; end if;
  if v_exp is not null and v_starts is not null and v_exp < v_starts then raise exception 'The last day is before the first day' using errcode = '22023'; end if;
  if v_many then v_max := 1; end if;   -- each bulk code works once
  for i in 1..v_n loop
    tries := 0;
    loop
      if v_many then
        v_code := case when v_prefix <> '' then v_prefix || '-' else '' end || public._gen_code(4) || '-' || public._gen_code(4);
      else
        v_code := upper(btrim(coalesce(nullif(p->>'code', ''), public._gen_code(10))));
        if v_code !~ '^[A-Z0-9_-]{3,40}$' then raise exception 'Code: 3 to 40 letters, numbers, - or _' using errcode = '22023'; end if;
      end if;
      begin
        insert into public.coupons(code, kind, days, until_at, max_redemptions, starts_at, expires_at, note, batch, created_by)
        values (v_code, v_kind, case when v_kind = 'days' then v_days end, case when v_kind = 'until' then v_until end,
                v_max, v_starts, v_exp, v_note, case when v_many then coalesce(v_note, 'bulk') end, v_uid);
        v_codes := array_append(v_codes, v_code);
        exit;
      exception when unique_violation then
        if not v_many then raise exception 'That code already exists' using errcode = '23505'; end if;
        tries := tries + 1;
        if tries > 5 then raise exception 'Could not make a unique code'; end if;
      end;
    end loop;
  end loop;
  perform public.admin_log('coupon_created', null, jsonb_build_object('count', v_n, 'kind', v_kind, 'first', v_codes[1]));
  return jsonb_build_object('ok', true, 'codes', to_jsonb(v_codes));
end $$;

create or replace function public.admin_coupons(p_search text default null)
  returns jsonb language plpgsql stable security definer set search_path = public as $$
declare q text := nullif(btrim(coalesce(p_search, '')), '');
begin
  perform public.admin_require();
  return coalesce((select jsonb_agg(jsonb_build_object('code', c.code, 'kind', c.kind, 'days', c.days, 'until_at', c.until_at,
      'max_redemptions', c.max_redemptions, 'times_redeemed', c.times_redeemed, 'starts_at', c.starts_at, 'expires_at', c.expires_at,
      'note', coalesce(c.note, c.batch), 'active', c.active, 'created_at', c.created_at) order by c.created_at desc)
    from public.coupons c
    where q is null or c.code ilike '%' || q || '%' or coalesce(c.note, c.batch, '') ilike '%' || q || '%'), '[]'::jsonb);
end $$;

-- =========================================================================
-- Console: Support desk
-- =========================================================================
create or replace function public.desk_in_view(t public.support_tickets, v text, me uuid)
  returns boolean language sql stable as $$
  select t.source <> 'auto' and case coalesce(v, 'unsolved')
    when 'mine'       then t.assignee = me and t.desk_status not in ('solved','closed')
    when 'unassigned' then t.assignee is null and t.desk_status not in ('solved','closed')
    when 'unsolved'   then t.desk_status not in ('solved','closed')
    when 'urgent'     then t.priority in ('high','urgent') and t.desk_status not in ('solved','closed')
    when 'overdue'    then (t.desk_status = 'new' and t.created_at < now() - interval '12 hours')
                        or (t.desk_status = 'on_hold' and t.desk_status_at < now() - interval '48 hours')
    when 'new'        then t.desk_status = 'new'
    when 'open'       then t.desk_status = 'open'
    when 'pending'    then t.desk_status = 'pending'
    when 'on_hold'    then t.desk_status = 'on_hold'
    when 'solved'     then t.desk_status = 'solved'
    when 'closed'     then t.desk_status = 'closed'
    else true end;
$$;

create or replace function public.desk_counts()
  returns jsonb language plpgsql stable security definer set search_path = public as $$
declare me uuid; v jsonb := '{}'::jsonb; b text;
begin
  me := public.admin_require();
  foreach b in array array['mine','unassigned','unsolved','urgent','overdue','new','open','pending','on_hold','solved','closed','all'] loop
    v := v || jsonb_build_object(b, (select count(*) from public.support_tickets t where public.desk_in_view(t, b, me)));
  end loop;
  return v || jsonb_build_object('errors', (select count(*) from public.support_tickets where source = 'auto'
                                            and eng_status not in ('resolved','rejected','closed')));
end $$;

create or replace function public.desk_list(p_view text default 'unsolved', p_search text default null, p_limit integer default 200)
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
declare me uuid; q text := nullif(btrim(coalesce(p_search, '')), '');
begin
  me := public.admin_require();
  return coalesce((select jsonb_agg(x order by (x->>'updated_at') desc) from (
    select jsonb_build_object('ref', t.ref, 'title', t.title, 'channel', t.channel, 'desk_status', t.desk_status,
      'priority', t.priority, 'ticket_type', t.ticket_type, 'tags', t.tags, 'created_at', t.created_at, 'updated_at', t.updated_at,
      'requester', coalesce((select u.email from auth.users u where u.id = t.user_id), t.requester_email),
      'assignee', (select u.email from auth.users u where u.id = t.assignee),
      'overdue', (t.desk_status = 'new' and t.created_at < now() - interval '12 hours')
              or (t.desk_status = 'on_hold' and t.desk_status_at < now() - interval '48 hours'),
      'sla_due', case t.desk_status when 'new' then t.created_at + interval '12 hours'
                                    when 'on_hold' then t.desk_status_at + interval '48 hours' end,
      'eng_status', t.eng_status) x
    from public.support_tickets t
    where public.desk_in_view(t, p_view, me)
      and (q is null or t.ref ilike q or t.title ilike '%' || q || '%' or t.description ilike '%' || q || '%'
           or coalesce(t.requester_email, '') ilike '%' || q || '%'
           or exists (select 1 from auth.users u where u.id = t.user_id and u.email ilike '%' || q || '%'))
    order by t.updated_at desc
    limit greatest(1, least(coalesce(p_limit, 200), 500))) s), '[]'::jsonb);
end $$;

create or replace function public.desk_ticket(p_ref text)
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
declare v_t public.support_tickets; v jsonb;
begin
  perform public.admin_require();
  v := public.support_admin_ticket(p_ref);     -- conversation, attachments, audit, fix pipeline
  select * into v_t from public.support_tickets where ref = p_ref;
  return v || jsonb_build_object(
    'desk_status', v_t.desk_status, 'priority', v_t.priority, 'ticket_type', v_t.ticket_type, 'tags', v_t.tags,
    'channel', v_t.channel, 'assignee_id', v_t.assignee,
    'assignee', (select u.email from auth.users u where u.id = v_t.assignee),
    'requester_email', coalesce((select u.email from auth.users u where u.id = v_t.user_id), v_t.requester_email),
    'requester_name', coalesce(public.first_name_of(v_t.user_id), v_t.requester_name),
    'customer', case when v_t.user_id is null then null else jsonb_build_object(
        'id', v_t.user_id, 'plan', public.plan_of(v_t.user_id),
        'notes', coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'body', n.body, 'pinned', n.pinned, 'created_at', n.created_at)
                  order by n.pinned desc, n.id desc) from public.account_notes n where n.user_id = v_t.user_id), '[]'::jsonb),
        'other_tickets', (select count(*) from public.support_tickets o where o.user_id = v_t.user_id and o.id <> v_t.id)) end,
    'admins', (select coalesce(jsonb_agg(jsonb_build_object('id', a.user_id, 'email', u.email) order by u.email), '[]'::jsonb)
               from public.admins a join auth.users u on u.id = a.user_id));
end $$;

-- Change one ticket's desk fields. p: {desk_status, priority, ticket_type, assignee ('me'|uuid|''), tags[]}
create or replace function public.desk_apply(v_id uuid, p jsonb, me uuid)
  returns void language plpgsql security definer set search_path = public as $$
declare v_asg uuid;
begin
  if p ? 'desk_status' and p->>'desk_status' not in ('new','open','pending','on_hold','solved','closed') then
    raise exception 'Unknown status' using errcode = '22023'; end if;
  if p ? 'priority' and p->>'priority' not in ('low','normal','high','urgent') then
    raise exception 'Unknown priority' using errcode = '22023'; end if;
  if p ? 'ticket_type' and p->>'ticket_type' not in ('question','problem','incident','task') then
    raise exception 'Unknown type' using errcode = '22023'; end if;
  if p ? 'assignee' then
    v_asg := case when p->>'assignee' = 'me' then me when coalesce(p->>'assignee', '') = '' then null
                  else (p->>'assignee')::uuid end;
    if v_asg is not null and not exists (select 1 from public.admins where user_id = v_asg) then
      raise exception 'Assign to an admin' using errcode = '22023'; end if;
  end if;
  update public.support_tickets t set
    desk_status = coalesce(p->>'desk_status', t.desk_status),
    desk_status_at = case when p ? 'desk_status' and p->>'desk_status' <> t.desk_status then now() else t.desk_status_at end,
    status = case when p->>'desk_status' in ('solved','closed') and t.status in ('open','in_progress') then 'resolved'
                  when p->>'desk_status' in ('open','pending','on_hold') and t.status in ('resolved','closed') then 'open'
                  else t.status end,
    priority = coalesce(p->>'priority', t.priority),
    ticket_type = coalesce(p->>'ticket_type', t.ticket_type),
    assignee = case when p ? 'assignee' then v_asg else t.assignee end,
    tags = case when p ? 'tags' then (select coalesce(array_agg(distinct left(lower(btrim(x)), 40)), '{}')
                                       from jsonb_array_elements_text(p->'tags') x where btrim(x) <> '') else t.tags end,
    updated_at = now()
  where t.id = v_id;
end $$;

create or replace function public.desk_update(p_ref text, p jsonb)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare me uuid; v_id uuid;
begin
  me := public.admin_require();
  select id into v_id from public.support_tickets where ref = p_ref for update;
  if v_id is null then raise exception 'Ticket not found' using errcode = 'P0002'; end if;
  perform public.desk_apply(v_id, coalesce(p, '{}'::jsonb), me);
  perform public.support_audit_add(v_id, 'admin', 'desk_update', coalesce(p, '{}'::jsonb));
  return public.desk_ticket(p_ref);
end $$;

-- Public reply or internal note, then "Submit as <status>".
create or replace function public.desk_reply(p_ref text, p_body text, p_internal boolean default false, p_status text default null)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare me uuid; v_t public.support_tickets;
begin
  me := public.admin_require();
  if length(btrim(coalesce(p_body, ''))) = 0 then raise exception 'Message is empty' using errcode = '22023'; end if;
  select * into v_t from public.support_tickets where ref = p_ref for update;
  if not found then raise exception 'Ticket not found' using errcode = 'P0002'; end if;
  if not coalesce(p_internal, false) and v_t.user_id is null and coalesce(v_t.requester_email, '') = '' then
    raise exception 'This ticket has no one to reply to. Add an internal note instead.' using errcode = '22023';
  end if;
  perform public.support_note(v_t.id, 'support', p_body, coalesce(p_internal, false));
  if not coalesce(p_internal, false) then
    update public.support_tickets set needs_reply = false, updated_at = now(),
      assignee = coalesce(assignee, me) where id = v_t.id;
  end if;
  if p_status is not null then
    perform public.desk_apply(v_t.id, jsonb_build_object('desk_status', p_status), me);
  end if;
  perform public.support_audit_add(v_t.id, 'admin', case when p_internal then 'internal_note' else 'reply' end,
                                   jsonb_strip_nulls(jsonb_build_object('status', p_status)));
  return public.desk_ticket(p_ref);
end $$;

create or replace function public.desk_bulk(p_refs text[], p jsonb)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare me uuid; r record; n integer := 0;
begin
  me := public.admin_require();
  if coalesce(array_length(p_refs, 1), 0) > 200 then raise exception 'Pick at most 200 tickets' using errcode = '22023'; end if;
  for r in select id from public.support_tickets where ref = any(p_refs) for update loop
    perform public.desk_apply(r.id, coalesce(p, '{}'::jsonb), me);
    perform public.support_audit_add(r.id, 'admin', 'desk_bulk', coalesce(p, '{}'::jsonb));
    n := n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'updated', n);
end $$;

-- Error reports = automatic incidents from the apps' error monitor.
create or replace function public.admin_errors(p_limit integer default 200)
  returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.admin_require();
  return coalesce((select jsonb_agg(x order by x->>'last_seen' desc) from (
    select jsonb_build_object('ref', t.ref, 'title', t.title, 'occurrences', t.occurrences, 'platform', t.platform,
      'app_version', t.app_version, 'first_seen', t.first_seen, 'last_seen', t.last_seen, 'eng_status', t.eng_status,
      'severity', t.severity) x
    from public.support_tickets t where t.source = 'auto' and t.eng_status not in ('resolved','rejected','closed')
    order by t.last_seen desc limit greatest(1, least(coalesce(p_limit, 200), 500))) s), '[]'::jsonb);
end $$;

create or replace function public.admin_errors_clear()
  returns jsonb language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  perform public.admin_require();
  update public.support_tickets set eng_status = 'closed', status = 'closed', desk_status = 'closed', updated_at = now()
   where source = 'auto' and eng_status in ('new','queued');
  get diagnostics n = row_count;
  perform public.admin_log('errors_cleared', null, jsonb_build_object('count', n));
  return jsonb_build_object('ok', true, 'closed', n);
end $$;

-- =========================================================================
-- Console: Admins (super admin only)
-- =========================================================================
create or replace function public.admin_list_admins()
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
begin
  perform public.admin_require(true);
  return coalesce((select jsonb_agg(jsonb_build_object('id', a.user_id, 'email', u.email, 'role', a.role, 'created_at', a.created_at,
      'two_step', exists (select 1 from auth.mfa_factors f where f.user_id = a.user_id and f.status = 'verified'))
      order by a.role desc, u.email)
    from public.admins a join auth.users u on u.id = a.user_id), '[]'::jsonb);
end $$;

create or replace function public.admin_add_admin(p_email text, p_role text default 'admin')
  returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare v_user uuid;
begin
  perform public.admin_require(true);
  if p_role not in ('admin','super') then raise exception 'Unknown role' using errcode = '22023'; end if;
  -- only confirmed accounts: an unconfirmed address could belong to anyone
  select id into v_user from auth.users where lower(email) = lower(btrim(p_email)) and email_confirmed_at is not null;
  if v_user is null then raise exception 'No confirmed account with that email. They must sign up first.' using errcode = 'P0002'; end if;
  insert into public.admins(user_id, role, added_by) values (v_user, p_role, auth.uid())
    on conflict (user_id) do update set role = excluded.role;
  perform public.admin_log('admin_added', v_user, jsonb_build_object('role', p_role));
  return public.admin_list_admins();
end $$;

create or replace function public.admin_remove_admin(p_user uuid)
  returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.admin_require(true);
  if (select role from public.admins where user_id = p_user) = 'super' then
    raise exception 'The super admin can''t be removed.' using errcode = '42501';
  end if;
  delete from public.admins where user_id = p_user;
  perform public.admin_log('admin_removed', p_user);
  return public.admin_list_admins();
end $$;

-- =========================================================================
-- Console: Send an email (super admin only). Goes only to people who chose
-- "Tips, news and offers".
-- =========================================================================
create or replace function public.admin_campaign_audience()
  returns integer language plpgsql stable security definer set search_path = public, auth as $$
begin
  perform public.admin_require(true);
  return (select count(*) from public.email_prefs p join auth.users u on u.id = p.user_id
          where p.news and u.email_confirmed_at is not null and (u.banned_until is null or u.banned_until < now()));
end $$;

create or replace function public.admin_campaign_save(p_id bigint, p_subject text, p_body text)
  returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id bigint := p_id;
begin
  perform public.admin_require(true);
  if v_id is null then
    insert into public.email_campaigns(subject, body, created_by) values (btrim(p_subject), p_body, auth.uid()) returning id into v_id;
  else
    update public.email_campaigns set subject = btrim(p_subject), body = p_body where id = v_id and status = 'draft';
    if not found then raise exception 'Only a draft can be edited' using errcode = '22023'; end if;
  end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.admin_campaign_test(p_id bigint)
  returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.admin_require(true);
  perform public.email_prefs_ensure(auth.uid());
  perform public.email_enqueue('newsletter', auth.uid(), jsonb_build_object('test', true), null, null, p_id);
  perform public.admin_log('campaign_test', null, jsonb_build_object('campaign', p_id));
  return jsonb_build_object('ok', true);
end $$;

-- p_confirm must be the number of people it will go to (typed by the admin).
create or replace function public.admin_campaign_send(p_id bigint, p_confirm integer)
  returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare v_n integer; v_c public.email_campaigns;
begin
  perform public.admin_require(true);
  select * into v_c from public.email_campaigns where id = p_id for update;
  if not found or v_c.status <> 'draft' then raise exception 'Only a draft can be sent' using errcode = '22023'; end if;
  v_n := public.admin_campaign_audience();
  if p_confirm is distinct from v_n then
    raise exception 'Type the number of people (%) to confirm.', v_n using errcode = '22023';
  end if;
  insert into public.email_queue(kind, user_id, campaign_id, dedupe)
    select 'newsletter', p.user_id, p_id, 'campaign:' || p_id || ':' || p.user_id
    from public.email_prefs p join auth.users u on u.id = p.user_id
    where p.news and u.email_confirmed_at is not null and (u.banned_until is null or u.banned_until < now())
    on conflict (dedupe) do nothing;
  update public.email_campaigns set status = 'sending', started_at = now(), recipients = v_n where id = p_id;
  perform public.admin_log('campaign_sent', null, jsonb_build_object('campaign', p_id, 'recipients', v_n));
  return jsonb_build_object('ok', true, 'recipients', v_n);
end $$;

create or replace function public.admin_campaign_control(p_id bigint, p_action text)
  returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.admin_require(true);
  if p_action = 'pause' then
    update public.email_campaigns set status = 'paused' where id = p_id and status = 'sending';
    update public.email_queue set status = 'held' where campaign_id = p_id and status = 'queued';
  elsif p_action = 'resume' then
    update public.email_campaigns set status = 'sending' where id = p_id and status = 'paused';
    update public.email_queue set status = 'queued' where campaign_id = p_id and status = 'held';
  elsif p_action = 'cancel' then
    update public.email_campaigns set status = 'cancelled' where id = p_id and status in ('draft','sending','paused');
    update public.email_queue set status = 'cancelled' where campaign_id = p_id and status in ('queued','held');
  else raise exception 'Unknown action' using errcode = '22023'; end if;
  perform public.admin_log('campaign_' || p_action, null, jsonb_build_object('campaign', p_id));
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.admin_campaigns()
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
begin
  perform public.admin_require(true);
  return coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'subject', c.subject, 'body', c.body, 'status', c.status,
      'created_at', c.created_at, 'started_at', c.started_at, 'recipients', c.recipients,
      'sent', (select count(*) from public.email_queue q where q.campaign_id = c.id and q.status = 'sent' and not (q.payload ? 'test')),
      'failed', (select count(*) from public.email_queue q where q.campaign_id = c.id and q.status = 'failed'),
      'waiting', (select count(*) from public.email_queue q where q.campaign_id = c.id and q.status in ('queued','sending','held'))
    ) order by c.id desc) from public.email_campaigns c), '[]'::jsonb);
end $$;

-- Recent emails (kind, recipient, status), for the Emails part of the console.
create or replace function public.admin_email_log(p_limit integer default 200)
  returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
begin
  perform public.admin_require();
  return coalesce((select jsonb_agg(x order by (x->>'id')::bigint desc) from (
    select jsonb_build_object('id', q.id, 'kind', q.kind, 'status', q.status, 'error', q.error, 'attempts', q.attempts,
      'to', coalesce(q.to_email, (select u.email from auth.users u where u.id = q.user_id), 'support inbox'),
      'created_at', q.created_at, 'sent_at', q.sent_at) x
    from public.email_queue q where q.campaign_id is null order by q.id desc
    limit greatest(1, least(coalesce(p_limit, 200), 1000))) s), '[]'::jsonb);
end $$;

-- Retry a failed email.
create or replace function public.admin_email_retry(p_id bigint)
  returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.admin_require();
  update public.email_queue set status = 'queued', attempts = 0, error = null where id = p_id and status = 'failed';
  perform public.admin_log('email_retry', null, jsonb_build_object('id', p_id));
  return jsonb_build_object('ok', true);
end $$;

-- =========================================================================
-- Privileges
-- =========================================================================
do $$
declare f text;
begin
  -- internal helpers and triggers: nobody calls these over the API
  foreach f in array array[
    'public.admin_log(text,uuid,jsonb)', 'public.email_prefs_ensure(uuid)',
    'public.email_enqueue(text,uuid,jsonb,text,text,bigint,text)', 'public.first_name_of(uuid)', 'public.plan_of(uuid)',
    'public.email_on_auth_user()', 'public.email_on_redemption()', 'public.desk_on_ticket()', 'public.email_on_ticket()',
    'public.desk_on_comment()', 'public.email_set_prefs_internal(uuid,jsonb,text)',
    'public.desk_apply(uuid,jsonb,uuid)', 'public.desk_in_view(public.support_tickets,text,uuid)', 'public.admin_aal2()'] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
  end loop;
  -- the sender (service_role) only
  foreach f in array array[
    'public.email_claim(integer,integer)', 'public.email_mark(bigint,boolean,text)', 'public.email_schedule_daily()',
    'public.email_schedule_monthly()', 'public.desk_sweep()', 'public.desk_ingest_email(jsonb)'] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  -- the "choose your emails" page (no sign-in; the token is the key)
  foreach f in array array['public.email_prefs_by_token(uuid)', 'public.email_set_prefs_by_token(uuid,jsonb)'] loop
    execute format('revoke execute on function %s from public', f);
    execute format('grant execute on function %s to anon, authenticated', f);
  end loop;
  -- signed-in people and admins (each function checks who is calling)
  foreach f in array array[
    'public.admin_require(boolean)', 'public.admin_me()', 'public.my_email_prefs()', 'public.set_my_email_prefs(jsonb,text)',
    'public.admin_overview()', 'public.admin_accounts(text,integer)', 'public.admin_account(uuid)',
    'public.admin_account_note(uuid,text,boolean)', 'public.admin_note_update(bigint,text)',
    'public.admin_account_plan(uuid,text,integer,timestamptz,text)', 'public.admin_account_emails(uuid,jsonb)',
    'public.admin_activity_list(integer)', 'public.admin_coupon_update(text,text,jsonb)',
    'public.admin_coupon_create(jsonb)', 'public.admin_coupons(text)',
    'public.desk_counts()', 'public.desk_list(text,text,integer)', 'public.desk_ticket(text)',
    'public.desk_update(text,jsonb)', 'public.desk_reply(text,text,boolean,text)', 'public.desk_bulk(text[],jsonb)',
    'public.admin_errors(integer)', 'public.admin_errors_clear()',
    'public.admin_list_admins()', 'public.admin_add_admin(text,text)', 'public.admin_remove_admin(uuid)',
    'public.admin_campaign_audience()', 'public.admin_campaign_save(bigint,text,text)', 'public.admin_campaign_test(bigint)',
    'public.admin_campaign_send(bigint,integer)', 'public.admin_campaign_control(bigint,text)', 'public.admin_campaigns()',
    'public.admin_email_log(integer)', 'public.admin_email_retry(bigint)'] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- After running this file, make ONE account the super admin (by user id):
--   update public.admins set role = 'super' where user_id = '<your-user-uuid>';
-- (insert into public.admins(user_id, role) values ('<uuid>', 'super') if it isn't an admin yet)
-- ---------------------------------------------------------------------------
