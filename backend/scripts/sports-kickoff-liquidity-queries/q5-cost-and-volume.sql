-- Q5. Cost and volume for a named set of resolved games. $2 holds their
-- contract ids, fixed in the pilot plan before any number is read (§5).
-- Cost is what @ManifoldSports put in, less what it got back, net of
-- resolution payouts later undone (CONTRACT_UNDO_RESOLUTION_PAYOUT). Volume
-- is attributed by fill time: a limit order's fills keep its row's
-- created_time, so each fill counts at its own timestamp, and a bet with no
-- fills recorded counts at its row's time.
with m as (
  select c.id,
         c.data ->> 'sportsLeague' as league,
         (c.data ->> 'sportsStartTimestamp')::timestamptz as kickoff
  from contracts c
  where c.id = any($2)
    and c.creator_id = $1
    and c.resolution is not null
)
select m.league,
       count(*) as games,
       round(avg(f.put_in - f.got_back)) as avg_house_cost,
       round(avg(v.pregame)) as avg_pregame_bet,
       round(avg(v.last_4h)) as avg_last_4h_bet,
       round(avg(v.in_play)) as avg_in_play_bet,
       round(avg(v.pregame_traders), 1) as avg_pregame_traders,
       round(avg(v.last_4h_traders), 1) as avg_last_4h_traders,
       round(avg(v.traders), 1) as avg_traders
from m
cross join lateral (
  select coalesce(sum(t.amount) filter (
           where t.to_id = m.id and t.category in ('CREATE_CONTRACT_ANTE', 'ADD_SUBSIDY')
         ), 0) as put_in,
         coalesce(sum(t.amount) filter (
           where t.from_id = m.id and t.category in ('CONTRACT_RESOLUTION_PAYOUT', 'REMOVE_SUBSIDY')
         ), 0)
         - coalesce(sum(t.amount) filter (
           where t.to_id = m.id and t.category = 'CONTRACT_UNDO_RESOLUTION_PAYOUT'
         ), 0) as got_back
  from txns t
  where (t.to_id = m.id and t.from_id = $1
         and t.category in ('CREATE_CONTRACT_ANTE', 'ADD_SUBSIDY', 'CONTRACT_UNDO_RESOLUTION_PAYOUT'))
     or (t.from_id = m.id and t.to_id = $1
         and t.category in ('CONTRACT_RESOLUTION_PAYOUT', 'REMOVE_SUBSIDY'))
) f
cross join lateral (
  select coalesce(sum(abs(x.amount)) filter (where x.at < m.kickoff), 0) as pregame,
         coalesce(sum(abs(x.amount)) filter (
           where x.at >= m.kickoff - interval '4 hours' and x.at < m.kickoff
         ), 0) as last_4h,
         coalesce(sum(abs(x.amount)) filter (where x.at >= m.kickoff), 0) as in_play,
         -- People who traded: a fill of some amount, before kickoff, in its
         -- last four hours, and over the whole game.
         count(distinct x.user_id) filter (
           where x.amount <> 0 and x.at < m.kickoff) as pregame_traders,
         count(distinct x.user_id) filter (
           where x.amount <> 0 and x.at >= m.kickoff - interval '4 hours'
             and x.at < m.kickoff) as last_4h_traders,
         count(distinct x.user_id) filter (where x.amount <> 0) as traders
  from contract_bets b
  cross join lateral (
    select b.user_id,
           (fl ->> 'amount')::numeric as amount,
           to_timestamp((fl ->> 'timestamp')::double precision / 1000) as at
    from jsonb_array_elements(
      case when jsonb_typeof(b.data -> 'fills') = 'array'
             and jsonb_array_length(b.data -> 'fills') > 0
           then b.data -> 'fills'
           else jsonb_build_array(jsonb_build_object(
             'amount', b.amount,
             'timestamp', extract(epoch from b.created_time) * 1000))
      end
    ) fl
  ) x
  where b.contract_id = m.id
    and not coalesce(b.is_redemption, false)
) v
group by m.league
order by games desc;
