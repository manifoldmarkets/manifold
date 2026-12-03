// Fills daily_stats.d1_bet_average_no_api and activation_no_api for past days:
// the D1 trades and activation figures for new users without the trades they
// placed through the API, shown by the "Exclude API trades" checkbox on
// /stats. The update-stats job writes both for the days it computes (about the
// last two months on its first run); this fills in the days before that.
//
// A figure is written only where today's records reproduce the stored figure
// exactly, so the one without API trades is what the job would have written.
// For each day:
// - Every first-day trade of its new users must record whether it came
//   through the API (hasApiRecords). If not, the day is left empty.
// - n, the number of users the stored figures were averaged over, isn't
//   stored. It must be one of the day's cohort sizes counted apart from its
//   trades (signups_real, or today's count of users who aren't likely spam, by
//   the spam rule now or as it was before the freeQuestionsCreated typo fix),
//   and at n today's trades must give the stored D1 trades figure exactly, and
//   from 2024 today's traders the stored activation. Otherwise the day is left
//   empty: its trades or accounts changed after it was computed (mostly
//   2023), or the old dashboards join inflated it.
// - D1 trades without API = (trades - API trades) / n
// - Activation without API = (traders - traders with only API trades) / n
//   Before 2024 the stored activation counts users whose first trade was on
//   their signup day, not within 24 hours, so there it is written only for
//   days without API trades.
// Days whose new users placed no API trades keep their stored figures.
//
// Each figure is written only if still empty, so rerunning is safe and a
// figure the job writes meanwhile is kept.
//
// Usage (from backend/scripts):
//   Dry run (default, no writes):  npx ts-node backfill-new-user-no-api-stats.ts 2023-05-21 2026-12-04
//   Write the figures:             npx ts-node backfill-new-user-no-api-stats.ts 2023-05-21 2026-12-04 --commit
// <end> is exclusive, like update-stats. Run it after the migration that adds
// the columns (2026120301_daily_stats_new_user_no_api.sql).

import * as dayjs from 'dayjs'
import { sumBy, uniq } from 'lodash'

import { runScript } from './run-script'
import { log } from 'shared/utils'
import {
  FIRST_API_BET_DAY,
  StatUser,
  d1NonApiBetCount,
  getDailyNewUsers,
  hasApiRecords,
  isUserLikelySpammer,
} from '../scheduler/src/jobs/update-stats'

// Until July 2024 (403f00136) activation counted new users whose first trade
// was on their signup day. On prod, stored rows before 2024 match only that
// rule, and rows from 2024 on only the 24-hour one.
const ACTIVATION_24H_SINCE = '2024-01-01'

type StoredFigures = {
  d1: number
  activation: number
  signupsReal: number | null
}
type NoApiFigures = {
  d1: number
  // Null where it can't be told (before 2024, with API trades).
  activation: number | null
  apiTrades: number
}

const COMMIT = process.argv.includes('--commit')
const [start, end] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const dateregex = /^\d{4}-\d{2}-\d{2}$/

const isExact = (a: number, b: number) => Math.abs(a - b) < 1e-6
const fmt = (x: number | null) =>
  x == null ? 'empty' : (Math.round(x * 1e4) / 1e4).toString()

// The figures without API trades for one day, from its stored figures and its
// new users as they are now, or why they can't be told.
export const getNoApiFigures = (
  day: string,
  stored: StoredFigures,
  users: StatUser[]
): NoApiFigures | { reason: 'unknown-source' | 'not-reproduced' } => {
  if (!hasApiRecords(day, users)) return { reason: 'unknown-source' }

  const traders = users.filter((u) => u.d1BetCount > 0)
  const trades = sumBy(traders, (u) => u.d1BetCount)
  const apiTrades = sumBy(traders, (u) => u.d1ApiBetCount)
  const apiOnlyTraders = traders.filter((u) => d1NonApiBetCount(u) === 0)
  const oldActivation = day < ACTIVATION_24H_SINCE

  // Before the typo fix the spam rule never saw free questions.
  const beforeTypoFix = (u: StatUser) =>
    isUserLikelySpammer({ ...u, freeQuestionsCreated: undefined })
  const sizes = uniq([
    stored.signupsReal ?? 0,
    users.filter((u) => !beforeTypoFix(u)).length,
    users.filter((u) => !isUserLikelySpammer(u)).length,
  ])
  const n = sizes.find(
    (size) =>
      size >= 1 &&
      isExact(stored.d1 * size, trades) &&
      (oldActivation || isExact(stored.activation * size, traders.length))
  )
  if (n === undefined) return { reason: 'not-reproduced' }

  return {
    d1: (trades - apiTrades) / n,
    activation:
      apiTrades === 0
        ? stored.activation
        : oldActivation
        ? null
        : (traders.length - apiOnlyTraders.length) / n,
    apiTrades,
  }
}

