import { LOAN_CHEST_AGE_MS } from 'common/learn-steps'
import { BANNED_TRADING_USER_IDS } from 'common/envs/constants'
import {
  STARTER_MIN_TRADE_AMOUNT,
  STARTER_QUESTION_MIN_TRADERS,
  STARTER_TRADE_STAT_KEYS,
  STARTER_TROPHIES_START_TIME,
  StarterStats,
  getStarterStatCap,
} from 'common/trophies'
import { EPSILON } from 'common/util/math'
import {
  STREAK_AND_LEAGUE_STATS_QUERY,
  StreakAndLeagueStatsRow,
  getStreakAndLeagueStats,
} from 'shared/streak-and-league-stats'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { TROPHY_PERSON_FILTER_AS_OF } from 'shared/supabase/trophy-eligibility'

// The bet stats read the account's first bets only, which keeps the cost flat
// for an account with a long history: each bet is a heap read, and 5,000 cold
// reads took 6 s on prod (22 Nov 2026).
//
// The limit counts the bets and orders the account placed, not rows. One
// purchase in a market whose answers sum to one writes a row per answer (the
// arbitrage legs, saved as redemptions), so a row limit ran out after 10 to 20
// trades in a 30-answer market. The highest thresholds are 50 markets, 25
// trades and 10 days: 500 bets leave room for 10 per market, or 50 a day.
// API bets and bets in other currencies are placed bets too: they use up the
// limit without counting.
export const STARTER_STATS_BET_LIMIT = 500
// Rows read to find those bets, redemptions included. The rows of one purchase
// are written together and mostly share a heap page, so this costs far less
// than as many separate bets.
export const STARTER_STATS_ROW_LIMIT = 3000

type StarterTradeStats = Pick<
  StarterStats,
  (typeof STARTER_TRADE_STAT_KEYS)[number]
>
const cappedTradeStats = Object.fromEntries(
  STARTER_TRADE_STAT_KEYS.map((key) => [key, getStarterStatCap(key)])
) as StarterTradeStats

// Even 500 counted trades can't skip the wait for Days Active (Tod, 19 Dec).
// The one-off autoclaim uses the same cutoffs as the profile and claims.
export const LONG_HISTORY_STARTER_USERS = `
  from users u
  left join user_stats s on s.user_id = u.id
  left join user_stats_baseline b on b.user_id = u.id
  where coalesce(s.trades, 0) + coalesce(b.trades, 0) >= ${STARTER_STATS_BET_LIMIT}
    and u.created_time <= now() - ${cappedTradeStats.starterDays} * interval '1 day'`

type StarterBetStatsRow = {
  trades: number
  markets: number
  days: number
  sells: number
  limit_orders: number
}

// From the account's first bets (see STARTER_TRADE_STAT_KEYS), not via the API and
// in mana markets. A market-day counts as a trade when its buys add up to M10
// or more, and as a sale when its sells do. A purchase split across answers
// adds up; redemptions don't count, nor do the sell legs that redeem a full
// set automatically (isAutoRedemption, as for the Trades Placed count). A
// limit order counts as a trade on the day it was placed, once its fills
// reach M10, and as a limit order once any of it fills: unfilled orders count
// for nothing (Tod, 29 Nov). A fill updates the order row's amount.
const STARTER_BET_STATS_QUERY = `
  with first_rows as (
    select b.bet_id, b.contract_id, b.amount, b.created_time, b.is_redemption,
      b.is_api, b.data
    from contract_bets b
    where b.user_id = $[userId]
    order by b.created_time, b.bet_id
    limit $[rowLimit]
  ),
  first_bets as (
    select r.contract_id, r.amount, r.created_time, r.is_api, r.data
    from first_rows r
    where not coalesce(r.is_redemption, false)
      and (r.data->>'isAutoRedemption') is distinct from 'true'
    order by r.created_time, r.bet_id
    limit $[betLimit]
  ),
  mana_bets as (
    select
      fb.contract_id,
      fb.amount,
      (fb.created_time at time zone 'America/Los_Angeles')::date as day,
      -- A slippage-protected buy is sent as a silent limit order that
      -- expires within a second; it is not a limit order to the trader.
      (fb.data->>'limitProb') is not null
        and not coalesce((fb.data->>'silent')::boolean, false) as is_limit_order
    from first_bets fb
    join contracts c on c.id = fb.contract_id
    where c.token = 'MANA' and not coalesce(fb.is_api, false)
  ),
  market_days as (
    select
      contract_id,
      day,
      coalesce(sum(amount) filter (where amount > 0), 0) as bought,
      coalesce(-sum(amount) filter (where amount < 0), 0) as sold
    from mana_bets
    group by 1, 2
  )
  -- Amounts are floats: legs of a split M10 purchase or sale can sum to
  -- 9.99999999999999.
  select
    (count(*) filter (where bought >= $[minAmount] - 1e-6))::int as trades,
    (count(distinct contract_id) filter (where bought >= $[minAmount] - 1e-6))::int as markets,
    (count(distinct day) filter (where bought >= $[minAmount] - 1e-6))::int as days,
    (count(*) filter (where sold >= $[minAmount] - 1e-6))::int as sells,
    (
      select count(*) from mana_bets
      where is_limit_order and amount > 0
    )::int as limit_orders
  from market_days`

