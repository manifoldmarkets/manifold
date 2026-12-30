create index if not exists contracts_condition_source_idx
  on contracts ((data->'condition'->>'contractId'))
  where data->'condition'->>'contractId' is not null;
