-- Account features in the desktop app (FilesBolt-style Settings), 2026-12-13.
--
--   1. delete_my_account_confirmed(): deleting an account needs a code we just
--      emailed (and the authenticator code when two-step is on). The database
--      checks the session itself, so a borrowed, signed-in laptop can't do it.
--   2. Refer a friend: one invite code per account; a friend who uses it within
--      14 days of signing up, on a computer no other account has used, earns the
--      inviter 1 month of Pro (up to 12 months a year).
--   3. my_account_export(): "Download my data", everything the server keeps
--      about the caller, in one JSON object.
--
-- Apply by hand in the Supabase SQL editor AFTER billing.sql, the usage stats,
-- support center and admin console migrations, and 20261212b_two_step_required.sql.
-- Safe to run more than once. CI never applies migrations.

-- ---------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------

-- The caller's JWT claims (empty object when there are none).
create or replace function public.jwt_claims()
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
$$;

-- True when this session was created from an emailed code in the last
-- p_minutes minutes. The auth server records how a session was made in the
-- "amr" claim (method + unix time); it is signed, so the app can't fake it.
create or replace function public.signed_in_with_email_code(p_minutes integer default 15)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from jsonb_array_elements(
      case when jsonb_typeof(public.jwt_claims() -> 'amr') = 'array' then public.jwt_claims() -> 'amr' else '[]'::jsonb end) a
    where a ->> 'method' in ('otp', 'magiclink', 'email/signup', 'recovery')
      and coalesce((a ->> 'timestamp')::bigint, 0) >= extract(epoch from now())::bigint - p_minutes * 60
  );
$$;

-- True when the caller has two-step on and this session has not passed it.
create or replace function public.two_step_missing()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
     and coalesce(public.jwt_claims() ->> 'aal', nullif(current_setting('request.jwt.claim.aal', true), ''), '') <> 'aal2';
$$;

revoke all on function public.two_step_missing() from public;
grant execute on function public.jwt_claims(), public.signed_in_with_email_code(integer), public.two_step_missing()
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 1. delete account, confirmed with an emailed code (+ two-step)
-- ---------------------------------------------------------------------------
create or replace function public.delete_my_account_confirmed()
  returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if not public.signed_in_with_email_code(15) then
    return jsonb_build_object('ok', false, 'error', 'code_needed',
      'message', 'Enter the code we emailed you to delete your account.');
  end if;
  if public.two_step_missing() then
    return jsonb_build_object('ok', false, 'error', 'two_step_needed',
      'message', 'Enter the code from your authenticator app too.');
  end if;
  if exists (
    select 1 from public.subscriptions s
    where s.user_id = v_uid
      and not coalesce(s.cancel_at_period_end, false)
      and (s.status in ('active', 'trialing', 'past_due', 'unpaid')
           or (s.status = 'incomplete' and s.stripe_subscription_id is not null))
  ) then
    return jsonb_build_object('ok', false, 'error', 'active_subscription',
      'message', 'Cancel your Trexpanda subscription first (Settings > Account > Manage subscription), then delete your account.');
  end if;
  delete from auth.users where id = v_uid;
  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.delete_my_account_confirmed() from public, anon;
grant execute on function public.delete_my_account_confirmed() to authenticated;

-- ---------------------------------------------------------------------------
-- 2. refer a friend
-- ---------------------------------------------------------------------------
create table if not exists public.referral_codes (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  code       text not null unique check (code ~ '^[A-Z0-9]{6,16}$'),
  created_at timestamptz not null default now()
);

create table if not exists public.referrals (
  id            bigserial primary key,
  referrer_id   uuid references auth.users(id) on delete set null,
  referred_id   uuid unique references auth.users(id) on delete set null,
  code          text not null,
  device_id     text,
  reward_days   integer not null default 0,     -- 0 = no reward (yearly cap reached)
  reversed_at   timestamptz,                    -- set by an admin to undo a reward
  created_at    timestamptz not null default now()
);
create index if not exists referrals_referrer_idx on public.referrals(referrer_id, created_at desc);
create index if not exists referrals_device_idx on public.referrals(device_id);

alter table public.referral_codes enable row level security;
alter table public.referrals      enable row level security;
-- No policies: only the SECURITY DEFINER functions below read or write them.
revoke all on public.referral_codes, public.referrals from anon, authenticated;
do $$ begin
  if to_regprocedure('public.two_step_ok()') is not null then
    execute 'drop policy if exists two_step_required on public.referral_codes';
    execute 'create policy two_step_required on public.referral_codes as restrictive for all to authenticated using (public.two_step_ok()) with check (public.two_step_ok())';
    execute 'drop policy if exists two_step_required on public.referrals';
    execute 'create policy two_step_required on public.referrals as restrictive for all to authenticated using (public.two_step_ok()) with check (public.two_step_ok())';
  end if;
end $$;

