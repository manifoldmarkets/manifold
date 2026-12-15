import type { PerpContract } from '../contract'
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../util/time'
import { getPerpFundingRate } from './funding'
import { fundingPerPeriod } from './pnl'
import {
  displayedOpenInterest,
  displayedPositionSize,
  fundingBasisAt,
  fundingCoverage,
  fundingDirectionLabel,
  fundingEventLabel,
  previewPerpFunding,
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
  contractId: 'c',
  userId: 'u',
  openedTime: 0,
  updatedTime: 0,
  originalCostBasis: 2,
  leverage: 10,
  liquidationPrice: 11,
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
  const switched = {
    fundingBasisChanges: [{ time: 1000, basis: 'notional' as const }],
  }
  expect(fundingBasisAt(switched, 999)).toBe('margin')
  expect(fundingBasisAt(switched, 1000)).toBe('notional')
  expect(fundingBasisAt({ fundingBasis: 'notional' }, 0)).toBe('notional')
})

it('keeps chart labels through a rollback and further switches', () => {
  const contract: Partial<PerpContract> = {
    fundingBasis: 'margin',
    fundingBasisTime: 2000,
    fundingBasisChanges: [
      { time: 1000, basis: 'notional' },
      { time: 2000, basis: 'margin' },
    ],
  }
  expect(
    [0, 1000, 1999, 2000, 3000].map((t) => fundingBasisAt(contract, t))
  ).toEqual(['margin', 'notional', 'notional', 'margin', 'margin'])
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
    held: Parameters<typeof previewPerpFunding>[1],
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
    expect(previewPerpFunding(market, held, short)).toEqual({
      fundingRate,
      fundingMana,
    })
  }
  check(null, 12, 4)
  check({ ...short, size: 10 }, 12, 3)
  check({ ...short, direction: 'long', size: 30 }, 9, 4)
  check({ ...short, direction: 'long', size: 120 }, 0, 4)
  expect(
    previewPerpFunding(market, null, { ...short, size: 120 }).fundingMana
  ).toBeLessThan(0)
})

it('keeps both sides in entry exposure when a unit count is missing', () => {
  const legacy = { ...market, openUnitsLong: undefined }
  const held = { ...short, direction: 'long' as const, size: 30, entryPrice: 5 }
  const contract = { ...legacy, openInterestLong: 30, openInterestShort: 120 }
  expect(previewPerpFunding(legacy, held, short).fundingRate).toBe(
    getPerpFundingRate(contract)
  )
})

it('prices equal notional alike regardless of posted margin', () => {
  const long = { ...short, direction: 'long' as const }
  const quote = previewPerpFunding(market, null, long)
  expect(quote.fundingMana).toBeLessThan(0)
  expect(previewPerpFunding(market, null, { ...long, costBasis: 20 })).toEqual(
    quote
  )
  expect(
    previewPerpFunding({ ...market, oraclePrice: NaN }, null, long).fundingMana
  ).toBe(0)
})

const marginMarket = {
  ...market,
  fundingBasis: 'margin' as const,
  poolLong: 200,
  poolShort: 100,
  openInterestLong: 100,
  openInterestShort: 90,
}

it('charges a new 1× short when its 20 flips 100 long vs 90 short', () => {
  expect(getPerpFundingRate(marginMarket)).toBeGreaterThan(0)
  const quote = previewPerpFunding(marginMarket, null, {
    ...short,
    costBasis: 20,
  })
  expect(quote.fundingRate).toBe(
    getPerpFundingRate({ ...marginMarket, openInterestShort: 110 })
  )
  expect(quote.fundingRate).toBeLessThan(0)
  expect(quote.fundingMana).toBeCloseTo(20 * quote.fundingRate, 12)
})

it('prices a margin add on the merged value, crediting only new margin and fee to the pool', () => {
  const held = { ...short, size: 15, costBasis: 10 }
  const quote = previewPerpFunding(
    marginMarket,
    held,
    { ...short, costBasis: 15 },
    0.1
  )
  const rate = getPerpFundingRate({ ...marginMarket, openInterestShort: 95 })
  expect(quote.fundingRate).toBe(rate)
  expect(quote.fundingMana).toBeCloseTo((15 * rate * 200) / 105.1, 12)
})

it.each([
  [5, 190, 100], // profitable long takes its 10 margin and 10 profit
  [20, 195, 110], // losing long takes only 5 from its own pool
])(
  'closes a long entered at %s before quoting a margin flip',
  (entryPrice, poolLong, poolShort) => {
    const book = { ...marginMarket, openInterestShort: 50 }
    const held = {
      ...short,
      direction: 'long' as const,
      entryPrice,
      size: 10,
      costBasis: 10,
    }
    const quote = previewPerpFunding(
      book,
      held,
      { ...short, costBasis: 10 },
      0.2
    )
    const rate = getPerpFundingRate({
      ...book,
      openInterestLong: 90,
      openInterestShort: 70,
    })
    expect(quote.fundingRate).toBe(rate)
    expect(quote.fundingMana).toBeCloseTo(
      (10 * rate * poolLong) / (poolShort + 0.2),
      12
    )
  }
)

it('counts the first payment below the minimum from the next scheduled time', () => {
  const next = 12 * MINUTE_MS
  const first = { payments: 1, durationMs: next }
  expect(fundingCoverage(1, 0.012, 0.003, HOUR_MS, next)).toEqual(first)
  expect(fundingCoverage(0.012, 1, 0.003, DAY_MS, next)).toEqual(first)
  expect(fundingCoverage(0.01, 0.01, 0.02, HOUR_MS, next)).toEqual(first)
  // Landing exactly on M$0.01 survives.
  expect(fundingCoverage(0.02, 0.02, 0.01, HOUR_MS, next)).toEqual({
    payments: 2,
    durationMs: next + HOUR_MS,
  })
  expect(fundingCoverage(9, 10, 1, DAY_MS, next)).toEqual({
    payments: 9,
    durationMs: next + 8 * DAY_MS,
  })
  expect(fundingCoverage(Infinity, 1, 1, HOUR_MS, next)).toBeUndefined()
  expect(fundingCoverage(10, 10, 0, HOUR_MS, next)).toBeUndefined()
  expect(fundingCoverage(10, 10, 1, HOUR_MS, NaN)).toBeUndefined()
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
