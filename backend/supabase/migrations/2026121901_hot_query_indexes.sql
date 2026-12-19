-- Six indexes for statements that scan or sort whole tables today
-- (pg_stat_statements, 17 Dec 2026). No code depends on them: without an
-- index its statement runs as it does now, so they can be built in any
-- order, before or after the deploy.
--
-- Run each statement on its own, as an autocommit statement: CREATE INDEX
-- CONCURRENTLY can't run inside a transaction or a multi-statement batch.
-- Each build reads its whole table (txns is 6.8 GB, contract_liquidity
-- 2.4 GB, contracts 2.3 GB), so pick a quiet hour and expect minutes, not
-- seconds. If the SQL editor cuts a build off, run it from psql after
-- `set statement_timeout = 0;`.
--
-- A build that was interrupted leaves an INVALID index, which IF NOT EXISTS
-- would skip. After each build, check it:
--   select indexrelid::regclass, indisvalid from pg_index
--   where indexrelid::regclass::text in (
--     'txns_created_time', 'txns_category_created_time',
--     'contracts_open_liquidity_sort', 'contracts_pending_subsidy',
--     'answers_pending_subsidy', 'contract_liquidity_pending_shares');
-- Where indisvalid is false, drop it, also on its own, and build it again:
--   drop index concurrently if exists <name>;
--
-- 1. GET /v0/txns paged by time (`before` and `after`, newest first). With no
--    index on created_time each page read and sorted every txn in the window:
--    1.2 s a page, 4% of all statement time.
create index concurrently if not exists txns_created_time on txns (created_time desc);

-- 2. GET /v0/txns for one category, newest first. txns_category_native finds
--    the category's rows but not their order, so each request sorted all of
--    them: about 30 s for a large category. Once this is built,
--    txns_category_native is redundant (this index starts with the same
--    column); dropping it is a separate decision.
create index concurrently if not exists txns_category_created_time on txns (category, created_time desc);

-- 3. Market search sorted by liquidity (sortFields.liquidity in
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

-- 4, 5 and 6. The three places the drizzle-liquidity job looks for pending
--    liquidity, every 7 minutes: a market's own pool, an open answer's pool,
--    and a provider's pending row. Each was a scan of the whole table to find
--    what is almost always nothing (150 s a run). The predicates must stay
--    exactly the job's conditions (scheduler/src/jobs/drizzle-liquidity.ts).
--    Partial, so they hold only the rows with something pending.
create index concurrently if not exists contracts_pending_subsidy on contracts (id)
where
  (data ->> 'subsidyPool')::numeric > 1e-7;

create index concurrently if not exists answers_pending_subsidy on answers (contract_id)
where
  subsidy_pool > 1e-7
  and resolution is null;

create index concurrently if not exists contract_liquidity_pending_shares on contract_liquidity (contract_id)
where
  data ? 'shares'
  and (data ->> 'pending')::numeric > 0;
