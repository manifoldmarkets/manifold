-- The switch, set on /admin/sports. target is 'global', 'competition:<id>'
-- or 'game:<contract id>'. A missing global or competition row is 'off'; a
-- game row only ever lowers a game's mode. A game's mode is the lowest of the
-- code's cap and its rows ('off' < 'dry-run' < 'drain' < 'live'), and a row's
-- 'live' holds only for kickoffs in [live_from, live_until) when those are
-- set, reading as 'dry-run' outside them. While LP_UNITS_ENABLED or
-- LINKED_MULTI_POOL_WITHDRAWAL_ENABLED is off in the build, no market is
-- funded and live withdrawals are held, whatever these rows say.
create table if not exists
  sports_kickoff_liquidity_modes (
    target text primary key,
    mode text not null check (mode in ('off', 'dry-run', 'drain', 'live')),
    live_from timestamptz,
    live_until timestamptz,
    updated_by text not null references users (id),
    updated_time timestamptz not null default now()
  );

alter table sports_kickoff_liquidity_modes enable row level security;
