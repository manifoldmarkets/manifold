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
//   stored. It must be a cohort size counted the way the stored figures were:
//   before 2024 (imported from the old stats) signups_real, and from 2024
//   (the update-stats job) signups_real or today's count of users who aren't
//   likely spam by the job's rule as it was until this change, with the
//   freeQuestionsCreated typo. At n today's trades must give the stored D1
//   trades figure exactly, and from 2024 today's traders the stored
//   activation. Otherwise the day is left empty: its trades or accounts
//   changed after it was computed (mostly 2023), or the old dashboards join
//   inflated it.
// - D1 trades without API = (trades - API trades) / n
// - Activation without API = (traders - traders with only API trades) / n
//   Before 2024 the stored activation counts users whose first trade was on
//   their signup day, not within 24 hours, so there it is written only for
//   days without API trades, and not on the 25-hour day when clocks go back,
//   whose signup day can run past the first 24 hours.
// Days whose new users placed no API trades keep their stored figures.
//
// These are reconstructions from today's records. Matching totals can't rule
// out a change that leaves both unchanged, such as an API trade since swapped
// for a manual one by the same user.
//
// With --commit each day is read and written in one transaction that locks
// its daily_stats row, so if update-stats writes the day meanwhile, its
// figures win. A dry run reads each day in a read-only snapshot and locks
// nothing.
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
import { READ_ONLY_REPEATABLE_MODE } from 'shared/supabase/init'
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
// rule, and rows from 2024 on only the 24-hour one, which the update-stats
// job (#2722, July 2024) computed back to January.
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
// new users as they are now, or why they can't be told. dayHours is the
// length of the Pacific day: 25 when clocks go back.
export const getNoApiFigures = (
  day: string,
  stored: StoredFigures,
  users: StatUser[],
  dayHours = 24
): NoApiFigures | { reason: 'unknown-source' | 'not-reproduced' } => {
  if (!hasApiRecords(day, users)) return { reason: 'unknown-source' }

  const traders = users.filter((u) => u.d1BetCount > 0)
  const trades = sumBy(traders, (u) => u.d1BetCount)
  const apiTrades = sumBy(traders, (u) => u.d1ApiBetCount)
  const apiOnlyTraders = traders.filter((u) => d1NonApiBetCount(u) === 0)
  const oldActivation = day < ACTIVATION_24H_SINCE

  // The job's spam rule until this change never saw free questions (typo).
  const jobRule = (u: StatUser) =>
    isUserLikelySpammer({ ...u, freeQuestionsCreated: undefined })
  const sizes = oldActivation
    ? [stored.signupsReal ?? 0]
    : uniq([stored.signupsReal ?? 0, users.filter((u) => !jobRule(u)).length])
  const n = sizes.find(
    (size) =>
      size >= 1 &&
      isExact(stored.d1 * size, trades) &&
      (oldActivation || isExact(stored.activation * size, traders.length))
  )
  if (n === undefined) return { reason: 'not-reproduced' }

  // A signup day longer than 24 hours can hold trades after the first 24
  // hours, which these counts don't see.
  const activation = oldActivation
    ? apiTrades === 0 && dayHours <= 24
      ? stored.activation
      : null
    : apiTrades === 0
    ? stored.activation
    : (traders.length - apiOnlyTraders.length) / n

  return { d1: (trades - apiTrades) / n, activation, apiTrades }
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

      // One transaction per day. With --commit it holds a lock on the row: if
      // update-stats writes the day meanwhile, it waits for this and its
      // figures win. A dry run only reads, from one snapshot.
      const mode = COMMIT ? undefined : READ_ONLY_REPEATABLE_MODE
      await pg.tx({ mode }, async (tx) => {
        const row = await tx.oneOrNone<{
          d1: number | null
          activation: number | null
          signups_real: number | null
          d1_no_api: number | null
          activation_no_api: number | null
          day_hours: number
        }>(
          `select
             d1_bet_average::float8 as d1,
             activation::float8 as activation,
             signups_real::float8 as signups_real,
             d1_bet_average_no_api::float8 as d1_no_api,
             activation_no_api::float8 as activation_no_api,
             extract(epoch from
               (start_date + 1)::timestamp at time zone 'America/Los_Angeles'
               - start_date::timestamp at time zone 'America/Los_Angeles'
             )::float8 / 3600 as day_hours
           from daily_stats where start_date = $1` +
            (COMMIT ? ' for update' : ''),
          [date]
        )
        if (row?.d1 == null || row.activation == null) {
          noFigures.push(date)
          return
        }
        if (row.d1_no_api != null && row.activation_no_api != null) return
        const stored = {
          d1: row.d1,
          activation: row.activation,
          signupsReal: row.signups_real,
        }

        // One day's range, so at most one cohort comes back.
        const cohorts = await getDailyNewUsers(tx, date, next)
        if (cohorts.length > 1)
          throw new Error(`${date}: expected one cohort, got ${cohorts.length}`)
        const figures = getNoApiFigures(
          date,
          stored,
          cohorts[0]?.values ?? [],
          row.day_hours
        )
        if ('reason' in figures) {
          if (figures.reason === 'unknown-source') unknownSource.push(date)
          else notReproduced.push(date)
          return
        }
        if (figures.activation == null) activationUnknown.push(date)

        // Each figure only if still empty.
        const fill = async (
          column: string,
          value: number | null,
          current: number | null
        ) => {
          if (value == null || !Number.isFinite(value) || current != null)
            return 0
          if (!COMMIT) return 1
          const result = await tx.result(
            `update daily_stats set $2:name = $3
             where start_date = $1 and $2:name is null`,
            [date, column, value]
          )
          return result.rowCount
        }
        const d1Written = await fill(
          'd1_bet_average_no_api',
          figures.d1,
          row.d1_no_api
        )
        const activationWritten = await fill(
          'activation_no_api',
          figures.activation,
          row.activation_no_api
        )
        written.d1 += d1Written
        written.activation += activationWritten
        if (figures.apiTrades > 0 && d1Written + activationWritten > 0) {
          written.withApiTrades++
          log(
            `${date}: D1 trades ${fmt(stored.d1)} -> ${fmt(figures.d1)}, ` +
              `activation ${fmt(stored.activation)} -> ${fmt(
                figures.activation
              )}`
          )
        }
      })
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
        `before 2024 with API trades or 25 hours long (${
          activationUnknown.join(', ') || 'none'
        }). ` +
        `${noFigures.length} days without stored figures, left alone.`
    )
  })
