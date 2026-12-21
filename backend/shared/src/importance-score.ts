import {
  BountiedQuestionContract,
  Contract,
  isMarketRanked,
  PerpContract,
} from 'common/contract'
import { getOracleLogPriceChange } from 'common/perps/oracle'
import { floatingEqual, logit } from 'common/util/math'
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  MONTH_MS,
  WEEK_MS,
  YEAR_MS,
} from 'common/util/time'
import { clamp, sortBy, uniq } from 'lodash'
import {
  SupabaseDirectClient,
  SupabaseDirectClientTimeout,
} from 'shared/supabase/init'
import { getRecentContractLikes } from 'shared/supabase/likes'
import { log, prefixedContractColumnsToSelect } from 'shared/utils'

import { convertContract } from 'common/supabase/contracts'
import { Row } from 'common/supabase/utils'
import { convertPost } from 'common/top-level-post'
import { bulkUpdate } from 'shared/supabase/utils'

export const IMPORTANCE_MINUTE_INTERVAL = 2
export const MIN_IMPORTANCE_SCORE = 0.1

// The batch score write races with other multi-row contracts writers (perp
// oracle ticks, metrics updates) and deadlocks a few times a day (40P01).
// Take the row locks in id order up front so two id-ordered writers can never
// cycle; the plain bulkUpdate acquires them in join order instead.
const updateContractScores = async (
  pg: SupabaseDirectClientTimeout,
  updates: {
    id: string
    boosted: boolean
    importance_score: number
    freshness_score: number
    daily_score: number
  }[]
) => {
  if (!updates.length) return
  await pg.tx(async (tx) => {
    // .any, NOT .none: the lock select returns one row per contract, and
    // pg-promise's none() rejects on any returned row ("No return data was
    // expected"), which aborted the transaction before the score write.
    await tx.any(
      `select 1 from contracts where id in ($1:csv) order by id for update`,
      [updates.map((u) => u.id)]
    )
    await bulkUpdate(tx, 'contracts', ['id'], updates)
  })
}

const isDeadlock = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === '40P01'

