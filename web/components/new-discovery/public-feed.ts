import { MAX_MARKET_SEARCH_OFFSET } from 'common/api/market-search-types'
import type { APIParams } from 'common/api/schema'
import { Contract, isMultiCpmm } from 'common/contract'
import { HIDE_FROM_NEW_USER_SLUGS } from 'common/envs/constants'
import { getPerpBackingPool } from 'common/perps/amm'
import { isOfficialSportsGameMarket } from 'common/sports-discovery'
import { getSubtopics } from 'common/topics'
import { WEEK_MS } from 'common/util/time'
import { isHubMarket } from '../browse-v2/hub-fold'
import { BrowseFilters, Lens, sortForLens } from '../browse-v2/lens-bar'
import { topics } from './prices'

export type Source = 'public' | 'dev'
const tech = '💻 Technology'
const groups = (category: string, ...labels: string[]) =>
  getSubtopics(category)
    .flatMap(([, name, ids]) => (labels.includes(name.trim()) ? ids : []))
    .join(',')

// Use actual group IDs for the server-side filters, never title keywords.
export const channels: Record<string, string> = {
  AI: topics.AI,
  Politics: topics.Politics,
  Sports: topics.Sports,
  Business: topics.Business,
  Science: topics.Science,
  Culture: topics.Culture,
  Space: 'SmJk6RHToaLxLk0I1ZSC',
  Elections: 'i5JOzjrK5ZMHPSkhgzoi',
  Economy: groups('💵 Business', 'Economics'),
  Climate: groups(tech, 'Climate'),
  Football: groups('🏟️ Sports', 'NFL', 'Soccer'),
  Movies: groups('🎬 Culture', 'Movies & TV'),
  Tech: 'IlzY3moWwOcpsVZXCVej',
  Commodities: 'DEebqMgsJZqzNZRH6TLW',
  Tennis: groups('🏟️ Sports', 'Tennis'),
  Math: groups(tech, 'Math'),
  Stocks: groups('💵 Business', 'Finance & Stocks'),
  Crypto: groups(tech, 'Crypto'),
  Health: groups(tech, 'Health'),
  Coding: groups(tech, 'Coding'),
  Gaming: groups('🎬 Culture', 'Gaming'),
  Music: groups('🎬 Culture', 'Music'),
  Basketball: groups('🏟️ Sports', 'Basketball'),
  Chess: groups('🏟️ Sports', 'Chess'),
}
export const channelNames = Object.keys(channels)
const excluded = new Set(HIDE_FROM_NEW_USER_SLUGS)
export const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

export function publicMarket(m: Contract) {
  return (
    !!m &&
    validId(m.id) &&
    m.visibility === 'public' &&
    !m.deleted &&
    m.token === 'MANA' &&
    typeof m.question === 'string' &&
    !!m.question.trim() &&
    Number.isFinite(m.createdTime) &&
    (m.closeTime == null || Number.isFinite(m.closeTime)) &&
    (m.groupSlugs == null ||
      (Array.isArray(m.groupSlugs) &&
        m.groupSlugs.every((s) => typeof s === 'string' && !excluded.has(s))))
  )
}
export function statusOf(m: Contract, now: number) {
  if (m.isResolved || m.resolution) return 'Resolved'
  if (m.closeTime != null && m.closeTime <= now) return 'Closed'
  return 'Open'
}

export function liquidityOf(m: Contract) {
  const amount =
    m.mechanism === 'perp'
      ? getPerpBackingPool(m.poolLong, m.poolShort)
      : 'totalLiquidity' in m
      ? m.totalLiquidity
      : undefined
  if (amount == null || !Number.isFinite(amount) || amount < 0) return
  return isMultiCpmm(m) && m.answers?.length
    ? amount / m.answers.length
    : amount
}

export type BrowseRequest = {
  topic: string
  favorites: string[]
  lens: Lens
  term: string
  filters: BrowseFilters
}
type Search = Pick<
  APIParams<'search-markets-full'>,
  | 'sort'
  | 'filter'
  | 'liquidity'
  | 'contractType'
  | 'token'
  | 'term'
  | 'gids'
  | 'sportsDiscovery'
