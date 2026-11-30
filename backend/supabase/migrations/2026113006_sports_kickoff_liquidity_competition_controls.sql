-- The kickoff liquidity job's controls for a legacy Odds API competition,
-- on its row of the switch (target 'competition:<id>'; other rows keep the
-- defaults, which nothing reads):
--   auto_add, add_ante: a market on a good line opens at add_ante (Ṁ2,000
--     by default) in live mode, with both liquidity code switches on;
--   auto_withdraw, withdraw_pct: two minutes before kickoff the job takes
--     back withdraw_pct of the market's opening house ante (50% by
--     default: Ṁ2,000 leaves a Ṁ1,000 worst case, Ṁ1,000 a Ṁ500 one),
--     whatever ante it opened at.
-- Both are off unless set. A BALLDONTLIE league's share is its
-- sports_creation_settings.kickoff_withdraw_pct (2026113005). Idempotent.
alter table sports_kickoff_liquidity_modes
add column if not exists auto_add boolean not null default false,
add column if not exists add_ante integer not null default 2000,
add column if not exists auto_withdraw boolean not null default false,
add column if not exists withdraw_pct integer not null default 50;

alter table sports_kickoff_liquidity_modes
drop constraint if exists sports_kickoff_liquidity_modes_add_ante,
add constraint sports_kickoff_liquidity_modes_add_ante check (add_ante between 1 and 10000),
drop constraint if exists sports_kickoff_liquidity_modes_withdraw_pct,
add constraint sports_kickoff_liquidity_modes_withdraw_pct check (withdraw_pct between 0 and 100);

-- A live window never ends before it starts (the API checks the merged
-- bounds too). Not validated against rows already there.
alter table sports_kickoff_liquidity_modes
drop constraint if exists sports_kickoff_liquidity_modes_window,
add constraint sports_kickoff_liquidity_modes_window check (
  live_from is null
  or live_until is null
  or live_from < live_until
) not valid;
