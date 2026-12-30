import { MINUTE_MS } from 'common/util/time'
import { wrappedYearStart } from 'common/wrapped'
import type { SupabaseDirectClientTimeout, SupabaseTransaction } from './init'
import {
  StoredWrappedStats,
  wrappedQuery,
  wrappedResult,
  WrappedRow,
  WrappedState,
} from './wrapped'

// Bump for formula/state changes or to repair historical re-resolutions.
export const WRAPPED_VERSION = 3
const COMMIT_LAG_MS = 15 * MINUTE_MS
const configuredLimit = Number(process.env.WRAPPED_FULL_CONCURRENCY)
const fullLimit =
  Number.isSafeInteger(configuredLimit) && configuredLimit > 0
    ? configuredLimit
    : 4

type Entry = {
  stats: StoredWrappedStats | null
  through: string | null
  cooling: boolean
  failures: number
}
type Outcome =
  | StoredWrappedStats
  | { status: 'pending' }
  | { status: 'failed'; error: unknown }

function needsWrappedRefresh(year: number, through: number, cutoff: number) {
  const end = wrappedYearStart(year + 1)
  return through < end && (cutoff >= end || cutoff - through >= 10 * MINUTE_MS)
}

// Transaction-scoped locks survive neither a rollback nor a lost connection.
// The two namespaces keep account locks separate from global compute slots.
async function tryLock(
  tx: SupabaseTransaction,
  namespace: string,
  key: string
) {
  const { locked } = await tx.one<{ locked: boolean }>(
    'select pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) as locked',
    [namespace, key]
  )
  return locked
}

async function takeSlot(tx: SupabaseTransaction) {
  for (let i = 0; i < fullLimit; i++) {
    if (await tryLock(tx, 'wrapped.full', String(i))) return true
  }
  return false
}

async function computeWrapped(
  tx: SupabaseTransaction,
  user: string,
  year: number,
  cutoff: number,
  prior?: { stats: StoredWrappedStats; state: WrappedState }
) {
  if (!prior) await tx.none("set local statement_timeout = '5min'")
  const { sql, params } = wrappedQuery(user, year, cutoff, prior)
  const row = await tx.one<WrappedRow>(sql, params)
  return wrappedResult(row, year, params.end)
}

// Entry point for both the read-service API and the resumable backfill. Read
// after acquiring the lock, so a poll can't race another worker's commit.
export async function getStoredWrapped(
  pg: SupabaseDirectClientTimeout,
  user: string,
  year: number,
  mode: 'open' | 'backfill' | 'sample' = 'open'
): Promise<Outcome> {
  return pg.tx(async (tx): Promise<Outcome> => {
    if (mode === 'sample') await tx.none('set transaction read only')
    if (!(await tryLock(tx, 'wrapped.user', user + ':' + year)))
      return { status: 'pending' }
    // Resolutions, bets and bonuses can be timestamped before they commit.
    // Use the same delayed cutoff for refresh cadence and year-end finalization.
    const cutoff = Math.max(wrappedYearStart(year), Date.now() - COMMIT_LAG_MS)
    // The timing sample shares both locks, but needs no migrated table.
    if (mode === 'sample') {
      if (!(await takeSlot(tx))) return { status: 'pending' }
      return (await computeWrapped(tx, user, year, cutoff)).stats
    }
    const key = { user, year, version: WRAPPED_VERSION }
    const entry = await tx.oneOrNone<Entry>(
      `
      select case when version = $[version] then stats end as stats,
        computed_through as through, retry_after > now() as cooling, failures
      from user_wrapped where user_id = $[user] and year = $[year]`,
      key
    )
    if (
      entry?.stats &&
      entry.through &&
      (mode === 'backfill' ||
        entry.cooling ||
        !needsWrappedRefresh(year, Date.parse(entry.through), cutoff))
    )
      return entry.stats
    if (entry?.cooling)
      return {
        status: 'failed',
        error: new Error('Wrapped retry cooling down'),
      }
    // An order counts by the day it was placed, but can fill much later, and a
    // refresh never looks back at it. So the last count of a year starts over.
    const full = !entry?.stats || cutoff >= wrappedYearStart(year + 1)
    if (full && !(await takeSlot(tx))) return { status: 'pending' }

    // A savepoint lets us record a cooldown even after a statement timeout.
    // Publish the snapshot, internal state and watermark atomically.
    try {
      const stats = await tx.tx(async (inner) => {
        const prior =
          !full && entry?.stats && entry.through
            ? {
                stats: {
                  ...entry.stats,
                  end: new Date(entry.through).toISOString(),
                },
                state: (
                  await inner.one<{ state: WrappedState }>(
                    'select state from user_wrapped where user_id = $[user] and year = $[year]',
                    key
                  )
                ).state,
              }
            : undefined
        const result = await computeWrapped(inner, user, year, cutoff, prior)
        await inner.none(
          `
          insert into user_wrapped (user_id, year, version, stats, state, computed_through, computed_at)
          values ($[user],$[year],$[version],$[stats:json],$[state:json],$[through],clock_timestamp())
          on conflict (user_id,year) do update set
            version = excluded.version, stats = excluded.stats, state = excluded.state,
            computed_through = excluded.computed_through, computed_at = excluded.computed_at,
            failures = 0, retry_after = null`,
          { ...key, ...result, through: result.stats.end }
        )
        return result.stats
      })
      return stats
    } catch (error) {
      const seconds = Math.min(300, 5 * 2 ** (entry?.failures ?? 0))
      await tx.none(
        `
        insert into user_wrapped (user_id, year, version, failures, retry_after)
        values ($[user],$[year],$[version],1,clock_timestamp() + $[seconds] * interval '1 second')
        on conflict (user_id,year) do update set
          failures = user_wrapped.failures + 1, retry_after = excluded.retry_after`,
        { ...key, seconds }
      )
      return entry?.stats ?? { status: 'failed', error }
    }
  })
}
