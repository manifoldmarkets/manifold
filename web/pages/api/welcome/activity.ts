import dayjs from 'dayjs'
import timezone from 'dayjs/plugin/timezone'
import utc from 'dayjs/plugin/utc'
import type { NextApiRequest, NextApiResponse } from 'next'
import { ENV } from 'common/envs/constants'
import { PROD_CONFIG } from 'common/envs/prod'
import { createClient, run } from 'common/supabase/utils'
import {
  WelcomeActivity,
  validCount,
  welcomeHistory,
} from 'common/welcome-activity'

dayjs.extend(utc)
dayjs.extend(timezone)
const zone = 'America/Los_Angeles'
// Dev only. The totals describe Manifold itself, never its dev fixtures.
// Anonymous reads, no session or user data, and only counts leave this route.
const publicStats = createClient(
  PROD_CONFIG.supabaseInstanceId,
  PROD_CONFIG.supabaseAnonKey,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  }
)

async function history(today: string) {
  const { data, count } = await run(
    publicStats
      .from('daily_stats')
      .select('start_date,contract_count,bet_count', { count: 'exact' })
      .lt('start_date', today)
      .order('start_date')
      .range(0, 4999)
      .abortSignal(AbortSignal.timeout(6000))
  )
  if (count !== data.length) throw new Error('Incomplete site history')
  const totals = welcomeHistory(data, today)
  if (!totals) throw new Error('Incomplete week')
  return totals
}

// Use the public count endpoint. The raw bet table is not readable by the
// anonymous client. The public feed excludes private markets, so the running
// total is a lower bound until the full daily stats arrive. Skip redemptions
// and unfilled API orders, as /stats does.
async function tradesBetween(start: string, end: string) {
  const query = {
    afterTime: String(Date.parse(start) - 1),
    beforeTime: String(Date.parse(end)),
    count: 'true',
    filterRedemptions: 'true',
  }
  const count = async (extra: Record<string, string>) => {
    const url = new URL('https://' + PROD_CONFIG.apiEndpoint + '/v0/bets')
    url.search = new URLSearchParams({ ...query, ...extra }).toString()
    const response = await fetch(url, { signal: AbortSignal.timeout(6000) })
    if (!response.ok)
      throw new Error('Trade counts unavailable (' + response.status + ')')
    const data: unknown = await response.json()
    if (
      !Array.isArray(data) ||
      data.length !== 1 ||
      !validCount(data[0]?.count)
    )
      throw new Error('Invalid trade count')
    return Number(data[0].count)
  }
  const filled = { minAmount: '1e-12' }
  const manual = { excludeApi: 'true' }
  const [nonzero, allManual, filledManual] = await Promise.all([
    count(filled),
    count(manual),
    count({ ...filled, ...manual }),
  ])
  if (filledManual > allManual || filledManual > nonzero)
    throw new Error('Inconsistent trade counts')
  return nonzero + (allManual - filledManual)
}
async function countNew(start: string, end: string) {
  const [markets, trades] = await Promise.all([
    publicStats
      .from('contracts')
      .select('id', { head: true, count: 'exact' })
      .gte('created_time', start)
      .lt('created_time', end)
      .abortSignal(AbortSignal.timeout(6000)),
    tradesBetween(start, end),
  ])
  if (markets.error || !validCount(markets.count))
    throw new Error('Missing market total')
  return { markets: markets.count, trades }
}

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
let pending: Promise<WelcomeActivity> | undefined
let retryAt = 0

// A failed cold load can include two full days of counts. Share the cooldown
// across clients on this instance, including requests made outside the UI.
function unavailable(res: NextApiResponse, now: number) {
  if (
    current &&
    now - current.asOf < 60_000 &&
    current.today.day === dayjs(now).tz(zone).format('YYYY-MM-DD')
  )
    return res.status(200).json(current)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader(
    'Retry-After',
    String(Math.max(1, Math.ceil((retryAt - now) / 1000)))
  )
  return res.status(503).end()
}

async function load(now: number): Promise<WelcomeActivity> {
  const day = dayjs(now).tz(zone).format('YYYY-MM-DD')
  const start = dayjs.tz(day, zone).valueOf()
  // Align the cutoff to a minute. Refresh the full current day periodically
  // for late fills, and only recount the recent tail between those refreshes.
  if (!base || base.day !== day || now - base.since > 15 * 60_000) {
    const since = Math.max(start, Math.floor((now - 60_000) / 60_000) * 60_000)
    const snapshot = await history(day)
    // The nightly job may not have published yesterday yet. Fill that gap
    // once, never counting a period in both the daily rows and the live tail.
    const [gap, prior] = await Promise.all([
      snapshot.nextDay === day
        ? undefined
        : countNew(
            dayjs.tz(snapshot.nextDay, zone).toISOString(),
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

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (
    ENV !== 'DEV' ||
    process.env.LOCAL_ONLY === 'true' ||
    process.env.NEXT_PUBLIC_LOCAL_ONLY === 'true'
  )
    return res.status(404).end()
  if (req.method !== 'GET') return res.status(405).end()
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=5')
  const now = Date.now()
  if (now < retryAt) return unavailable(res, now)
  if (
    current &&
    now - current.asOf < 4000 &&
    current.today.day === dayjs(now).tz(zone).format('YYYY-MM-DD')
  )
    return res.status(200).json(current)
  try {
    pending ??= load(now).finally(() => {
      pending = undefined
    })
    current = await pending
    res.status(200).json(current)
  } catch (error) {
    console.warn(
      'Welcome stats unavailable',
      error instanceof Error ? error.message : 'Data request failed'
    )
    const failedAt = Date.now()
    retryAt = failedAt + 60_000
    return unavailable(res, failedAt)
  }
}
