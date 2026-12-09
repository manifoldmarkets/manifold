-- Q2. The last week by day, competition, action and outcome, live and dry
-- run side by side.
select r.run,
       date_trunc('day', r.kickoff_time) as day,
       r.plan ->> 'competitionId' as competition,
       r.action,
       r.state as outcome,
       count(*) as actions,
       round(sum((r.result ->> 'amount')::numeric)) as amount,
       round(sum((r.result ->> 'houseCredit')::numeric)) as house_credit,
       count(*) filter (where (r.result ->> 'capped')::boolean) as capped,
       max(extract(epoch from r.finished_time - r.due_time)) as worst_seconds_late
from (
  select 'live' as run, a.* from sports_kickoff_liquidity_actions a
  union all
  select 'dry-run', d.* from sports_kickoff_liquidity_dry_runs d
) r
where r.kickoff_time > now() - interval '7 days'
  and r.kickoff_time <= now()
group by 1, 2, 3, 4, 5
order by 2, 3, 4, 1, 5;
