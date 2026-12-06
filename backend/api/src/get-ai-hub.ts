import { groupBy, keyBy, orderBy, sortBy, sumBy, uniq } from 'lodash'
import { APIHandler } from 'api/helpers/endpoint'
import {
  AI_AGI_MARKET_IDS,
  AI_CURVE_HUMAN_LEVEL,
  AI_HUB_RULES,
  AI_HUB_TOPIC_SLUGS,
  AI_WORLD_LINES,
  AiHubData,
  AiHubDeadlineMarket,
  AiHubDeadlineYear,
  AiHubMarket,
  AiHubMarketLink,
  AiHubMilestone,
  AiHubSignals,
  AiHubWorldLine,
  YearDistribution,
  YearMarket,
  aiCurveGroups,
  aiDeadlineYear,
  aiPriorDays,
  clipYearDistribution,
  getYearDistribution,
  isAiHubEligible,
  pickAiStories,
  pickAiWorldLines,
  scoreAiMarket,
  summarizeYearMarket,
} from 'common/ai-hub'
import {
  Contract,
  MULTI_CPMM_MECHANISMS_SQL,
  MultiContract,
  isMultiCpmm,
} from 'common/contract'
import { HIDE_FROM_NEW_USER_SLUGS } from 'common/envs/constants'
import { DAY_MS, MINUTE_MS } from 'common/util/time'
import { getContractsDirect } from 'shared/supabase/contracts'
import {
  SupabaseDirectClient,
  createSupabaseDirectClient,
} from 'shared/supabase/init'
import { log } from 'shared/utils'
import { buildAiBoard } from './get-ai-hub-board'

// The page is the same for everyone, so it is built once and served from
// memory. A request that finds the last build a little old still gets it at
// once, and starts the next build for whoever comes after.
const FRESH_MS = 2 * MINUTE_MS
const MAX_STALE_MS = 15 * MINUTE_MS

const MAX_STORIES = 9
const MAX_RELATED = 3
// How far down the ranking a story or one of its related markets can come from.
const STORY_POOL = 60
const MAX_MOVERS = 6
const MAX_FRESH = 6
const FRESH_MAX_AGE_MS = 7 * DAY_MS
const FRESH_MIN_TRADERS = 5
const MIN_TRADERS_DAY_FOR_STORY = 3

const YEAR_MARKET_MIN_TRADERS = 15
const YEAR_MARKET_POOL = 60
const MAX_MILESTONES = 14
const DEADLINE_MIN_TRADERS = 30
const DEADLINE_POOL = 150
const DEADLINE_YEARS = 6
const MAX_DEADLINES_PER_YEAR = 5
// Odds by year are given this many years out.
const BY_YEAR_SPAN = 15

// Markets the page names in code: the "what year AGI" ones, and those that
// can draw a line of "What changes, and when?".
const NAMED_MARKET_IDS = uniq([
  ...AI_AGI_MARKET_IDS,
  ...AI_WORLD_LINES.flatMap((l) => l.marketIds),
])

let cached: { data: AiHubData; time: number } | undefined
let building: Promise<AiHubData> | undefined

export const getAiHub: APIHandler<'get-ai-hub'> = async () => {
  const now = Date.now()
  if (cached && now - cached.time < FRESH_MS) return cached.data

  if (!building) {
    const started = Date.now()
    building = buildAiHub(createSupabaseDirectClient(), started)
      .then((data) => {
        cached = { data, time: Date.now() }
        log('get-ai-hub built', { ms: Date.now() - started })
        return data
      })
      .finally(() => {
        building = undefined
      })
    // Logged once per build, however many requests were waiting on it. Those
    // served the last build below never see the failure.
    building.catch((e) =>
      log.error('get-ai-hub build failed', {
        error: e instanceof Error ? e.message : String(e),
      })
    )
  }

  if (cached && now - cached.time < MAX_STALE_MS) return cached.data
  return await building
}

const OPEN_PUBLIC_MANA = `
  resolution_time is null
  and visibility = 'public'
  and deleted = false
  and token = 'MANA'`

