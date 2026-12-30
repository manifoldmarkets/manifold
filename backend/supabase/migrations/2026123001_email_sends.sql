-- Who was picked for an email, which version they got, and what happened.
-- Written by the weekly trending email job (backend/shared/src/email-sends.ts)
-- and read to compare versions of an email. One row per person, email and
-- day, about 170,000 a week.
--
-- The primary key leads with email and send_date, so it serves every read; no
-- other index is needed. Until this runs, emails go out as before and nothing
-- is recorded. Idempotent.
begin;

set
  local lock_timeout = '5s';

create table if not exists
  email_sends (
    -- The notification preference the email belongs to, e.g. trending_markets.
    email text not null,
    -- The day in Los Angeles, where the job's schedule runs.
    send_date date not null,
    user_id text not null,
    -- The test this person was in, if one was running.
    test text,
    version text not null,
    -- picked: chosen, outcome not known yet. sent: Mailgun accepted it.
    -- skipped: nothing to send them. failed: Mailgun refused it, or an error.
    status text not null default 'picked' check (status in ('picked', 'sent', 'skipped', 'failed')),
    picked_time timestamptz not null default now(),
    sent_time timestamptz,
    primary key (email, send_date, user_id)
  );

-- Who gets which email is private: no policies, so only the backend's direct
-- client (which bypasses RLS) can read or write it.
alter table email_sends enable row level security;

revoke all on table email_sends
from
  anon,
  authenticated;

commit;
