-- Q3. Reconciliation, both ways, per key and provider. The keys are every
-- action created in the window and every ledger row carrying a kickoff key
-- in it. Actions, provisions and txns are then read by key with no second
-- window, so nothing near the edge shows up as an orphan. A withdrawal
-- writes, for every provider it pays, one provision (a negative amount, and
-- the units it burned as negative shares) and one REMOVE_SUBSIDY txn
-- (contract to user, in mana); both must match the action's result, credits
-- and burns, provider by provider: one the net rule capped burns fewer units
-- than the others' share (2.1). The add rows whose pending it returned are
-- changed in place and carry no key (Q3c checks those). JSON of the wrong
-- type counts as missing.
-- Returns only findings; expect none.
with keys as (
  select idempotency_key as key
  from sports_kickoff_liquidity_actions
  where created_time > now() - interval '30 days'
  union
  select data ->> 'kickoffActionKey'
  from contract_liquidity
  where data ? 'kickoffActionKey'
    and created_time > now() - interval '30 days'
  union
  select data -> 'data' ->> 'kickoffActionKey'
  from txns
  where data -> 'data' ? 'kickoffActionKey'
    and created_time > now() - interval '30 days'
),
act as (
  select a.idempotency_key as key, a.contract_id, a.action, a.state, a.result
  from sports_kickoff_liquidity_actions a
  join keys k on k.key = a.idempotency_key
),
expected as (
  select act.key, act.contract_id, s.key as user_id,
         case when jsonb_typeof(s.value) = 'number' then s.value::text::numeric end
           * case when act.action = 'withdraw' then -1 else 1 end as amount,
         case when jsonb_typeof(act.result -> 'burns' -> s.key) = 'number'
              then (act.result -> 'burns' ->> s.key)::numeric else 0 end as burn
  from act
  cross join lateral jsonb_each(
    case when jsonb_typeof(act.result -> 'credits') = 'object'
         then act.result -> 'credits' else '{}'::jsonb end
  ) s
  where act.state = 'done'
),
prov as (
  select cl.data ->> 'kickoffActionKey' as key, cl.contract_id, cl.user_id,
         count(*) as n,
         count(*) filter (
           where jsonb_typeof(cl.data -> 'amount') is distinct from 'number'
         ) as bad_amount,
         sum(case when jsonb_typeof(cl.data -> 'amount') = 'number'
                  then (cl.data ->> 'amount')::numeric end) as amount,
         coalesce(sum(case when jsonb_typeof(cl.data -> 'shares') = 'number'
                           then (cl.data ->> 'shares')::numeric end), 0) as units
  from contract_liquidity cl
  join keys k on k.key = cl.data ->> 'kickoffActionKey'
  -- The partial index's own predicate, so the keyed rows are read by it.
  where cl.data ? 'kickoffActionKey'
  group by 1, 2, 3
),
tx as (
  select t.data -> 'data' ->> 'kickoffActionKey' as key,
         case when t.to_type = 'CONTRACT' then t.to_id else t.from_id end as contract_id,
         case when t.to_type = 'CONTRACT' then t.from_id else t.to_id end as user_id,
         count(*) as n,
         array_agg(distinct t.category) as categories,
         bool_and(t.token = 'M$') as all_mana,
         bool_and(
           (t.category = 'ADD_SUBSIDY' and t.from_type = 'USER' and t.to_type = 'CONTRACT')
           or (t.category = 'REMOVE_SUBSIDY' and t.from_type = 'CONTRACT' and t.to_type = 'USER')
         ) as known_kind,
         sum(case when t.to_type = 'CONTRACT' then t.amount else -t.amount end) as amount
  from txns t
  join keys k on k.key = t.data -> 'data' ->> 'kickoffActionKey'
  where t.data -> 'data' ? 'kickoffActionKey'
  group by 1, 2, 3
),
joined as (
  select coalesce(e.key, p.key, x.key) as key,
         coalesce(e.contract_id, p.contract_id, x.contract_id) as contract_id,
         coalesce(e.user_id, p.user_id, x.user_id) as user_id,
         e.amount as expected, p.amount as provisions, x.amount as txns,
         e.burn as expected_burn, p.units as provision_units,
         p.n as provision_rows, p.bad_amount, x.n as txn_rows, x.categories,
         x.all_mana, x.known_kind
  from expected e
  full join prov p
    on (p.key, p.contract_id, p.user_id) = (e.key, e.contract_id, e.user_id)
  full join tx x
    on (x.key, x.contract_id, x.user_id) = (
      coalesce(e.key, p.key), coalesce(e.contract_id, p.contract_id),
      coalesce(e.user_id, p.user_id))
)
select *
from (
  select j.*, act.action, act.state,
         case
           when act.key is null then 'ledger rows with no action'
           when act.state <> 'done' then 'ledger rows for an action not done'
           when j.expected is null then 'moved, but not in the action''s result'
           when j.provisions is null and j.bad_amount is null then 'no provision'
           when j.txns is null then 'no txn'
           when j.bad_amount > 0 then 'provision without a numeric amount'
           when j.provision_rows > 1 or j.txn_rows > 1 then 'more than one row: ran twice?'
           when not j.known_kind or not j.all_mana
             or j.categories <> array[case when act.action = 'withdraw'
                                           then 'REMOVE_SUBSIDY' else 'ADD_SUBSIDY' end]
             then 'txn of the wrong category, direction or token'
           when sign(j.provisions) <> sign(j.expected)
             or sign(j.txns) <> sign(j.expected) then 'wrong sign'
           when abs(j.provisions - j.expected) > 0.001
             or abs(j.txns - j.expected) > 0.001 then 'amounts differ'
           when act.action = 'withdraw'
             and abs(j.provision_units + j.expected_burn) > 0.000001 then 'units burned differ'
           else 'ok'
         end as finding
  from joined j
  left join act on act.key = j.key
) r
where finding <> 'ok';
