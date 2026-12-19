-- Counts of ERROR lines, and of WARNING lines tagged for the digest, for the
-- daily ops digest email (backend/shared/src/ops-digest.ts). The API and both
-- schedulers count their own lines in memory and add them here every five
-- minutes: one row per UTC hour, service (api, api-read, scheduler-main,
-- scheduler-perps) and group (level, job or endpoint, and the message's
-- [prefix] or normalised start). A flush adds to count and alerted_count and
-- widens first_at..last_at; the sample is the first line the row saw. The
-- digest job deletes rows older than 30 days. Each digest that goes out also
-- writes a row under service 'ops-digest' whose hour is the end of the hours
-- it covered, so the next one starts there.
--
-- The primary key leads with hour, so it serves the digest's day-range read
-- and that delete; no other index is needed. Until this runs, the writers drop
-- their counts quietly. Idempotent.
begin;

-- Written every five minutes by every API and scheduler process: fail fast
-- rather than queue those writes behind a lock.
set
  local lock_timeout = '5s';

create table if not exists
  ops_log_counts (
    hour timestamptz not null,
    service text not null,
    key text not null,
    level text not null check (level in ('error', 'warn')),
    job text not null,
    label text not null,
    count integer not null check (count > 0),
    -- Lines that matched a prod email alert policy when logged.
    alerted_count integer not null default 0 check (alerted_count >= 0),
    first_at timestamptz not null,
    last_at timestamptz not null,
    sample text not null,
    primary key (hour, service, key)
  );

-- Ops data, read and written by the backend's direct client (which bypasses
-- RLS). No policies, so REST clients can't read it.
alter table ops_log_counts enable row level security;

commit;
