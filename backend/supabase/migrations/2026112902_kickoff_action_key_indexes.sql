-- The ledger rows a sports kickoff action wrote, found by its key
-- (data.kickoffActionKey; Q3, Q3b, Q3c and Q4 of the kickoff liquidity
-- design). Partial, so they stay tiny. Run each statement on its own,
-- outside a transaction: CREATE INDEX CONCURRENTLY can't run inside one,
-- and txns is large.
create index concurrently if not exists contract_liquidity_kickoff_action_key on contract_liquidity ((data ->> 'kickoffActionKey'))
where
  data ? 'kickoffActionKey';

create index concurrently if not exists txns_kickoff_action_key on txns ((data -> 'data' ->> 'kickoffActionKey'))
where
  data -> 'data' ? 'kickoffActionKey';
