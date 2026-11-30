select coalesce(sum(greatest(0, h.house_net - h.target)), 0) as outstanding
from (
  select a.contract_id,
         (a.plan ->> 'target')::numeric as target,
         coalesce((
           select sum((cl.data ->> 'amount')::numeric)
           from contract_liquidity cl
           where cl.contract_id = a.contract_id
             and cl.user_id = $1
         ), 0) as house_net
  from sports_kickoff_liquidity_actions a
  join contracts c on c.id = a.contract_id
  where a.action = 'withdraw'
    and a.cycle = 1
    and a.seq = 1
    and c.resolution is null
    and c.creator_id = $1
    and jsonb_typeof(a.plan -> 'withdrawPct') = 'number'
    and (a.plan ->> 'withdrawPct')::numeric > 0
    and jsonb_typeof(a.plan -> 'target') = 'number'
) h;