export async function calculateImportanceScore(
  pg: SupabaseDirectClientTimeout,
  readOnly = false,
  rescoreAll = false
) {
  const now = Date.now()
  log('Calculating importance scores')
  const hourAgo = now - HOUR_MS
  const dayAgo = now - DAY_MS
  const weekAgo = now - 7 * DAY_MS
  const select = (whereClause: string) => `
    select ${prefixedContractColumnsToSelect},
           case when count(a.prob) > 0 then json_agg(a.prob) end as answer_probs
    from contracts c
    left join answers a on c.id = a.contract_id
    ${whereClause}
    group by c.id
       `
  const convertRow = (row: any) => {
    const { answer_probs, ...rest } = row
    const contractData = {
      answers: answer_probs?.map((p: number) => ({ prob: p as number })) ?? [],
      ...rest,
    }
    return convertContract(contractData)
  }
  const activeContracts = await pg.map(
    select(
      'where last_bet_time > millis_to_ts($1) or last_comment_time > millis_to_ts($1)'
    ),
    [now - IMPORTANCE_MINUTE_INTERVAL * MINUTE_MS],
    convertRow
  )
  // We have to downgrade previously active contracts to allow the new ones to bubble up
  const previouslyActiveContracts = await pg.map(
    select(
      'where importance_score > $1 or freshness_score > $1 or c.resolution_time is null'
    ),
    [MIN_IMPORTANCE_SCORE],
    convertRow
  )

  const activeContractIds = activeContracts.map((c) => c.id)
  const previouslyActiveContractsFiltered = (
    previouslyActiveContracts ?? []
  ).filter((c) => !activeContractIds.includes(c.id))

  const contracts = activeContracts.concat(previouslyActiveContractsFiltered)
  const contractIds = contracts.map((c) => c.id)
  const perpDailyPriceChanges = await getPerpDailyPriceChanges(
    pg,
    contracts,
    dayAgo
  )

  log(
    `Found ${contracts.length} contracts to score`,
    'including',
    previouslyActiveContracts.length,
    'previously active contracts'
  )

  const todayDiscussion = await getTodayDiscussion(pg)
  const todayLikesByContract = await getRecentContractLikes(pg, dayAgo)
  const thisWeekLikesByContract = await getRecentContractLikes(pg, weekAgo)

  const todayTradersByContract = {
    ...(await getContractTraders(pg, dayAgo, contractIds)),
    ...(await getContractVoters(pg, dayAgo, contractIds)),
  }

  const hourAgoTradersByContract = {
    ...(await getContractTraders(pg, hourAgo, contractIds)),
    ...(await getContractVoters(pg, hourAgo, contractIds)),
  }

  const thisWeekTradersByContract = {
    ...(await getContractTraders(pg, weekAgo, contractIds)),
    ...(await getContractVoters(pg, weekAgo, contractIds)),
  }
  const activeBoosts = await pg.manyOrNone<Row<'contract_boosts'>>(
    `select * from contract_boosts where start_time <= now() and end_time > now() and funded and contract_id is not null`
  )

  const contractsWithUpdates: Contract[] = []
  const marketComponents: Record<string, any>[] = []

  for (const contract of contracts) {
    const boosted = activeBoosts.some((b) => b.contract_id === contract.id)
    const {
      importanceScore,
      freshnessScore,
      dailyScore,
      rawMarketImportanceBreakdown,
    } = computeContractScores(
      now,
      contract,
      todayDiscussion[contract.id] ?? 0,
      todayLikesByContract[contract.id] ?? 0,
      thisWeekLikesByContract[contract.id] ?? 0,
      todayTradersByContract[contract.id] ?? 0,
      hourAgoTradersByContract[contract.id] ?? 0,
      thisWeekTradersByContract[contract.id] ?? 0,
      boosted,
      perpDailyPriceChanges[contract.id] ?? 0
    )

    if (isNaN(dailyScore)) {
      log.error('NaN daily score for contract ' + contract.id)
    }
    if (isNaN(freshnessScore)) {
      log.error('NaN freshness score for contract ' + contract.id)
    }
    if (isNaN(importanceScore)) {
      log.error('NaN importance score for contract ' + contract.id)
    }

    const epsilon = 0.01
    // NOTE: These scores aren't updated in firestore, so are never accurate in the data blob
    if (
      rescoreAll ||
      !floatingEqual(importanceScore, contract.importanceScore, epsilon) ||
      !floatingEqual(freshnessScore, contract.freshnessScore, epsilon) ||
      !floatingEqual(dailyScore, contract.dailyScore, epsilon) ||
      boosted !== contract.boosted
    ) {
      contract.importanceScore = importanceScore
      contract.freshnessScore = freshnessScore
      contract.dailyScore = dailyScore
      contract.boosted = boosted
      contractsWithUpdates.push(contract)
      marketComponents.push(rawMarketImportanceBreakdown)
    }
  }

  // sort in descending order by score
  contractsWithUpdates.sort((a, b) => b.importanceScore - a.importanceScore)

  log('Found', contractsWithUpdates.length, 'contracts to update')

  if (
    contractsWithUpdates.filter(
      (c) => c.importanceScore < 0 || c.importanceScore > 1
    ).length !== 0
  )
    log('WARNING: some scores are out of bounds')

  if (rescoreAll) {
    log('')
    log('Top 30 contracts by score')

    const topContracts = contractsWithUpdates.slice(0, 40).map((contract) => {
      const breakdown =
        marketComponents.find((mc) => mc.contractId === contract.id) || {}
      return {
        Question: contract.question.slice(0, 60),
        Total: contract.importanceScore.toFixed(2),
        '24h vol': breakdown.volume24HoursComponent?.toFixed(2) || '',
        'Trader hourly': breakdown.traderHourComponent?.toFixed(2) || '',
        Today: breakdown.todayScoreComponent?.toFixed(2) || '',
        'Poll Newness': breakdown.newness?.toFixed(2) || '',
        Closing: breakdown.closingSoonnnessComponent?.toFixed(2) || '',
        Comments: breakdown.commentScore?.toFixed(2) || '',
        Week: breakdown.thisWeekScoreComponent?.toFixed(2) || '',
        Ranked: breakdown.rankedScore?.toFixed(2) || '',
        Boost: breakdown.boostScore?.toFixed(2) || '',
        'Total Traders': contract.uniqueBettorCount || '',
        Resolved: contract.isResolved ? 'Yes' : 'No',
      }
    })

    console.table(topContracts)
    log('')
    log('Bottom 5 contracts by score')
    contractsWithUpdates
      .slice()
      .reverse()
      .slice(0, 5)
      .forEach((contract) => {
        log(
          contract.importanceScore,
          contract.question,
          contract.token === 'CASH' ? '[sweep]' : ''
        )
      })

    // Sort in descending order by freshness
    const freshest = sortBy(
      contractsWithUpdates,
      (c) => -1 * (c.freshnessScore ?? 0)
    )
    log('')
    log('Top 30 contracts by freshness')

    const freshestContracts = freshest.slice(0, 40).map((contract) => {
      const breakdown =
        marketComponents.find((mc) => mc.contractId === contract.id) || {}
      return {
        Question: contract.question.slice(0, 60),
        'Fresh Score': contract.freshnessScore.toFixed(2),
        '24h volume': breakdown.freshVolume24h?.toFixed(2) || '',
        Today: breakdown.freshTodayScore?.toFixed(2) || '',
        'Last Updated': breakdown.freshLastUpdated?.toFixed(2) || '',
        Ranked: breakdown.rankedScore?.toFixed(2) || '',
      }
    })

    console.table(freshestContracts)
    log('')
    log('Bottom 5 contracts by freshness')
    freshest
      .slice()
      .reverse()
      .slice(0, 5)
      .forEach((contract) => {
        log(
          contract.freshnessScore,
          contract.question,
          contract.token === 'CASH' ? '[sweep]' : ''
        )
      })
  }

  if (!readOnly) {
    const updates = sortBy(
      contractsWithUpdates
        .filter(
          (c) =>
            Number.isFinite(c.importanceScore) &&
            Number.isFinite(c.freshnessScore) &&
            Number.isFinite(c.dailyScore)
        )
        .map((contract) => ({
          id: contract.id,
          boosted: contract.boosted,
          importance_score: contract.importanceScore,
          freshness_score: contract.freshnessScore,
          daily_score: contract.dailyScore,
        })),
      'id'
    )
    log('Updating', updates.length, 'contracts')
    try {
      await updateContractScores(pg, updates)
    } catch (error) {
      if (!isDeadlock(error)) throw error
      // A writer with a different lock order beat us; back off with jitter so
      // we don't re-collide in lockstep, and let a second loss crash the job
      // (that is a real signal, not a race).
      log.warn('contract score update lost a deadlock race, retrying once')
      await new Promise((resolve) =>
        setTimeout(resolve, 250 + Math.random() * 500)
      )
      await updateContractScores(pg, updates)
    }
  }
}

