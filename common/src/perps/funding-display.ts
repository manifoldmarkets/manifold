import type { PerpContract } from '../contract'
import { formatMoneyPrecise, MONEY_PRECISE_DUST } from '../util/format'
import { DAY_MS, HOUR_MS } from '../util/time'
import { getPerpMarkNotional, getPerpOpenUnits } from './amm'
import {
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

// Aggregate chart events only store the rate and timestamp. The contract
// records the latest switch, so the preceding segment used the other basis.
export const fundingBasisAt = (
  contract: Pick<PerpContract, 'fundingBasis' | 'fundingBasisTime'>,
  ts: number
) => {
  const current = getPerpFundingBasis(contract)
  if (contract.fundingBasisTime == null || ts >= contract.fundingBasisTime)
    return current
  return current === 'notional' ? 'margin' : 'notional'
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
export const previewNotionalFunding = (
  contract: PerpContract,
  held: PreviewPosition | null,
  position: PreviewPosition
) => {
  const price = contract.oraclePrice
  if (
    !Number.isFinite(price) ||
    price <= 0 ||
    !Number.isFinite(position.size) ||
    position.size <= 0
  )
    return { fundingRate: 0, fundingMana: 0 }
  // If either count is absent, the whole preview uses entry exposure,
  // matching getPerpFundingExposure until the next engine write.
  const hasUnits =
    contract.openUnitsLong != null && contract.openUnitsShort != null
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
  const fundingRate = getPerpFundingRate(next)
  return {
    fundingRate,
    fundingMana: fundingPerPeriod({
      contract: next,
      price,
      position,
      fundingRate,
    }),
  }
}

export const fundingCoverage = (
  margin: number,
  charge: number,
  periodMs: number
) => {
  if (![margin, charge, periodMs].every((n) => Number.isFinite(n) && n > 0))
    return
  const duration = (margin / charge) * periodMs
  if (!Number.isFinite(duration)) return
  if (duration < periodMs) return 'less than one period'
  const daily = duration >= 2 * DAY_MS || periodMs === DAY_MS
  const count = Math.round(duration / (daily ? DAY_MS : HOUR_MS))
  return `about ${count.toLocaleString('en-US')} ${daily ? 'day' : 'hour'}${
    count === 1 ? '' : 's'
  }`
}