const IN_AI_TOPICS = `
  group_slugs && $1::text[]
  and not (group_slugs && $2::text[])`

// A moderator's push on a market counts until it expires, or for good when it
// has no expiry: the same reading as shared/importance-score.ts.
const MOD_ADJUSTMENT = `
  case when home_page_score_adjustment_expires_at is null
            or home_page_score_adjustment_expires_at > now()
       then home_page_score_adjustment end`
// Pushed down by a moderator: kept off every part of the page.
const NOT_PUSHED_DOWN = `coalesce(${MOD_ADJUSTMENT}, 0) >= 0`
// Nothing that closes while it is on the page, and nothing that has closed and
// is waiting to be resolved: its odds stopped moving when it closed.
// (AI_HUB_RULES.minCloseLeadMs, in SQL.)
const NOT_CLOSING = `(close_time is null or close_time > now() + interval '12 hours')`

const num = (v: string | number | null | undefined) => {
  const n = typeof v === 'number' ? v : v == null ? NaN : Number(v)
  return Number.isFinite(n) ? n : 0
}

// The SQL above, again, for markets fetched whole by id.
const isShowable = (c: Contract) =>
  c.visibility === 'public' && !c.deleted && c.token === 'MANA' && !c.isResolved

type CandidateRow = {
  id: string
  created_ms: number
  close_ms: number | null
  traders: string | number | null
  outcome_type: Contract['outcomeType']
  mod_adjustment: string | number | null
  prob_change_day: string | number | null
}

// Distinct traders, bots left out:
// 'day': one market on one of the last 8 days (days_ago 0 is the last 24 hours)
// 'week': one market over all 8 days
// 'everyone': every market together, in the last 24 hours
type TraderCountRow = {
  kind: 'day' | 'week' | 'everyone'
  contract_id: string | null
  days_ago: number | null
  n: number
}
type DayPriorRow = { contract_id: string; day: number; prior: number }

