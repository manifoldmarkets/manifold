-- Altering the switch's table locks it, and the executor and creation read
-- it. Fail fast rather than queue them.
set lock_timeout = '5s';

-- The kickoff liquidity job's controls for a legacy Odds API competition,
-- on its row of the switch (target 'competition:<id>'; other rows keep the
-- defaults, which nothing reads):
--   auto_add, add_ante: a market on a good line opens at add_ante (Ṁ2,000
--     by default) in live mode, with both liquidity code switches on;
--   auto_withdraw, withdraw_to: two minutes before kickoff the job
--     withdraws a market's liquidity down to a worst-case payout of
--     withdraw_to mana (Ṁ1,000 by default: a Ṁ2,000 opening comes down to
--     Ṁ1,000), whatever ante it opened at; a market already at or under it
--     keeps its pools.
-- Both are off unless set. A BALLDONTLIE league's amount is its
-- sports_creation_settings.kickoff_keep_amount (2026113005). Idempotent.
-- Rewritten in place before any real database ran it: one that ran its
-- earlier draft keeps that draft's withdraw_pct column, which nothing
-- reads.
alter table sports_kickoff_liquidity_modes
add column if not exists auto_add boolean not null default false,
add column if not exists add_ante integer not null default 2000,
add column if not exists auto_withdraw boolean not null default false,
add column if not exists withdraw_to integer not null default 1000;

alter table sports_kickoff_liquidity_modes
drop constraint if exists sports_kickoff_liquidity_modes_add_ante,
add constraint sports_kickoff_liquidity_modes_add_ante check (add_ante between 1 and 10000),
drop constraint if exists sports_kickoff_liquidity_modes_withdraw_to,
add constraint sports_kickoff_liquidity_modes_withdraw_to check (withdraw_to between 0 and 2147483647);

-- A live window never ends before it starts (the API checks the merged
-- bounds too). Not validated against rows already there.
alter table sports_kickoff_liquidity_modes
drop constraint if exists sports_kickoff_liquidity_modes_window,
add constraint sports_kickoff_liquidity_modes_window check (
  live_from is null
  or live_until is null
  or live_from < live_until
) not valid;

reset lock_timeout;
