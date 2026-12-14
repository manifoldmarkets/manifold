-- The kickoff liquidity job's last heartbeat, for /admin/sports: the line it
-- logged, its build's two liquidity code switches and the global mode it
-- read. One row per scheduler ('scheduler').
create table if not exists
  sports_kickoff_liquidity_heartbeat (
    id text primary key,
    line text not null,
    switches jsonb not null,
    mode text not null,
    updated_time timestamptz not null default now()
  );

alter table sports_kickoff_liquidity_heartbeat enable row level security;
