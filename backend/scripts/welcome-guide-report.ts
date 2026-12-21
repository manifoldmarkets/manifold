import { readFileSync } from 'fs'
import { join } from 'path'
import * as pgPromise from 'pg-promise'
import { parseWelcomeStart } from 'common/onboarding'

// WELCOME_REPORT_DATABASE_URL must explicitly point at a reporting replica.
// Use the same launch instant as the web build, and a fixed stop after a pause.
// yarn --cwd backend/scripts ts-node welcome-guide-report.ts START_UTC [STOP_UTC]
const [start, stop] = process.argv.slice(2)
const from = parseWelcomeStart(start)
const until = stop === undefined ? Date.now() : parseWelcomeStart(stop)
if (
  !Number.isFinite(from) ||
  !Number.isFinite(until) ||
  until <= from ||
  until > Date.now() ||
  until - from > 90 * 86400000
) {
  throw new Error(
    'Use an increasing UTC signup window (YYYY-MM-DDTHH:mm:ssZ), up to 90 days, ending no later than now.'
  )
}

const connectionString = process.env.WELCOME_REPORT_DATABASE_URL
if (!connectionString)
  throw new Error(
    'Set WELCOME_REPORT_DATABASE_URL to a read-only reporting replica.'
  )
const pgp = pgPromise()
const db = pgp({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 10000,
  statement_timeout: 120000,
  query_timeout: 125000,
})
const mode = new pgp.txMode.TransactionMode({
  readOnly: true,
  tiLevel: pgp.txMode.isolationLevel.repeatableRead,
})
const sql = readFileSync(join(__dirname, 'welcome-guide-report.sql'), 'utf8')

async function report() {
  await db.tx({ mode }, async (tx) => {
    await tx.none("set local lock_timeout = '2s'")
    const rows = await tx.manyOrNone(sql, [
      new Date(from).toISOString(),
      new Date(until).toISOString(),
    ])
    console.log(
      'Signup window (UTC, end exclusive)',
      new Date(from).toISOString(),
      new Date(until).toISOString()
    )
    console.table(rows)
    if (rows.some((row) => row.arm === 'unassigned'))
      console.warn(
        'Check missing assignment before interpreting the experiment.'
      )
  })
}
report()
  .catch(() => {
    console.error(
      'Report failed. Check replica access and lag, or try a shorter signup window.'
    )
    process.exitCode = 1
  })
  .finally(() => pgp.end())
