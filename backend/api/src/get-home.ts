import { countBy, keyBy, maxBy, uniq, uniqBy } from 'lodash'

import { APIError } from 'common/api/utils'
import { Contract } from 'common/contract'
import {
  HOME_CACHE_MS,
  HOME_CARDS_PER_TAB,
  HOME_MAX_AGE_MS,
  HOME_MAX_PAYLOAD_BYTES,
  HOME_TABS,
} from 'common/home/home-config'
import { HOME_TAB_KEYS, HomePayload, HomeTabKey } from 'common/home/home-types'
import { pickFeatured, pickMovers, pickTab } from 'common/home/select-home'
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
import type { APIHandler } from './helpers/endpoint'

const RETRY_MS = 30_000

export function createHomeCache(build: () => Promise<HomePayload>) {
  let lastGood: HomePayload | undefined
  let pending: Promise<HomePayload | undefined> | undefined
  let retryAt = 0

  async function rebuild() {
    try {
      lastGood = await build()
      return lastGood
    } catch (error) {
      retryAt = Date.now() + RETRY_MS
      log.error('Failed to rebuild home', { error })
      return undefined
    }
  }

  async function read() {
    const now = Date.now()
    const age = lastGood ? now - lastGood.builtTime : Infinity
    if (lastGood && age <= HOME_CACHE_MS) return lastGood
    if (!pending && now >= retryAt) {
      pending = rebuild().finally(() => {
        pending = undefined
      })
    }
    // Serve a recent entry while one rebuild runs in the background. With no
    // entry, or one over an hour old (failed rebuilds, or no traffic), wait
    // for the rebuild instead, unless it is backing off after a failure.
    const payload =
      lastGood && age <= HOME_MAX_AGE_MS ? lastGood : await pending
    if (!payload) throw new APIError(503, 'Home is temporarily unavailable')
    return payload
  }

  return async () => {
    const payload = await read()
    return { ...payload, ageMs: Math.max(0, Date.now() - payload.builtTime) }
  }
}

export const getHome: APIHandler<'get-home'> = createHomeCache(buildHome)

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
  // The page shows the database as of the transaction's start, so stamp that.
  // Pages use this to replay live updates made while the build ran.
  const builtTime = Date.now()
  const payload = await pg.tx(async (tx) => {
    await tx.none('set transaction isolation level repeatable read, read only')
    await tx.none("set local statement_timeout = '20s'")
    const { featured, movers, tabs } = await selectHomeMarkets(tx)

    const selected = [...featured, ...movers, ...tabs.flatMap((t) => t.markets)]
    const ids = uniq(selected.map((c) => c.id))
    const contracts = await getHomeContracts(tx, ids)
    return { contracts, featured, movers, tabs }
  })
  return limitHomePayload(createHomePayload(payload, builtTime))
}

export function createHomePayload(
  selection: {
    contracts: Contract[]
    featured: { id: string; tradersToday: number }[]
    movers: { id: string }[]
    tabs: { key: HomeTabKey; markets: { id: string }[] }[]
  },
  builtTime = Date.now()
): HomePayload {
  const { contracts, featured, movers, tabs } = selection
  return {
    builtTime,
    contracts: keyBy(contracts, 'id'),
    featured: featured.map(({ id, tradersToday }) => ({
      contractId: id,
      tradersToday,
    })),
    movers: movers.map((c) => c.id),
    tabs: tabs.map(({ key, markets }) => ({
      key,
      ...HOME_TABS[key],
      contractIds: markets.map((c) => c.id),
    })),
  }
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

// The cache adds the age after trimming, when it serves the response.
const AGE_MS_BYTES = Buffer.byteLength(`,"ageMs":${Number.MAX_SAFE_INTEGER}`)

export function limitHomePayload(
  payload: HomePayload,
  limit = HOME_MAX_PAYLOAD_BYTES - AGE_MS_BYTES
) {
  let bytes = bytesOf(payload)
  if (bytes <= limit) return payload

  const { contracts, featured, movers, tabs } = payload
  const references = countBy([
    ...featured.map((m) => m.contractId),
    ...movers,
    ...tabs.flatMap((t) => t.contractIds),
  ])
  // Subtract only the removed reference until the last block drops a
  // contract. Count JSON separators too, without re-encoding the full map.
  let remaining = Object.keys(contracts).length
  while (bytes > limit) {
    const longest = maxBy(tabs, (tab) => tab.contractIds.length)
    const list = longest?.contractIds.length
      ? longest.contractIds
      : movers.length
      ? movers
      : featured.length > 1
      ? featured
      : undefined
    const removed = list?.pop()
    if (!list || removed === undefined) {
      log.warn('Home exceeds the payload size limit', { bytes })
      break
    }
    bytes -= bytesOf(removed) + (list.length ? 1 : 0)
    const id = typeof removed === 'string' ? removed : removed.contractId
    if (--references[id] === 0 && contracts[id]) {
      bytes -= bytesOf(id) + 1 + bytesOf(contracts[id]) + (--remaining ? 1 : 0)
      delete contracts[id]
    }
  }
  return payload
}
