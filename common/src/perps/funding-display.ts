import type { PerpContract } from '../contract'
import { formatMoneyPrecise, MONEY_PRECISE_DUST } from '../util/format'
import {
  closePosition,
  getPerpMarkNotional,
  getPerpOpenUnits,
  isFundingRemainderBelowMinimum,
  PERP_MIN_REMAINDER_COST_BASIS,
} from './amm'
import { creditPerpPoolFee } from './fees'
import {
  getFundingBasisChanges,
  getPerpFundingBasis,
  getPerpFundingExposure,
  getPerpFundingRate,
  PerpFundingBasis,
  PerpFundingExposure,
} from './funding'
import { fundingPerPeriod } from './pnl'
import type { PerpPosition } from './position'

export const fundingBasisLabel = (basis: PerpFundingBasis) =>
  basis === 'notional' ? 'position value' : 'margin'

export const fundingDirectionLabel = (
  rate: number,
  basis: PerpFundingBasis
) => {
  if (rate === 0) return 'balanced'
  if (basis === 'notional') return rate > 0 ? 'longs pay' : 'shorts pay'
  return rate > 0 ? 'longs pay shorts' : 'shorts pay longs'
}

export const notionalReceiverExplanation =
  'The other side earns the same rate on its own position value, added to margin. It earns less if the paying side can’t cover it, and the house keeps any extra.'

// Keep transfers visible after a rollback. Older margin-only APIs reject
// unknown query parameters, so omit the flag on never-switched markets.
export const hasNotionalFundingHistory = (
  contract: Pick<PerpContract, 'fundingBasis' | 'fundingBasisTime'>
) =>
  getPerpFundingBasis(contract) === 'notional' ||
  contract.fundingBasisTime != null

export const fundingAmount = (amount: number) => {
  if (!Number.isFinite(amount)) return '—'
  const absolute = Math.abs(amount)
  return absolute > 0 && absolute < MONEY_PRECISE_DUST
    ? `<${formatMoneyPrecise(MONEY_PRECISE_DUST)}`
    : formatMoneyPrecise(absolute)
}

export const fundingEventLabel = (event: {
  eventType: string
  costBasisDelta: number
  reason?: 'funding'
}) => {
  if (event.eventType === 'funding')
    return `Funding ${event.costBasisDelta < 0 ? '−' : '+'}${fundingAmount(
      event.costBasisDelta
    )}`
  if (event.reason !== 'funding') return
  if (event.eventType === 'liquidation') return 'Liquidated by funding'
  if (event.eventType === 'close') return 'Closed by funding'
  return undefined
}

// Aggregate chart events only store the rate and timestamp. A switch takes
// effect at its timestamp, including when two edits share a millisecond.
export const fundingBasisAt = (
  contract: Pick<
    PerpContract,
    'fundingBasis' | 'fundingBasisTime' | 'fundingBasisChanges'
  >,
  ts: number
): PerpFundingBasis => {
  const changes = getFundingBasisChanges(contract)
  // No recorded switch: the market has always used its current basis.
  if (!changes.length) return getPerpFundingBasis(contract)
  for (let i = changes.length - 1; i >= 0; i--) {
    if (changes[i].time <= ts) return changes[i].basis
  }
  return 'margin'
}

export const displayedPositionSize = (
  contract: Pick<PerpContract, 'fundingBasis' | 'oraclePrice'>,
  position: Pick<PerpPosition, 'size' | 'entryPrice'>
) => {
  const value =
    getPerpFundingBasis(contract) === 'notional'
      ? getPerpMarkNotional(position, contract.oraclePrice)
      : position.size
  return Number.isFinite(value) && value > 0 ? value : 0
}

// Convert units to mana only when both counts exist. The fallback from
// getPerpFundingExposure is already in mana.
export const displayedOpenInterest = (
  contract: PerpFundingExposure & { oraclePrice: number }
) => {
  const { long, short } = getPerpFundingExposure(contract)
  const price =
    getPerpFundingBasis(contract) === 'notional' &&
    contract.openUnitsLong != null &&
    contract.openUnitsShort != null
      ? contract.oraclePrice
      : 1
  const amount = (units: number) => {
    const value = units * price
    return Number.isFinite(value) && value > 0 ? value : 0
  }
  return { long: amount(long), short: amount(short) }
}

