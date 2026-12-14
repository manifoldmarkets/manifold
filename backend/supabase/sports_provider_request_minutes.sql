-- Requests to each sports data provider per minute, by league and process
-- role (2026120101_sports_provider_request_minutes.sql). Each HTTP response
-- adds itself to its minute's row; writers delete rows older than 15 days.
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
    request_count integer not null check (request_count > 0),
    rate_limited_count integer not null default 0 check (rate_limited_count >= 0),
    failure_count integer not null default 0 check (failure_count >= 0),
    check (
      rate_limited_count + failure_count <= request_count
    ),
    primary key (provider, minute, league_key, process_role)
  );

-- Service-owned counters, deleted after 15 days.
alter table public.sports_provider_request_minutes enable row level security;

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
