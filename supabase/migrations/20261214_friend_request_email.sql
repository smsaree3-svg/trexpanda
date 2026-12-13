-- Friend requests: email the person who was added, so they know to look in
-- Trexpanda -> Friends. Sent by the email queue (Apps Script), kind
-- 'friend_request'. One email per request (dedupe on the request id).
-- Needs 20261212_admin_console.sql (email_queue, email_enqueue, first_name_of).
-- Safe to run more than once. Never blocks sending the request.

create or replace function public.email_on_friend_request()
  returns trigger language plpgsql security definer set search_path = public as $$
declare v_name text; v_user text;
begin
  begin
    if new.status = 'pending' then
      select nullif(btrim(p.display_name), ''), p.username into v_name, v_user
        from public.profiles p where p.id = new.requester_id;
      perform public.email_enqueue('friend_request', new.addressee_id,
        jsonb_build_object('from_name', coalesce(v_name, v_user, 'Someone'), 'from_username', coalesce(v_user, '')),
        'friend_request:' || new.id);
    end if;
  exception when others then
    raise warning 'email_on_friend_request skipped: %', sqlerrm;
  end;
  return new;
end $$;
revoke all on function public.email_on_friend_request() from public, anon, authenticated;

drop trigger if exists trexpanda_email_on_friend_request on public.friendships;
create trigger trexpanda_email_on_friend_request
  after insert on public.friendships
  for each row execute function public.email_on_friend_request();
