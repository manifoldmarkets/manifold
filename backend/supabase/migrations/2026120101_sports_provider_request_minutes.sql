-- Every provider request writes to this table. A rerun takes no strong lock
-- on it (see row level security below), but should anything wait on a lock,
-- fail fast rather than queue those writes behind it.
set
  lock_timeout = '5s';

-- Requests to each sports data provider per minute, by league and process
-- role, so Sports Admin can show use against BALLDONTLIE's 600 a minute: the
-- last hour minute by minute and the last 14 days by day. Each HTTP response
-- adds itself to its minute's row (the minute it was sent in, UTC).
-- sports_provider_request_stats keeps the lifetime totals per endpoint and the
-- latest quota headers. Writers delete rows older than 15 days at most once an
-- hour per process. The primary key leads with provider and minute, so it
-- serves the last-hour and by-day range reads and that delete; no other index
-- is needed. Idempotent.
create table if not exists
  public.sports_provider_request_minutes (
    provider text not null check (provider in ('odds', 'bdl', 'football-data')),
    minute timestamptz not null check (
      date_trunc('minute', minute at time zone 'UTC') = minute at time zone 'UTC'
    ),
    league_key text not null check (
      length(league_key) <= 64
      and league_key collate "C" ~ '^[A-Za-z0-9][A-Za-z0-9/_-]*$'
    ),
    process_role text not null check (
      process_role in ('scheduler', 'api', 'dev', 'recorder', 'codex')
    ),
    -- Every HTTP response, whatever its status.
    request_count integer not null check (request_count > 0),
    -- HTTP 429.
    rate_limited_count integer not null default 0 check (rate_limited_count >= 0),
    -- Any other status outside 2xx (401, 5xx and the rest).
    failure_count integer not null default 0 check (failure_count >= 0),
    check (
      rate_limited_count + failure_count <= request_count
    ),
    primary key (provider, minute, league_key, process_role)
  );

-- Service-owned counters. Supabase can grant table privileges by default,
-- including TRUNCATE, which PostgreSQL row-level policies do not govern.
-- DELETE is granted for the 15-day prune. Enabling row level security takes
-- the table's strongest lock, so a rerun skips it once it is on.
do $$
begin
  if not (
    select relrowsecurity from pg_class
    where oid = 'public.sports_provider_request_minutes'::regclass
  ) then
    alter table public.sports_provider_request_minutes enable row level security;
  end if;
end
$$;

revoke all on public.sports_provider_request_minutes
from
  public,
  anon,
  authenticated,
  service_role;

grant
select
,
  insert,
update,
delete on public.sports_provider_request_minutes to service_role;

reset lock_timeout;
