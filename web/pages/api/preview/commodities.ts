import { chunk } from 'lodash'
import type { NextApiRequest, NextApiResponse } from 'next'
import type { CommoditiesData, CommodityMarket } from 'common/commodities'
import { Contract, isMultiCpmm } from 'common/contract'
import { HIDE_FROM_NEW_USER_SLUGS } from 'common/envs/constants'
import { DAY_MS } from 'common/util/time'
import sample from 'web/lib/commodities-preview.json'

// For the preview branch only. The reviewed PR uses get-commodities instead.
// This endpoint accepts no user-supplied markets or upstream URLs. Only
// public contract IDs, public historical odds and the Dec 19 ranking are fixed.
const history: Record<string, string> = sample.history

async function fetchBatch(ids: string[]): Promise<Contract[]> {
  const query = new URLSearchParams()
  ids.forEach((id) => query.append('ids', id))
  const result = await fetch(
    'https://api.manifold.markets/markets-by-ids?' + query,
    {
      signal: AbortSignal.timeout(10000),
    }
  )
  if (!result.ok) throw new Error('Market data unavailable')
  const contracts: Contract[] = await result.json()
  return contracts.filter((c) => ids.includes(c.id))
}

function previewRow(c: Contract, now: number): CommodityMarket[] {
  if (
    c.visibility !== 'public' ||
    c.deleted ||
    c.isResolved ||
    c.token !== 'MANA' ||
    (c.closeTime != null && c.closeTime <= now) ||
    ((c.homePageScoreAdjustment ?? 0) < 0 &&
      (c.homePageScoreAdjustmentExpiresAt ?? Infinity) > now) ||
    c.groupSlugs?.some((slug) => HIDE_FROM_NEW_USER_SLUGS.includes(slug))
  )
    return []
  const row = {
    id: c.id,
    question: c.question,
    traders: c.uniqueBettorCount ?? 0,
  }
  if (c.outcomeType === 'BINARY' && c.mechanism === 'cpmm-1') {
    const p = c.prob
    if (!Number.isFinite(p) || p < 0 || p > 1) return []
    const delta = c.probChanges?.week
    const week =
      Number.isFinite(delta) &&
      Math.abs(delta) <= 1 &&
      now - c.createdTime >= 7 * DAY_MS
        ? Math.round(delta * 100)
        : undefined
    return [
      { ...row, prob: p, week: week || undefined, history: history[c.id] },
    ]
  }
  return isMultiCpmm(c) &&
    ['MULTIPLE_CHOICE', 'MULTI_NUMERIC', 'NUMBER', 'DATE'].includes(
      c.outcomeType
    )
    ? [row]
    : []
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<CommoditiesData | { error: string }>
) {
  if (req.method !== 'GET' || Object.keys(req.query).length !== 0)
    return res.status(400).json({ error: 'Invalid request' })
  try {
    const results = await Promise.all(chunk(sample.ids, 100).map(fetchBatch))
    const asOf = Date.now()
    const markets = results
      .flat()
      .flatMap((c) => previewRow(c, asOf))
      .sort((a, b) => b.traders - a.traders || a.id.localeCompare(b.id))
    if (!markets.length) throw new Error('No markets')
    const openIds = new Set(markets.map((m) => m.id))
    res.setHeader(
      'Cache-Control',
      'public, max-age=0, s-maxage=120, stale-while-revalidate=300'
    )
    return res.status(200).json({
      asOf,
      markets,
      times: sample.times,
      trending: sample.trending.filter((id) => openIds.has(id)),
    })
  } catch {
    return res.status(503).json({ error: 'Unable to refresh the preview' })
  }
}
