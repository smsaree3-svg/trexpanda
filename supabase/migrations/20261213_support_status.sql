-- =========================================================================
-- Trexpanda: the customer's ticket status follows the Support desk.
-- Run after 20261212_admin_console.sql. Safe to run again.
--
-- Before this, the app and the web support page showed "Received — waiting for review"
-- until the engineering pipeline moved, even after Support had replied or solved the
-- ticket. Now, while the pipeline hasn't started, the label follows the desk status.
-- Pipeline labels ("Being investigated", "Fix in progress", "Fixed …") still win once
-- that work has begun.
-- =========================================================================
create or replace function public.support_status_label(t public.support_tickets)
  returns text language sql stable as $$
  select case
    when t.eng_status in ('new','queued','changes_requested') and t.report_md is null then
      case t.desk_status
        when 'pending' then 'Replied — waiting for you'
        when 'on_hold' then 'We''re working on it'
        when 'open'    then 'Received — we''ll reply soon'
        when 'solved'  then 'Solved'
        when 'closed'  then 'Closed'
        else 'Received — waiting for review'
      end
    when t.eng_status in ('new','queued','changes_requested','investigated','approved') then 'Being investigated'
    when t.eng_status in ('fix_ready','fix_failed','deploy_authorized') then 'Fix in progress'
    when t.eng_status = 'monitoring' and t.released_version ~ '^[0-9]' then 'Fixed in version ' || t.released_version || ' — confirming'
    when t.eng_status = 'monitoring' then 'Fixed — confirming'
    when t.eng_status = 'resolved' or t.status = 'resolved' then 'Resolved'
    else 'Closed'
  end;
$$;
