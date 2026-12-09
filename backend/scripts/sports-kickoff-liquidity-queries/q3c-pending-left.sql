-- Q3c. A kickoff withdrawal returns all pending liquidity first (2.2), by
-- lowering pending on the add rows it came from; the net rule never holds a
-- provider's own pending back (2.1). This reads the add rows themselves, not
-- what the result says was left: after a done withdrawal, an add row of its
-- own pending (a row that keeps LP shares) made before it is a finding if it
-- still holds pending and the withdrawal asked for all of it (an intent, or
-- a result that doesn't say), the result doesn't list the row, or the row
-- holds more than it was left with: what the result says it held less what
-- it says it returned, never the `after` the result records, which a named
-- amount's row can't be checked by. The five seconds allow
-- for an add stamped just before the withdrawal that took the market's lock
-- just after it. Expect none.
select a.id, a.idempotency_key, cl.liquidity_id, cl.user_id,
       (cl.data ->> 'pending')::numeric as pending_left,
       listed.after as recorded_after
from sports_kickoff_liquidity_actions a
cross join lateral (
  select min(w.created_time) as withdrawn_time
  from contract_liquidity w
  where w.contract_id = a.contract_id
    and w.data ? 'kickoffActionKey'
    and w.data ->> 'kickoffActionKey' = a.idempotency_key
) w
join contract_liquidity cl
  on cl.contract_id = a.contract_id
 and cl.created_time < w.withdrawn_time - interval '5 seconds'
left join lateral (
  select (x ->> 'before')::numeric - (x ->> 'returned')::numeric as after
  from jsonb_array_elements(
    case when jsonb_typeof(a.result -> 'pendingRows') = 'array'
         then a.result -> 'pendingRows' else '[]'::jsonb end
  ) x
  where x ->> 'id' = cl.liquidity_id
    and jsonb_typeof(x -> 'before') = 'number'
    and jsonb_typeof(x -> 'returned') = 'number'
  limit 1
) listed on true
where a.action = 'withdraw'
  and a.state = 'done'
  and a.created_time > now() - interval '30 days'
  and cl.data ? 'shares'
  and jsonb_typeof(cl.data -> 'pending') = 'number'
  and (cl.data ->> 'pending')::numeric > 0.000001
  and (
    jsonb_typeof(a.result -> 'request' -> 'amount') is distinct from 'number'
    or listed.after is null
    or (cl.data ->> 'pending')::numeric > listed.after + 0.000001
  );
