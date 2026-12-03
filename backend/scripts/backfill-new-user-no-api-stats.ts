// Fills daily_stats.d1_bet_average_no_api and activation_no_api for past days:
// the D1 trades and activation figures for new users without the trades they
// placed through the API, shown by the "Exclude API trades" checkbox on
// /stats. The update-stats job writes both for the days it computes (about the
// last two months on its first run); this fills in the days before that.
//
// A day's figures are its stored figures minus the API part, counted now on
// that day's new users and divided by the number of new users the stored
// figures were averaged over:
//   d1_bet_average_no_api = d1_bet_average - API trades / n
//   activation_no_api     = activation - users whose only first-day trades
//                           were API ones / n
// n is not stored, and it is not always signups_real, which the job writes
// only for the days a run covers, not for the earlier days it recomputes. n is
// the user count that makes both stored figures a whole number of trades and
// of traders: tried from today's trade and trader counts, then signups_real,
// then today's count of new users who aren't likely spam.
// - "exact": today's trades and traders match the stored figures at n, so the
//   result is what the job would write.
// - "approximate": n fits the stored figures but trades have changed since
//   (mostly 2023: accounts and trades changed after the day was computed).
//   The API trades taken out are today's count.
// - "unmatched": no n fits. Both figures are left empty and the day listed.
// Days whose new users placed no API trades keep their stored figures.
// Subtracting from the stored figures means ticking the box only ever takes
// API trades out of the line people already see.
//
// Orders have recorded is_api since 2023-05-19, so it starts there. Earlier
// days stay empty. Perp events carry isApi in data; any without it count as
// not API. Each figure is written only if still empty, so rerunning is safe,
// and a figure the job writes meanwhile is kept.
//
// Usage (from backend/scripts):
//   Dry run (default, no writes):  npx ts-node backfill-new-user-no-api-stats.ts 2023-05-19 2026-12-04
//   Write the figures:             npx ts-node backfill-new-user-no-api-stats.ts 2023-05-19 2026-12-04 --commit
// <end> is exclusive, like update-stats. Run it after the migration that adds
// the columns (2026120301_daily_stats_new_user_no_api.sql).

import * as dayjs from 'dayjs'
import { sumBy } from 'lodash'

import { runScript } from './run-script'
import { log } from 'shared/utils'
import {
  FIRST_API_BET_DAY,
  StatUser,
  d1NonApiBetCount,
  getDailyNewUsers,
  isUserLikelySpammer,
} from '../scheduler/src/jobs/update-stats'

type StoredFigures = {
  d1: number
  activation: number
  signupsReal: number | null
}
type NoApiFigures = {
  d1: number
  activation: number
  match: 'no-api' | 'exact' | 'approximate'
}

const COMMIT = process.argv.includes('--commit')
const [start, end] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const dateregex = /^\d{4}-\d{2}-\d{2}$/

const isWhole = (x: number) => Math.abs(x - Math.round(x)) < 1e-6
const clamp = (x: number, max: number) => Math.min(Math.max(x, 0), max)
const fmt = (x: number) => (Math.round(x * 1e4) / 1e4).toString()

// The figures without API trades for one day, from its stored figures and
// its new users as they are now, or undefined when they can't be matched.
// Users with a trade are never counted as likely spam, so trade and trader
// counts don't depend on the spam rule; only n does, and n comes from the
// stored figures.
export const getNoApiFigures = (
  stored: StoredFigures,
  users: StatUser[]
): NoApiFigures | undefined => {
  // No users found for a day that had some: nothing to check against.
  if (users.length === 0 && (stored.signupsReal ?? 0) > 0) return undefined

  const traders = users.filter((u) => u.d1BetCount > 0)
  const trades = sumBy(traders, (u) => u.d1BetCount)
  const apiTrades = sumBy(traders, (u) => u.d1ApiBetCount)
  const apiOnlyTraders = traders.filter((u) => d1NonApiBetCount(u) === 0)
  if (apiTrades === 0)
    return { d1: stored.d1, activation: stored.activation, match: 'no-api' }

  const candidates = [
    stored.d1 > 0 ? Math.round(trades / stored.d1) : undefined,
    stored.activation > 0
      ? Math.round(traders.length / stored.activation)
      : undefined,
    stored.signupsReal ?? undefined,
    users.filter((u) => !isUserLikelySpammer(u)).length,
  ]
  const n = candidates.find(
    (c): c is number =>
      c !== undefined &&
      Number.isInteger(c) &&
      c >= 1 &&
      isWhole(stored.d1 * c) &&
      isWhole(stored.activation * c)
  )
  if (n === undefined) return undefined

  const exact =
    Math.round(stored.d1 * n) === trades &&
    Math.round(stored.activation * n) === traders.length
  return {
    d1: clamp(stored.d1 - apiTrades / n, stored.d1),
    activation: clamp(
      stored.activation - apiOnlyTraders.length / n,
      stored.activation
    ),
    match: exact ? 'exact' : 'approximate',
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

    const counts = { 'no-api': 0, exact: 0, approximate: 0 }
    const noFigures: string[] = []
    const unmatched: string[] = []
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
      const figures = getNoApiFigures(stored, cohorts[0]?.values ?? [])
      if (
        !figures ||
        !Number.isFinite(figures.d1) ||
        !Number.isFinite(figures.activation)
      ) {
        unmatched.push(date)
        log(
          `${date}: unmatched, left empty. Stored D1 trades ` +
            `${fmt(stored.d1)}, activation ${fmt(stored.activation)}, ` +
            `signups ${stored.signupsReal ?? 'none'}.`
        )
        continue
      }
      counts[figures.match]++
      if (figures.match !== 'no-api') {
        log(
          `${date} (${figures.match}): D1 trades ${fmt(stored.d1)} -> ` +
            `${fmt(figures.d1)}, activation ${fmt(stored.activation)} -> ` +
            `${fmt(figures.activation)}`
        )
      }

      if (COMMIT) {
        // Only fills what is still empty, so a figure the job wrote since the
        // read above stays.
        await pg.none(
          `update daily_stats
           set d1_bet_average_no_api = coalesce(d1_bet_average_no_api, $2),
             activation_no_api = coalesce(activation_no_api, $3)
           where start_date = $1`,
          [date, figures.d1, figures.activation]
        )
      }
    }

    const written = counts['no-api'] + counts.exact + counts.approximate
    log(
      `${COMMIT ? 'Wrote' : 'Would write'} ${written} days ${start}..${end}: ` +
        `${counts['no-api']} without API trades by new users, ` +
        `${counts.exact} exact, ${counts.approximate} approximate. ` +
        `${unmatched.length} unmatched, left empty: ` +
        `${unmatched.join(', ') || 'none'}. ` +
        `${noFigures.length} without stored figures, left alone: ` +
        `${noFigures.join(', ') || 'none'}.`
    )
  })
