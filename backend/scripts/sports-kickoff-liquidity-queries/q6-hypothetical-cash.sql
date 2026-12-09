select coalesce(sum((k.hypothetical ->> 'cash')::numeric), 0) as hypothetical_cash
from sports_kickoff_liquidity_carried k
join contracts c on c.id = k.contract_id
where c.resolution is null
  and jsonb_typeof(k.hypothetical -> 'cash') = 'number';