type StarterAccountStatsRow = {
  views: number
  wins: number
  topics: number
  quests_opened: boolean
  chest_locked: boolean
  chest_viewed: boolean
  push_enabled: boolean
  popular_markets: number
  referrals: number
  paid_months: number
}

// A tier change credits the unused time and starts a new paid period, even
// when the credit covers the whole price. Stop at the next start or the paid
// end, whichever comes first. Grants extend entitlements, never these periods.
const PAID_MONTHS_QUERY = `
  select case when count(*) = 0 then 0 else greatest(1, round(
    extract(epoch from sum(least(period_end, next_start) - period_start))
    / extract(epoch from interval '30 days')
  )::int) end as paid_months
  from (
    select period_start, period_end,
      lead(period_start, 1, period_end) over (
        order by period_start, created_time, id
      ) as next_start
    from membership_payments
    where user_id = $[userId] and status = 'paid'
  ) periods`

// From the account. Only paid months count past the top milestone here.
// Every part reads only this user's rows through an index:
// - views: markets whose page it opened. user_contract_views_user_contract_ts
//   holds both timestamps, so this reads the index only. Opening a boosted
//   market records a promoted view instead of a page view, so those count
//   too. No card sends promoted views today (promotedData is never passed),
//   so a promoted view is always an opened market.
// - wins: unique_user_contract_answer (the user's summary rows), then
//   contracts_pkey. The same rule as resolvedProfitableMarkets in
//   get-user-achievements, less the account's own markets (and any market
//   with no creator on record).
// - topics: group_members_member_id_idx
// - push_enabled: private_users_pkey. Only a token in the format the push
//   sender accepts (Expo.isExpoPushToken) counts, so any other string sent to
//   set-push-token earns nothing (Tod, 17 Dec). The bonus older accounts were
//   paid (txns_category_to_id) counts too, since a sign-out removes the token
// - popular_markets: contracts_creator_id. The Markets Created rule with a
//   lower bar.
// - referrals: user_referrals_idx. Only Bring a Friend has a launch cutoff.
// - paid_months: membership_payments_user_end covers both payment rails.
const STARTER_ACCOUNT_STATS_QUERY = `
  select
    (
      select count(*) from (
        select 1 from user_contract_views ucv
        where ucv.user_id = $[userId]
          and (ucv.last_page_view_ts is not null
            or ucv.last_promoted_view_ts is not null)
        limit $[maxViews]
      ) viewed
    )::int as views,
    (
      select count(*) from (
        select 1
        from user_contract_metrics ucm
        join contracts c on c.id = ucm.contract_id
        where ucm.user_id = $[userId]
          -- The coalesce is the index's own expression, so the index skips
          -- the per-answer rows of multiple choice markets.
          and coalesce(ucm.answer_id, '') = ''
          and ucm.answer_id is null
          and ucm.profit > $[epsilon] and ucm.profit < 'Infinity'::numeric
          and c.token = 'MANA'
          and c.resolution is not null and c.resolution <> 'CANCEL'
          and not coalesce(c.deleted, false)
          and c.creator_id <> $[userId]
        limit $[maxWins]
      ) won
    )::int as wins,
    (
      select count(*) from (
        select 1 from group_members gm
        where gm.member_id = $[userId]
        limit $[maxTopics]
      ) followed
    )::int as topics,
    exists (select 1 from private_users pu where pu.id = $[userId]
      and pu.data->'learnSteps' ? 'quests') as quests_opened,
    exists (select 1 from users u where u.id = $[userId]
      and u.created_time > now() - $[chestAgeMs] * interval '1 millisecond') as chest_locked,
    exists (select 1 from private_users pu where pu.id = $[userId]
      and pu.data->'learnSteps' ? 'loan-chest') as chest_viewed,
    (
      exists (
        select 1 from private_users pu
        cross join lateral (select pu.data->>'pushToken' as token) push
        where pu.id = $[userId] and (
          push.token like 'ExponentPushToken[%]'
          or push.token like 'ExpoPushToken[%]'
          or push.token ~* '^[a-z0-9]{8}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{12}$'
        )
      )
      or exists (
        select 1 from txns t
        where t.category = 'PUSH_NOTIFICATION_BONUS' and t.to_id = $[userId]
      )
    ) as push_enabled,
    (
      select count(*) from (
        select 1 from contracts c
        where c.creator_id = $[userId]
          and c.token = 'MANA'
          and c.visibility = 'public'
          and not coalesce(c.deleted, false)
          and c.mechanism <> 'none'
          and c.unique_bettor_count >= $[minQuestionTraders]
        limit $[maxPopularMarkets]
      ) popular
    )::int as popular_markets,
    (
      select count(*) from (
        select 1 from users person
        where person.data->>'referredByUserId' = $[userId]
          and person.id <> $[userId]
          and ($[launchTime]::timestamptz is null or person.created_time >= $[launchTime])
          and ${TROPHY_PERSON_FILTER_AS_OF}
        limit $[maxReferrals]
      ) referred
    )::int as referrals,
    (${PAID_MONTHS_QUERY}) as paid_months`