export async function buildAiHub(
  pg: SupabaseDirectClient,
  now: number
): Promise<AiHubData> {
  const topics = [AI_HUB_TOPIC_SLUGS, HIDE_FROM_NEW_USER_SLUGS]

  // "AI's to-do list" is read beside everything else, and is never the reason
  // the page fails: without it the rest still goes out.
  const boardBuild = buildAiBoard(pg, now).catch((e) => {
    log.error('get-ai-hub board failed', {
      error: e instanceof Error ? e.message : String(e),
    })
    return null
  })

  // Open AI markets with recent life: a trade in the last 8 days, or opened in
  // the last 14.
  const candidates = await pg.manyOrNone<CandidateRow>(
    `select id,
            (extract(epoch from created_time) * 1000)::float8 as created_ms,
            (extract(epoch from close_time) * 1000)::float8 as close_ms,
            unique_bettor_count as traders,
            outcome_type,
            ${MOD_ADJUSTMENT} as mod_adjustment,
            (data->'probChanges'->>'day')::numeric as prob_change_day
     from contracts
     where ${IN_AI_TOPICS}
       and ${OPEN_PUBLIC_MANA}
       and outcome_type in ('BINARY', 'MULTIPLE_CHOICE', 'NUMBER', 'MULTI_NUMERIC', 'DATE')
       and (mechanism = 'cpmm-1' or mechanism in ${MULTI_CPMM_MECHANISMS_SQL})
       and ${NOT_CLOSING}
       and (last_bet_time > now() - interval '8 days'
            or created_time > now() - interval '14 days')`,
    topics
  )
  const ids = candidates.map((c) => c.id)

  const multiIds = candidates
    .filter((c) => c.outcome_type !== 'BINARY')
    .map((c) => c.id)

  const [traderRows, viewRows, clickRows, moverRows] =
    ids.length === 0
      ? [[], [], [], []]
      : await Promise.all([
          // Who traded each market on each of the last 8 days, by when the
          // trade happened. A bet row keeps the time it was placed, but a
          // limit order can trade days later, so the time comes from the
          // row's fills. Each fill counts for both sides: the person whose
          // row it is, and the person whose resting order it matched (found
          // by that order's id, however old the order is). A limit order
          // nobody has filled is not a trade, and bots are left out.
          //
          // A row counts for its own trader when it is a real bet: not a
          // redemption, and not empty. Buying one answer of a multiple choice
          // market also trades the other answers, and those legs are stored
          // as empty redemption rows. They add nobody on their own (the
          // buyer's real bet is already a row), but a resting order they
          // fill did trade, so their fills are still read for the other side.
          pg.manyOrNone<TraderCountRow>(
            `with fills as materialized (
               select r.contract_id, r.user_id, r.counts, e.at, e.matched_bet_id
               from (
                 select contract_id, user_id, created_time,
                        (not is_redemption and amount <> 0) as counts,
                        case when jsonb_typeof(data->'fills') = 'array'
                             then data->'fills' else '[]'::jsonb end as fills
                 from contract_bets
                 where contract_id = any($1)
                   and created_time > now() - interval '8 days'
               ) r
               cross join lateral (
                 select to_timestamp((f->>'timestamp')::numeric / 1000) as at,
                        f->>'matchedBetId' as matched_bet_id
                 from jsonb_array_elements(r.fills) f
                 where jsonb_typeof(f->'timestamp') = 'number'
                 union all
                 -- A bet stored without its fills traded when it was placed.
                 select r.created_time, null
                 where r.counts
                   and not exists (
                     select 1 from jsonb_array_elements(r.fills) f
                     where jsonb_typeof(f->'timestamp') = 'number'
                   )
               ) e
             ),
             events as (
               select contract_id, user_id, at from fills where counts
               union all
               select f.contract_id, m.user_id, f.at
               from fills f
               join contract_bets m on m.bet_id = f.matched_bet_id
               where f.matched_bet_id is not null
                 and not m.is_redemption
                 and m.amount <> 0
             ),
             traded as materialized (
               select t.contract_id, t.user_id, t.days_ago
               from (
                 -- The API server stamps fills with its own clock, so one
                 -- from this instant can read as a moment ahead: it is today.
                 select contract_id, user_id,
                        greatest(
                          0,
                          floor(extract(epoch from (now() - at)) / 86400)
                        )::int as days_ago
                 from events
                 where at > now() - interval '8 days'
                 group by 1, 2, 3
               ) t
               where not exists (
                 select 1 from users u where u.id = t.user_id and u.is_bot
               )
             )
             select 'day' as kind, contract_id, days_ago, count(*)::int as n
             from traded
             group by 2, 3
             union all
             select 'week', contract_id, null, count(distinct user_id)::int
             from traded
             group by 2
             union all
             select 'everyone', null, null, count(distinct user_id)::int
             from traded
             where days_ago = 0`,
            [ids]
          ),
          // Market page views: the last 24 hours, and the 7 days before.
          pg.manyOrNone<DayPriorRow>(
            `select contract_id,
                    (count(*) filter (where created_time > now() - interval '1 day'))::int as day,
                    (count(*) filter (where created_time <= now() - interval '1 day'))::int as prior
             from user_view_events
             where contract_id = any($1)
               and name = 'page'
               and created_time > now() - interval '8 days'
             group by 1`,
            [ids]
          ),
          getBrowseClicks(pg, ids),
          // A multiple choice market moves by its answers: take the one that
          // moved most today.
          multiIds.length === 0
            ? []
            : pg.manyOrNone<{
                contract_id: string
                id: string
                text: string
                prob_change_day: string | number | null
              }>(
                `select distinct on (contract_id) contract_id, id, text, prob_change_day
                 from answers
                 where contract_id = any($1)
                   and resolution_time is null
                 order by contract_id, abs(prob_change_day) desc nulls last`,
                [multiIds]
              ),
        ])

  const tradersDayTotal = sumBy(
    traderRows.filter((r) => r.kind === 'everyone'),
    (r) => r.n
  )
  const tradersByMarket = groupBy(
    traderRows.filter((r) => r.kind === 'day'),
    (r) => r.contract_id
  )
  const tradersWeekByMarket = keyBy(
    traderRows.filter((r) => r.kind === 'week'),
    (r) => r.contract_id ?? ''
  )
  const viewsByMarket = keyBy(viewRows, (r) => r.contract_id)
  const clicksByMarket = keyBy(clickRows, (r) => r.contract_id)
  const moverByMarket = keyBy(moverRows, (r) => r.contract_id)

  const scored: AiHubMarket[] = []
  for (const c of candidates) {
    const createdTime = num(c.created_ms)
    // Earlier counts are a daily average over the days the market had before
    // the last 24 hours.
    const priorDays = aiPriorDays(now - createdTime)
    const daily = tradersByMarket[c.id] ?? []
    const multi = c.outcome_type !== 'BINARY'
    const mover = multi ? moverByMarket[c.id] : undefined
    const signals: AiHubSignals = {
      contractId: c.id,
      createdTime,
      closeTime: c.close_ms == null ? undefined : num(c.close_ms),
      traders: num(c.traders),
      tradersWeek: num(tradersWeekByMarket[c.id]?.n),
      tradersDay: sumBy(
        daily.filter((r) => r.days_ago === 0),
        (r) => r.n
      ),
      tradersPriorDaily:
        sumBy(
          daily.filter((r) => num(r.days_ago) >= 1 && num(r.days_ago) <= 7),
          (r) => r.n
        ) / priorDays,
      viewsDay: num(viewsByMarket[c.id]?.day),
      viewsPriorDaily: num(viewsByMarket[c.id]?.prior) / priorDays,
      clicksDay: num(clicksByMarket[c.id]?.day),
      clicksPriorDaily: num(clicksByMarket[c.id]?.prior) / priorDays,
      probChangeDay: multi
        ? num(mover?.prob_change_day)
        : num(c.prob_change_day),
      moverAnswerId: mover?.id,
      // Only a plain multiple choice answer has a name worth printing; a year
      // bucket moving reads better as the market moving.
      moverLabel:
        c.outcome_type === 'MULTIPLE_CHOICE' ? mover?.text : undefined,
      modAdjustment: num(c.mod_adjustment),
    }
    if (isAiHubEligible(signals, now)) scored.push(scoreAiMarket(signals, now))
  }
  const ranked = orderBy(scored, (m) => m.score, 'desc')

  // The timelines half: date markets, and yes/no markets by the year they end.
  const [yearMarketIds, namedMarketIds, deadlineRows] = await Promise.all([
    pg.map(
      `select id from contracts
       where ${IN_AI_TOPICS}
         and ${OPEN_PUBLIC_MANA}
         and outcome_type in ('NUMBER', 'MULTI_NUMERIC', 'DATE')
         and mechanism in ${MULTI_CPMM_MECHANISMS_SQL}
         and unique_bettor_count >= $3
         and ${NOT_PUSHED_DOWN}
         and ${NOT_CLOSING}
       order by unique_bettor_count desc
       limit $4`,
      [...topics, YEAR_MARKET_MIN_TRADERS, YEAR_MARKET_POOL],
      (r: { id: string }) => r.id
    ),
    // These markets are named in code, not found by topic, so each is
    // checked here: one that has since been made private, deleted, resolved,
    // closed or pushed down by a moderator drops off the page. So does one
    // that does not exist yet.
    NAMED_MARKET_IDS.length === 0
      ? []
      : pg.map(
          `select id from contracts
           where id = any($1)
             and ${OPEN_PUBLIC_MANA}
             and ${NOT_PUSHED_DOWN}
             and ${NOT_CLOSING}`,
          [NAMED_MARKET_IDS],
          (r: { id: string }) => r.id
        ),
    pg.manyOrNone<{
      id: string
      slug: string
      question: string
      creator_username: string | null
      traders: string | number | null
      close_ms: number
      prob: string | number | null
      prob_change_week: string | number | null
    }>(
      `select id, slug, question,
              data->>'creatorUsername' as creator_username,
              unique_bettor_count as traders,
              (extract(epoch from close_time) * 1000)::float8 as close_ms,
              (data->>'prob')::numeric as prob,
              (data->'probChanges'->>'week')::numeric as prob_change_week
       from contracts
       where ${IN_AI_TOPICS}
         and ${OPEN_PUBLIC_MANA}
         and outcome_type = 'BINARY'
         and mechanism = 'cpmm-1'
         and unique_bettor_count >= $3
         and ${NOT_PUSHED_DOWN}
         and close_time > now() + interval '12 hours'
         and close_time < now() + make_interval(years => $4)
       order by unique_bettor_count desc
       limit $5`,
      [...topics, DEADLINE_MIN_TRADERS, DEADLINE_YEARS + 1, DEADLINE_POOL]
    ),
  ])

  // One similarity lookup for everything that needs "is this the same story?".
  const storyPool = ranked
    .filter((m) => m.tradersDay >= MIN_TRADERS_DAY_FOR_STORY)
    .slice(0, STORY_POOL)
  const similarity = await getSimilarity(
    pg,
    uniq([
      ...storyPool.map((m) => m.contractId),
      ...yearMarketIds,
      ...namedMarketIds,
      ...deadlineRows.map((r) => r.id),
    ])
  )
  const sameStory = (a: string, b: string) =>
    (similarity(a, b) ?? 0) >= AI_HUB_RULES.sameStorySimilarity

  const stories = pickAiStories(storyPool, similarity, {
    maxStories: MAX_STORIES,
    maxRelated: MAX_RELATED,
  })
  const leadIds = new Set(stories.map((s) => s.lead.contractId))

  const movers = orderBy(
    ranked.filter(
      (m) =>
        !leadIds.has(m.contractId) && m.reasons.some((r) => r.kind === 'move')
    ),
    (m) => Math.abs(m.probChangeDay),
    'desc'
  ).slice(0, MAX_MOVERS)

  // Ranked by the people who have traded it. A market this young has had all
  // its trades inside the week, so the week's count is everyone, less bots.
  const fresh = orderBy(
    ranked.filter(
      (m) =>
        !leadIds.has(m.contractId) &&
        now - m.createdTime <= FRESH_MAX_AGE_MS &&
        m.tradersWeek >= FRESH_MIN_TRADERS
    ),
    (m) => m.tradersWeek,
    'desc'
  ).slice(0, MAX_FRESH)

  const shownIds = uniq(
    [
      ...stories.flatMap((s) => [s.lead, ...s.related]),
      ...movers,
      ...fresh,
    ].map((m) => m.contractId)
  )

  const [shownContracts, yearContracts] = await Promise.all([
    getContractsDirect(shownIds, pg),
    getContractsDirect(uniq([...yearMarketIds, ...namedMarketIds]), pg),
  ])

  // Date markets, read as odds by year.
  const years = Array.from(
    { length: BY_YEAR_SPAN },
    (_, i) => new Date(now).getUTCFullYear() + i
  )
  const openYearContracts = yearContracts.flatMap((contract) =>
    isShowable(contract) && isMultiCpmm(contract) ? [contract] : []
  )
  const yearMarkets = openYearContracts.flatMap((contract) => {
    const dist = getYearDistribution(toYearMarket(contract))
    return dist ? [{ contract, dist: clipYearDistribution(dist, now) }] : []
  })
  const yearMarketById = keyBy(yearMarkets, (m) => m.contract.id)
  const toMilestone = (m: {
    contract: Contract
    dist: YearDistribution
  }): AiHubMilestone => ({
    ...toLink(m.contract),
    ...summarizeYearMarket(m.dist, years),
  })

  // The lines are priced by one market, so that each line's odds are answers
  // anyone can buy: the first "what year AGI" market, in the order they are
  // listed, that is still open and whose answers reach every line.
  const [curve = null] = AI_AGI_MARKET_IDS.flatMap((id) => {
    const m = yearMarketById[id]
    const groups = m && aiCurveGroups(m.dist, AI_CURVE_HUMAN_LEVEL, now)
    // Descriptions are the bulk of a market and the page shows none of them.
    return m && groups
      ? [{ contract: { ...m.contract, description: '' }, groups }]
      : []
  })
  // Those markets also get a chart of their own, as odds by year.
  const agi = AI_AGI_MARKET_IDS.flatMap((id) => {
    const m = yearMarketById[id]
    return m ? [toMilestone(m)] : []
  })

  // "What changes, and when?": each line from the first of its markets that
  // is open, readable and traded enough.
  const world = pickAiWorldLines(
    openYearContracts.map((contract) => ({
      ...toYearMarket(contract),
      id: contract.id,
      creatorId: contract.creatorId,
      traders: contract.uniqueBettorCount,
      contract,
    })),
    { now, minTraders: YEAR_MARKET_MIN_TRADERS }
  ).map(
    ({ key, label, market, byYear }): AiHubWorldLine => ({
      key,
      label,
      ...toLink(market.contract),
      byYear,
      contract: { ...market.contract, description: '' },
    })
  )

  // Every other date market on the AI topics, most traded first, one per
  // story. A market that is here only because a line above names it (it may
  // sit outside those topics) is not a milestone of this page.
  const topicYearIds = new Set(yearMarketIds)
  const milestoneMarkets: typeof yearMarkets = []
  for (const m of orderBy(
    yearMarkets.filter((y) => topicYearIds.has(y.contract.id)),
    (y) => y.contract.uniqueBettorCount,
    'desc'
  )) {
    const id = m.contract.id
    if (AI_AGI_MARKET_IDS.some((a) => a === id || sameStory(a, id))) continue
    if (milestoneMarkets.some((k) => sameStory(k.contract.id, id))) continue
    milestoneMarkets.push(m)
    if (milestoneMarkets.length >= MAX_MILESTONES) break
  }
  const milestones = sortBy(
    milestoneMarkets.map(toMilestone),
    // Those the market only places as "later than" go last.
    (m) => m.median ?? Infinity
  )

  // Yes/no markets, grouped by the year their question names. The rest (no
  // year in the question, or one that disagrees with the close date) are left
  // out.
  const deadlinesByYear = groupBy(
    deadlineRows.flatMap((r) => {
      const year = aiDeadlineYear(r.question, num(r.close_ms))
      if (year === undefined) return []
      const market: AiHubDeadlineMarket = {
        contractId: r.id,
        question: r.question,
        slug: r.slug,
        creatorUsername: r.creator_username ?? '',
        traders: num(r.traders),
        prob: num(r.prob),
        probChangeWeek: num(r.prob_change_week),
        closeTime: num(r.close_ms),
      }
      return [{ year, market }]
    }),
    (d) => d.year
  )
  const deadlines: AiHubDeadlineYear[] = []
  for (const year of years.slice(0, DEADLINE_YEARS)) {
    const kept: AiHubDeadlineMarket[] = []
    for (const { market: m } of orderBy(
      deadlinesByYear[year] ?? [],
      (d) => d.market.traders,
      'desc'
    )) {
      if (kept.some((k) => sameStory(k.contractId, m.contractId))) continue
      kept.push(m)
      if (kept.length >= MAX_DEADLINES_PER_YEAR) break
    }
    if (kept.length > 0) deadlines.push({ year, markets: kept })
  }

  return {
    updatedTime: now,
    stats: {
      marketsTradedDay: scored.filter((m) => m.tradersDay > 0).length,
      tradersDay: tradersDayTotal,
      newMarketsWeek: candidates.filter(
        (c) => now - num(c.created_ms) <= 7 * DAY_MS
      ).length,
    },
    stories,
    movers,
    fresh,
    // Descriptions are the bulk of a market and the page shows none of them.
    contracts: shownContracts
      .filter(isShowable)
      .map((c) => ({ ...c, description: '' })),
    curve,
    world,
    agi,
    milestones,
    deadlines,
    board: await boardBuild,
  }
}

