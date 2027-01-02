-- Four indexes for statements that scan or sort whole tables today
-- (pg_stat_statements, 17 Dec 2026). No code depends on them.
--
-- Run each statement on its own, as an autocommit statement. A concurrent
-- build can't run inside a transaction or a multi-statement batch. Each
-- build reads its whole table (contract_liquidity is 2.4 GB,
-- contracts 2.3 GB), so pick a quiet hour and expect minutes.
--
-- If the SQL editor cuts a statement off, the server may still be building
-- the index. Check for a running build first. If there is a row, wait.
--   select * from pg_stat_progress_create_index;
--
-- After each build, check that the index is valid.
--   select indexrelid::regclass, indisvalid from pg_index
--   where indexrelid::regclass::text in (
--     'contracts_open_liquidity_sort',
--     'contracts_pending_subsidy', 'answers_pending_subsidy',
--     'contract_liquidity_pending_shares');
-- Only if no build is running and indisvalid is false, drop the index on
-- its own and then build it again.
--   drop index concurrently if exists <name>;
-- After each build, compare the definition with the statement below.
-- `if not exists` skips any index of the same name, even if it differs.
--   select pg_get_indexdef('<name>'::regclass);
--
-- 1. Market search sorted by liquidity (sortFields.liquidity in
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

-- 2. The market's own pool. Every 7 minutes the drizzle-liquidity job looks
--    for pending liquidity here and in the next two tables. Each check
--    scanned the whole table to find what is almost always nothing (150 s a
--    run). The predicates must stay exactly the job's conditions
--    (scheduler/src/jobs/drizzle-liquidity.ts).
--    Partial, so they hold only the rows with something pending.
create index concurrently if not exists contracts_pending_subsidy on contracts (id)
where
  (data ->> 'subsidyPool')::numeric > 1e-7;

-- 3. An open answer's pool.
create index concurrently if not exists answers_pending_subsidy on answers (contract_id)
where
  subsidy_pool > 1e-7
  and resolution is null;

-- 4. A provider's pending row.
create index concurrently if not exists contract_liquidity_pending_shares on contract_liquidity (contract_id)
where
  data ? 'shares'
  and (data ->> 'pending')::numeric > 0;
