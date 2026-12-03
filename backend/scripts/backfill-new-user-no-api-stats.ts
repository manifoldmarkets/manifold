// Fills daily_stats.d1_bet_average_no_api and activation_no_api for past days:
// the D1 trades and activation figures for new users without the trades they
// placed through the API, shown by the "Exclude API trades" checkbox on
// /stats. The update-stats job writes both for the days it computes (about the
// last two months on its first run); this fills in the days before that.
//
// A day's figure is its stored figure minus the API part, measured now on the
// cohort the job uses (getDailyNewUsers, without likely spam):
//   d1_bet_average_no_api = d1_bet_average - API trades per new user
//   activation_no_api     = activation - share of new users whose only
//                           first-day trades were API ones
// While a day's cohort is unchanged since the job computed it, that is exactly
// what the job would write. When it has changed (an account deleted, a bio
// edited), the stored figure is still the one adjusted, so ticking the box
// only ever takes API trades out of the line people already see. Those days
// are listed, with the stored and recomputed figures.
//
// Orders have recorded is_api since 2023-05-19, so it starts there. Earlier
// days stay null and the line starts at that date. Perp events carry isApi in
// data, from the start of perps or soon after; any unflagged ones count as
// not API. Days that already have both figures are skipped, so rerunning is
// safe.
//
// Usage (from backend/scripts):
//   Dry run (default, no writes):  npx ts-node backfill-new-user-no-api-stats.ts 2023-05-19 2026-12-04
//   Write the figures:             npx ts-node backfill-new-user-no-api-stats.ts 2023-05-19 2026-12-04 --commit
// <end> is exclusive, like update-stats. Run it after the migration that adds
// the columns (2026120301_daily_stats_new_user_no_api.sql).

import * as dayjs from 'dayjs'

import { runScript } from './run-script'
import { log } from 'shared/utils'
import { average } from 'common/util/math'
import {
  d1NonApiBetCount,
  getDailyNewUsers,
  isUserLikelySpammer,
} from '../scheduler/src/jobs/update-stats'

const FIRST_API_DAY = '2023-05-19'
// A recomputed figure further than this from the stored one means the day's
// cohort has changed since the job computed it.
const DRIFT = { d1: 0.005, activation: 0.0005 }

const COMMIT = process.argv.includes('--commit')
const [start, end] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const dateregex = /^\d{4}-\d{2}-\d{2}$/

const clamp = (x: number, max: number) => Math.min(Math.max(x, 0), max)
const fmt = (x: number) => (Math.round(x * 1e4) / 1e4).toString()

if (require.main === module)
  runScript(async ({ pg }) => {
    if (!dateregex.test(start ?? '') || !dateregex.test(end ?? '')) {
      log.error(
        'Usage: ts-node backfill-new-user-no-api-stats.ts <start> <end> [--commit]'
      )
      process.exit(1)
    }
    if (start < FIRST_API_DAY) {
      log.error(
        `Start on or after ${FIRST_API_DAY}. Before it, API trades can't be told apart.`
      )
      process.exit(1)
    }

    let written = 0
    let withApiTrades = 0
    const noFigures: string[] = []
    const changedCohorts: string[] = []
    for (
      let day = dayjs(start);
      day.isBefore(dayjs(end));
      day = day.add(1, 'day')
    ) {
      const date = day.format('YYYY-MM-DD')
      const next = day.add(1, 'day').format('YYYY-MM-DD')

      const stored = await pg.oneOrNone<{
        d1: number | null
        activation: number | null
        d1_no_api: number | null
        activation_no_api: number | null
      }>(
        `select
           d1_bet_average::float8 as d1,
           activation::float8 as activation,
           d1_bet_average_no_api::float8 as d1_no_api,
           activation_no_api::float8 as activation_no_api
         from daily_stats where start_date = $1`,
        [date]
      )
      if (stored?.d1 == null || stored.activation == null) {
        noFigures.push(date)
        continue
      }
      if (stored.d1_no_api != null && stored.activation_no_api != null) continue

      // One day's range, so at most one cohort comes back.
      const cohorts = await getDailyNewUsers(pg, date, next)
      if (cohorts.length > 1) {
        log.error(`${date}: expected one cohort, got ${cohorts.length}`)
        process.exit(1)
      }
      const users = (cohorts[0]?.values ?? []).filter(
        (u) => !isUserLikelySpammer(u)
      )

      const apiPerUser = average(users.map((u) => u.d1ApiBetCount))
      const apiOnlyShare = average(
        users.map((u) =>
          u.d1BetCount > 0 && d1NonApiBetCount(u) === 0 ? 1 : 0
        )
      )
      const d1NoApi = clamp(stored.d1 - apiPerUser, stored.d1)
      const activationNoApi = clamp(
        stored.activation - apiOnlyShare,
        stored.activation
      )
      if (!Number.isFinite(d1NoApi) || !Number.isFinite(activationNoApi)) {
        noFigures.push(date)
        continue
      }

      const freshD1 = average(users.map((u) => u.d1BetCount))
      const freshActivation = average(
        users.map((u) => (u.d1BetCount > 0 ? 1 : 0))
      )
      if (
        Math.abs(freshD1 - stored.d1) > DRIFT.d1 ||
        Math.abs(freshActivation - stored.activation) > DRIFT.activation
      ) {
        changedCohorts.push(date)
        log(
          `${date}: cohort changed since it was computed. D1 trades stored ` +
            `${fmt(stored.d1)}, now ${fmt(freshD1)}; activation stored ` +
            `${fmt(stored.activation)}, now ${fmt(freshActivation)}. ` +
            `Adjusting the stored figures.`
        )
      }
      if (apiPerUser > 0) {
        withApiTrades++
        log(
          `${date}: D1 trades ${fmt(stored.d1)} -> ${fmt(d1NoApi)}, ` +
            `activation ${fmt(stored.activation)} -> ${fmt(activationNoApi)}`
        )
      }

      if (COMMIT) {
        await pg.none(
          `update daily_stats
           set d1_bet_average_no_api = $2, activation_no_api = $3
           where start_date = $1`,
          [date, d1NoApi, activationNoApi]
        )
      }
      written++
    }

    log(
      `${COMMIT ? 'Wrote' : 'Would write'} ${written} days ${start}..${end} ` +
        `(${withApiTrades} with API trades by new users). ` +
        `${changedCohorts.length} days with a changed cohort: ` +
        `${changedCohorts.join(', ') || 'none'}. ` +
        `${noFigures.length} days without stored figures, left alone: ` +
        `${noFigures.join(', ') || 'none'}.`
    )
  })
