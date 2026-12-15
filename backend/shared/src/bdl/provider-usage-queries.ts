import { groupBy, keyBy, orderBy, range, sumBy } from 'lodash'
import {
  BDL_KEY_REQUESTS_PER_MINUTE,
  BDL_REQUESTS_PER_MINUTE,
} from 'common/bdl/constants'
import type {
  ProviderPeakMinute,
  ProviderProcessRole,
  ProviderRequestCounts,
  SportsProviderUsage,
} from 'common/sports-provider-usage'
import { DAY_MS, MINUTE_MS } from 'common/util/time'
import type { SupabaseDirectClient } from '../supabase/init'

type Counts = ProviderRequestCounts
type CountRow = Counts & { minute: number }
type DayRow = Counts & { day: string; peak: number; peakAt: number | null }
type SplitRow = {
  league: string
  role: string
  todayRequests: number
  todayThrottled: number
  todayFailed: number
  weekRequests: number
  weekThrottled: number
  weekFailed: number
}
type QuotaRow = {
  limit: number | null
  remaining: number | null
  remainingAt: number | null
}

const zero = (): Counts => ({ requests: 0, throttled: 0, failed: 0 })
const counts = (row: Counts): Counts => ({
  requests: Number(row.requests),
  throttled: Number(row.throttled),
  failed: Number(row.failed),
})
const total = (rows: Counts[]): Counts => ({
  requests: sumBy(rows, 'requests'),
  throttled: sumBy(rows, 'throttled'),
  failed: sumBy(rows, 'failed'),
})
const noPeak = (): ProviderPeakMinute => ({ requests: 0, at: null })
const isProcessRole = (role: string): role is ProviderProcessRole =>
  Object.prototype.hasOwnProperty.call(BDL_REQUESTS_PER_MINUTE, role)

/**
 * BALLDONTLIE requests against the key's per-minute limit for Sports Admin:
 * the last 60 minutes, peaks, today and 14 UTC days, and today's and the
 * week's split by league and process role. Four reads over primary-key
 * ranges of sports_provider_request_minutes (at most 14 days of rows) and the
 * small lifetime table for the latest quota headers. Rows stamped after the
 * minute under way (a writer whose clock runs ahead) are left out.
 */
