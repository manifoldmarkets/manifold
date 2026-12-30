import { pacificStartOfDayMs } from './streak-snapshot'
import {
  isWelcomeActivity,
  WelcomeActivity,
  WelcomeTotals,
  welcomeHistory,
} from './welcome-activity'

const pacificDay = (now: number) =>
  new Date(pacificStartOfDayMs(new Date(now))).toISOString().slice(0, 10)

// One in-flight refresh and one snapshot per process. Never let a client
// choose the range or trigger a full-history read on every signup.
export function createWelcomeActivityCache(
  history: (
    day: string
  ) => Promise<NonNullable<ReturnType<typeof welcomeHistory>>>,
  countNew: (start: string, end: string) => Promise<WelcomeTotals>
) {
  let base:
    | {
        day: string
        since: number
        snapshot: Awaited<ReturnType<typeof history>>
        markets: number
        trades: number
      }
    | undefined
  let current: WelcomeActivity | undefined
  let pending: Promise<WelcomeActivity | null> | undefined
  let retryAt = 0

  async function load(now: number): Promise<WelcomeActivity> {
    const day = pacificDay(now)
    const start = pacificStartOfDayMs(new Date(now))
    // Align the cutoff to a minute. Refresh the full current day periodically
    // for late fills, and only recount the recent tail between those refreshes.
    if (!base || base.day !== day || now - base.since > 15 * 60_000) {
      const since = Math.max(
        start,
        Math.floor((now - 60_000) / 60_000) * 60_000
      )
      const snapshot = await history(day)
      // The nightly job may not have published yesterday yet. Fill that gap
      // once, never counting a period in both the daily rows and the live tail.
      const [gap, prior] = await Promise.all([
        snapshot.nextDay === day
          ? undefined
          : countNew(
              new Date(
                pacificStartOfDayMs(new Date(snapshot.nextDay + 'T12:00:00Z'))
              ).toISOString(),
              new Date(start).toISOString()
            ),
        since === start
          ? { markets: 0, trades: 0 }
          : countNew(
              new Date(start).toISOString(),
              new Date(since).toISOString()
            ),
      ])
      if (gap) {
        snapshot.trades += gap.trades
        snapshot.markets += gap.markets
      }
      base = { day, since, snapshot, ...prior }
    }
    const recent = await countNew(
      new Date(base.since).toISOString(),
      new Date(now).toISOString()
    )
    const today = {
      day,
      markets: base.markets + recent.markets,
      trades: base.trades + recent.trades,
    }
    const { snapshot } = base
    return {
      asOf: now,
      recentTrades: recent.trades,
      week: snapshot.week,
      today,
      total: {
        markets: snapshot.markets + today.markets,
        trades: snapshot.trades + today.trades,
      },
    }
  }

  return async (now = Date.now()): Promise<WelcomeActivity | null> => {
    const recent =
      current &&
      now >= current.asOf &&
      now - current.asOf < 60000 &&
      current.today.day === pacificDay(now)
        ? current
        : null
    if (now < retryAt || (recent && now - recent.asOf < 10000)) return recent
    pending ??= load(now)
      .then((data) => {
        if (!isWelcomeActivity(data))
          throw new Error('Invalid welcome counters')
        current = data
        return data
      })
      .catch((error) => {
        retryAt = now + 60000
        console.warn(
          'Could not refresh welcome counters',
          error instanceof Error ? error.name : 'Error'
        )
        return null
      })
      .finally(() => {
        pending = undefined
      })
    const data = await pending
    return data?.today.day === pacificDay(now) ? data : recent
  }
}
