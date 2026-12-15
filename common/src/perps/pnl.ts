// User-facing PnL helpers. Uses `originalCostBasis` (not the funding-adjusted
// `costBasis`) so the number matches what the user actually put in.

import {
  getPerpMarkNotional,
  getPositionValue,
  getUnrealizedEquity,
} from './amm'
import {
  getPerpFundingBasis,
  getPerpFundingExposure,
  notionalFundingReturn,
  PerpFundingExposure,
} from './funding'
import { PerpPosition } from './position'

export { getPositionValue, getUnrealizedEquity }

/**
 * Signed mana for the next period at the given mark. Margin funding scales
 * the entire position. Notional charges are capped at the payer's equity.
 * A notional receiver's estimate is an upper bound. Only the engine sees
 * all payer equities and can scale credits down to actual collections.
 */
export const fundingPerPeriod = ({
  position,
  price,
  fundingRate,
  contract,
}: {
  position: Pick<
    PerpPosition,
    'direction' | 'size' | 'costBasis' | 'entryPrice'
  >
  price: number
  fundingRate: number
  contract: PerpFundingExposure & { poolLong: number; poolShort: number }
}): number => {
  const { poolLong, poolShort } = contract
  const f = fundingRate
  if (!Number.isFinite(f) || f === 0) return 0
  const value = getPositionValue(position as PerpPosition, price)
  if (getPerpFundingBasis(contract) === 'notional') {
    const notional = getPerpMarkNotional(position, price)
    if (
      !(price > 0) ||
      !(position.size > 0) ||
      !(notional > 0) ||
      !Number.isFinite(notional)
    )
      return 0
    const change =
      notional *
      notionalFundingReturn(
        position.direction,
        f,
        getPerpFundingExposure(contract)
      )
    return Number.isFinite(change) && Number.isFinite(value)
      ? Math.max(-value, change)
      : 0
  }
  if (!(poolLong > 0) || !(poolShort > 0)) return 0
  if (!(value > 0)) return 0
  const scale =
    f > 0
      ? position.direction === 'long'
        ? 1 - f
        : 1 + (f * poolLong) / poolShort
      : position.direction === 'short'
      ? 1 + f
      : 1 + (-f * poolShort) / poolLong
  return (scale - 1) * value
}

/** Paper π: (P - Pe)/Pe · q (signed by direction). */
export const getUnrealizedPnl = (position: PerpPosition, price: number) =>
  getUnrealizedEquity(position, price)

/**
 * Profit as the user perceives it:
 *   currentValue - originalMargin - openingFees
 * Funding haircut/bonus is absorbed into `currentValue`; user just sees the
 * delta against what they put in.
 */
export const getUserFacingPnl = (position: PerpPosition, price: number) => {
  const totalCost = getValidatedPerpPositionTotalCost(position)
  return totalCost === undefined
    ? 0
    : getPositionValue(position, price) - totalCost
}

/** Total cash committed to a live position: margin plus opening/add fees. */
const getValidatedPerpPositionTotalCost = (
  position: Pick<PerpPosition, 'originalCostBasis' | 'takerFeeCostBasis'>
) => {
  const { originalCostBasis, takerFeeCostBasis = 0 } = position
  if (
    !Number.isFinite(originalCostBasis) ||
    originalCostBasis < 0 ||
    !Number.isFinite(takerFeeCostBasis) ||
    takerFeeCostBasis < 0
  )
    return undefined
  const total = originalCostBasis + takerFeeCostBasis
  return Number.isFinite(total) ? total : undefined
}

export const getPerpPositionTotalCost = (
  position: Pick<PerpPosition, 'originalCostBasis' | 'takerFeeCostBasis'>
) => getValidatedPerpPositionTotalCost(position) ?? 0

/**
 * The fields the PnL solvers read: a stored row, or a preview of the row a
 * trade would produce.
 */
export type PerpPnlPositionInput = Pick<
  PerpPosition,
  | 'direction'
  | 'size'
  | 'costBasis'
  | 'originalCostBasis'
  | 'takerFeeCostBasis'
  | 'entryPrice'
>

/**
 * Oracle/close price required to reach a user-facing PnL target. The target
 * is net of all opening/add fees already paid; future funding is necessarily
 * excluded. Returns undefined when the inputs cannot describe a valid target.
 */
