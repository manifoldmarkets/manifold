import type { Contract } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'

export type HouseMarketFilters = {
  hideManifoldSports: boolean
  hideManifoldPolitics: boolean
}

const SPORTS_WINDOW = 20
const MAX_SPORTS_IN_WINDOW = 3
const EXEMPT_TRADER_COUNT = 200

// Older results can lack a creator ID. Only then use the sports username.
export const isManifoldSportsMarket = (contract: Contract) =>
  contract.creatorId
    ? MANIFOLD_SPORTS_USER_IDS.includes(contract.creatorId)
    : contract.creatorUsername === 'ManifoldSports'

// Politics markets are identified by their creator's username.
export const isManifoldPoliticsMarket = (contract: Contract) =>
  contract.creatorUsername === 'ManifoldPolitics'

// Hide either account regardless of how many traders a market has.
export const filterHouseMarkets = (
  contracts: Contract[],
  filters: HouseMarketFilters
) =>
  contracts.filter(
    (c) =>
      !(filters.hideManifoldSports && isManifoldSportsMarket(c)) &&
      !(filters.hideManifoldPolitics && isManifoldPoliticsMarket(c))
  )

// Place queued sports markets in their first available slots, in feed order.
export function capSportsMarkets(contracts: Contract[], exhausted: boolean) {
  const rows: Contract[] = []
  const queued: Contract[] = []
  let nextQueued = 0
  const lastSportsPositions: number[] = []
  for (const contract of contracts) {
    if (
      isManifoldSportsMarket(contract) &&
      (contract.uniqueBettorCount ?? 0) < EXEMPT_TRADER_COUNT
    ) {
      queued.push(contract)
    } else {
      rows.push(contract)
    }
    while (nextQueued < queued.length) {
      if (lastSportsPositions.length === MAX_SPORTS_IN_WINDOW) {
        if (rows.length - lastSportsPositions[0] < SPORTS_WINDOW) break
        lastSportsPositions.shift()
      }
      lastSportsPositions.push(rows.length)
      rows.push(queued[nextQueued++])
    }
  }
  // Only the tail of a successfully exhausted feed can exceed the window cap.
  return exhausted ? rows.concat(queued.slice(nextQueued)) : rows
}
