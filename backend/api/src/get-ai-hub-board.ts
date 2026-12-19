// "AI's to-do list" for the AI page: reads the listed markets, and what each
// was priced at on the first of every month since January 2023. The rules for
// what an item shows are in common/src/ai-board.ts.
import { chunk, groupBy, keyBy, uniq } from 'lodash'

import {
  AI_BOARD_ITEMS,
  AI_BOARD_SET_IDS,
  AiBoardAnswer,
  AiBoardMarket,
  AiHubBoard,
  AiHubBoardItem,
  aiBoardEnoughTraders,
  aiBoardFrameTimes,
  aiBoardHistory,
  readAiBoardItem,
} from 'common/ai-board'
import { filterDefined } from 'common/util/array'
import { MINUTE_MS } from 'common/util/time'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'

// How long one build of the page waits for past prices that are not in memory
// yet. Past that it goes out with today's odds only, and the load carries on
// for the next build.
const HISTORY_WAIT_MS = 4000
// After a failed load, how long before another is tried.
const HISTORY_RETRY_MS = 5 * MINUTE_MS
// Markets per statement. Each market costs one index probe per month, and the
// busiest markets' probes are slow the first time (about 5 seconds for eight
// of them over 48 months, measured cold on the live database), so a
// statement is kept to a few markets.
export const AI_BOARD_HISTORY_CHUNK = 4

const SET_IDS = Object.values(AI_BOARD_SET_IDS)

type MarketRow = {
  id: string
  slug: string
  question: string
  creator_id: string
  creator_username: string | null
  created_ms: number | null
  close_ms: number | null
  resolution_ms: number | null
  resolution: string | null
  visibility: string
  deleted: boolean | null
  token: string
  outcome_type: string
  mechanism: string
  traders: number | null
  prob: number | null
  opening: number | null
  sums_to_one: boolean | null
}
type AnswerRow = {
  id: string
  contract_id: string
  text: string
  created_ms: number | null
  prob: number | null
  resolution: string | null
  resolution_ms: number | null
  opening: number | null
}
type AnswerTraderRow = { answer_id: string; traders: number }
type ProbeRow = { series: number; frame: number; prob: number | null }

const orUndefined = <T>(v: T | null | undefined) => v ?? undefined