// Every table the launch backfill and the 500-trade autoclaim read, including
// streak and league stats and the counted trades.
export const STARTER_STATS_TABLES = [
  'contract_bets',
  'contracts',
  'user_stats',
  'user_stats_baseline',
  'user_contract_views',
  'user_contract_metrics',
  'group_members',
  'private_users',
  'membership_payments',
  'txns',
  'users',
  'user_bans',
  'leagues',
  'leagues_season_end_times',
] as const

// The launch backfill marks an account done whatever the stats say, so a
// connection that row security filters (user_contract_views, for one, shows a
// reader only its own rows) would see nothing, record nothing, and leave every
// later prize payable. Refuse it before anything is written.
export async function assertStarterStatsReadable(
  pg: Pick<SupabaseDirectClient, 'manyOrNone'>
) {
  const filtered = await pg.manyOrNone<{ name: string }>(
    `select t as name from unnest($1::text[]) t
     where to_regclass(t) is not null and row_security_active(t)`,
    [STARTER_STATS_TABLES]
  )
  if (filtered.length)
    throw new Error(
      `Row security hides rows of ${filtered
        .map((r) => r.name)
        .join(
          ', '
        )} from this connection. Use a role that sees every row (the table owner, or one with bypassrls).`
    )
}

// A count from the database, or 0 if it is missing or not a finite number.
const toCount = (value: number | null | undefined) => {
  const count = Number(value ?? 0)
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
}

// Visitors to a claimed Member trophy need only this single count.
export async function getPaidMembershipMonths(
  pg: Pick<SupabaseDirectClient, 'one'>,
  userId: string
) {
  const { paid_months } = await pg.one<{ paid_months: number }>(
    PAID_MONTHS_QUERY,
    { userId }
  )
  return toCount(paid_months)
}

