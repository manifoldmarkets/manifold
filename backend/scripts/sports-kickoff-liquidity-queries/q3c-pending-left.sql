-- Q3c. A kickoff withdrawal returns all pending liquidity first (2.2), by
-- lowering pending on the add rows it came from; the net rule never holds a
-- provider's own pending back (2.1). So after a done withdrawal
-- whose result says none was left (pendingLeft 0), no row added before it
-- may still carry pending. The five seconds allow for an add stamped just
-- before the withdrawal that took the market's lock just after it. Expect
-- none.
select a.id, a.idempotency_key, cl.liquidity_id, cl.user_id,
       (cl.data ->> 'pending')::numeric as pending_left
from sports_kickoff_liquidity_actions a
cross join lateral (
  select min(w.created_time) as withdrawn_time
  from contract_liquidity w
  where w.contract_id = a.contract_id
    and w.data ->> 'kickoffActionKey' = a.idempotency_key
) w
join contract_liquidity cl
  on cl.contract_id = a.contract_id
 and cl.created_time < w.withdrawn_time - interval '5 seconds'
where a.action = 'withdraw'
  and a.state = 'done'
  and a.created_time > now() - interval '30 days'
  and jsonb_typeof(a.result -> 'pendingLeft') = 'number'
  and (a.result ->> 'pendingLeft')::numeric = 0
  and jsonb_typeof(cl.data -> 'pending') = 'number'
  and (cl.data ->> 'pending')::numeric > 0.000001;