export async function buildAiBoard(
  pg: SupabaseDirectClient,
  now: number
): Promise<AiHubBoard> {
  if (AI_BOARD_ITEMS.length === 0) return { times: [], items: [] }
  const ids = uniq(AI_BOARD_ITEMS.map((c) => c.marketId))

  const rows = await pg.manyOrNone<MarketRow>(
    `select id, slug, question, creator_id,
            data->>'creatorUsername' as creator_username,
            (extract(epoch from created_time) * 1000)::float8 as created_ms,
            (extract(epoch from close_time) * 1000)::float8 as close_ms,
            (extract(epoch from resolution_time) * 1000)::float8 as resolution_ms,
            resolution, visibility, deleted, token, outcome_type, mechanism,
            unique_bettor_count as traders,
            (data->>'prob')::float8 as prob,
            (data->>'initialProbability')::float8 as opening,
            (data->>'shouldAnswersSumToOne')::boolean as sums_to_one
     from contracts
     where id = any($1)`,
    [ids]
  )

  // Only the sets are read by answer.
  const setIds = rows.filter((r) => SET_IDS.includes(r.id)).map((r) => r.id)
  const [answerRows, answerTraderRows] =
    setIds.length === 0
      ? [[], []]
      : await Promise.all([
          // An answer stood at its opening price until its first trade, and
          // that trade's row says what the price was before it.
          pg.manyOrNone<AnswerRow>(
            `select a.id, a.contract_id, a.text, a.prob::float8 as prob,
                    a.resolution,
                    (extract(epoch from a.created_time) * 1000)::float8 as created_ms,
                    (extract(epoch from a.resolution_time) * 1000)::float8 as resolution_ms,
                    first.prob_before::float8 as opening
             from answers a
             left join lateral (
               select prob_before
               from contract_bets
               where contract_id = a.contract_id
                 and answer_id = a.id
                 and not is_redemption
               order by answer_id, created_time
               limit 1
             ) first on true
             where a.contract_id = any($1)`,
            [setIds]
          ),
          pg.manyOrNone<AnswerTraderRow>(
            `select answer_id, count(distinct user_id)::int as traders
             from contract_bets
             where contract_id = any($1)
               and answer_id is not null
               and not is_redemption
               and amount <> 0
             group by answer_id`,
            [setIds]
          ),
        ])

  const answerTraders = keyBy(answerTraderRows, (r) => r.answer_id)
  const answerRowById = keyBy(answerRows, (r) => r.id)
  const answersByMarket = groupBy(answerRows, (r) => r.contract_id)
  const toAnswer = (a: AnswerRow): AiBoardAnswer => ({
    id: a.id,
    text: a.text,
    createdTime: orUndefined(a.created_ms),
    prob: orUndefined(a.prob),
    traders: answerTraders[a.id]?.traders ?? 0,
    resolution: orUndefined(a.resolution),
    resolutionTime: orUndefined(a.resolution_ms),
  })
  const rowById = keyBy(rows, (r) => r.id)
  const markets = keyBy(
    rows.map(
      (r): AiBoardMarket => ({
        id: r.id,
        slug: r.slug,
        question: r.question,
        creatorId: r.creator_id,
        creatorUsername: r.creator_username ?? '',
        createdTime: r.created_ms ?? NaN,
        closeTime: orUndefined(r.close_ms),
        visibility: r.visibility,
        deleted: r.deleted === true,
        token: r.token,
        outcomeType: r.outcome_type,
        mechanism: r.mechanism,
        traders: r.traders ?? 0,
        prob: orUndefined(r.prob),
        resolution: orUndefined(r.resolution),
        resolutionTime: orUndefined(r.resolution_ms),
        shouldAnswersSumToOne: orUndefined(r.sums_to_one),
        answers: (answersByMarket[r.id] ?? []).map(toAnswer),
      })
    ),
    (m) => m.id
  )

  const items = filterDefined(
    AI_BOARD_ITEMS.map((config) =>
      readAiBoardItem(config, markets[config.marketId])
    )
  )

  // A market with too few traders for its price to be shown today shows none
  // in the past either, and resolving does not change that: the item is then
  // listed as done or missed, with no odds before it.
  const priced = items.filter((item) =>
    aiBoardEnoughTraders(
      item.traders,
      item.answerId === undefined
        ? undefined
        : answerTraders[item.answerId]?.traders ?? 0
    )
  )
  const pricedKeys = new Set(priced.map((item) => seriesKey(toSeries(item))))
  const times = aiBoardFrameTimes(now)
  const probs = await getPastProbs(pg, priced.map(toSeries), times, now)

  return {
    times: probs ? times : [],
    // In the order of the list in common/src/ai-board.ts; the page sorts.
    items: items.map((item): AiHubBoardItem => {
      const key = seriesKey(toSeries(item))
      const past = pricedKeys.has(key) ? probs?.get(key) : undefined
      if (!past) return item
      // Before its first trade a market, or an answer, stood at the price it
      // opened at. The item's own start (an answer can be added to a set
      // after the market opened) keeps that price out of the months before.
      const opening = orUndefined(
        item.answerId === undefined
          ? rowById[item.contractId]?.opening
          : answerRowById[item.answerId]?.opening
      )
      return { ...item, history: aiBoardHistory(times, item, past, opening) }
    }),
  }
}

// ---------------------------------------------------------------------------
// Past prices
//
// What a market was priced at when a month began never changes afterwards, so
// each is read once and kept for as long as this process runs. A new month
// adds one probe per market, and a new item is read whole.
// ---------------------------------------------------------------------------

type Series = { contractId: string; answerId?: string }

const toSeries = (item: AiHubBoardItem): Series => ({
  contractId: item.contractId,
  answerId: item.answerId,
})
const seriesKey = (s: Series) =>
  s.answerId ? `${s.contractId}:${s.answerId}` : s.contractId

// Per series, the price at each of the board's times, in the same order.
// Shorter than the board's times while there are months it has not read.
const pastProbs = new Map<string, (number | null)[]>()
let loadingPast: Promise<void> | undefined
let lastPastFailure = 0