export const getPerpPriceForUserFacingPnl = (
  position: PerpPnlPositionInput,
  targetPnl: number
): number | undefined => {
  const { direction, size, costBasis, entryPrice } = position
  const totalCost = getValidatedPerpPositionTotalCost(position)
  if (
    (direction !== 'long' && direction !== 'short') ||
    !Number.isFinite(size) ||
    size <= 0 ||
    !Number.isFinite(costBasis) ||
    costBasis < 0 ||
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    totalCost === undefined ||
    totalCost <= 0 ||
    !Number.isFinite(targetPnl) ||
    targetPnl < 0
  )
    return undefined

  const targetValue = totalCost + targetPnl
  const pricePnlNeeded = targetValue - costBasis
  const relativeMove = pricePnlNeeded / size
  const directionSign = direction === 'long' ? 1 : -1
  const targetPrice = entryPrice * (1 + directionSign * relativeMove)
  return Number.isFinite(targetPrice) && targetPrice > 0
    ? targetPrice
    : undefined
}

export type PerpProfitScenario = {
  /** Net return on the cash committed: margin plus opening/add fees. */
  ret: number
  /** Oracle price at which the position card reads exactly +ret. */
  price: number
  /** User-facing PnL at that price — ret × the cash committed. */
  pnl: number
}

/**
 * The trade panel's profit ladder for the position a trade RESULTS in: the
 * row the position card will show once the trade lands. Each tier is a NET
 * return on the cash committed to that row — margin plus every opening/add
 * fee, the denominator of getUserFacingPnlPercent — so at the solved price
 * the card reads exactly "+ret%" and exactly `pnl`.
 *
 * On a fresh open (or the new leg of a flip) the row is just the tranche. On
 * an ADD it is the merged row, held margin and fees included — the only base
 * the card can show, and why this takes a position rather than a margin: a
 * "+25% on the tranche" target would mix the tranche's cash with the merged
 * entry price. A tier the row already exceeds at the mark is dropped, since
 * reaching it from here is a loss, not a profit scenario (only an add can
 * start past one; a fresh row starts at −fee). Closing is free; future
 * funding is unknowable here and excluded. Fails closed (empty) on a mark
 * or row it cannot price.
 */
export const getPerpProfitScenarios = (
  position: PerpPnlPositionInput,
  markPrice: number,
  returnTiers: readonly number[]
): PerpProfitScenario[] => {
  const totalCost = getValidatedPerpPositionTotalCost(position)
  if (
    totalCost === undefined ||
    totalCost <= 0 ||
    !Number.isFinite(markPrice) ||
    markPrice <= 0
  )
    return []
  return returnTiers.flatMap((ret) => {
    if (!Number.isFinite(ret) || ret <= 0) return []
    const pnl = ret * totalCost
    const price = getPerpPriceForUserFacingPnl(position, pnl)
    if (price === undefined) return []
    const isFavourableMove =
      position.direction === 'long' ? price > markPrice : price < markPrice
    return isFavourableMove ? [{ ret, price, pnl }] : []
  })
}

/**
 * Realized PnL shown on close receipts, history, and ledger rows. Settlement
 * payout already contains every funding transfer, so compare it with the
 * margin the user actually deposited rather than the funding-scaled basis.
 */
export const getUserFacingPnlFromPayout = (
  payout: number,
  originalCostBasis: number,
  takerFeeCostBasis = 0
) => {
  if (
    !Number.isFinite(payout) ||
    payout < 0 ||
    !Number.isFinite(originalCostBasis) ||
    originalCostBasis < 0 ||
    !Number.isFinite(takerFeeCostBasis) ||
    takerFeeCostBasis < 0
  )
    return 0
  const pnl = payout - originalCostBasis - takerFeeCostBasis
  return Number.isFinite(pnl) ? pnl : 0
}

/** Percentage form, using total cash committed as the denominator. */
export const getUserFacingPnlPercent = (
  position: PerpPosition,
  price: number
) => {
  const totalCost = getPerpPositionTotalCost(position)
  if (totalCost <= 0) return 0
  return getUserFacingPnl(position, price) / totalCost
}
