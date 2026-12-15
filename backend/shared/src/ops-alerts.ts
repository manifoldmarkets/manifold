// Fewer alert emails for failures that fix themselves. On prod a log.error
// line can email (GCP log-based alert policies), a log.warn line never does;
// the daily ops digest (shared/ops-digest.ts) lists both.
//
// - retrySerializationFailures: a transaction that lost a serialization race
//   or a deadlock runs again at once, in the same run.
// - createFailureTracker: a failure that keeps happening WARNs until it has
//   lasted long enough to need a person, then ERRORs once, then at most
//   hourly while it keeps failing, and logs INFO when it recovers.
// - isProviderAuthFailure: a provider refusing our key or plan, which no
//   retry fixes: a tracker escalates it at once.
//
// Only for failures nobody needs to act on the first time. Anything that
// needs a person, or puts money at risk, still logs ERROR at once.

import { DAY_MS, HOUR_MS, sleep } from 'common/util/time'
import { log, LogDetails } from './monitoring/log'
import { DIGEST_TAG } from './monitoring/log-counts'

export { DIGEST_TAG }

/** A Postgres serialization failure (40001) or deadlock (40P01). */
export const isSerializationFailure = (error: unknown) => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code: unknown }).code
      : undefined
  return code === '40001' || code === '40P01'
}

/**
 * Run `work`, and run it again (up to `attempts` in all) while it fails with a
 * serialization failure or deadlock, after a random 100–500 ms wait so
 * transactions that collided don't collide again in step.
 *
 * Only for work whose every try is the whole transaction again, from a fresh
 * read, with no side effect (payout, notification, broadcast) before it
 * commits: a failed try then left nothing behind. `canRetry` narrows it
 * further, e.g. to failures before the commit. Any other error, and the last
 * failure, is thrown.
 */
export async function retrySerializationFailures<T>(
  work: () => Promise<T>,
  opts: {
    attempts?: number
    canRetry?: (error: unknown) => boolean
    onRetry?: (error: unknown, attempt: number) => void
    wait?: (ms: number) => Promise<unknown>
  } = {}
): Promise<T> {
  const { attempts = 3, canRetry, onRetry, wait = sleep } = opts
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (error) {
      if (
        attempt >= attempts ||
        !isSerializationFailure(error) ||
        (canRetry && !canRetry(error))
      )
        throw error
      onRetry?.(error, attempt)
      await wait(100 + Math.random() * 400)
      // Asked again after the wait: the caller's run may have ended in it.
      if (canRetry && !canRetry(error)) throw error
    }
  }
}

/**
 * A provider refusing our credentials or plan: HTTP 401 or 403, an invalid
 * or missing key. Nobody's retry fixes it, so it needs a person at once.
 * Reads a `status` (BdlHttpError has one) or the message (the Odds API
 * client's "Odds API /scores error for x: 401 Unauthorized").
 */
export const isProviderAuthFailure = (error: unknown) => {
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status: unknown }).status
      : undefined
  if (status === 401 || status === 403) return true
  const message = error instanceof Error ? error.message : String(error)
  return /\bHTTP 40[13]\b|\b40[13] (?:Unauthorized|Forbidden)\b|unauthori[sz]ed|forbidden|invalid (?:api )?key|key is required|API_KEY (?:env var )?is not (?:set|configured)/i.test(
    message
  )
}

export type FailureTrackerOptions = {
  /** Names the tracker in its recovery line, e.g. '[oracle-feeds] tick'. */
  label: string
  /** ERROR once a key has been failing this long, from its first failure. */
  afterMs?: number
  /** ERROR at this many failures in a row. */
  afterFailures?: number
  /** While a key keeps failing, at most one ERROR this often. */
  repeatMs?: number
}

export type FailureOptions = {
  props?: LogDetails
  now?: number
  /**
   * ERROR now, whatever the streak's length (an auth failure, a feed already
   * stale), unless the key ERRORed within `repeatMs`.
   */
  escalate?: boolean
}

type Streak = {
  since: number
  last: number
  failures: number
  erroredAt?: number
}

// A streak with no failure for a day is over, success or not: a key that is
// no longer tried (a market resolved by hand) must not count toward a future
// one, or hold memory.
const STREAK_EXPIRY_MS = DAY_MS

export const formatDuration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}

const describeStreak = (s: Streak, now: number) =>
  s.failures === 1
    ? '1 failure'
    : `${s.failures} failures in a row over ${formatDuration(now - s.since)}`

/**
 * Consecutive failures per key (a market, a feed, a provider read), in this
 * process's memory. `fail` logs one line per failure: WARN, tagged for the
 * digest, until the key has failed `afterFailures` times in a row or for
 * `afterMs`, or the failure escalates; then one ERROR, and at most one ERROR
 * per `repeatMs` (an hour) while it keeps failing, with WARNs between. Only
 * `succeed` ends a streak (with one INFO line): failures spaced out, however
 * far apart, are one streak until something works (or a day passes with no
 * failure at all).
 */
export function createFailureTracker(opts: FailureTrackerOptions) {
  const { label, afterMs, afterFailures, repeatMs = HOUR_MS } = opts
  const streaks = new Map<string, Streak>()

  const expire = (now: number) => {
    for (const [key, s] of streaks)
      if (now - s.last > STREAK_EXPIRY_MS) streaks.delete(key)
  }

  return {
    /** Record a failure of `key` and log `message` at WARN or ERROR. */
    fail(
      key: string,
      message: string,
      { props, now = Date.now(), escalate = false }: FailureOptions = {}
    ): 'warn' | 'error' {
      expire(now)
      let s = streaks.get(key)
      if (!s) {
        s = { since: now, last: now, failures: 0 }
        streaks.set(key, s)
      }
      s.failures++
      s.last = now
      const details = {
        ...props,
        alertKey: key,
        failures: s.failures,
        failingForMs: now - s.since,
      }
      const due =
        escalate ||
        (afterFailures !== undefined && s.failures >= afterFailures) ||
        (afterMs !== undefined && now - s.since >= afterMs)
      if (due && (s.erroredAt === undefined || now - s.erroredAt >= repeatMs)) {
        s.erroredAt = now
        log.error(`${message} (${describeStreak(s, now)})`, details)
        return 'error'
      }
      log.warn(message, { ...details, ...DIGEST_TAG })
      return 'warn'
    },
    /** Record a success of `key`; logs INFO if it ends a streak. */
    succeed(key: string) {
      const s = streaks.get(key)
      if (!s) return false
      streaks.delete(key)
      log.info(`${label} ${key} recovered after ${describeStreak(s, s.last)}`)
      return true
    },
    /** For tests and diagnostics. */
    failures: (key: string) => streaks.get(key)?.failures ?? 0,
  }
}

export type FailureTracker = ReturnType<typeof createFailureTracker>
