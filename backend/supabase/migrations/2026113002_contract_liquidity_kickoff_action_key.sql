-- The provisions a sports kickoff action wrote, found by its key
-- (data.kickoffActionKey; Q3, Q3b, Q3c and Q4 of the kickoff liquidity
-- job). Partial, so it stays tiny.
--
-- One statement, run on its own as an autocommit statement: CREATE INDEX
-- CONCURRENTLY can't run inside a transaction or a multi-statement batch.
--
-- A build that was interrupted leaves an INVALID index, which IF NOT EXISTS
-- would skip. Before a retry, check it
-- (backend/scripts/sports-kickoff-liquidity-queries/check-key-indexes.sql,
-- or: select indisvalid from pg_index
--     where indexrelid = 'public.contract_liquidity_kickoff_action_key'::regclass)
-- and where it is false, drop it first, also on its own:
--   drop index concurrently if exists contract_liquidity_kickoff_action_key;
-- then run this file again.
create index concurrently if not exists contract_liquidity_kickoff_action_key on contract_liquidity ((data ->> 'kickoffActionKey'))
where
  data ? 'kickoffActionKey';