if (require.main === module)
  runScript(async ({ pg }) => {
    if (!dateregex.test(start ?? '') || !dateregex.test(end ?? '')) {
      log.error(
        'Usage: ts-node backfill-new-user-no-api-stats.ts <start> <end> [--commit]'
      )
      process.exit(1)
    }
    if (start < FIRST_API_BET_DAY) {
      log.error(
        `Start on or after ${FIRST_API_BET_DAY}. Before it, API trades can't be told apart.`
      )
      process.exit(1)
    }

    const written = { d1: 0, activation: 0, withApiTrades: 0 }
    const unknownSource: string[] = []
    const notReproduced: string[] = []
    const activationUnknown: string[] = []
    const noFigures: string[] = []
    for (
      let day = dayjs(start);
      day.isBefore(dayjs(end));
      day = day.add(1, 'day')
    ) {
      const date = day.format('YYYY-MM-DD')
      const next = day.add(1, 'day').format('YYYY-MM-DD')

      const row = await pg.oneOrNone<{
        d1: number | null
        activation: number | null
        signups_real: number | null
        d1_no_api: number | null
        activation_no_api: number | null
      }>(
        `select
           d1_bet_average::float8 as d1,
           activation::float8 as activation,
           signups_real::float8 as signups_real,
           d1_bet_average_no_api::float8 as d1_no_api,
           activation_no_api::float8 as activation_no_api
         from daily_stats where start_date = $1`,
        [date]
      )
      if (row?.d1 == null || row.activation == null) {
        noFigures.push(date)
        continue
      }
      if (row.d1_no_api != null && row.activation_no_api != null) continue
      const stored = {
        d1: row.d1,
        activation: row.activation,
        signupsReal: row.signups_real,
      }

      // One day's range, so at most one cohort comes back.
      const cohorts = await getDailyNewUsers(pg, date, next)
      if (cohorts.length > 1) {
        log.error(`${date}: expected one cohort, got ${cohorts.length}`)
        process.exit(1)
      }
      const figures = getNoApiFigures(date, stored, cohorts[0]?.values ?? [])
      if ('reason' in figures) {
        if (figures.reason === 'unknown-source') unknownSource.push(date)
        else notReproduced.push(date)
        continue
      }
      if (figures.activation == null) activationUnknown.push(date)
      if (figures.apiTrades > 0) {
        written.withApiTrades++
        log(
          `${date}: D1 trades ${fmt(stored.d1)} -> ${fmt(figures.d1)}, ` +
            `activation ${fmt(stored.activation)} -> ${fmt(figures.activation)}`
        )
      }

      // Each figure only if still empty, so one the job wrote since the read
      // above stays.
      const fill = async (
        column: string,
        value: number | null,
        current: number | null
      ) => {
        if (value == null || !Number.isFinite(value) || current != null)
          return 0
        if (!COMMIT) return 1
        const result = await pg.result(
          `update daily_stats set $2:name = $3
           where start_date = $1 and $2:name is null`,
          [date, column, value]
        )
        return result.rowCount
      }
      written.d1 += await fill(
        'd1_bet_average_no_api',
        figures.d1,
        row.d1_no_api
      )
      written.activation += await fill(
        'activation_no_api',
        figures.activation,
        row.activation_no_api
      )
    }

    log(
      `${COMMIT ? 'Wrote' : 'Would write'} D1 trades for ${written.d1} days ` +
        `and activation for ${written.activation} days, ${start}..${end} ` +
        `(${written.withApiTrades} days with API trades by new users). ` +
        `Left empty: ${unknownSource.length} days with trades of unknown ` +
        `source (${unknownSource.join(', ') || 'none'}); ` +
        `${notReproduced.length} days whose stored figures today's records ` +
        `don't reproduce (${notReproduced.join(', ') || 'none'}). ` +
        `Activation also left empty on ${activationUnknown.length} days ` +
        `before 2024 with API trades (${
          activationUnknown.join(', ') || 'none'
        }). ` +
        `${noFigures.length} days without stored figures, left alone.`
    )
  })
