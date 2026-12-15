-- Q1. One slate ($1, $2: its first and last kickoff), live and dry-run rows
-- together, each dry-run row next to its live one. amount is everything the
-- withdrawal took; pending_taken is the part of it that was pending
-- liquidity, and house_credit is what @ManifoldSports got.
select r.run,
       r.kickoff_time,
       c.question,
       r.action,
       r.cycle,
       r.seq,
       r.state,
       r.emergency_reason,
       r.due_time,
       r.finished_time,
       round(extract(epoch from r.finished_time - r.due_time)) as seconds_late,
       r.planned_amount,
       (r.result ->> 'amount')::numeric as amount,
       (r.result ->> 'houseCredit')::numeric as house_credit,
       (r.result ->> 'pendingTaken')::numeric as pending_taken,
       r.result ->> 'capped' as capped,
       r.result ->> 'reason' as reason,
       r.attempts,
       r.last_error
from (
  select 'live' as run, a.* from sports_kickoff_liquidity_actions a
  union all
  select 'dry-run', d.* from sports_kickoff_liquidity_dry_runs d
) r
join contracts c on c.id = r.contract_id
where r.kickoff_time >= $1
  and r.kickoff_time <= $2
order by r.kickoff_time, r.contract_id, r.cycle, r.action = 'withdraw', r.seq, r.run desc;