// One independent person's discussion signal per market per day, across all
// entry points. Mirrors, repeated comments and undo/re-Yap cycles cannot stack.
export const getTodayDiscussion = async (pg: SupabaseDirectClient) => {
  const counts = await pg.manyOrNone<{ contract_id: string; n: number }>(`
    with activity as (
      select cc.contract_id,cc.user_id from contract_comments cc
      where cc.created_time>=now()-interval '1 day'
        and not coalesce((cc.data->>'deleted')::boolean,false)
        and not coalesce((cc.data->>'hidden')::boolean,false)
      union
      select m.contract_id,s.user_id from social_posts s
      join social_post_markets m on m.post_id=s.id
      join social_posts root on root.id=s.root_id
      where root.hidden_time is null and s.created_time>=now()-interval '1 day' and s.deleted_time is null and s.hidden_time is null
      union
      select markets.contract_id,r.user_id from social_reposts r
      join social_posts s on s.id=r.post_id
      join social_posts root on root.id=s.root_id
      cross join lateral (
        select m.contract_id from social_post_markets m where m.post_id=s.id
        union select s.source_contract_id where s.source_contract_id is not null
        union select cc.contract_id from contract_comments cc where cc.comment_id=s.market_comment_id
      ) markets
      where root.hidden_time is null and r.active and r.bumped_time>=now()-interval '1 day' and s.deleted_time is null and s.hidden_time is null
    )
    select a.contract_id,count(distinct a.user_id)::int as n from activity a
    join contracts c on c.id=a.contract_id join users u on u.id=a.user_id
    where a.user_id<>c.creator_id and not u.is_bot and c.visibility='public'
      and not coalesce((c.data->>'deleted')::boolean,false)
    group by a.contract_id`)
  return Object.fromEntries(counts.map((c) => [c.contract_id, Number(c.n)]))
}