type PreviewPosition = Pick<
  PerpPosition,
  'size' | 'entryPrice' | 'direction' | 'costBasis'
>

// Replace the trader's old row with the merged position (or the new leg
// of a flip) because the trade can change the rate or reverse who pays.
export const previewPerpFunding = (
  contract: PerpContract,
  held: PerpPosition | null,
  position: PreviewPosition,
  openFee = 0
) => {
  const price = contract.oraclePrice
  const empty = { fundingRate: 0, fundingMana: 0 }
  if (
    ![price, position.size, position.entryPrice, position.costBasis].every(
      (n) => Number.isFinite(n) && n > 0
    ) ||
    !Number.isFinite(openFee) ||
    openFee < 0
  )
    return empty
  // If either count is absent, the whole preview uses entry exposure,
  // matching getPerpFundingExposure until the next engine write.
  const notional = getPerpFundingBasis(contract) === 'notional'
  const hasUnits =
    notional &&
    contract.openUnitsLong != null &&
    contract.openUnitsShort != null
  const before = getPerpOpenUnits(held ? [held] : [])
  const after = getPerpOpenUnits([position])
  const exposure = getPerpFundingExposure(contract)
  const nextExposure = (side: 'long' | 'short') => {
    const removed = hasUnits
      ? before[side]
      : held?.direction === side
      ? held.size
      : 0
    const added = hasUnits
      ? after[side]
      : position.direction === side
      ? position.size
      : 0
    const total = Math.max(0, exposure[side] - removed) + added
    return Number.isFinite(total) ? total : 0
  }
  const long = nextExposure('long')
  const short = nextExposure('short')
  const next = hasUnits
    ? { ...contract, openUnitsLong: long, openUnitsShort: short }
    : { ...contract, openInterestLong: long, openInterestShort: short }
  if (!notional) {
    // Margin receivers earn a share based on the pools after the flip
    // payout, new margin and fee. An add already has its old margin in-pool.
    const state = {
      pool: { L: contract.poolLong, S: contract.poolShort },
      positions: held ? [held] : [],
    }
    const pool =
      held && held.direction !== position.direction
        ? closePosition(state, held, price).state.pool
        : state.pool
    const added =
      position.costBasis -
      (held?.direction === position.direction ? held.costBasis : 0)
    if (!Number.isFinite(added) || added < 0) return empty
    const opened = {
      L: pool.L + (position.direction === 'long' ? added : 0),
      S: pool.S + (position.direction === 'short' ? added : 0),
    }
    const { L, S } = creditPerpPoolFee(
      { ...state, pool: opened },
      position.direction,
      openFee
    ).pool
    if (![L, S].every((n) => Number.isFinite(n) && n >= 0)) return empty
    next.poolLong = L
    next.poolShort = S
  }
  const fundingRate = getPerpFundingRate(next)
  const fundingMana = fundingPerPeriod({
    contract: next,
    price,
    position,
    fundingRate,
  })
  return Number.isFinite(fundingMana) ? { fundingRate, fundingMana } : empty
}

// At a fixed mark and rate, a loss uses up equity first. In profit the
// margin runs out first. Exactly the minimum survives another payment.
export const fundingCoverage = (
  margin: number,
  value: number,
  charge: number,
  periodMs: number,
  untilNextMs: number
) => {
  if (
    ![margin, value, charge, periodMs].every(
      (n) => Number.isFinite(n) && n > 0
    ) ||
    !Number.isFinite(untilNextMs) ||
    untilNextMs < 0
  )
    return
  const available = Math.min(margin, value)
  // The engine's threshold test, so the count matches when funding acts.
  const below = (n: number) =>
    isFundingRemainderBelowMinimum(available, n * charge)
  let payments = Math.max(
    1,
    Math.floor((available - PERP_MIN_REMAINDER_COST_BASIS) / charge) + 1
  )
  if (!Number.isSafeInteger(payments)) return
  // Division can round across an integer. Check the threshold directly on
  // either side of the estimated payment.
  if (payments > 1 && below(payments - 1)) payments--
  else if (!below(payments)) payments++
  const durationMs = untilNextMs + (payments - 1) * periodMs
  if (!Number.isSafeInteger(payments) || !Number.isFinite(durationMs)) return
  return { payments, durationMs }
}
