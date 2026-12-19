create table if not exists
  trophy_starter_backfill (
    user_id text primary key references users (id) on delete cascade,
    processed_time timestamptz not null default now()
  );

alter table trophy_starter_backfill enable row level security;