-- The caller's invite code (made on first use: 4 letters of the name + 5 digits),
-- how many friends joined and how many free months that earned.
create or replace function public.my_referral()
  returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_uid uuid := auth.uid();
  v_code text;
  v_base text;
  v_joined integer;
  v_days integer;
  v_used boolean;
  i integer := 0;
begin
  if v_uid is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  if public.two_step_missing() then raise exception 'Enter your two-step code first' using errcode = '42501'; end if;
  select code into v_code from public.referral_codes where user_id = v_uid;
  if v_code is null then
    select upper(regexp_replace(coalesce(p.username, p.display_name, split_part(u.email, '@', 1), ''), '[^A-Za-z]', '', 'g'))
      into v_base
      from auth.users u left join public.profiles p on p.id = u.id where u.id = v_uid;
    v_base := rpad(left(coalesce(v_base, ''), 4), 4, 'X');
    loop
      i := i + 1;
      v_code := v_base || lpad((floor(random() * 100000))::int::text, 5, '0');
      begin
        insert into public.referral_codes(user_id, code) values (v_uid, v_code);
        exit;
      exception when unique_violation then
        if exists (select 1 from public.referral_codes where user_id = v_uid) then
          select code into v_code from public.referral_codes where user_id = v_uid;
          exit;
        end if;
        if i > 20 then raise; end if;
      end;
    end loop;
  end if;
  select count(*), coalesce(sum(reward_days) filter (where reversed_at is null), 0)
    into v_joined, v_days from public.referrals where referrer_id = v_uid;
  v_used := exists (select 1 from public.referrals where referred_id = v_uid);
  return jsonb_build_object('code', v_code, 'joined', v_joined,
    'months_earned', v_days / 30, 'used_a_code', v_used,
    'can_use_code', (not v_used) and exists (select 1 from auth.users where id = v_uid and created_at > now() - interval '14 days'));
end $$;

-- Use a friend's invite code. Rules: account under 14 days old, one code per
-- account, not your own code, on a computer no other account has used. The
-- inviter gets 30 days of Pro, up to 12 months in any 365 days.
create or replace function public.use_referral_code(p_code text, p_device text default null)
  returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_uid uuid := auth.uid();
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_device text := nullif(btrim(coalesce(p_device, '')), '');
  v_referrer uuid;
  v_created timestamptz;
  v_year_days integer;
  v_reward integer := 30;
  v_has_grant boolean;
  v_until timestamptz;
begin
  if v_uid is null then return jsonb_build_object('ok', false, 'error', 'Sign in first.'); end if;
  if public.two_step_missing() then return jsonb_build_object('ok', false, 'error', 'Enter your two-step code first.'); end if;
  if v_code = '' then return jsonb_build_object('ok', false, 'error', 'Enter an invite code.'); end if;
  select created_at into v_created from auth.users where id = v_uid;
  if v_created < now() - interval '14 days' then
    return jsonb_build_object('ok', false, 'error', 'Invite codes work within 14 days of creating your account.');
  end if;
  if exists (select 1 from public.referrals where referred_id = v_uid) then
    return jsonb_build_object('ok', false, 'error', 'You have already used an invite code.');
  end if;
  select user_id into v_referrer from public.referral_codes where code = v_code;
  if v_referrer is null then
    return jsonb_build_object('ok', false, 'error', 'That invite code isn''t right. Check it and try again.');
  end if;
  if v_referrer = v_uid then
    return jsonb_build_object('ok', false, 'error', 'That''s your own invite code. Share it with a friend instead.');
  end if;
  if v_device is not null and (
       exists (select 1 from public.referrals where device_id = v_device)
       or (to_regclass('public.usage_stats') is not null and exists (
             select 1 from public.usage_stats s where s.device_id = v_device and s.user_id <> v_uid))) then
    return jsonb_build_object('ok', false, 'error', 'This computer has already been used with another Trexpanda account, so the invite code can''t be used here.');
  end if;

  select coalesce(sum(reward_days), 0) into v_year_days from public.referrals
    where referrer_id = v_referrer and reversed_at is null and created_at > now() - interval '365 days';
  if v_year_days + v_reward > 360 then v_reward := 0; end if;

  insert into public.referrals(referrer_id, referred_id, code, device_id, reward_days)
    values (v_referrer, v_uid, v_code, v_device, v_reward);

  if v_reward > 0 then
    select true, g.unlocked_until into v_has_grant, v_until from public.grants g where g.user_id = v_referrer;
    if not found then v_has_grant := false; end if;
    if not (v_has_grant and v_until is null) then   -- lifetime stays lifetime
      insert into public.grants(user_id, unlocked_until, source, note, updated_at)
        values (v_referrer, greatest(now(), coalesce(v_until, now())) + make_interval(days => v_reward),
                'referral', 'friend joined with ' || v_code, now())
      on conflict (user_id) do update
        set unlocked_until = excluded.unlocked_until, source = 'referral', note = excluded.note, updated_at = now();
    end if;
  end if;
  return jsonb_build_object('ok', true);
