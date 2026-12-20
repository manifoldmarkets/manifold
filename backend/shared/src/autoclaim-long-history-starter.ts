import {
  STARTER_MIN_TRADE_AMOUNT,
  STARTER_TROPHIES_START_TIME,
  TROPHY_DEFINITIONS,
  TrophyMilestoneRef,
  isStarterTradeStat,
  starterTrophiesLaunched,
} from 'common/trophies'
import {
  LONG_HISTORY_STARTER_USERS,
  getStarterBetStats,
} from 'shared/starter-trophy-stats'
import { SupabaseDirectClient } from 'shared/supabase/init'

function getLaunchTime() {
  const start = STARTER_TROPHIES_START_TIME
  if (start === null || !starterTrophiesLaunched())
    throw new Error('Trophies have not launched yet.')
  return new Date(start)
}

// Include bots for consistency. Their claims never pay anyway.
const CANDIDATES = `
  select u.id ${LONG_HISTORY_STARTER_USERS}
    and u.created_time < $[launchTime]
    and (u.data->>'userDeleted') is distinct from 'true'`

export function getLongHistoryStarterCandidates(
  pg: SupabaseDirectClient,
  limit?: number
) {
  return pg.manyOrNone<{ id: string }>(
    `${CANDIDATES}
     order by (u.data->>'lastBetTime')::numeric desc nulls last, u.id
     limit $[limit]`,
    { launchTime: getLaunchTime(), limit: limit ?? null }
  )
}

// The first 500 bets can miss a sale or limit order made since launch.
// Read just that range on (user_id, created_time), with the same Pacific
// market-days, exclusions and tolerance as STARTER_BET_STATS_QUERY.
const POST_LAUNCH_TRADES = `
  with market_days as (
    select b.contract_id,
      (b.created_time at time zone 'America/Los_Angeles')::date as day,
      -sum(b.amount) filter (where b.amount < 0) as sold,
      bool_or(b.amount > 0 and (b.data->>'limitProb') is not null
        and not coalesce((b.data->>'silent')::boolean, false)) as filled
    from contract_bets b
    join contracts c on c.id = b.contract_id
    where b.user_id = $[userId] and b.created_time >= $[launchTime]
      and c.token = 'MANA' and not coalesce(b.is_api, false)
      and not coalesce(b.is_redemption, false)
      and (b.data->>'isAutoRedemption') is distinct from 'true'
    group by 1, 2
  )
  select exists (select 1 from market_days where sold >= $[minAmount] - 1e-6) as sold,
    exists (select 1 from market_days where filled) as filled`

// The launch backfill already recorded steps reached before launch. Leave
// steps the first 500 bets now show payable, including later fills. Beyond
// that window only orders placed and sales made since launch can qualify.
async function getMissingSteps(
  pg: Pick<SupabaseDirectClient, 'one'>,
  params: { userId: string; launchTime: Date }
) {
  const raw = await getStarterBetStats(pg, params.userId)
  const { sold, filled } = await pg.one<{ sold: boolean; filled: boolean }>(
    POST_LAUNCH_TRADES,
    { ...params, minAmount: STARTER_MIN_TRADE_AMOUNT }
  )
  return TROPHY_DEFINITIONS.flatMap(({ id, statKey, milestones }) => {
    if (!isStarterTradeStat(statKey)) return []
    if (statKey === 'starterSells' && sold) return []
    if (statKey === 'starterLimitOrders' && filled) return []
    return milestones
      .filter((m) => raw[statKey] < m.threshold)
      .map((m) => ({ trophy_id: id, milestone_id: m.id }))
  })
}

export async function autoclaimLongHistoryStarterTrophies(
  pg: SupabaseDirectClient,
  userId: string,
  apply: boolean
): Promise<TrophyMilestoneRef[]> {
  const params = { userId, launchTime: getLaunchTime() }
  const candidate = `${CANDIDATES} and u.id = $[userId]`
  if (!(await pg.oneOrNone(candidate, params))) return []

  // Skip complete accounts without locking and warm both reads for the rest.
  if (!(await getMissingSteps(pg, params)).length) return []

  return pg.tx(async (tx) => {
    // Limit both the wait for the user lock and each read while holding it.
    await tx.none("set local lock_timeout = '5s'")
    await tx.none("set local statement_timeout = '10s'")
    const locked = await tx.oneOrNone(
      `${candidate} for no key update of u`,
      params
    )
    if (!locked) return []

    // A sale or fill may have committed while we waited for the user lock.
    const missing = await getMissingSteps(tx, params)
    if (!missing.length) return []

    const rows = `jsonb_to_recordset($[missing:json]) as m(trophy_id text, milestone_id text)`
    if (!apply)
      return tx.manyOrNone<TrophyMilestoneRef>(
        `select trophy_id as "trophyId", milestone_id as "milestoneId"
         from ${rows}
         where not exists (
           select 1 from user_trophy_rewards r
           where r.user_id = $[userId] and r.trophy_id = m.trophy_id
             and r.milestone_id = m.milestone_id
         )`,
        { userId, missing }
      )

    // Only new receipts can add claims. A retry must never undo an admin
    // unclaim, which removes the badge but leaves the receipt in place.
    return tx.manyOrNone<TrophyMilestoneRef>(
      `with recorded as (
         insert into user_trophy_rewards (user_id, trophy_id, milestone_id, mana, freezes)
         select $[userId], trophy_id, milestone_id, 0, 0 from ${rows}
         on conflict (user_id, trophy_id, milestone_id) do nothing
         returning user_id, trophy_id, milestone_id
       ), claimed as (
         insert into user_trophy_milestones (user_id, trophy_id, milestone_id)
         select user_id, trophy_id, milestone_id from recorded
         on conflict (user_id, trophy_id, milestone_id) do nothing
       )
       select trophy_id as "trophyId", milestone_id as "milestoneId" from recorded`,
      { userId, missing }
    )
  })
}