// For tests.
export const resetAiBoardPastProbs = () => {
  pastProbs.clear()
  loadingPast = undefined
  lastPastFailure = 0
}

const isComplete = (series: Series[], times: number[]) =>
  series.every(
    (s) => (pastProbs.get(seriesKey(s))?.length ?? 0) >= times.length
  )

// The past prices of every series, or undefined if they could not all be had
// in time. It is all or nothing: a list with some of its past missing would
// show those items as having had no odds.
async function getPastProbs(
  pg: SupabaseDirectClient,
  series: Series[],
  times: number[],
  now: number
) {
  if (times.length === 0) return undefined

  if (
    !isComplete(series, times) &&
    !loadingPast &&
    now - lastPastFailure >= HISTORY_RETRY_MS
  ) {
    const started = Date.now()
    loadingPast = loadPastProbs(pg, series, times)
      .then(() => {
        log('get-ai-hub board: past prices loaded', {
          ms: Date.now() - started,
          series: series.length,
          months: times.length,
        })
      })
      .catch((e) => {
        lastPastFailure = Date.now()
        log.error('get-ai-hub board: past prices failed', {
          error: e instanceof Error ? e.message : String(e),
        })
      })
      .finally(() => {
        loadingPast = undefined
      })
  }

  if (loadingPast && !isComplete(series, times)) {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      loadingPast,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, HISTORY_WAIT_MS)
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  return isComplete(series, times) ? pastProbs : undefined
}

// The price after the last trade at or before each time. The ordering names
// answer_id first so the planner walks contract_bets_historical_probs_
// non_redemption (contract_id, answer_id, created_time desc) and reads the
// price from the index: one short index-only probe per market per month.
const pastProbsSql = (answers: boolean) =>
  `select s.i::int as series, f.i::int as frame, b.prob_after::float8 as prob
   from unnest($1::text[]${
     answers ? ', $3::text[]' : ''
   }) with ordinality as s(contract_id${answers ? ', answer_id' : ''}, i)
   cross join unnest($2::bigint[]) with ordinality as f(ms, i)
   left join lateral (
     select prob_after
     from contract_bets
     where contract_id = s.contract_id
       and answer_id ${answers ? '= s.answer_id' : 'is null'}
       and created_time <= millis_to_ts(f.ms)
       and not is_redemption
     order by answer_id, created_time desc
     limit 1
   ) b on true`

async function loadPastProbs(
  pg: SupabaseDirectClient,
  series: Series[],
  times: number[]
) {
  // Series that have read the same months so far need the same months now.
  const missing = series.filter(
    (s) => (pastProbs.get(seriesKey(s))?.length ?? 0) < times.length
  )
  const byHave = groupBy(
    missing,
    (s) => pastProbs.get(seriesKey(s))?.length ?? 0
  )

  for (const [haveText, group] of Object.entries(byHave)) {
    const have = Number(haveText)
    const wanted = times.slice(have)
    const [withAnswer, binary] = [
      group.filter((s) => s.answerId !== undefined),
      group.filter((s) => s.answerId === undefined),
    ]
    // One statement at a time: this is background work and must not crowd
    // the pool.
    for (const part of [
      ...chunk(binary, AI_BOARD_HISTORY_CHUNK),
      ...chunk(withAnswer, AI_BOARD_HISTORY_CHUNK),
    ]) {
      const answers = part[0].answerId !== undefined
      const rows = await pg.manyOrNone<ProbeRow>(
        pastProbsSql(answers),
        answers
          ? [
              part.map((s) => s.contractId),
              wanted,
              part.map((s) => s.answerId ?? ''),
            ]
          : [part.map((s) => s.contractId), wanted]
      )
      const bySeries = groupBy(rows, (r) => r.series)
      part.forEach((s, i) => {
        const read: (number | null)[] = wanted.map(() => null)
        for (const row of bySeries[i + 1] ?? []) {
          const frame = row.frame - 1
          if (frame >= 0 && frame < read.length && row.prob !== null)
            read[frame] = row.prob
        }
        const key = seriesKey(s)
        const kept = (pastProbs.get(key) ?? []).slice(0, have)
        pastProbs.set(key, [...kept, ...read])
      })
    }
  }
}
