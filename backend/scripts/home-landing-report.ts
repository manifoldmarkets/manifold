import { readFileSync } from 'fs'
import { join } from 'path'
import * as pgPromise from 'pg-promise'

import { BROWSE_EXPOSURE_EVENT } from 'common/browse-rollout'
import {
  HOME_EXPERIMENT,
  HOME_EXPOSURE_EVENT,
  getHomeExperimentStart,
} from 'common/home/home-rollout'

// From backend/scripts, set HOME_REPORT_DATABASE_URL to a read-only reporting
// replica and HOME_EXPERIMENT_START to NEXT_PUBLIC_HOME_EXPERIMENT_START.
// yarn ts-node home-landing-report.ts YYYY-MM-DD [YYYY-MM-DD]
// UTC dates bound first exposure. The exclusive end defaults to now.
const [start, end] = process.argv.slice(2)
const asOf = new Date()
const parseDate = (value: string | undefined) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
    ? date
    : undefined
}
const from = parseDate(start)
const until = end ? parseDate(end) : asOf
if (
  process.argv.length > 4 ||
  !from ||
  !until ||
  until <= from ||
  until > asOf ||
  until.getTime() - from.getTime() > 90 * 86400000
) {
  throw new Error(
    'Use a UTC start date and optional exclusive end, increasing, no later than today, at most 90 days apart.'
  )
}

const launch = getHomeExperimentStart(process.env.HOME_EXPERIMENT_START)
const connectionString = process.env.HOME_REPORT_DATABASE_URL
if (!connectionString || launch === undefined || launch >= until.getTime()) {
  throw new Error(
    'Set HOME_REPORT_DATABASE_URL and a valid HOME_EXPERIMENT_START before the cohort end.'
  )
}
const launchTime = new Date(launch).toISOString()
const pgp = pgPromise()
const database = pgp({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 10000,
  statement_timeout: 30000,
  query_timeout: 35000,
})
const mode = new pgp.txMode.TransactionMode({
  tiLevel: pgp.txMode.isolationLevel.repeatableRead,
  readOnly: true,
})

type Summary = {
  variant: string
  browse_params: boolean | null
  entrants: number
  with_browse_params: number
  assignment_conflicts: number
  mature_1d: number
  signups_1d: number
  bet_presses: number
  market_clicks: number
  mature_2d: number
  signups_in_mature_2d: number
  funded: number
  mature_7d: number
  returned: number
}

type Daily = { day: string; variant: string; entrants: number; signups: number }

const rate = (count: number, total: number) =>
  total ? `${((100 * count) / total).toFixed(2)}%` : 'n/a'

async function report() {
  await database.tx({ mode }, async (pg) => {
    await pg.none(
      "set local time zone 'UTC'; set local enable_nestloop = off; set local lock_timeout = '2s'"
    )
    const { summary, daily } = await pg.one<{
      summary: Summary[]
      daily: Daily[]
    }>(readFileSync(join(__dirname, 'home-landing-report.sql'), 'utf8'), [
      from!.toISOString(),
      until!.toISOString(),
      asOf.toISOString(),
      HOME_EXPOSURE_EVENT,
      BROWSE_EXPOSURE_EVENT,
      HOME_EXPERIMENT,
      launchTime,
    ])
    console.log(
      `Production ${HOME_EXPERIMENT} first exposures from ${start} until ${
        end ?? asOf.toISOString()
      } UTC`
    )
    console.log(
      'Each browser keeps its first arm. Null browse_params covers the full arm. Rates use fully observed windows.'
    )
    console.log(
      'Primary conversion requires signup within 24h of entry and a funded buy within 24h of signup. Allow 48h per entrant.'
    )
    console.log(
      'First-day presses and market link clicks use Home events in treatment and signed-out Browse events on / in control. Return means Home or Browse after 24h and before day 7.'
    )
    console.table(
      summary.map((row) => ({
        ...row,
        signup_rate: rate(row.signups_1d, row.mature_1d),
        primary_rate: rate(row.funded, row.mature_2d),
        funded_per_signup: rate(row.funded, row.signups_in_mature_2d),
        presses_per_entrant: row.mature_1d
          ? (row.bet_presses / row.mature_1d).toFixed(3)
          : 'n/a',
        clicks_per_entrant: row.mature_1d
          ? (row.market_clicks / row.mature_1d).toFixed(3)
          : 'n/a',
        return_rate: rate(row.returned, row.mature_7d),
      }))
    )
    console.log(
      'UTC calendar counts by event day, including incomplete days and next-day signups from this cohort.'
    )
    console.table(daily)
  })
}

report()
  .catch(() => {
    console.error(
      'Home report failed. Check the reporting connection and query limits.'
    )
    process.exitCode = 1
  })
  .finally(() => pgp.end())
