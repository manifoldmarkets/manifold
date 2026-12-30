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
const DAY_MS = 86_400_000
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
  until.getTime() - from.getTime() > 90 * DAY_MS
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
const cohortStart = from.getTime()
const cohortEnd = until.getTime()
const scanEnd = Math.min(asOf.getTime(), cohortEnd + 7 * DAY_MS)
const launchTime = launch
const pgp = pgPromise()
const database = pgp({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 10000,
  statement_timeout: 120000,
  query_timeout: 125000,
})
const mode = new pgp.txMode.TransactionMode({
  tiLevel: pgp.txMode.isolationLevel.readCommitted,
  readOnly: true,
})

const counts = [
  'entrants',
  'with_browse_params',
  'assignment_conflicts',
  'mature_1d',
  'signups_1d',
  'bet_presses',
  'market_clicks',
  'mature_2d',
  'signups_in_mature_2d',
  'funded',
  'mature_7d',
  'returned',
] as const

type Summary = {
  variant: string
  browse_params: boolean | null
} & Record<(typeof counts)[number], number>

type EventRow = { name: string; browser_id: string }
type Daily = { day: string; variant: string; entrants: number; signups: number }

const rate = (count: number, total: number) =>
  total ? `${((100 * count) / total).toFixed(2)}%` : 'n/a'

const iso = (ms: number) => new Date(ms).toISOString()

async function* readCohorts(pg: pgPromise.ITask<unknown>) {
  const firstScanDay = Math.floor(launchTime / DAY_MS) * DAY_MS
  const eventsSql = readFileSync(
    join(__dirname, 'home-landing-events.sql'),
    'utf8'
  )
  const reportSql = readFileSync(
    join(__dirname, 'home-landing-report.sql'),
    'utf8'
  )
  const firstDay = new Map<string, number>()
  const pending = new Map<number, EventRow[]>()
  // Read each day once. Keep only browser ids for earlier visitors and
  // at most eight UTC days of events for entrants still in follow-up.
  for (let day = firstScanDay; day < scanEnd; day += DAY_MS) {
    const next = Math.min(day + DAY_MS, scanEnd)
    const rows = await pg.manyOrNone<EventRow>({
      text: eventsSql,
      values: [
        iso(Math.max(day, launchTime)),
        iso(next),
        iso(cohortStart),
        HOME_EXPOSURE_EVENT,
        BROWSE_EXPOSURE_EVENT,
        HOME_EXPERIMENT,
      ],
    })
    if (day < cohortEnd) {
      for (const row of rows) {
        if (row.name === HOME_EXPOSURE_EVENT && !firstDay.has(row.browser_id))
          firstDay.set(row.browser_id, day)
      }
      if (day >= cohortStart) pending.set(day, [])
    }
    // SQL chooses the exact first exposure by time and id, even for ties.
    for (const row of rows) {
      const entryDay = firstDay.get(row.browser_id)
      if (entryDay !== undefined) pending.get(entryDay)?.push(row)
    }

    for (const [entryDay, events] of pending) {
      if (next < scanEnd && day < entryDay + 7 * DAY_MS) break
      pending.delete(entryDay)
      if (!events.length) continue
      yield pg.one<{ summary: Summary[]; daily: Daily[] }>({
        text: reportSql,
        values: [
          iso(entryDay),
          iso(Math.min(entryDay + DAY_MS, cohortEnd)),
          asOf.toISOString(),
          HOME_EXPOSURE_EVENT,
          BROWSE_EXPOSURE_EVENT,
          JSON.stringify(events),
        ],
      })
    }
  }
}

async function report() {
  await database.tx({ mode }, async (pg) => {
    await pg.none(
      "set local time zone 'UTC'; set local enable_nestloop = off; set local lock_timeout = '2s'"
    )
    const totals = new Map<string, Summary>()
    const calendar = new Map<string, Daily>()

    for await (const result of readCohorts(pg)) {
      for (const row of result.summary) {
        const key = `${row.variant}/${row.browse_params}`
        const total = totals.get(key)
        if (!total) totals.set(key, row)
        else for (const count of counts) total[count] += row[count]
      }
      // Two consecutive entry days can share a signup date.
      for (const row of result.daily) {
        const key = `${row.day}/${row.variant}`
        const total = calendar.get(key)
        if (!total) calendar.set(key, row)
        else {
          total.entrants += row.entrants
          total.signups += row.signups
        }
      }
    }
    const summary = [...totals.values()].sort(
      (a, b) =>
        String(a.variant).localeCompare(String(b.variant)) ||
        Number(a.browse_params ?? -1) - Number(b.browse_params ?? -1)
    )
    const daily = [...calendar.values()].sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        String(a.variant).localeCompare(String(b.variant))
    )
    console.log(
      `Production ${HOME_EXPERIMENT} first exposures from ${start} until ${
        end ?? asOf.toISOString()
      } UTC`
    )
    console.log(
      'Each browser keeps its first arm. Null browse_params covers the full arm. Rates use fully observed windows.'
    )
    console.log(
      'Primary conversion requires signup within 24h of entry. Within 24h of signup the user must fill a buy, open a perp or add to one. Allow 48h per entrant.'
    )
    console.log(
      'Both arms count first-day Home presses and clicks plus signed-out Browse activity on /. Return means Home or Browse after 24h and before day 7.'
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
  .catch((error: NodeJS.ErrnoException) => {
    console.error(
      'Home report failed. Check the reporting connection and query limits.'
    )
    if (typeof error?.message === 'string') {
      const detail = [error.code, error.message].filter(Boolean).join(' ')
      console.error(detail.replaceAll(connectionString, '[redacted]'))
    }
    process.exitCode = 1
  })
  .finally(() => pgp.end())