type StatsSource = Pick<SupabaseDirectClient, 'one'>

export async function getStarterBetStats(
  pg: StatsSource,
  userId: string
): Promise<StarterTradeStats> {
  const bets = await pg.one<StarterBetStatsRow>(STARTER_BET_STATS_QUERY, {
    userId,
    rowLimit: STARTER_STATS_ROW_LIMIT,
    betLimit: STARTER_STATS_BET_LIMIT,
    minAmount: STARTER_MIN_TRADE_AMOUNT,
  })
  return {
    starterTrades: toCount(bets.trades),
    starterMarkets: toCount(bets.markets),
    starterDays: toCount(bets.days),
    starterSells: toCount(bets.sells),
    starterLimitOrders: toCount(bets.limit_orders),
  }
}

const accountParams = (userId: string, asOf: Date | null) => ({
  userId,
  asOf,
  launchTime:
    STARTER_TROPHIES_START_TIME === null
      ? null
      : new Date(STARTER_TROPHIES_START_TIME),
  epsilon: EPSILON,
  bannedTradingIds: BANNED_TRADING_USER_IDS,
  minQuestionTraders: STARTER_QUESTION_MIN_TRADERS,
  chestAgeMs: LOAN_CHEST_AGE_MS,
  maxViews: getStarterStatCap('starterViews'),
  maxWins: getStarterStatCap('starterWins'),
  maxTopics: getStarterStatCap('topicsFollowed'),
  maxPopularMarkets: getStarterStatCap('starterPopularMarkets'),
  maxReferrals: getStarterStatCap('starterReferrals'),
})

export async function getStarterStats(
  pg: StatsSource,
  userId: string,
  asOf: Date | null = null
) {
  return (await getStarterStatsWithTracking(pg, userId, asOf)).stats
}

// Skip the slow bet read for older accounts with 500 counted trades.
// The caps unlock claims. The owner sees Done in place of a count.
export async function getStarterStatsWithTracking(
  pg: StatsSource,
  userId: string,
  asOf: Date | null = null
) {
  const { untracked } = await pg.one<{ untracked: boolean }>(
    `select exists (select 1 ${LONG_HISTORY_STARTER_USERS} and u.id = $1) as untracked`,
    [userId]
  )
  const bets = untracked
    ? cappedTradeStats
    : await getStarterBetStats(pg, userId)
  const account = await pg.one<StarterAccountStatsRow>(
    STARTER_ACCOUNT_STATS_QUERY,
    accountParams(userId, asOf)
  )
  return {
    stats: toStarterStats(bets, account),
    tradeStatsUntracked: untracked,
  }
}

// Include the held ladders in the same round trip as the starter account
// stats. Even on a launch copy the database clock advances, so pin asOf.
export async function getLaunchTrophyStats(
  pg: StatsSource,
  userId: string,
  launchTime: Date
) {
  // Independent reads: on a pool they run side by side.
  const [bets, account] = await Promise.all([
    getStarterBetStats(pg, userId),
    pg.one<StarterAccountStatsRow & StreakAndLeagueStatsRow>(
      `select * from (${STARTER_ACCOUNT_STATS_QUERY}) starter
       cross join (${STREAK_AND_LEAGUE_STATS_QUERY}) streak_and_leagues`,
      accountParams(userId, launchTime)
    ),
  ])
  return {
    ...toStarterStats(bets, account),
    ...getStreakAndLeagueStats(account),
  }
}

function toStarterStats(
  bets: StarterTradeStats,
  account: StarterAccountStatsRow
): StarterStats {
  return {
    ...bets,
    starterViews: toCount(account.views),
    starterWins: toCount(account.wins),
    topicsFollowed: toCount(account.topics),
    pushEnabled: account.push_enabled ? 1 : 0,
    starterPopularMarkets: toCount(account.popular_markets),
    starterReferrals: toCount(account.referrals),
    questsOpened: account.quests_opened ? 1 : 0,
    ...(account.chest_locked
      ? {}
      : { loanChestViewed: account.chest_viewed ? 1 : 0 }),
    paidMembership: toCount(account.paid_months),
  }
}
