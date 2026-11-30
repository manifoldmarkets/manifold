-- Q4. Markets in the kickoff liquidity job past kickoff, read from the
-- ledger. A market is in the job when its first withdrawal was planned with
-- a share of its opening ante over 0 (a legacy Odds competition's
-- auto-withdraw, or a BALLDONTLIE league's "Withdraw at kickoff (%)"). Its
-- first outcome is its first withdrawal provision (any seq, any provider:
-- a withdrawal that only returned other providers' pending counts), or its
-- first withdrawal recorded retained: nothing to move, with its locked
-- evaluation (3.2). A funded market with neither is a missing withdrawal,
-- whatever other state the actions table gives it. Recorded shortfalls
-- (capped: the floor, the band or the house's own net; a provider the net
-- rule capped costs the house nothing and isn't one), retained exposure,
-- withdrawals that took nothing from the pools
-- and liquidity added since are listed apart, for review; the last outcome
-- by seq decides which, so a follow-up that made a capped or retained
-- withdrawal good counts. Kickoff is the one
-- seeded on the withdrawal row. house_net_now is what @ManifoldSports still
-- has in the market. The pool column is context only, since in-play trading
-- moves it; it is the pools' worst-case payout plus pending liquidity.
-- Punctuality goes by the first outcome, and so does the incident flag: the
-- one recorded by the withdrawal that made it, whatever its seq (a
-- follow-up that made the first payment after a start known earlier is
-- late); a market resolved before its
-- kickoff is told apart from one settled later (resolved), which keeps its
-- other findings; and liquidity added since is measured from the latest
-- completed withdrawal, so one a follow-up returned isn't listed.
with funded as (
  select cl.contract_id,
         1 as cycle,
         min(cl.created_time) as funded_time
  from contract_liquidity cl
  join contracts c on c.id = cl.contract_id
  where c.creator_id = $1
    and cl.user_id = $1
    and (cl.data ->> 'isAnte')::boolean
    and exists (
      select 1 from sports_kickoff_liquidity_actions a
      where a.contract_id = cl.contract_id
        and a.action = 'withdraw' and a.cycle = 1 and a.seq = 1
        and jsonb_typeof(a.plan -> 'withdrawPct') = 'number'
        and (a.plan ->> 'withdrawPct')::numeric > 0)
  group by 1
),
checked as (
  select f.contract_id, f.cycle,
         coalesce(a1.kickoff_time, (c.data ->> 'sportsStartTimestamp')::timestamptz) as kickoff,
         least(w.withdrawn_time, r.retained_time) as first_outcome_time,
         w.withdrawals,
         al.state as last_outcome,
         (al.result ->> 'shortfall')::numeric as shortfall,
         s.added_since,
         c.resolution is not null as resolved,
         round(h.house_net_now) as house_net_now,
         round(p.worst_case_now) as worst_case_now,
         case
           when c.resolution is not null
                and c.resolution_time < coalesce(a1.kickoff_time,
                  (c.data ->> 'sportsStartTimestamp')::timestamptz)
             then 'resolved before kickoff'
           when least(w.withdrawn_time, r.retained_time) is null then 'withdrawal missing'
           -- After the kickoff the withdrawal followed, or recorded as an
           -- incident (paid after a start known earlier): late, as the
           -- result's incident flag has it.
           when least(w.withdrawn_time, r.retained_time) > a1.kickoff_time
                or fo.result -> 'incident' = 'true'::jsonb then 'withdrawal late'
           when al.state = 'retained' then 'retained (nothing to move)'
           when (al.result ->> 'capped')::boolean then 'capped (recorded shortfall)'
           when (al.result ->> 'poolAmount')::numeric = 0 then 'pending returned only (pools at the target)'
           when s.added_since > 0 then 'liquidity added since'
           else 'ok'
         end as finding
  from funded f
  join contracts c on c.id = f.contract_id
  left join sports_kickoff_liquidity_actions a1
    on a1.contract_id = f.contract_id and a1.cycle = f.cycle
   and a1.action = 'withdraw' and a1.seq = 1
  left join lateral (
    select a.state, a.result
    from sports_kickoff_liquidity_actions a
    where a.contract_id = f.contract_id and a.cycle = f.cycle
      and a.action = 'withdraw' and a.state in ('done', 'retained')
    order by a.seq desc
    limit 1
  ) al on true
  -- The withdrawal whose outcome came first: a done one by its first
  -- provision, a retained one by when it finished.
  left join lateral (
    select a.result
    from sports_kickoff_liquidity_actions a
    where a.contract_id = f.contract_id and a.cycle = f.cycle
      and a.action = 'withdraw' and a.state in ('done', 'retained')
    order by coalesce((
      select min(cl.created_time) from contract_liquidity cl
      where cl.contract_id = a.contract_id
        and cl.data ? 'kickoffActionKey'
        and cl.data ->> 'kickoffActionKey' = a.idempotency_key
    ), a.finished_time), a.seq
    limit 1
  ) fo on true
  cross join lateral (
    select min(cl.created_time) as withdrawn_time,
           max(cl.created_time) as last_withdrawn_time,
           count(distinct cl.data ->> 'kickoffActionKey') as withdrawals
    from contract_liquidity cl
    where cl.contract_id = f.contract_id
      and cl.data ? 'kickoffActionKey'
      and cl.data ->> 'kickoffActionKey' like 'kickoff:' || f.contract_id || ':withdraw:' || f.cycle || ':%'
  ) w
  cross join lateral (
    select min(a.finished_time) as retained_time,
           max(a.finished_time) as last_retained_time
    from sports_kickoff_liquidity_actions a
    where a.contract_id = f.contract_id and a.cycle = f.cycle
      and a.action = 'withdraw' and a.state = 'retained'
      and a.result ->> 'reason' in ('at target', 'nothing removable')
  ) r
  cross join lateral (
    select coalesce(sum((cl.data ->> 'amount')::numeric), 0) as added_since
    from contract_liquidity cl
    where cl.contract_id = f.contract_id
      and (cl.data ->> 'amount')::numeric > 0
      and not (cl.data ? 'kickoffActionKey')
      and cl.created_time > coalesce(
        greatest(w.last_withdrawn_time, r.last_retained_time), f.funded_time)
  ) s
  cross join lateral (
    select coalesce(sum((cl.data ->> 'amount')::numeric), 0) as house_net_now
    from contract_liquidity cl
    where cl.contract_id = f.contract_id
      and cl.user_id = $1
  ) h
  cross join lateral (
    select sum(an.pool_no) + min(an.pool_yes - an.pool_no) + sum(an.subsidy_pool)
           + coalesce((c.data ->> 'subsidyPool')::numeric, 0) as worst_case_now
    from answers an
    where an.contract_id = f.contract_id
  ) p
  where coalesce(a1.kickoff_time, (c.data ->> 'sportsStartTimestamp')::timestamptz)
        < now() - interval '5 minutes'
)
select * from checked order by finding = 'ok', kickoff;
