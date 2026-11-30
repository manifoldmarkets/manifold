select coalesce(sum(greatest(0, h.house_net - 1000)), 0) as outstanding
from (
  select cl.contract_id,
         coalesce(sum((cl.data ->> 'amount')::numeric) filter (where cl.user_id = $1), 0) as house_net
  from contract_liquidity cl
  join contracts c on c.id = cl.contract_id
  where c.resolution is null
    and c.creator_id = $1
    and c.data ->> 'sportsEventId' like 'odds:%'
    and exists (
      select 1 from contract_liquidity k
      where k.contract_id = cl.contract_id
        and k.user_id = $1
        and (k.data ->> 'isAnte')::boolean
        and (k.data ->> 'amount')::numeric >= 2000
    )
  group by cl.contract_id
) h;
