select coalesce(sum(greatest(0, h.house_net - 1000)), 0) as hypothetical_outstanding
from (
  select k.contract_id,
         coalesce(sum(case when jsonb_typeof(p -> 'amount') = 'number'
                           then (p ->> 'amount')::numeric end)
                    filter (where p ->> 'userId' = $1), 0) as house_net
  from sports_kickoff_liquidity_carried k
  join contracts c on c.id = k.contract_id
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(k.hypothetical -> 'provisions') = 'array'
         then k.hypothetical -> 'provisions' else '[]'::jsonb end
  ) p
  where c.resolution is null
  group by k.contract_id
) h;
