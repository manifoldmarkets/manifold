-- A retained action moved nothing, so its result is the locked evaluation:
-- reason 'at target' (the amount wanted is under MIN_WITHDRAWAL) or 'nothing
-- removable' (it wants at least that, and the most withdrawable is under
-- it), with wanted, mostWithdrawable, minWithdrawal, worstCase and valueLeft
-- all numbers. Q3 already flags any ledger row under its key. Expect none.
select a.id, a.idempotency_key, a.result ->> 'reason' as reason
from sports_kickoff_liquidity_actions a
where a.state = 'retained'
  and a.created_time > now() - interval '30 days'
  and not coalesce(
    case when jsonb_typeof(a.result -> 'wanted') = 'number'
          and jsonb_typeof(a.result -> 'mostWithdrawable') = 'number'
          and jsonb_typeof(a.result -> 'minWithdrawal') = 'number'
          and jsonb_typeof(a.result -> 'worstCase') = 'number'
          and jsonb_typeof(a.result -> 'valueLeft') = 'number'
          and jsonb_typeof(a.result -> 'payable') = 'number'
         then case a.result ->> 'reason'
                when 'at target'
                  then (a.result ->> 'wanted')::numeric
                       < (a.result ->> 'minWithdrawal')::numeric
                when 'nothing removable'
                  then (a.result ->> 'wanted')::numeric
                       >= (a.result ->> 'minWithdrawal')::numeric
                   -- what would be paid once every cap applied
                   and (a.result ->> 'payable')::numeric
                       < (a.result ->> 'minWithdrawal')::numeric
                else false
              end
    end, false);