export const mergeCounts = (...sources: [string, number][][]) => {
  const totals: Record<string, number> = {}
  for (const [id, n] of sources.flat())
    if (Number.isFinite(n)) totals[id] = (totals[id] ?? 0) + n
  return totals
}

export const getContractTraders = async (
  pg: SupabaseDirectClient,
  since: number,
  inContractIds: string[]
) => {
  return Object.fromEntries(
    await pg.map(
      `with user_trades as (
         select contract_id, user_id
         from contract_bets
         where created_time >= millis_to_ts($1)
           and contract_id = any($2)

         union all

         select contract_id, user_id
         from contract_perp_events
         where ts >= millis_to_ts($1)
           and event_type in ('open', 'add', 'close')
           and data->>'reason' is distinct from 'funding'
           and data->>'reason' is distinct from 'resolve-market'
           and contract_id = any($2)
       )
       select ut.contract_id, count(distinct ut.user_id)::int as n
       from user_trades ut
       join users u on ut.user_id = u.id
       where u.is_bot = false
       group by ut.contract_id`,
      [since, inContractIds],
      (r) => [r.contract_id as string, r.n as number]
    )
  )
}

export const getContractVoters = async (
  pg: SupabaseDirectClient,
  since: number,
  inContractIds: string[]
) => {
  return Object.fromEntries(
    await pg.map(
      `select cb.contract_id, count(distinct cb.user_id)::int as n
       from votes cb
                join users u on cb.user_id = u.id
       where cb.created_time >= millis_to_ts($1)
         and u.is_bot = false
          and cb.contract_id = ANY(ARRAY[$2])
       group by cb.contract_id`,
      [since, inContractIds],
      (r) => [r.contract_id as string, r.n as number]
    )
  )
}

// Each feed's latest price at or before the cutoff: one index lookup per feed
// on oracle_prices (feed_id, ts). `select distinct on (feed_id) ... order by
// feed_id, ts desc` asks for the same rows, but Postgres has no skip scan, so
// it read every feed's whole history up to the cutoff (millions of rows,
// about two minutes) on each scoring run.
export const PERP_PREVIOUS_PRICES_SQL = `
  select feeds.feed_id, latest.price
  from unnest($1::text[]) as feeds(feed_id)
  cross join lateral (
    select oracle_prices.price
    from oracle_prices
    where oracle_prices.feed_id = feeds.feed_id
      and oracle_prices.ts <= millis_to_ts($2)
    order by oracle_prices.ts desc
    limit 1
  ) as latest`

export const getPerpDailyPriceChanges = async (
  pg: SupabaseDirectClientTimeout,
  contracts: Contract[],
  cutoff: number
) => {
  const perps = contracts.filter(
    (contract): contract is PerpContract => contract.mechanism === 'perp'
  )
  const feedIds = uniq(perps.map((contract) => contract.oracleFeedId))
  if (feedIds.length === 0) return {} as Record<string, number>

  const rows = await pg.manyOrNone<{
    feed_id: string
    price: number | string
  }>(PERP_PREVIOUS_PRICES_SQL, [feedIds, cutoff])
  const previousPriceByFeed = Object.fromEntries(
    rows.map((row) => [row.feed_id, Number(row.price)])
  )

  return Object.fromEntries(
    perps.map((contract) => [
      contract.id,
      getOracleLogPriceChange(
        contract.oraclePrice,
        previousPriceByFeed[contract.oracleFeedId]
      ),
    ])
  )
}

