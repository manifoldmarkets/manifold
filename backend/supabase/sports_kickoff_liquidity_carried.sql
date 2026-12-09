-- Each dry-run game's carried market: pools and p per answer, the provisions
-- (the real ante and the hypothetical one, with the units each holds) and
-- the hypothetical cash, the dry run's change to @ManifoldSports's balance.
-- A dry-run step locks the row and rewrites it in the transaction that marks
-- the step done.
create table if not exists
  sports_kickoff_liquidity_carried (
    contract_id text primary key references contracts (id),
    hypothetical jsonb not null,
    updated_time timestamptz not null default now()
  );

alter table sports_kickoff_liquidity_carried enable row level security;