// The parts of a market its answers are read as years from.
const toYearMarket = (contract: MultiContract): YearMarket => ({
  outcomeType: contract.outcomeType,
  shouldAnswersSumToOne: contract.shouldAnswersSumToOne,
  answers: contract.answers.map((a) => ({
    id: a.id,
    text: a.text,
    prob: a.prob,
    index: a.index,
    midpoint: a.midpoint,
    isOther: a.isOther,
    resolution: a.resolution,
    resolutionProbability: a.resolutionProbability,
  })),
})

const toLink = (contract: Contract): AiHubMarketLink => ({
  contractId: contract.id,
  question: contract.question,
  slug: contract.slug,
  creatorUsername: contract.creatorUsername,
  traders: contract.uniqueBettorCount,
})

// Opens from Browse lists and search results: the last 24 hours, and the 7
// days before.
//
// user_contract_interactions has no index on time, and reading each market's
// whole click history took 40 seconds for 800 markets. Its ids rise with time,
// so find how far back 8 days is in rows, and read only from there.
const CLICK_ROW_STEPS = [
  25_000, 50_000, 100_000, 200_000, 400_000, 800_000, 1_600_000, 3_200_000,
]
async function getBrowseClicks(pg: SupabaseDirectClient, ids: string[]) {
  const { from_id } = await pg.one<{ from_id: string | null }>(
    `with m as (select max(id) as max_id from user_contract_interactions),
     probes as (
       select step,
              (select created_time from user_contract_interactions
               where id <= m.max_id - step
               order by id desc limit 1) as t
       from m, unnest($1::bigint[]) as step
     )
     -- The fewest rows back that reach past 8 days ago, or past the first row.
     select ((select max_id from m) - min(step))::text as from_id
     from probes
     where t is null or t < now() - interval '8 days'`,
    [CLICK_ROW_STEPS]
  )
  if (from_id === null) {
    // No clicks at all, or more than 400,000 interactions a day (40 times
    // today's): leave the signal out rather than read a part of the week.
    log('get-ai-hub: no 8-day window found for browse clicks')
    return []
  }
  // The recent rows are read first and filtered after, so the planner cannot
  // go back to the per-market index.
  return await pg.manyOrNone<DayPriorRow>(
    `with recent as materialized (
       select contract_id, created_time
       from user_contract_interactions
       where id > $2::bigint
         and name = 'browse click'
         and created_time > now() - interval '8 days'
     )
     select contract_id,
            (count(*) filter (where created_time > now() - interval '1 day'))::int as day,
            (count(*) filter (where created_time <= now() - interval '1 day'))::int as prior
     from recent
     where contract_id = any($1)
     group by 1`,
    [ids, from_id]
  )
}

// Cosine similarity of two markets' stored question embeddings, for the pairs
// that are at least loosely alike. Missing pairs read as unrelated.
async function getSimilarity(pg: SupabaseDirectClient, ids: string[]) {
  // Each embedding is read out of storage once (the materialized step), not
  // once per pair: 116 ms in place of 757 ms for 270 markets.
  const pairs =
    ids.length < 2
      ? []
      : await pg.manyOrNone<{ a: string; b: string; similarity: number }>(
          `with e as materialized (
             select contract_id, l2_normalize(embedding) as v
             from contract_embeddings
             where contract_id = any($1)
           )
           select a.contract_id as a, b.contract_id as b,
                  (1 - (a.v <=> b.v))::float8 as similarity
           from e a
           join e b on a.contract_id < b.contract_id
           where 1 - (a.v <=> b.v) >= $2`,
          [ids, AI_HUB_RULES.sameStorySimilarity]
        )
  const byPair = new Map(pairs.map((p) => [`${p.a}|${p.b}`, p.similarity]))
  return (x: string, y: string) =>
    x === y ? 1 : byPair.get(x < y ? `${x}|${y}` : `${y}|${x}`)
}
