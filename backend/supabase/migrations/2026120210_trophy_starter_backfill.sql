-- A marker opens starter claims only once all historical prizes are accounted for.
-- Only the service role needs access.
begin;

set
  local lock_timeout = '5s';

create table if not exists
  trophy_starter_backfill (
    user_id text primary key references users (id) on delete cascade,
    processed_time timestamptz not null default now()
  );

alter table trophy_starter_backfill enable row level security;

commit;