end $$;

revoke execute on function public.my_referral(), public.use_referral_code(text, text) from public, anon;
grant execute on function public.my_referral(), public.use_referral_code(text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. download my data
-- ---------------------------------------------------------------------------
create or replace function public.my_account_export()
  returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_uid uuid := auth.uid();
  v jsonb;
  t text;
begin
  if v_uid is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  if public.two_step_missing() then raise exception 'Enter your two-step code first' using errcode = '42501'; end if;

  select jsonb_build_object(
    'exported_at', now(),
    'account', jsonb_build_object('id', u.id, 'email', u.email, 'created_at', u.created_at,
       'email_confirmed_at', u.email_confirmed_at, 'last_sign_in_at', u.last_sign_in_at,
       'sign_in_methods', coalesce(u.raw_app_meta_data -> 'providers', '[]'::jsonb),
       'two_step_on', exists (select 1 from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified')),
    'profile', (select to_jsonb(p) - 'id' from public.profiles p where p.id = u.id),
    'subscription', (select to_jsonb(s) - 'user_id' - 'stripe_customer_id' - 'stripe_subscription_id'
                       from public.subscriptions s where s.user_id = u.id),
    'pro_from_codes', (select to_jsonb(g) - 'user_id' from public.grants g where g.user_id = u.id),
    'codes_redeemed', coalesce((select jsonb_agg(to_jsonb(r) - 'user_id') from public.coupon_redemptions r where r.user_id = u.id), '[]'::jsonb),
    'friends', coalesce((select jsonb_agg(jsonb_build_object(
         'username', p.username, 'display_name', p.display_name, 'status', f.status,
         'you_asked', f.requester_id = u.id, 'since', f.created_at))
       from public.friendships f
       left join public.profiles p on p.id = case when f.requester_id = u.id then f.addressee_id else f.requester_id end
       where u.id in (f.requester_id, f.addressee_id)), '[]'::jsonb),
    'libraries', coalesce((select jsonb_agg(jsonb_build_object('name', l.name, 'updated_at', l.updated_at,
         'snippets', l.snippets,
         'shared_with', coalesce((select jsonb_agg(p.username) from public.library_shares sh
                                  join public.profiles p on p.id = sh.shared_with where sh.library_id = l.id), '[]'::jsonb)))
       from public.libraries l where l.owner_id = u.id), '[]'::jsonb),
    'synced_snippets', coalesce((select jsonb_agg(to_jsonb(s) - 'user_id' order by s.updated_at)
       from public.snippets s where s.user_id = u.id and s.deleted_at is null), '[]'::jsonb),
    'usage', coalesce((select jsonb_agg(jsonb_build_object('device', s.platform, 'totals', s.totals, 'updated_at', s.updated_at))
       from public.usage_stats s where s.user_id = u.id), '[]'::jsonb),
    'free_plan_days', coalesce((select jsonb_agg(jsonb_build_object('day', fu.day, 'expansions', fu.count) order by fu.day)
       from public.free_usage fu where fu.user_id = u.id), '[]'::jsonb),
    'invite_code', (select code from public.referral_codes where user_id = u.id),
    'friends_invited', (select count(*) from public.referrals where referrer_id = u.id)
  ) into v
  from auth.users u where u.id = v_uid;

  -- Parts that exist only after the support center / admin console migrations.
  if to_regclass('public.email_prefs') is not null then
    execute $q$select jsonb_build_object('emails', (select to_jsonb(e) - 'user_id' - 'token' from public.email_prefs e where e.user_id = $1),
                 'email_choices_history', coalesce((select jsonb_agg(to_jsonb(c) - 'user_id' - 'actor_id' order by c.created_at)
                     from public.consent_log c where c.user_id = $1), '[]'::jsonb))$q$
      into t using v_uid;
    v := v || t::jsonb;
  end if;
  if to_regclass('public.support_tickets') is not null then
    execute $q$select jsonb_build_object('support_requests', coalesce((select jsonb_agg(jsonb_build_object(
                 'ref', st.ref, 'kind', st.kind, 'title', st.title, 'description', st.description,
                 'status', st.status, 'created', st.first_seen,
                 'messages', coalesce((select jsonb_agg(jsonb_build_object('from', c.role, 'body', c.body, 'at', c.created_at) order by c.id)
                                       from public.support_comments c where c.ticket_id = st.id and not c.internal), '[]'::jsonb)))
               from public.support_tickets st where st.user_id = $1 and st.source = 'user'), '[]'::jsonb))$q$
      into t using v_uid;
    v := v || t::jsonb;
  end if;
  return v;
end $$;
revoke execute on function public.my_account_export() from public, anon;
grant execute on function public.my_account_export() to authenticated;
