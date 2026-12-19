import type { NextApiRequest, NextApiResponse } from 'next'
import { ENV } from 'common/envs/constants'
import { PROD_CONFIG } from 'common/envs/prod'
import { createClient, run } from 'common/supabase/utils'
import {
  isWelcomeActivity,
  validCount,
  welcomeHistory,
} from 'common/welcome-activity'

import { createWelcomeActivityCache } from 'common/welcome-activity-cache'
import { welcome } from 'web/lib/welcome-rollout'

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

const devActivity = createWelcomeActivityCache(history, countNew)

async function productionActivity() {
  const response = await fetch(
    'https://' + PROD_CONFIG.apiEndpoint + '/get-welcome-activity',
    { signal: AbortSignal.timeout(6000) }
  )
  if (!response.ok) return null
  const payload: unknown = await response.json()
  if (!isWelcomeActivity(payload)) return null
  const age = Date.now() - payload.asOf
  return age >= -5000 && age < 60000 ? payload : null
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (
    !welcome.counters ||
    process.env.LOCAL_ONLY === 'true' ||
    process.env.NEXT_PUBLIC_LOCAL_ONLY === 'true'
  )
    return res.status(404).end()
  if (req.method !== 'GET') return res.status(405).end()
  const activity =
    ENV === 'DEV'
      ? await devActivity()
      : await productionActivity().catch(() => null)
  if (!activity) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Retry-After', '60')
    return res.status(503).end()
  }
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=10')
  return res.status(200).json(activity)
}
