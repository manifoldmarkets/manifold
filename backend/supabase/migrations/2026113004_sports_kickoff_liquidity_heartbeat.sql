-- Fail fast rather than queue writes behind this migration.
set lock_timeout = '5s';

-- The kickoff liquidity job's last heartbeat, for /admin/sports: the line it
-- logged, its build's two liquidity code switches and the global mode it
-- read. One row per scheduler ('scheduler'). Its own migration, so a
-- database that already ran 2026113001 before the table was there gets it
-- too; idempotent.
create table if not exists
  sports_kickoff_liquidity_heartbeat (
    id text primary key,
    line text not null,
    switches jsonb not null,
    mode text not null,
    updated_time timestamptz not null default now()
  );

alter table sports_kickoff_liquidity_heartbeat enable row level security;

reset lock_timeout;