export const computeContractScores = (
  now: number,
  contract: Contract,
  commentsToday: number,
  likesToday: number,
  likesWeek: number,
  tradersToday: number,
  traderHour: number,
  tradersWeek: number,
  isBoosted: boolean,
  perpDailyPriceChange = 0
) => {
  const todayScore = likesToday + tradersToday
  const thisWeekScore = likesWeek + tradersWeek
  const wasCreatedToday = contract.createdTime > now - DAY_MS
  const homePageScoreAdjustment = getActiveHomePageScoreAdjustment(
    contract,
    now
  )

  const { createdTime, closeTime, isResolved, outcomeType, resolutionTime } =
    contract
  const commentScore = commentsToday
    ? normalize(Math.log10(1 + commentsToday), Math.log10(50))
    : 0

  const newness =
    !isResolved && wasCreatedToday
      ? normalize(24 - (now - createdTime) / (1000 * 60 * 60), 24)
      : 0

  const closingSoonnness =
    !wasCreatedToday &&
    !isResolved &&
    closeTime &&
    closeTime > now &&
    outcomeType !== 'STONK'
      ? closeTime <= now + DAY_MS
        ? 1
        : closeTime <= now + WEEK_MS
        ? 0.8
        : closeTime <= now + MONTH_MS
        ? 0.5
        : closeTime <= now + MONTH_MS * 3
        ? 0.25
        : closeTime <= now + YEAR_MS
        ? 0.1
        : 0
      : 0

  let dailyScore = 0
  let logOddsChange = 0

  if (contract.mechanism === 'cpmm-1' && !wasCreatedToday) {
    const { prob, probChanges } = contract
    const yesterdayProb = clamp(prob - probChanges.day, 0.01, 0.99)
    const todayProb = clamp(prob, 0.01, 0.99)
    logOddsChange = Math.abs(logit(yesterdayProb) - logit(todayProb))
    dailyScore = Math.log(thisWeekScore + 1) * logOddsChange
  } else if (contract.mechanism === 'perp' && !wasCreatedToday) {
    // Numeric feeds have incomparable units, so use their scale-independent
    // 24-hour endpoint log return. Funding imbalance is intentionally not a
    // movement proxy: it can persist while the oracle is completely flat.
    logOddsChange = Math.min(
      Number.isFinite(perpDailyPriceChange)
        ? Math.max(perpDailyPriceChange, 0)
        : 0,
      4
    )
    dailyScore = Math.log(thisWeekScore + 1) * logOddsChange
  }

  if (isResolved && resolutionTime) {
    const timeSinceResolution = now - resolutionTime
    const daysSinceResolution = timeSinceResolution / DAY_MS

    if (daysSinceResolution > 7) {
      // For markets resolved over a week ago, importance is based purely on trader count
      // Use the total unique bettor count from the contract
      const traderScore = clamp(
        normalize(
          Math.log10(contract.uniqueBettorCount + 1),
          Math.log10(20_000)
        ),
        0,
        1
      )
      const importanceScore = applyHomePageScoreAdjustment(
        traderScore * MIN_IMPORTANCE_SCORE,
        homePageScoreAdjustment
      )
      const freshnessScore = applyHomePageScoreAdjustment(
        0,
        homePageScoreAdjustment
      )

      return {
        todayScore,
        thisWeekScore,
        freshnessScore,
        dailyScore: 0,
        importanceScore,
        logOddsChange: 0,
        rawMarketImportanceBreakdown: {
          contractId: contract.id,
          resolvedTraderBonus: traderScore,
          homePageScoreAdjustment,
        },
      }
    }
  }

  const volume24HoursComponent =
    3 * normalize(Math.log10(contract.volume24Hours + 1), 5)
  const traderHourComponent = 3 * normalize(traderHour, 25)
  const todayScoreComponent = 2 * normalize(todayScore, 100)
  const closingSoonnnessComponent = closingSoonnness
  const commentScoreComponent = commentScore * 2
  const thisWeekScoreComponent = normalize(thisWeekScore, 1000)
  const rankedScore = isMarketRanked(contract) ? 0 : -1
  const boostScore = isBoosted ? 3 : 0
  const computedRawMarketImportance =
    volume24HoursComponent +
    traderHourComponent +
    todayScoreComponent +
    closingSoonnnessComponent +
    commentScoreComponent +
    thisWeekScoreComponent +
    rankedScore +
    boostScore

  const newnessComponent = newness
  const rawPollImportance =
    2 * normalize(traderHour, 20) +
    2 * normalize(todayScore, 100) +
    newnessComponent +
    commentScore +
    normalize(thisWeekScore, 200) +
    boostScore

  const importanceScore =
    outcomeType === 'BOUNTIED_QUESTION'
      ? bountiedImportanceScore(contract, newness, commentScore, isBoosted)
      : outcomeType === 'POLL'
      ? Math.max(normalize(rawPollImportance, 5), isBoosted ? 0.92 : 0)
      : Math.max(
          normalize(computedRawMarketImportance, 5),
          isBoosted ? 0.92 : 0
        )

  // Calculate freshness components
  const todayRatio = todayScore / (thisWeekScore - todayScore + 1)
  const hourRatio = traderHour / (thisWeekScore - traderHour + 1)
  const freshnessFactor = clamp((todayRatio + 5 * hourRatio) / 5, 0.05, 1) // Reduced multiplier for hourRatio

  const freshVolume24h =
    (contract.volume24Hours / (contract.volume + 1)) *
    normalize(Math.log10(contract.volume24Hours + 1), 5)
  const freshTodayScore = normalize(todayScore, 10)
  const freshLastUpdated =
    normalize(0.05 - (now - contract.lastUpdatedTime) / DAY_MS, 0.05) / 2

  const rawMarketFreshness =
    freshVolume24h + freshTodayScore + freshLastUpdated + rankedScore

  const rawMarketImportanceBreakdown = {
    contractId: contract.id,
    volume24HoursComponent,
    traderHourComponent,
    todayScoreComponent,
    closingSoonnnessComponent,
    commentScore: commentScoreComponent,
    thisWeekScoreComponent,
    rankedScore,
    boostScore,
    // Freshness components
    freshVolume24h,
    freshTodayScore,
    freshLastUpdated,
    // Poll components
    newness: newnessComponent,
    homePageScoreAdjustment,
  }

  const baseFreshnessScore =
    outcomeType === 'POLL' || outcomeType === 'BOUNTIED_QUESTION'
      ? freshnessFactor * importanceScore
      : normalize(rawMarketFreshness, 3)
  const freshnessScore = applyHomePageScoreAdjustment(
    baseFreshnessScore,
    homePageScoreAdjustment
  )
  const adjustedImportanceScore = applyHomePageScoreAdjustment(
    importanceScore,
    homePageScoreAdjustment
  )

  return {
    todayScore,
    thisWeekScore,
    freshnessScore,
    dailyScore,
    importanceScore: adjustedImportanceScore,
    logOddsChange,
    rawMarketImportanceBreakdown,
  }
}

