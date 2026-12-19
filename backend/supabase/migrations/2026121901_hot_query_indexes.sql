-- Seven indexes: six for statements that scan or sort whole tables today
-- (pg_stat_statements, 17 Dec 2026), and one that keeps the txns time index
-- from slowing another request. No code depends on them. Build the rare
-- token and category indexes before the time index so requests for a rare
-- token or one category never have to walk the time index between builds.
--
-- Run each statement on its own, as an autocommit statement. A concurrent
-- build can't run inside a transaction or a multi-statement batch. Each
-- build reads its whole table (txns is 6.8 GB, contract_liquidity 2.4 GB,
-- contracts 2.3 GB), so pick a quiet hour and expect minutes.
--
-- If the SQL editor cuts a statement off, the server may still be building
-- the index. Check for a running build first. If there is a row, wait.
--   select * from pg_stat_progress_create_index;
--
-- After each build, check that the index is valid.
--   select indexrelid::regclass, indisvalid from pg_index
--   where indexrelid::regclass::text in (
--     'txns_rare_token_created_time', 'txns_category_created_time',
--     'txns_created_time', 'contracts_open_liquidity_sort',
--     'contracts_pending_subsidy', 'answers_pending_subsidy',
--     'contract_liquidity_pending_shares');
-- Only if no build is running and indisvalid is false, drop the index on
-- its own and then build it again.
--   drop index concurrently if exists <name>;
-- After each build, compare the definition with the statement below.
-- `if not exists` skips any index of the same name, even if it differs.
--   select pg_get_indexdef('<name>'::regclass);
--
-- 1. GET /v0/txns for one of the rare tokens, such as the newest 50 CASH
--    txns on the admin page. Build this before the time index or the planner
--    could walk past every txn since early 2025 to find them.
--    Leaving M$ out keeps this to about 1% of txns, and no new rows go into
--    it.
create index concurrently if not exists txns_rare_token_created_time on txns (token, created_time desc)
where
  token <> 'M$';

-- 2. GET /v0/txns for one category, newest first. txns_category_native finds
--    the category's rows but not their order, so each request sorted all of
--    them: about 30 s for a large category. Build this before the time index
--    or a request for the newest CHARITY txn could walk every txn since
--    April 2025. Once this is built, txns_category_native is redundant (this
--    index starts with the same column). Dropping it is a separate decision.
create index concurrently if not exists txns_category_created_time on txns (category, created_time desc);

-- 3. GET /v0/txns paged by time (`before` and `after`, newest first). With no
--    index on created_time each page read and sorted every txn in the window:
--    1.2 s a page, 4% of all statement time.
create index concurrently if not exists txns_created_time on txns (created_time desc);

-- 4. Market search sorted by liquidity (sortFields.liquidity in
--    shared/supabase/search-contracts.ts). The expression must stay exactly
--    the one the search sorts by, or the planner can't use the index.
--    contracts_elasticity sorts by the bare elasticity, which stopped
--    matching when perps were sorted last. Partial: only open markets are
--    listed this way by default.
create index concurrently if not exists contracts_open_liquidity_sort on contracts (
  (
    case
      when mechanism = 'perp' then null
      else (data ->> 'elasticity')::numeric
    end
  ) asc nulls last,
  id
)
where
  resolution_time is null;

-- 5. The market's own pool. Every 7 minutes the drizzle-liquidity job looks
--    for pending liquidity here and in the next two tables. Each check
--    scanned the whole table to find what is almost always nothing (150 s a
--    run). The predicates must stay exactly the job's conditions
--    (scheduler/src/jobs/drizzle-liquidity.ts).
--    Partial, so they hold only the rows with something pending.
create index concurrently if not exists contracts_pending_subsidy on contracts (id)
where
  (data ->> 'subsidyPool')::numeric > 1e-7;

-- 6. An open answer's pool.
create index concurrently if not exists answers_pending_subsidy on answers (contract_id)
where
  subsidy_pool > 1e-7
  and resolution is null;

-- 7. A provider's pending row.
create index concurrently if not exists contract_liquidity_pending_shares on contract_liquidity (contract_id)
where
  data ? 'shares'
  and (data ->> 'pending')::numeric > 0;
