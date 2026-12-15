import type { PerpContract } from '../contract'
import { DAY_MS, HOUR_MS } from '../util/time'
import { getPerpFundingRate } from './funding'
import { fundingPerPeriod } from './pnl'
import {
  displayedOpenInterest,
  displayedPositionSize,
  fundingBasisAt,
  fundingCoverage,
  fundingDirectionLabel,
  fundingEventLabel,
  previewNotionalFunding,
} from './funding-display'

const market = {
  fundingBasis: 'notional',
  fundingBasisTime: 1000,
  fundingSensitivity: 1,
  maxFundingRate: 0.01,
  oraclePrice: 10,
  openUnitsLong: 12,
  openUnitsShort: 2,
  openInterestLong: 60,
  openInterestShort: 100,
} as PerpContract
const short = {
  direction: 'short' as const,
  size: 20,
  entryPrice: 10,
  costBasis: 2,
}

it('identifies the paying side without promising the full transfer to receivers', () => {
  expect(fundingDirectionLabel(0.01, 'notional')).toBe('longs pay')
  expect(fundingDirectionLabel(-0.01, 'notional')).toBe('shorts pay')
  expect(fundingDirectionLabel(0, 'notional')).toBe('balanced')
  expect(fundingDirectionLabel(0.01, 'margin')).toBe('longs pay shorts')
})

it('labels the switch boundary and respects the legacy default', () => {
  expect(fundingBasisAt({}, 0)).toBe('margin')
  expect(fundingBasisAt(market, 999)).toBe('margin')
  expect(fundingBasisAt(market, 1000)).toBe('notional')
  expect(
    fundingBasisAt({ fundingBasis: 'margin', fundingBasisTime: 1000 }, 999)
  ).toBe('notional')
})

it('marks both sides together, keeping the entry-interest fallback in mana', () => {
  expect(displayedOpenInterest(market)).toEqual({ long: 120, short: 20 })
  expect(
    displayedOpenInterest({ ...market, openUnitsLong: undefined })
  ).toEqual({ long: 60, short: 100 })
  expect(displayedOpenInterest({ ...market, fundingBasis: 'margin' })).toEqual({
    long: 60,
    short: 100,
  })
  expect(displayedPositionSize(market, { size: 40, entryPrice: 5 })).toBe(80)
  expect(displayedPositionSize(market, { size: 40, entryPrice: 0 })).toBe(0)
})

it('reprices a receiver at the post-trade rate including adds and flips', () => {
  const check = (
    held: Parameters<typeof previewNotionalFunding>[1],
    long: number,
    shorts: number
  ) => {
    const contract = { ...market, openUnitsLong: long, openUnitsShort: shorts }
    const fundingRate = getPerpFundingRate(contract)
    const fundingMana = fundingPerPeriod({
      position: short,
      price: contract.oraclePrice,
      fundingRate,
      contract,
    })
    expect(fundingMana).toBeCloseTo(fundingRate * short.size, 12)
    expect(previewNotionalFunding(market, held, short)).toEqual({
      fundingRate,
      fundingMana,
    })
  }
  check(null, 12, 4)
  check({ ...short, size: 10 }, 12, 3)
  check({ ...short, direction: 'long', size: 30 }, 9, 4)
  check({ ...short, direction: 'long', size: 120 }, 0, 4)
  expect(
    previewNotionalFunding(market, null, { ...short, size: 120 }).fundingMana
  ).toBeLessThan(0)
})

it('keeps both sides in entry exposure when a unit count is missing', () => {
  const legacy = { ...market, openUnitsLong: undefined }
  const held = { ...short, direction: 'long' as const, size: 30, entryPrice: 5 }
  const contract = { ...legacy, openInterestLong: 30, openInterestShort: 120 }
  expect(previewNotionalFunding(legacy, held, short).fundingRate).toBe(
    getPerpFundingRate(contract)
  )
})

it('prices equal notional alike regardless of posted margin', () => {
  const long = { ...short, direction: 'long' as const }
  const quote = previewNotionalFunding(market, null, long)
  expect(quote.fundingMana).toBeLessThan(0)
  expect(
    previewNotionalFunding(market, null, { ...long, costBasis: 20 })
  ).toEqual(quote)
  expect(
    previewNotionalFunding({ ...market, oraclePrice: NaN }, null, long)
      .fundingMana
  ).toBe(0)
})

it('uses the market period and current margin for coverage', () => {
  expect(fundingCoverage(216, 1, HOUR_MS)).toBe('about 9 days')
  expect(fundingCoverage(9, 1, DAY_MS)).toBe('about 9 days')
  expect(fundingCoverage(2, 1, HOUR_MS)).toBe('about 2 hours')
  expect(fundingCoverage(1, 2, HOUR_MS)).toBe('less than one period')
  expect(fundingCoverage(Infinity, 1, HOUR_MS)).toBeUndefined()
  expect(fundingCoverage(10, 0, HOUR_MS)).toBeUndefined()
})

it('distinguishes margin transfers, forced exits and ordinary closes', () => {
  expect(
    fundingEventLabel({ eventType: 'funding', costBasisDelta: -0.12 })
  ).toMatch(/^Funding −/)
  expect(
    fundingEventLabel({ eventType: 'funding', costBasisDelta: 0.12 })
  ).toMatch(/^Funding \+/)
  expect(
    fundingEventLabel({
      eventType: 'liquidation',
      costBasisDelta: 0,
      reason: 'funding',
    })
  ).toBe('Liquidated by funding')
  expect(
    fundingEventLabel({
      eventType: 'close',
      costBasisDelta: -2,
      reason: 'funding',
    })
  ).toBe('Closed by funding')
  expect(
    fundingEventLabel({ eventType: 'close', costBasisDelta: -2 })
  ).toBeUndefined()
})
