import { calculateCpmmPurchase, getCpmmProbability } from './calculate-cpmm'
import { noFees } from './fees'

const market = { pool: { YES: 40, NO: 60 }, p: 0.5, collectedFees: noFees }
export const PRACTICE_COST = 10
export const STARTING_FORECAST = getCpmmProbability(market.pool, market.p)
export type PracticeSide = 'YES' | 'NO'

// Both sides use the same starting pool. A replay never compounds a fill.
export function practiceQuote(side: PracticeSide, cost = PRACTICE_COST) {
  if (!Number.isFinite(cost) || cost <= 0) return
  const buy = calculateCpmmPurchase(market, cost, side)
  const forecast = getCpmmProbability(buy.newPool, buy.newP)
  const payout = buy.shares
  const profit = payout - cost
  if (![forecast, payout, profit].every(Number.isFinite)) return
  return { forecast, payout, profit }
}
