import { keyBy, maxBy, uniq, uniqBy } from 'lodash'

import {
  HOME_CACHE_MS,
  HOME_CARDS_PER_TAB,
  HOME_MAX_PAYLOAD_BYTES,
  HOME_TABS,
} from 'common/home/home-config'
import { HOME_TAB_KEYS, HomePayload } from 'common/home/home-types'
import {
  HomeCandidate,
  pickFeatured,
  pickMovers,
  pickTab,
} from 'common/home/select-home'
import { createSingleFlightCache } from 'shared/helpers/single-flight-cache'
import {
  getHomeCandidates,
  getHomeContracts,
  getHomeSimilarities,
  getHomeTabFallback,
} from 'shared/home/home-candidates'
import {
  createSupabaseDirectClient,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { log } from 'shared/utils'
import { APIError, APIHandler } from './helpers/endpoint'

const cache = createSingleFlightCache<HomePayload>({
  ttlMs: HOME_CACHE_MS,
  maxEntries: 1,
})
let lastGood: HomePayload | undefined

async function refreshHome() {
  try {
    const payload = await buildHome()
    lastGood = payload
    return payload
  } catch (error) {
    log.error('Failed to rebuild home', { error })
    throw new APIError(503, 'Home is temporarily unavailable')
  }
}

export const getHome: APIHandler<'get-home'> = async () => {
  try {
    return await cache.get('home', refreshHome)
  } catch (error) {
    if (lastGood) return lastGood
    throw error
  }
}

export async function selectHomeMarkets(tx: SupabaseTransaction) {
  const end = Date.now()
  const candidates = await getHomeCandidates(tx, undefined, end)
  const similarity = await getHomeSimilarities(tx, candidates)
  const featured = pickFeatured(candidates, similarity)
  const movers = pickMovers(candidates, featured, similarity)
  const tabs = HOME_TAB_KEYS.map((key) => ({
    key,
    markets: pickTab(key, candidates, featured, movers, similarity),
  }))

  // Only the underfilled tab needs new candidates and similarity pairs.
  // Keep the original pool intact for every other block.
  for (const tab of tabs) {
    const { key, markets } = tab
    if (
      key === 'trending' ||
      key === 'perpetuals' ||
      markets.length >= HOME_CARDS_PER_TAB
    )
      continue

    const members = candidates.filter((c) => c.tabKeys.includes(key))
    const fallback = await getHomeTabFallback(
      tx,
      key,
      end,
      members.map((c) => c.id)
    )
    tab.markets = pickTab(
      key,
      uniqBy([...members, ...fallback.candidates], 'id'),
      featured,
      movers,
      (a, b) => similarity(a, b) ?? fallback.similarity(a, b)
    )
  }
  return { featured, movers, tabs }
}

async function buildHome(): Promise<HomePayload> {
  const pg = createSupabaseDirectClient()
  const payload = await pg.tx(async (tx) => {
    await tx.none('set transaction isolation level repeatable read, read only')
    await tx.none("set local statement_timeout = '20s'")
    const { featured, movers, tabs } = await selectHomeMarkets(tx)

    const selected = [...featured, ...movers, ...tabs.flatMap((t) => t.markets)]
    const ids = uniq(selected.map((c) => c.id))
    const contracts = keyBy(await getHomeContracts(tx, ids), 'id')
    const contractFor = (market: HomeCandidate) => contracts[market.id]
    return {
      builtTime: Date.now(),
      featured: featured.map((c) => ({
        contract: contractFor(c),
        tradersToday: c.tradersToday,
      })),
      movers: movers.map(contractFor),
      tabs: tabs.map(({ key, markets }) => ({
        key,
        ...HOME_TABS[key],
        contracts: markets.map(contractFor),
      })),
    }
  })

  // Large answer lists can make a card unusually heavy. Keep the best
  // prefix of each tab and never send a partial contract.
  let bytes = Buffer.byteLength(JSON.stringify(payload))
  while (bytes > HOME_MAX_PAYLOAD_BYTES) {
    const longest = maxBy(payload.tabs, (tab) => tab.contracts.length)
    const removed = longest?.contracts.pop()
    if (!removed) throw new Error('Home exceeds the payload size limit')
    bytes -= Buffer.byteLength(JSON.stringify(removed))
  }
  return payload
}