export async function getBdlRequestUsage(
  pg: Pick<SupabaseDirectClient, 'manyOrNone' | 'oneOrNone'>,
  now = Date.now()
): Promise<SportsProviderUsage> {
  const provider = 'bdl'
  const current = Math.floor(now / MINUTE_MS) * MINUTE_MS
  const hourFrom = current - 59 * MINUTE_MS
  const until = current + MINUTE_MS
  const today = Math.floor(now / DAY_MS) * DAY_MS
  const weekFrom = today - 6 * DAY_MS
  const daysFrom = today - 13 * DAY_MS
  const iso = (ms: number) => new Date(ms).toISOString()

  const [minuteRows, dayRows, splitRows, quota] = await Promise.all([
    pg.manyOrNone<CountRow>(
      `select (extract(epoch from minute) * 1000)::double precision as minute,
              sum(request_count)::int as requests,
              sum(rate_limited_count)::int as throttled,
              sum(failure_count)::int as failed
         from sports_provider_request_minutes
        where provider = $1 and minute >= $2 and minute < $3
        group by minute`,
      [provider, iso(hourFrom), iso(until)]
    ),
    pg.manyOrNone<DayRow>(
      `with per_minute as (
         select minute, sum(request_count)::int as requests,
                sum(rate_limited_count)::int as throttled,
                sum(failure_count)::int as failed
           from sports_provider_request_minutes
          where provider = $1 and minute >= $2 and minute < $3
          group by minute
       )
       select to_char(minute at time zone 'UTC', 'YYYY-MM-DD') as day,
              sum(requests)::int as requests, sum(throttled)::int as throttled,
              sum(failed)::int as failed, max(requests)::int as peak,
              (extract(epoch from (array_agg(minute order by requests desc, minute desc))[1])
                * 1000)::double precision as "peakAt"
         from per_minute
        group by 1`,
      [provider, iso(daysFrom), iso(until)]
    ),
    pg.manyOrNone<SplitRow>(
      `select league_key as league, process_role as role,
              coalesce(sum(request_count) filter (where minute >= $3), 0)::int as "todayRequests",
              coalesce(sum(rate_limited_count) filter (where minute >= $3), 0)::int as "todayThrottled",
              coalesce(sum(failure_count) filter (where minute >= $3), 0)::int as "todayFailed",
              sum(request_count)::int as "weekRequests",
              sum(rate_limited_count)::int as "weekThrottled",
              sum(failure_count)::int as "weekFailed"
         from sports_provider_request_minutes
        where provider = $1 and minute >= $2 and minute < $4
        group by league_key, process_role`,
      [provider, iso(weekFrom), iso(today), iso(until)]
    ),
    // The latest headers seen. Remaining is the provider's own count, so it
    // also covers another environment using the same key.
    pg.oneOrNone<QuotaRow>(
      `select
         (select quota_limit from sports_provider_request_stats
           where provider = $1 and quota_limit > 0
           order by last_request_at desc limit 1) as "limit",
         latest.quota_remaining as remaining,
         (extract(epoch from latest.last_request_at) * 1000)::double precision as "remainingAt"
       from (select 1) as one
       left join lateral (
         select quota_remaining, last_request_at from sports_provider_request_stats
          where provider = $1 and quota_remaining is not null
          order by last_request_at desc limit 1
       ) as latest on true`,
      [provider]
    ),
  ])

  const byMinute = keyBy(minuteRows, (row) => Number(row.minute))
  const minutes = range(60).map((i) => {
    const minute = hourFrom + i * MINUTE_MS
    const row = byMinute[minute]
    return { minute, ...(row ? counts(row) : zero()) }
  })

  const byDay = keyBy(dayRows, 'day')
  const days = range(14).map((i) => {
    const day = iso(daysFrom + i * DAY_MS).slice(0, 10)
    const row = byDay[day]
    const peak: ProviderPeakMinute =
      row && row.peakAt !== null
        ? { requests: Number(row.peak), at: Number(row.peakAt) }
        : noPeak()
    return { day, ...(row ? counts(row) : zero()), peak }
  })
  const span = (spanDays: typeof days) => ({
    ...total(spanDays),
    peak:
      orderBy(
        spanDays.map((d) => d.peak).filter((p) => p.at !== null),
        ['requests', 'at'],
        ['desc', 'desc']
      )[0] ?? noPeak(),
  })

  const split = splitRows.flatMap((row) =>
    isProcessRole(row.role)
      ? [
          {
            league: row.league,
            role: row.role,
            today: counts({
              requests: row.todayRequests,
              throttled: row.todayThrottled,
              failed: row.todayFailed,
            }),
            week: counts({
              requests: row.weekRequests,
              throttled: row.weekThrottled,
              failed: row.weekFailed,
            }),
          },
        ]
      : []
  )
  const busiest = <T extends { today: Counts; week: Counts }>(
    rows: T[],
    name: (row: T) => string
  ) =>
    orderBy(
      rows,
      [(r) => r.week.requests, (r) => r.today.requests, name],
      ['desc', 'desc', 'asc']
    )
  const rollUp = (rows: typeof split) => ({
    today: total(rows.map((r) => r.today)),
    week: total(rows.map((r) => r.week)),
  })
  const byLeague = busiest(
    Object.entries(groupBy(split, 'league')).map(([league, rows]) => ({
      league,
      ...rollUp(rows),
    })),
    (r) => r.league
  )
  const byRole = busiest(
    Object.values(groupBy(split, 'role')).map((rows) => ({
      role: rows[0].role,
      ...rollUp(rows),
    })),
    (r) => r.role
  )

  const limit = Number(quota?.limit)
  const limitObserved = Number.isSafeInteger(limit) && limit > 0
  const remaining = quota?.remaining
  const remainingAt = Number(quota?.remainingAt)
  return {
    provider,
    asOf: now,
    limitPerMinute: limitObserved ? limit : BDL_KEY_REQUESTS_PER_MINUTE,
    limitObserved,
    remaining:
      remaining !== null &&
      remaining !== undefined &&
      Number.isFinite(Number(remaining)) &&
      Number.isFinite(remainingAt)
        ? { value: Number(remaining), at: remainingAt }
        : null,
    thisMinute: counts(minutes[59]),
    lastMinute: counts(minutes[58]),
    minutes,
    days,
    today: span(days.slice(-1)),
    week: span(days.slice(-7)),
    byLeague,
    byRole,
  }
}
