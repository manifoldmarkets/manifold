-- Job alerts sent from /admin/job-alerts (backend/api/src/admin-job-alert.ts)
-- to the people who registered interest on /jobs.
--
-- One row per send: who it was for (the audience filters), what it said, the
-- channels, how many it matched and how many each channel reached. The id is
-- made by the admin page and inserted before anything goes out, so pressing
-- Send twice sends once.
begin;

-- The foreign key briefly locks users; give up rather than queue writes
-- behind a long transaction.
set local lock_timeout = '5s';

create table if not exists
  job_alert_sends (
    id text primary key,
    created_time timestamptz not null default now(),
    created_by text not null references users (id),
    audience jsonb not null,
    message jsonb not null,
    channels jsonb not null,
    recipient_count int not null,
    sent_counts jsonb,
    finished_time timestamptz
  );

-- Admin-only data, read and written by the backend's direct client (which
-- bypasses RLS). No policies, so REST clients can't read it.
alter table job_alert_sends enable row level security;

commit;