>
export function marketParams(q: BrowseRequest): Search {
  const { topic, favorites, lens, term, filters } = q
  const gids = topic
    ? channels[topic]
    : lens === 'for-you'
    ? [
        ...new Set(
          favorites.flatMap((name) => channels[name]?.split(',') ?? [])
        ),
      ].join(',')
    : ''
  const sort = sortForLens(lens)
  return {
    sort,
    filter: filters.status,
    liquidity: filters.liquidity,
    contractType: filters.contractType,
    token: 'MANA',
    term: term || undefined,
    gids: gids || undefined,
    sportsDiscovery: sort === 'newest' && !term && !gids ? 'new' : undefined,
  }
}
export function showMarket(m: Contract, q: BrowseRequest, now: number) {
  const { filters, topic, term, lens } = q
  const general =
    !topic && !term && filters.contractType === 'ALL' && lens !== 'for-you'
  if (general && !filters.showHubMarkets && isHubMarket(m)) return false
  if (general && /\b(i|my|me|myself)\b/i.test(m.question)) return false
  if (!topic && !term && lens === 'new' && isOfficialSportsGameMarket(m))
    return false
  const status = statusOf(m, now)
  return (
    filters.status === 'all' ||
    (filters.status === 'resolved'
      ? status === 'Resolved'
      : filters.status === 'closed'
      ? status === 'Closed'
      : status === 'Open')
  )
}

// Isolated from the authenticated app client. No forwarded auth, API keys,
// assignment, tracking params, or semantic search. Only fixed read endpoints.
export async function readPublic(
  source: Source,
  path: 'search-markets-full' | 'markets-by-ids' | 'v0/bet-points',
  params: Record<string, string | number | string[] | undefined>,
  signal: AbortSignal
): Promise<unknown[]> {
  const url = new URL(
    '/' + path,
    source === 'dev'
      ? 'https://api.dev.manifold.markets'
      : 'https://api.manifold.markets'
  )
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value))
      value.forEach((id) => url.searchParams.append(key + '[]', id))
    else if (value !== undefined) url.searchParams.set(key, String(value))
  }
  const res = await fetch(url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(14000)]),
  })
  if (!res.ok) throw new Error('Market read failed (' + res.status + ')')
  const rows: unknown = await res.json()
  if (!Array.isArray(rows)) throw new Error('Invalid market response')
  return rows
}
export type Cursor = { offset: number; sportsDiscoveryCursor?: string }
const batch = 36
export async function readPage(
  source: Source,
  params: Search,
  cursor: Cursor,
  signal: AbortSignal,
  saved?: string[]
) {
  const { offset } = cursor
  const ids = saved?.slice(offset, offset + batch)
  const rows = (
    !ids
      ? await readPublic(
          source,
          'search-markets-full',
          { ...params, ...cursor, limit: batch },
          signal
        )
      : ids.length
      ? await readPublic(source, 'markets-by-ids', { ids }, signal)
      : []
  ) as (Contract & { sportsDiscoveryFiltered?: boolean })[]
  const last = rows.at(-1)
  const visible = rows.filter(publicMarket)
  const items = ids
    ? ids.flatMap((id) => visible.filter((c) => c.id === id))
    : visible
  let next: Cursor | undefined
  if (saved ? offset + batch < saved.length : rows.length >= batch) {
    if (
      !saved &&
      params.sportsDiscovery &&
      last?.sportsDiscoveryFiltered &&
      validId(last.id) &&
      Number.isSafeInteger(last.createdTime)
    )
      next = {
        offset: 0,
        sportsDiscoveryCursor: last.createdTime + ':' + last.id,
      }
    else if (saved || offset + batch <= MAX_MARKET_SEARCH_OFFSET)
      next = { offset: offset + batch }
  }
  return { items, next }
}

type Point = { time: number; price: number }
export function historyPoints(rows: unknown[], end: number): Point[] {
  const points: Point[] = []
  for (const row of rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      !('createdTime' in row) ||
      !('probAfter' in row)
    )
      continue
    const { createdTime: t, probAfter: p } = row
    if (
      typeof t === 'number' &&
      t >= end - WEEK_MS &&
      t <= end &&
      typeof p === 'number' &&
      p >= 0 &&
      p <= 1
    )
      points.push({ time: t, price: p })
  }
  return points.sort((a, b) => a.time - b.time)
}
export async function readHistory(
  source: Source,
  id: string,
  signal: AbortSignal
) {
  const end = Date.now()
  const rows = await readPublic(
    source,
    'v0/bet-points',
    {
      contractId: id,
      limit: 140,
      afterTime: end - WEEK_MS,
      beforeTime: end,
      filterRedemptions: 'true',
    },
    signal
  )
  return historyPoints(rows, end)
}
