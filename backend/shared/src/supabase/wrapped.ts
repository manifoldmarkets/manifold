import { EPSILON } from 'common/util/math'
import {
  tradingCalendar,
  wrappedPeriod,
  WrappedStats,
  WrappedMatch,
  WRAPPED_TIME_ZONE,
} from 'common/wrapped'
import { peerColumns, peerCtes, peerFilters } from './wrapped-peers'

export type StoredWrappedStats = WrappedStats<WrappedMatch>

// Decimal accumulators stay in Postgres numeric precision between refreshes.
// Never expose this state (which includes contract and bet IDs) to the client.
export type WrappedState = {
  positions: Record<string, { yes: boolean; won: boolean }>
  daily: Record<string, number>
  markets: Record<string, number>
  volume: string
  bonuses: { streak: string; creator: string; referral: string }
  picks: { total: number; correct: number; probability: string }
  best: { contract_id: string; profit: string } | null
  worst: { contract_id: string; profit: string } | null
  longshot: {
    contract_id: string
    price: string
    side: string
    created_time: string
    bet_id: string
  } | null
}

export type WrappedResult = { stats: StoredWrappedStats; state: WrappedState }
export type WrappedRow = Omit<
  StoredWrappedStats,
  'year' | 'end' | keyof ReturnType<typeof tradingCalendar>
> & { state: WrappedState }

export function wrappedQuery(
  user: string,
  year: number,
  now: number,
  prior?: WrappedResult
) {
  const period = wrappedPeriod(year, now)
  const from = prior
    ? wrappedPeriod(year, Date.parse(prior.stats.end))
    : undefined
  return {
    sql: prior ? DELTA_QUERY : FULL_QUERY,
    params: {
      user,
      ...period,
      ...peerFilters,
      zone: WRAPPED_TIME_ZONE,
      epsilon: EPSILON,
      since: from?.end ?? period.start,
      previousSince: from?.previousEnd ?? period.previousStart,
      state: prior?.state ?? {},
      stats: prior?.stats ?? {},
    },
  }
}

export function wrappedResult(
  { state, ...row }: WrappedRow,
  year: number,
  end: string
): WrappedResult {
  const days = Object.keys(state.daily)
    .sort()
    .map((day) => ({ day, trades: state.daily[day] }))
  const stats = { ...row, year, end, ...tradingCalendar(days) }
  for (const value of [
    stats.volume,
    stats.portfolioChange,
    stats.bonuses?.total,
    stats.best?.profit,
    stats.worst?.profit,
    stats.longshot?.price,
    stats.league?.score,
  ]) {
    if (value != null && !Number.isFinite(value))
      throw new Error('Invalid Wrapped amount')
  }
  return { stats, state }
}

const BET_FILTER = `b.is_api is not true and b.is_redemption is not true
    and b.amount <> 0 and abs(b.amount) < 'Infinity'::numeric
    and (b.data->>'isAutoRedemption') is distinct from 'true'`
const MARKET_FILTER = `c.token = 'MANA' and c.visibility = 'public' and c.deleted is not true`

// Full calculations read the user's trades and whole-market metrics once.
const FULL_SOURCES = `
settled as materialized (
  select m.contract_id, m.profit, m.total_shares_yes, m.total_shares_no, c.outcome_type, c.resolution
  from user_contract_metrics m join contracts c on c.id = m.contract_id
  where m.user_id = $[user] and m.answer_id is null
    and c.resolution_time >= $[since] and c.resolution_time < $[end]
    and c.resolution <> 'CANCEL' and ${MARKET_FILTER}
),
buys as (
  select * from trades
  where resolution_time >= created_time and resolution_time < $[end]
    and amount > 0 and outcome_type = 'BINARY' and outcome in ('YES','NO')
    and resolution in ('YES','NO')
)`

// Drive refreshes from contracts_resolution_time. Keep each correlated lookup
// bounded to one contract, even for accounts with years of metrics. A resolution
// can score a buy placed months before the watermark. Reversing or changing a
// previous resolution requires a version bump, not a negative delta.
const DELTA_SOURCES = `
resolved as materialized (
  select c.id, c.outcome_type, c.resolution, c.resolution_time
  from contracts c
  where c.resolution_time >= $[since] and c.resolution_time < $[end]
    and c.resolution <> 'CANCEL' and ${MARKET_FILTER}
),
settled as materialized (
  select c.id as contract_id, m.profit, m.total_shares_yes, m.total_shares_no, c.outcome_type, c.resolution
  from resolved c cross join lateral (
    select profit, total_shares_yes, total_shares_no from user_contract_metrics
    where user_id = $[user] and contract_id = c.id
      and coalesce(answer_id, '') = '' and answer_id is null
    limit 1
  ) m
),
buys as materialized (
  select c.id as contract_id, c.resolution, b.*
  from resolved c cross join counts
  cross join lateral (
    select b.created_time, b.bet_id, b.amount, b.shares, b.outcome, b.prob_before
    from contract_bets b
    where b.contract_id = c.id and b.user_id = $[user]
      and b.created_time >= $[start] and b.created_time <= c.resolution_time
      and b.amount > 0 and b.outcome in ('YES', 'NO') and ${BET_FILTER}
    offset 0
  ) b
  where c.outcome_type = 'BINARY' and c.resolution in ('YES','NO')
    and counts.markets ? c.id
)`

