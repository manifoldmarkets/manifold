-- New-user figures without trades placed through the API, for the "Exclude
-- API trades" checkbox on the D1 trades and Activation charts on /stats.
-- Same cohort as d1_bet_average and activation; API trades are contract_bets
-- with is_api and perp events with data->>'isApi' = 'true'.
--
-- The update-stats job writes them for the days it computes. Older days come
-- from backend/scripts/backfill-new-user-no-api-stats.ts, from 2023-05-19, the
-- first day orders record whether they came from the API. Days before that
-- stay null, because their API trades can't be told apart.
--
-- Run before deploying the scheduler, which writes these, and before the web
-- deploy, because /stats selects them.
alter table daily_stats
add column if not exists d1_bet_average_no_api numeric;

alter table daily_stats
add column if not exists activation_no_api numeric;
