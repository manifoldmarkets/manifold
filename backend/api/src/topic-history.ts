import { chunk, groupBy } from 'lodash'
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

type ProbeRow = { series: number; frame: number; prob: number | null }
type Series = { contractId: string; answerId?: string }

export const seriesKey = (s: Series) =>
  s.answerId ? `${s.contractId}:${s.answerId}` : s.contractId

// One instance per board. Its UTC timeline must start at a fixed month and
// grow only by appending months.
export function createTopicHistory(name: string) {
  // Per series, the price at each of the board's times, in the same order.
  // Shorter than the board's times while there are months it has not read.
  const pastProbs = new Map<string, (number | null)[]>()
  let loadingPast: Promise<void> | undefined
  let lastPastFailure = 0

  // For tests.
  const reset = () => {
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
          log(name + ': past prices loaded', {
            ms: Date.now() - started,
            series: series.length,
            months: times.length,
          })
        })
        .catch((e) => {
          lastPastFailure = Date.now()
          log.error(name + ': past prices failed', {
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
  return { getPastProbs, reset }
}
