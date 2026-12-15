-- New-user figures without trades placed through the API, for the "Exclude
-- API trades" checkbox on the D1 trades and Activation charts on /stats.
-- Same cohort as d1_bet_average and activation; API trades are contract_bets
-- with is_api and perp events with data->>'isApi' = 'true'.
--
-- The update-stats job writes them for the days it computes. Older days come
-- from backend/scripts/backfill-new-user-no-api-stats.ts, from 2023-05-21, the
-- first day whose new users' trades all record whether they came from the
-- API. Days before that, and days with trades that don't, stay null.
--
-- Run before deploying the scheduler, which writes these, and before the web
-- deploy, because /stats selects them.
alter table daily_stats
add column if not exists d1_bet_average_no_api numeric;

alter table daily_stats
add column if not exists activation_no_api numeric;
