-- The two partial key indexes the kickoff liquidity migrations build
-- concurrently: missing, or invalid after an interrupted build (drop and
-- rebuild it, as each migration file says). Expect two rows, both valid.
select k.name,
       c.oid is not null as exists,
       coalesce(i.indisvalid, false) as valid
from (values ('contract_liquidity_kickoff_action_key'), ('txns_kickoff_action_key')) k (name)
left join pg_class c on c.relname = k.name and c.relkind = 'i'
left join pg_index i on i.indexrelid = c.oid
order by k.name;
