-- The txns a sports kickoff action wrote, found by its key
-- (data.data.kickoffActionKey; Q3 and Q3b of the kickoff liquidity job).
-- Partial, so it stays tiny; txns is large.
--
-- One statement, run on its own as an autocommit statement: CREATE INDEX
-- CONCURRENTLY can't run inside a transaction or a multi-statement batch.
--
-- A build that was interrupted leaves an INVALID index, which IF NOT EXISTS
-- would skip. Before a retry, check it
-- (backend/scripts/sports-kickoff-liquidity-queries/check-key-indexes.sql,
-- or: select indisvalid from pg_index
--     where indexrelid = 'public.txns_kickoff_action_key'::regclass)
-- and where it is false, drop it first, also on its own:
--   drop index concurrently if exists txns_kickoff_action_key;
-- then run this file again.
create index concurrently if not exists txns_kickoff_action_key on txns ((data -> 'data' ->> 'kickoffActionKey'))
where
  data -> 'data' ? 'kickoffActionKey';
