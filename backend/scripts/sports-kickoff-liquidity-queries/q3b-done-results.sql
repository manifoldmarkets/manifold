-- Q3b. Done and retained actions whose recorded result is incomplete, or
-- doesn't match the ledger. A done action must have moved mana, so its
-- result needs:
--   - amount, what left the buckets and the pools: a positive number, and
--     pendingTaken and poolAmount: numbers from 0 up that add up to it;
--   - credits: a non-empty object of positive numbers adding up to the
--     amount;
--   - provisionIds and txnIds: non-empty arrays naming exactly the rows that
--     carry its key;
--   - planned, a number, and cappedBy, an array (empty when the net rule
--     capped nobody) whose entries each have a positive excess: planned less
--     the excesses, which stayed in the pools, is the amount (2.1).
-- JSON nulls and wrong types count as missing. Expect none.
select *
from (
  select a.id, a.idempotency_key,
         coalesce(case when jsonb_typeof(a.result -> 'amount') = 'number'
                       then (a.result ->> 'amount')::numeric > 0 end, false) as amount_ok,
         coalesce(case when jsonb_typeof(a.result -> 'amount') = 'number'
                        and jsonb_typeof(a.result -> 'pendingTaken') = 'number'
                        and jsonb_typeof(a.result -> 'poolAmount') = 'number'
                       then (a.result ->> 'pendingTaken')::numeric >= 0
                        and (a.result ->> 'poolAmount')::numeric >= 0
                        and abs((a.result ->> 'pendingTaken')::numeric
                                + (a.result ->> 'poolAmount')::numeric
                                - (a.result ->> 'amount')::numeric) <= 0.001
                  end, false) as parts_ok,
         coalesce(case when jsonb_typeof(a.result -> 'credits') = 'object'
                        and a.result -> 'credits' <> '{}'::jsonb
                        and jsonb_typeof(a.result -> 'amount') = 'number'
                       then (select bool_and(jsonb_typeof(s.value) = 'number'
                                             and case when jsonb_typeof(s.value) = 'number'
                                                      then s.value::text::numeric > 0 end)
                             from jsonb_each(a.result -> 'credits') s)
                        and abs((select sum(s.value::text::numeric)
                                 from jsonb_each(a.result -> 'credits') s
                                 where jsonb_typeof(s.value) = 'number')
                                - (a.result ->> 'amount')::numeric) <= 0.001
                  end, false) as credits_ok,
         coalesce(case when jsonb_typeof(a.result -> 'provisionIds') = 'array'
                        and jsonb_array_length(a.result -> 'provisionIds') > 0
                       then (select array_agg(x order by x)
                             from jsonb_array_elements_text(a.result -> 'provisionIds') x)
                          = (select array_agg(cl.liquidity_id order by cl.liquidity_id)
                             from contract_liquidity cl
                             where cl.contract_id = a.contract_id
                               and cl.data ? 'kickoffActionKey'
                               and cl.data ->> 'kickoffActionKey' = a.idempotency_key)
                  end, false) as provision_ids_ok,
         coalesce(case when jsonb_typeof(a.result -> 'txnIds') = 'array'
                        and jsonb_array_length(a.result -> 'txnIds') > 0
                       then (select array_agg(x order by x)
                             from jsonb_array_elements_text(a.result -> 'txnIds') x)
                          = (select array_agg(t.id order by t.id)
                             from txns t
                             where t.data -> 'data' ? 'kickoffActionKey'
                               and t.data -> 'data' ->> 'kickoffActionKey' = a.idempotency_key)
                  end, false) as txn_ids_ok,
         coalesce(case when jsonb_typeof(a.result -> 'amount') = 'number'
                        and jsonb_typeof(a.result -> 'planned') = 'number'
                        and jsonb_typeof(a.result -> 'cappedBy') = 'array'
                       then (select coalesce(bool_and(coalesce(
                                      case when jsonb_typeof(x -> 'excess') = 'number'
                                           then (x ->> 'excess')::numeric > 0 end, false)), true)
                             from jsonb_array_elements(a.result -> 'cappedBy') x)
                        and abs((a.result ->> 'planned')::numeric
                                - (select coalesce(sum((x ->> 'excess')::numeric), 0)
                                   from jsonb_array_elements(a.result -> 'cappedBy') x
                                   where jsonb_typeof(x -> 'excess') = 'number')
                                - (a.result ->> 'amount')::numeric) <= 0.001
                  end, false) as capped_ok,
         -- pendingLeft, a number from 0, and pendingRows, an array whose
         -- entries are complete, never return more than they held, leave
         -- what they held less what they returned (before - returned =
         -- after), and name rows that hold no more pending now than that.
         coalesce(case when jsonb_typeof(a.result -> 'pendingLeft') = 'number'
                        and jsonb_typeof(a.result -> 'pendingRows') = 'array'
                       then (a.result ->> 'pendingLeft')::numeric >= 0
                        and (select coalesce(bool_and(
                               case when jsonb_typeof(x -> 'id') = 'string'
                                     and jsonb_typeof(x -> 'before') = 'number'
                                     and jsonb_typeof(x -> 'after') = 'number'
                                     and jsonb_typeof(x -> 'returned') = 'number'
                                    then (x ->> 'after')::numeric >= 0
                                     and (x ->> 'returned')::numeric
                                         <= (x ->> 'before')::numeric + 0.000001
                                     and abs((x ->> 'before')::numeric
                                             - (x ->> 'returned')::numeric
                                             - (x ->> 'after')::numeric) <= 0.000001
                                     and exists (
                                       select 1 from contract_liquidity cl
                                       where cl.contract_id = a.contract_id
                                         and cl.liquidity_id = x ->> 'id'
                                         and case when jsonb_typeof(cl.data -> 'pending') = 'number'
                                                  then (cl.data ->> 'pending')::numeric
                                                  else 0 end
                                             <= (x ->> 'after')::numeric + 0.000001)
                                    else false end), true)
                             from jsonb_array_elements(a.result -> 'pendingRows') x)
                  end, false) as pending_ok
  from sports_kickoff_liquidity_actions a
  where a.state = 'done'
    and a.created_time > now() - interval '30 days'
) r
where not (amount_ok and parts_ok and credits_ok and provision_ids_ok and txn_ids_ok and capped_ok
           and pending_ok);
