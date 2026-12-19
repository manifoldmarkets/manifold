import type { TradingDay, WrappedStats, tradingCalendar } from 'common/wrapped'

export type WrappedRow = Omit<
  WrappedStats,
  'year' | 'end' | keyof ReturnType<typeof tradingCalendar>
> & { daily: TradingDay[] }

const TRADE_FILTER = `b.is_api is not true and b.is_redemption is not true
    and b.amount <> 0 and abs(b.amount) < 'Infinity'::numeric
    and (b.data->>'isAutoRedemption') is distinct from 'true'
    and c.token = 'MANA' and c.visibility = 'public' and c.deleted is not true`

// A single statement gives every chapter the same snapshot. Raw bets stay in
// Postgres. In particular, only the signed-in account's bets are scanned, even
// for comparisons. Use order placement time for partially filled limit orders.
export const WRAPPED_QUERY = `
with trades as materialized (
  select b.contract_id, (b.created_time at time zone 'UTC')::date as day,
    b.created_time, b.bet_id, b.amount, b.shares, b.outcome, b.prob_before,
    c.outcome_type, c.resolution, c.resolution_time
  from contract_bets b join contracts c on c.id = b.contract_id
  where b.user_id = $[user] and b.created_time >= $[start] and b.created_time < $[end]
    and ${TRADE_FILTER}
),
previous as (
  select count(*) as "previousTrades"
  from contract_bets b join contracts c on c.id = b.contract_id
  where b.user_id = $[user] and b.created_time >= $[previousStart] and b.created_time < $[previousEnd]
    and ${TRADE_FILTER}
),
-- Pick once per binary market, irrespective of later sales or realized P&L.
-- A NO buyer's implied probability is 1-p, not the quoted YES probability.
first_buys as (
  select distinct on (contract_id) outcome = resolution as correct,
    case when outcome = 'YES' then prob_before else 1 - prob_before end as probability
  from trades
  where amount > 0 and outcome_type = 'BINARY' and outcome in ('YES', 'NO')
    and resolution in ('YES', 'NO') and resolution_time >= created_time and resolution_time < $[end]
  order by contract_id, created_time, bet_id
),
daily as (
  select day, count(*) as trades from trades group by day
),
by_market as (
  select contract_id, count(*) as trades from trades group by contract_id
),
favorite as (
  select * from by_market order by trades desc, contract_id limit 1
),
topics as (
  select g.name, count(*) as markets from by_market b
  join group_contracts gc using (contract_id) join groups g on gc.group_id = g.id
  group by g.id, g.name order by markets desc, g.name, g.id limit 3
),
-- Null answer_id is the whole-market rollup, including for multiple choice.
-- These are lifetime results on markets that settled during the selected year.
settled as materialized (
  select m.contract_id, m.profit, c.outcome_type, c.resolution
  from user_contract_metrics m join contracts c on c.id = m.contract_id
  where m.user_id = $[user] and m.answer_id is null
    and c.resolution_time >= $[start] and c.resolution_time < $[end]
    and c.resolution <> 'CANCEL' and c.token = 'MANA'
    and c.visibility = 'public' and c.deleted is not true
    and abs(m.profit) > $[epsilon] and abs(m.profit) < 'Infinity'::numeric
),
best as (
  select * from settled where profit > 0 order by profit desc, contract_id limit 1
),
worst as (
  select * from settled where profit < 0 order by profit, contract_id limit 1
),
-- Price paid per share, not the quoted midpoint or a claim the position was held.
longshot as (
  select t.contract_id, t.amount / nullif(t.shares, 0) as price, t.outcome as side
  from trades t join settled s using (contract_id)
  where s.outcome_type = 'BINARY' and s.resolution = t.outcome and s.profit > 0
    and t.outcome in ('YES', 'NO') and t.amount > 0 and t.shares < 'Infinity'::numeric
    and t.shares > t.amount * 2
  order by price, t.created_time, t.bet_id limit 1
),
creations as (
  select id as contract_id, unique_bettor_count as traders from contracts
  where creator_id = $[user] and created_time >= $[start] and created_time < $[end]
    and visibility = 'public' and deleted is not true and token = 'MANA'
),
biggest as (
  select * from creations order by traders desc, contract_id limit 1
),
-- Only hydrate questions for the selected highlights, never ship contract blobs.
details as (
  select c.id as contract_id, jsonb_build_object(
    'question', c.question, 'slug', c.slug, 'creatorUsername', u.username
  ) as market
  from (
    select contract_id from favorite union select contract_id from best
    union select contract_id from worst union select contract_id from longshot
    union select contract_id from biggest
  ) ids join contracts c on c.id = ids.contract_id join users u on c.creator_id = u.id
  where c.slug is not null and c.question is not null
),
-- Portfolio history uses UTC timestamps without a zone. Carry the last
-- pre-year mark forward. Only new accounts have a known zero starting P&L.
marks as (
  select
    (select balance + investment_value - total_deposits
      from user_portfolio_history where user_id = $[user]
      and ts < ($[end]::timestamptz at time zone 'UTC')
      order by ts desc limit 1) -
    case when (select created_time from users where id = $[user]) >= $[start] then 0
    else (select balance + investment_value - total_deposits
      from user_portfolio_history where user_id = $[user]
      and ts < ($[start]::timestamptz at time zone 'UTC')
      order by ts desc limit 1) end as delta
),
season as (
  select l.season, l.mana_earned as score, count(*) over () as seasons
  from leagues l join leagues_season_end_times e using (season)
  where l.user_id = $[user] and e.status = 'complete'
    and e.end_time >= $[start] and e.end_time < $[end]
    and abs(l.mana_earned) < 'Infinity'::numeric
  order by score desc, l.season limit 1
),
comments as (
  select count(*) as comments, coalesce(sum(cc.likes), 0) as "likesReceived"
  from contract_comments cc join contracts c on c.id = cc.contract_id
  where cc.user_id = $[user] and cc.created_time >= $[start] and cc.created_time < $[end]
    and c.visibility = 'public' and c.deleted is not true and cc.visibility = 'public'
    and cc.data->>'deleted' is distinct from 'true' and cc.data->>'hidden' is distinct from 'true'
)
select previous.*, comments.*, totals.*,
  (select jsonb_build_object(
      'streak', coalesce(sum(amount) filter (where category = 'BETTING_STREAK_BONUS'), 0),
      'creator', coalesce(sum(amount) filter (where category = 'UNIQUE_BETTOR_BONUS'), 0),
      'referral', coalesce(sum(amount) filter (where category = 'REFERRAL'), 0),
      'payments', count(*), 'total', sum(amount))
    from txns where to_id = $[user] and to_type = 'USER' and from_type = 'BANK'
      and token = 'M$' and category in ('BETTING_STREAK_BONUS', 'UNIQUE_BETTOR_BONUS', 'REFERRAL')
      and amount > 0 and amount < 'Infinity'::numeric
      and created_time >= $[start] and created_time < $[end]
    having count(*) > 0) as bonuses,
  coalesce((select jsonb_agg(daily order by day) from daily), '[]') as daily,
  (select jsonb_build_object('total', count(*), 'correct', count(*) filter (where correct),
     'expected', avg(probability)) from first_buys where probability between 0 and 1
     having count(*) > 0) as picks,
  (select count(*) from by_market) as markets,
  (select market || jsonb_build_object('trades', trades) from favorite join details using (contract_id)) as favorite,
  coalesce((select jsonb_agg(topics order by markets desc, name) from topics), '[]') as topics,
  case when abs(marks.delta) < 'Infinity'::numeric then marks.delta end as "portfolioChange",
  (select count(*) from settled where profit > 0) as wins,
  (select count(*) from settled where profit < 0) as losses,
  (select market || jsonb_build_object('profit', b.profit) || peers.ranking
    from best b join details using (contract_id)
    cross join lateral (
      select jsonb_build_object('total', count(*),
        'rank', 1 + count(*) filter (where m.profit > b.profit)) as ranking
      from user_contract_metrics m where m.contract_id = b.contract_id
        and m.answer_id is null and abs(m.profit) < 'Infinity'::numeric
    ) peers) as best,
  (select market || jsonb_build_object('profit', profit) from worst join details using (contract_id)) as worst,
  (select market || jsonb_build_object('side', side, 'price', price) from longshot join details using (contract_id)) as longshot,
  (select to_jsonb(s) || peers.ranking from season s
    cross join lateral (
      select jsonb_build_object('total', count(*),
        'atOrAbove', count(*) filter (where l.mana_earned >= s.score),
        'rank', 1 + count(*) filter (where l.mana_earned > s.score)) as ranking
      from leagues l where l.season = s.season and abs(l.mana_earned) < 'Infinity'::numeric
    ) peers) as league,
  (select count(*) from creations) as created,
  (select market || jsonb_build_object('traders', traders) from biggest join details using (contract_id)) as "biggestCreation",
  (select count(*) from social_posts where user_id = $[user] and created_time >= $[start] and created_time < $[end]
    and deleted_time is null and hidden_time is null and market_comment_id is null and canonical_key is null) as posts,
  (select count(*) from user_reactions where user_id = $[user] and reaction_type = 'like'
    and created_time >= $[start] and created_time < $[end]) as "likesGiven",
  (select count(*) from user_follows where user_id = $[user]
    and created_time >= $[start] and created_time < $[end]) as follows,
  (select count(*) from contract_perp_events p join contracts c on c.id = p.contract_id
    where p.user_id = $[user] and p.ts >= $[start] and p.ts < $[end]
    and c.visibility = 'public' and c.deleted is not true and c.token = 'MANA'
    and p.event_type in ('open','add','close')
    and p.data->>'reason' is distinct from 'flip' and p.data->>'reason' is distinct from 'resolve-market') as "perpTrades"
from previous, comments, marks, (
  select coalesce(sum(abs(amount)), 0) as volume,
    count(*) filter (where amount > 0 and outcome = 'YES') as yes,
    count(*) filter (where amount > 0 and outcome = 'NO') as no,
    count(*) filter (where amount > 0 and prob_before between 0 and 1 and (
      (outcome = 'YES' and prob_before < 0.5) or (outcome = 'NO' and prob_before > 0.5)
    )) as against
  from trades
) totals`