const getActiveHomePageScoreAdjustment = (contract: Contract, now: number) => {
  const { homePageScoreAdjustment, homePageScoreAdjustmentExpiresAt } = contract
  if (homePageScoreAdjustment === undefined) return 0
  if (
    homePageScoreAdjustmentExpiresAt !== undefined &&
    homePageScoreAdjustmentExpiresAt <= now
  ) {
    return 0
  }
  return homePageScoreAdjustment
}

const applyHomePageScoreAdjustment = (score: number, adjustment: number) => {
  return clamp(score + adjustment, 0, 1)
}

const bountiedImportanceScore = (
  contract: BountiedQuestionContract,
  newness: number,
  commentScore: number,
  isBoosted: boolean
) => {
  const { totalBounty, bountyLeft } = contract

  const bountyScore = normalize(Math.log10(totalBounty + 1), 5)
  const bountyLeftScore = normalize(Math.log10(bountyLeft + 1), 5)
  const boostScore = isBoosted ? 3 : 0

  const rawImportance =
    3 * commentScore + newness + bountyScore + bountyLeftScore + boostScore

  const scaled = 0.1 * normalize(rawImportance, 6)
  return Math.max(scaled, isBoosted ? 0.92 : 0)
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))

const normalize = (x: number, max: number) => sigmoid((6 * x) / max - 3)