// The two paths share the merge and all definitions. Only fixed SQL fragments
// change. A full run starts with empty state and the beginning of the year.
function query(sources: string) {
  return `
with prior as materialized (
  select $[state:json]::jsonb as state, $[stats:json]::jsonb as stats
),
trades as materialized (
  select b.contract_id, (b.created_time at time zone $[zone])::date as day,
    b.created_time, b.bet_id, b.amount, b.shares, b.outcome, b.prob_before,
    c.outcome_type, c.resolution, c.resolution_time
  from contract_bets b join contracts c on c.id = b.contract_id
  where b.user_id = $[user] and b.created_time >= $[since] and b.created_time < $[end]
    and ${BET_FILTER} and ${MARKET_FILTER}
),
previous as (
  select count(*) as trades
  from contract_bets b join contracts c on c.id = b.contract_id
  where b.user_id = $[user] and b.created_time >= $[previousSince] and b.created_time < $[previousEnd]
    and ${BET_FILTER} and ${MARKET_FILTER}
),
daily as (
  select day, count(*) as trades from trades group by day
),
by_market as (
  select contract_id, count(*) as trades from trades group by contract_id
),
counts as materialized (
  select coalesce(state->'daily','{}') || coalesce((
    select jsonb_object_agg(day, trades + coalesce((state->'daily'->>day::text)::bigint,0))
    from daily), '{}') as daily,
    coalesce(state->'markets','{}') || coalesce((
    select jsonb_object_agg(contract_id, trades + coalesce((state->'markets'->>contract_id)::bigint,0))
    from by_market), '{}') as markets,
    exists(select from by_market where not coalesce(state->'markets' ? contract_id,false)) as added
  from prior
),
favorite as (
  select key as contract_id, value::bigint as trades
  from counts, jsonb_each_text(counts.markets)
  order by trades desc, contract_id limit 1
),
topics as (
  select g.name, count(*) as markets from counts, jsonb_object_keys(counts.markets) b(contract_id)
  join group_contracts gc using (contract_id) join groups g on gc.group_id = g.id
  group by g.id, g.name order by markets desc, g.name, g.id limit 3
),
${sources},
${peerCtes},
first_buys as (
  select distinct on (contract_id) outcome = resolution as correct,
    case when outcome = 'YES' then prob_before else 1 - prob_before end as probability
  from buys order by contract_id, created_time, bet_id
),
picks as (
  select total + coalesce((state#>>'{picks,total}')::bigint,0) as total,
    correct + coalesce((state#>>'{picks,correct}')::bigint,0) as correct,
    probability + coalesce((state#>>'{picks,probability}')::numeric,0) as probability
  from prior, (
    select count(*) as total, count(*) filter (where correct) as correct,
      coalesce(sum(probability),0) as probability
    from first_buys where probability between 0 and 1
  ) fresh
),
results as materialized (
  select * from settled
  where abs(profit) > $[epsilon] and abs(profit) < 'Infinity'::numeric
),
best as (
  select contract_id, profit from (
    select contract_id, profit from results where profit > 0
    union all
    select state#>>'{best,contract_id}', (state#>>'{best,profit}')::numeric from prior
  ) candidates where profit is not null order by profit desc, contract_id limit 1
),
worst as (
  select contract_id, profit from (
    select contract_id, profit from results where profit < 0
    union all
    select state#>>'{worst,contract_id}', (state#>>'{worst,profit}')::numeric from prior
  ) candidates where profit is not null order by profit, contract_id limit 1
),
-- Build the winners once rather than joining each buy to every settled market.
longshot as (
  select * from (
    select contract_id, amount / nullif(shares, 0) as price, outcome as side,
      created_time, bet_id
    from buys
    where shares < 'Infinity'::numeric and shares > amount * 2
      and (select jsonb_object_agg(contract_id, resolution) from results
           where outcome_type = 'BINARY' and profit > 0) ->> contract_id = outcome
    union all
    select state#>>'{longshot,contract_id}', (state#>>'{longshot,price}')::numeric,
      state#>>'{longshot,side}', (state#>>'{longshot,created_time}')::timestamptz,
      state#>>'{longshot,bet_id}' from prior
  ) candidates where price is not null order by price, created_time, bet_id limit 1
),
bonuses as (
  select streak + coalesce((state#>>'{bonuses,streak}')::numeric,0) as streak,
    creator + coalesce((state#>>'{bonuses,creator}')::numeric,0) as creator,
    referral + coalesce((state#>>'{bonuses,referral}')::numeric,0) as referral,
    payments + coalesce((stats#>>'{bonuses,payments}')::bigint,0) as payments
  from prior, (
    select coalesce(sum(amount) filter (where category = 'BETTING_STREAK_BONUS'), 0) as streak,
      coalesce(sum(amount) filter (where category = 'UNIQUE_BETTOR_BONUS'), 0) as creator,
      coalesce(sum(amount) filter (where category = 'REFERRAL'), 0) as referral,
      count(*) as payments
    from txns where to_id = $[user] and to_type = 'USER' and from_type = 'BANK'
      and token = 'M$' and category in ('BETTING_STREAK_BONUS', 'UNIQUE_BETTOR_BONUS', 'REFERRAL')
      and amount > 0 and amount < 'Infinity'::numeric
      and created_time >= $[since] and created_time < $[end]
  ) payments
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
    'contractId', c.id, 'question', c.question, 'slug', c.slug, 'creatorUsername', u.username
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
    (select coalesce(profit, balance + spice_balance + investment_value - total_deposits)
      from user_portfolio_history where user_id = $[user]
      and ts < ($[end]::timestamptz at time zone 'UTC')
      order by ts desc limit 1) -
    case when (select created_time from users where id = $[user]) >= $[start] then 0
    else (select coalesce(profit, balance + spice_balance + investment_value - total_deposits)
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
select ${peerColumns}, previous.trades + coalesce((stats->>'previousTrades')::bigint,0) as "previousTrades",
  comments.*, (totals.volume + coalesce((state->>'volume')::numeric,0))::float8 as volume,
  yes + coalesce((stats->>'yes')::bigint,0) as yes,
  no + coalesce((stats->>'no')::bigint,0) as no,
  against + coalesce((stats->>'against')::bigint,0) as against,
  jsonb_build_object(
    'daily', counts.daily, 'markets', counts.markets, 'positions', positions.markets,
    'volume', (totals.volume + coalesce((state->>'volume')::numeric,0))::text,
    'bonuses', jsonb_build_object('streak', bonuses.streak::text, 'creator', bonuses.creator::text, 'referral', bonuses.referral::text),
    'picks', jsonb_build_object('total', picks.total, 'correct', picks.correct, 'probability', picks.probability::text),
    'best', (select jsonb_build_object('contract_id', contract_id, 'profit', profit::text) from best),
    'worst', (select jsonb_build_object('contract_id', contract_id, 'profit', profit::text) from worst),
    'longshot', (select to_jsonb(l) || jsonb_build_object('price', price::text) from longshot l)
  ) as state,
  case when payments > 0 then to_jsonb(bonuses) ||
    jsonb_build_object('total', bonuses.streak + bonuses.creator + bonuses.referral) end as bonuses,
  case when picks.total > 0 then jsonb_build_object('total', picks.total, 'correct', picks.correct,
    'expected', picks.probability / picks.total) end as picks,
  (select count(*) from jsonb_object_keys(counts.markets)) as markets,
  (select market || jsonb_build_object('trades', trades) from favorite join details using (contract_id)) as favorite,
  case when counts.added then coalesce((select jsonb_agg(topics order by markets desc, name) from topics), '[]')
    else coalesce(stats->'topics', '[]') end as topics,
  case when abs(marks.delta) < 'Infinity'::numeric then marks.delta::float8 end as "portfolioChange",
  coalesce((stats->>'wins')::bigint,0) + (select count(*) from results where profit > 0) as wins,
  coalesce((stats->>'losses')::bigint,0) + (select count(*) from results where profit < 0) as losses,
  case when (select contract_id from best) = state#>>'{best,contract_id}' then stats->'best'
  else (select market || jsonb_build_object('profit', b.profit) || peers.ranking
    from best b join details using (contract_id)
    cross join lateral (
      select jsonb_build_object('total', count(*),
        'rank', 1 + count(*) filter (where m.profit > b.profit)) as ranking
      from user_contract_metrics m where m.contract_id = b.contract_id
        and m.answer_id is null and abs(m.profit) < 'Infinity'::numeric
    ) peers) end as best,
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
from prior, counts, positions, picks, bonuses, previous, comments, marks, (
  select coalesce(sum(abs(amount)), 0) as volume,
    count(*) filter (where amount > 0 and outcome = 'YES') as yes,
    count(*) filter (where amount > 0 and outcome = 'NO') as no,
    count(*) filter (where amount > 0 and prob_before between 0 and 1 and (
      (outcome = 'YES' and prob_before < 0.5) or (outcome = 'NO' and prob_before > 0.5)
    )) as against
  from trades
) totals`
}

const FULL_QUERY = query(FULL_SOURCES)
const DELTA_QUERY = query(DELTA_SOURCES)
