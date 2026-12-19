-- Read only. Supply start (inclusive) and stop (exclusive) in UTC as $1 and $2.
-- Keep stop fixed after pausing enrollment. Follow-up continues past stop.
-- private_users is the denominator, even if someone never saw the dialog.
with settings as (
  select $1::timestamptz as opened, $2::timestamptz as stopped,
         now() as observed, 'welcome-guides-v1' as experiment
), cohort as (
  select u.id, u.created_time as signup, s.observed, s.experiment,
         case when p.data->'welcomeGuide'->>'experiment' = s.experiment
                   and p.data->'welcomeGuide'->>'variant' in ('a','b')
              then p.data->'welcomeGuide'->>'variant' else 'unassigned' end as arm
  from settings s join users u on u.created_time >= s.opened
     and u.created_time < least(s.stopped, s.observed)
  left join private_users p on p.id = u.id
  where (u.data->>'isBot') is distinct from 'true'
), visits as (
  -- user_events has a time index. Bound the scan globally, then aggregate
  -- all devices and tabs once per original account.
  select e.user_id,
    bool_or(e.name = 'welcome screen: landed') as exposed,
    bool_or(e.name = 'welcome guide return' and e.ts >= c.signup + interval '24 hours'
            and e.ts < c.signup + interval '48 hours') as d1,
    bool_or(e.name = 'welcome guide return' and e.ts >= c.signup + interval '168 hours'
            and e.ts < c.signup + interval '192 hours') as d7
  from user_events e join cohort c on c.id = e.user_id
  where e.ts >= $1::timestamptz and e.ts < least(now(), $2::timestamptz + interval '192 hours')
    and e.ts >= c.signup and e.ts < c.signup + interval '192 hours'
    and e.name in ('welcome screen: landed','welcome guide return')
    and e.data->>'experiment' = c.experiment and e.data->>'variant' = c.arm
  group by e.user_id
), outcomes as (
  select c.arm, c.observed - c.signup as age,
         e.exposed, e.d1, e.d7,
         exists (
           select 1 from contract_bets b
           where b.user_id = c.id and b.created_time >= c.signup
             and b.created_time < c.signup + interval '24 hours'
             and b.amount > 0 and b.shares > 0
             and b.is_api is not true and b.is_redemption is not true
             and (b.data->>'isRebalance') is distinct from 'true'
             -- Resting orders can fill much later than creation. Only count
             -- a positive fill inside the window, like signed-out-bet-report.
             and case when jsonb_typeof(b.data->'fills') = 'array' then
               jsonb_array_length(b.data->'fills') = 0 or exists (
                 select 1 from jsonb_array_elements(b.data->'fills') f
                 where case when jsonb_typeof(f->'amount') = 'number'
                              and jsonb_typeof(f->'timestamp') = 'number'
                       then (f->>'amount')::numeric > 0
                        and (f->>'timestamp')::numeric >= extract(epoch from c.signup)*1000
                        and (f->>'timestamp')::numeric < extract(epoch from c.signup + interval '24 hours')*1000
                       else false end
               )
             else true end
         ) as bought
  from cohort c left join visits e on e.user_id = c.id
), counts as (
  select arm, count(*) as signups, count(*) filter (where exposed) as exposed,
    count(*) filter (where age >= interval '24 hours') as bet_n,
    count(*) filter (where age >= interval '24 hours' and bought) as bettors,
    count(*) filter (where age >= interval '48 hours') as d1_n,
    count(*) filter (where age >= interval '48 hours' and d1) as d1_returns,
    count(*) filter (where age >= interval '192 hours') as d7_n,
    count(*) filter (where age >= interval '192 hours' and d7) as d7_returns
  from outcomes group by arm
)
select arm, signups, exposed, bet_n, bettors,
       round(100.0 * bettors / nullif(bet_n,0),2) as first_bet_pct,
       d1_n, d1_returns, round(100.0 * d1_returns / nullif(d1_n,0),2) as d1_pct,
       d7_n, d7_returns, round(100.0 * d7_returns / nullif(d7_n,0),2) as d7_pct
from counts order by arm;