// Scoring for Posts
export async function calculatePostImportanceScore(
  pg: SupabaseDirectClientTimeout,
  readOnly = false
) {
  const now = Date.now()
  log('Calculating post importance scores')
  const dayAgo = now - DAY_MS
  const weekAgo = now - WEEK_MS

  const posts = await pg.map(
    `SELECT DISTINCT p.id, p.data, p.importance_score, p.boosted
     FROM old_posts p
     LEFT JOIN old_post_comments c ON p.id = c.post_id
     LEFT JOIN user_reactions r ON p.id = r.content_id AND r.content_type = 'post'
     WHERE p.visibility = 'public'
       AND (
         p.created_time > now() - interval '1 month' OR
         c.created_time > now() - interval '1 month' OR
         r.created_time > now() - interval '1 month'
       )
    `,
    [],
    convertPost
  )

  log(`Found ${posts.length} posts to potentially score`)

  const dailyPostCommentCounts = await getPostCommentCounts(
    pg,
    dayAgo,
    posts.map((p) => p.id)
  )
  const weeklyPostCommentCounts = await getPostCommentCounts(
    pg,
    weekAgo,
    posts.map((p) => p.id)
  )

  const dailyPostLikeCounts = await getPostLikeCounts(
    pg,
    dayAgo,
    posts.map((p) => p.id)
  )
  const weeklyPostLikeCounts = await getPostLikeCounts(
    pg,
    weekAgo,
    posts.map((p) => p.id)
  )

  // Get active post boosts
  const activePostBoosts = await pg.manyOrNone<Row<'contract_boosts'>>(
    `select * from contract_boosts where start_time <= now() and end_time > now() and funded and post_id is not null`
  )

  const postsWithUpdates: {
    id: string
    importance_score: number
    boosted: boolean
  }[] = []

  for (const post of posts) {
    const postId = post.id
    const currentImportanceScore = post.importanceScore

    const commentsToday = dailyPostCommentCounts[postId] ?? 0
    const commentsWeek = weeklyPostCommentCounts[postId] ?? 0 // This is total for the week up to 'weekAgo'
    const likesToday = dailyPostLikeCounts[postId] ?? 0
    const likesWeek = weeklyPostLikeCounts[postId] ?? 0 // This is total for the week up to 'weekAgo'

    const todayActivity = commentsToday + likesToday
    const weekActivityTotal = commentsWeek + likesWeek

    // Check if this post is boosted
    const isBoosted = activePostBoosts.some((b) => b.post_id === postId)
    const boostScore = isBoosted ? 3 : 0

    const rawScore =
      normalize(todayActivity, 100) * 2 +
      normalize(weekActivityTotal, 250) +
      boostScore

    const newImportanceScore = Math.max(
      normalize(rawScore, 3),
      isBoosted ? 0.92 : 0
    )

    // Update if the score has changed significantly OR if the boosted status has changed
    const epsilon = 0.01
    if (
      Math.abs(newImportanceScore - currentImportanceScore) > epsilon ||
      isBoosted !== post.boosted
    ) {
      postsWithUpdates.push({
        id: postId,
        importance_score: clamp(newImportanceScore, 0, 1),
        boosted: isBoosted,
      })
    }
  }

  log(`Found ${postsWithUpdates.length} posts to update scores for`)

  if (!readOnly && postsWithUpdates.length > 0) {
    log('Updating scores for posts', {
      postsWithUpdates,
    })
    await bulkUpdate(pg, 'old_posts', ['id'], postsWithUpdates)
  }
}

// Helper to get post comment counts since a certain time
export const getPostCommentCounts = async (
  pg: SupabaseDirectClient,
  since: number,
  postIds: string[]
): Promise<{ [postId: string]: number }> => {
  const query = `
    SELECT post_id, COUNT(comment_id)::int AS comment_count
    FROM old_post_comments
    WHERE created_time >= millis_to_ts($1) AND post_id = ANY(ARRAY[$2])
    GROUP BY post_id
  `
  const results = await pg.manyOrNone(query, [since, postIds])
  return Object.fromEntries(
    results.map((r: any) => [r.post_id, parseInt(r.comment_count)])
  )
}

// Helper to get post like counts since a certain time
export const getPostLikeCounts = async (
  pg: SupabaseDirectClient,
  since: number,
  postIds: string[]
): Promise<{ [postId: string]: number }> => {
  const query = `
    SELECT content_id AS post_id, COUNT(reaction_id)::int AS like_count
    FROM user_reactions
    WHERE content_type = 'post' AND reaction_type = 'like'
    AND created_time >= millis_to_ts($1)
    AND content_id = ANY(ARRAY[$2])
    GROUP BY content_id
  `
  const results = await pg.manyOrNone(query, [since, postIds])
  return Object.fromEntries(
    results.map((r: any) => [r.post_id, parseInt(r.like_count)])
  )
}
