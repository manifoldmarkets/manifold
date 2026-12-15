import { sumBy } from 'lodash'
import {
  applyADL,
  applyFunding,
  applyNotionalFunding,
  applyNotionalFundingWithSolvency,
  assertPerpStateSolvent,
  computeFundingRate,
  getPerpOpenInterest,
  getPerpOpenUnits,
  getPositionValue,
  getUnrealizedEquity,
  liquidationPrice,
  mergedEntryPrice,
  PerpState,
} from './amm'
import {
  getPerpFundingBasis,
  getPerpFundingRate,
  notionalFundingReturn,
} from './funding'
import { getPerpEscrowTolerance } from './escrow'
import { fundingPerPeriod } from './pnl'
import { PerpDirection, PerpPosition } from './position'

const row = (
  userId: string,
  direction: PerpDirection,
  size: number,
  costBasis: number,
  entryPrice = 100
): PerpPosition => ({
  userId,
  contractId: 'c',
  direction,
  size,
  costBasis,
  entryPrice,
  originalCostBasis: costBasis,
  takerFeeCostBasis: 0.5,
  leverage: size / costBasis,
  liquidationPrice: liquidationPrice(direction, entryPrice, size / costBasis),
  openedTime: 1,
  updatedTime: 1,
})

const obligations = (
  positions: PerpPosition[],
  side: PerpDirection,
  price: number
) => {
  const reserve = sumBy(positions, (p) =>
    p.direction === side ? Math.min(p.costBasis, getPositionValue(p, price)) : 0
  )
  const profits = sumBy(positions, (p) =>
    p.direction !== side ? Math.max(0, getUnrealizedEquity(p, price)) : 0
  )
  return reserve + profits
}

const surplus = (state: PerpState, side: PerpDirection, price: number) =>
  (side === 'long' ? state.pool.L : state.pool.S) -
  obligations(state.positions, side, price)

const rateFor = (positions: PerpPosition[]) => {
  const units = getPerpOpenUnits(positions)
  return computeFundingRate(units.long, units.short, 1, 0.02)
}

const checkConservation = (
  before: PerpState,
  result: ReturnType<typeof applyNotionalFunding>,
  price: number,
  rate: number
) => {
  const { state, changes, closed, liquidated } = result
  const charged =
    sumBy(changes, (x) => ('charge' in x ? x.charge : 0)) +
    sumBy(closed, (x) => x.charge)
  const credited = sumBy(changes, (x) => ('credit' in x ? x.credit : 0))
  const payer = rate > 0 ? 'long' : 'short'
  const receiver = payer === 'long' ? 'short' : 'long'
  const receiverValue = sumBy(before.positions, (p) =>
    p.direction === receiver ? (p.size / p.entryPrice) * price : 0
  )
  // Compute the aggregate entitlement independently. Redistributing all
  // charges would still balance escrow but would erase the house share.
  expect(credited).toBeCloseTo(
    Math.min(charged, Math.abs(rate) * receiverValue),
    8
  )
  expect(credited).toBeLessThanOrEqual(charged + 1e-8)
  const houseShare = charged - credited
  expect(state.pool.L + state.pool.S).toBeCloseTo(
    before.pool.L + before.pool.S - sumBy(closed, (x) => x.payout),
    8
  )
  const dust = sumBy(liquidated, (p) => getPositionValue(p, price))
  expect(surplus(state, payer, price)).toBeCloseTo(
    surplus(before, payer, price) + dust,
    8
  )
  expect(surplus(state, receiver, price)).toBeCloseTo(
    surplus(before, receiver, price) + houseShare,
    8
  )
}

it('charges equal exposure equally at 100x and 1x while margin funding differs by 100x', () => {
  const positions = [
    row('100x', 'long', 10000, 100),
    row('1x', 'long', 10000, 10000),
    row('short', 'short', 10000, 5000),
  ]
  const state = { positions, pool: { L: 10100, S: 5000 } }
  const rate = computeFundingRate(200, 100, 1, 0.002)
  const margin = applyFunding(state, rate)
  const result = applyNotionalFundingWithSolvency(state, rate, 100)
  expect(margin.positions[0].costBasis).toBeCloseTo(99.9)
  expect(margin.positions[1].costBasis).toBe(9990)
  expect(result.state.positions.map((p) => p.costBasis)).toEqual([
    90, 9990, 5010,
  ])
  expect(result.state.positions[0].liquidationPrice).toBeGreaterThan(
    positions[0].liquidationPrice
  )
  expect(result.state.positions[0].leverage).toBeGreaterThan(100)
  expect(result.state.positions[2].leverage).toBeLessThan(2)
  checkConservation(state, result, 100, rate)
})

it('a lopsided book pays the receiver its own rate and retains the gap as house surplus', () => {
  const positions = [
    row('long', 'long', 100000, 5000),
    row('short', 'short', 100, 100),
  ]
  const state = { positions, pool: { L: 5000, S: 100 } }
  expect(getPerpOpenUnits(positions)).toEqual({ long: 1000, short: 1 })
  const result = applyNotionalFundingWithSolvency(state, 0.01, 100)
  expect(result.changes).toMatchObject([{ charge: 1000 }, { credit: 1 }])
  expect(result.state.positions[1].costBasis).toBe(101)
  expect(result.state.pool).toEqual({ L: 4000, S: 1100 })
  expect(
    surplus(result.state, 'short', 100) - surplus(state, 'short', 100)
  ).toBe(999)
  checkConservation(state, result, 100, 0.01)
})

it('splits capped collections by units with zero house share when the full rate is unaffordable', () => {
  // The long has M$2 left at 99. The two shorts own one and four units,
  // so their full-rate credits would total M$4.95.
  const positions = [
    row('payer', 'long', 1000, 12),
    row('first', 'short', 99, 99, 99),
    row('second', 'short', 420, 200, 105),
  ]
  const state = { positions, pool: { L: 100, S: 300 } }
  const rate = rateFor(positions)
  expect(rate).toBe(0.01)
  const result = applyNotionalFundingWithSolvency(state, rate, 99)
  expect(result.changes).toMatchObject([
    { charge: 2 },
    { credit: 0.4 },
    { credit: 1.6 },
  ])
  expect(result.liquidated).toHaveLength(1)
  expect(surplus(result.state, 'short', 99)).toBe(surplus(state, 'short', 99))
  checkConservation(state, result, 99, rate)
})

it('reference force close takes escrow from 1,110 to 912 with a 198 payout', () => {
  const long = row('payer', 'long', 1000, 10)
  const short = row('receiver', 'short', 600, 600, 120)
  const state = { positions: [long, short], pool: { L: 110, S: 1000 } }
  const rate = rateFor(state.positions)
  expect(rate).toBe(0.01)
  const result = applyNotionalFundingWithSolvency(state, rate, 120)
  expect(result.closed).toEqual([{ position: long, charge: 12, payout: 198 }])
  expect(result.changes).toEqual([
    {
      position: expect.objectContaining({ size: 600, costBasis: 606 }),
      notional: 600,
      costBasisDelta: 6,
      credit: 6,
    },
  ])
  expect(result.state.positions).toHaveLength(1)
  expect(result.state.pool).toEqual({ L: 100, S: 812 })
  expect(result.poolLongDelta).toBe(-10)
  expect(result.poolShortDelta).toBe(-(200 - 12))
  expect(result.state.pool.L + result.state.pool.S).toBe(912)
  expect(result.state.positions[0].leverage).toBeLessThan(1)
  assertPerpStateSolvent(result.state, 120)
  expect(surplus(state, 'short', 120)).toBe(200)
  expect(surplus(result.state, 'short', 120)).toBe(206)
  checkConservation(state, result, 120, rate)
})

it('credits only the rate even when the charge exceeds the profit of a forced exit', () => {
  const state = {
    positions: [
      row('long', 'long', 1000, 1),
      row('short', 'short', 100, 100, 100.5),
    ],
    pool: { L: 1, S: 105 },
  }
  const result = applyNotionalFundingWithSolvency(state, 0.01, 100.5)
  expect(result.closed[0]).toMatchObject({ charge: 6, payout: 0 })
  expect(result.state.pool).toEqual({ L: 0, S: 106 })
  expect(result.changes[0]).toMatchObject({ credit: 1 })
  expect(surplus(result.state, 'short', 100.5)).toBe(5)
  checkConservation(state, result, 100.5, 0.01)
})

it.each([0, 0.005])(
  'liquidates a losing payer and retains only forfeited dust of %s',
  (dust) => {
    // At 99 the long has lost 10. The uncapped charge is 9.9.
    const margin = dust === 0 ? 12 : 19.9 + dust
    const state = {
      positions: [
        row('payer', 'long', 1000, margin),
        row('short', 'short', 495, 100, 99),
      ],
      pool: { L: margin, S: 100 },
    }
    const result = applyNotionalFundingWithSolvency(state, 0.01, 99)
    const charge = dust === 0 ? 2 : 9.9
    expect(result.changes[0]).toMatchObject({ charge })
    expect(result.changes[1]).toMatchObject({ credit: Math.min(charge, 4.95) })
    expect(result.liquidated).toHaveLength(1)
    expect(getUnrealizedEquity(result.liquidated[0], 99)).toBeLessThanOrEqual(0)
    expect(result.liquidated[0].costBasis).toBeCloseTo(10 + dust, 10)
    expect(result.state.pool.L).toBeCloseTo(10 + dust, 10)
    expect(result.state.positions[0]).toMatchObject({
      size: 0,
      costBasis: 0,
      leverage: 0,
    })
    expect(result.closed).toEqual([])
    expect(
      fundingPerPeriod({
        position: state.positions[0],
        price: 99,
        fundingRate: 0.01,
        contract: {
          fundingBasis: 'notional',
          poolLong: margin,
          poolShort: 100,
        },
      })
    ).toBe(-charge)
    checkConservation(state, result, 99, 0.01)
  }
)

it('keeps the liquidation price finite when a short pays its entire margin at entry', () => {
  const state = {
    positions: [row('short', 'short', 1000, 10), row('long', 'long', 100, 100)],
    pool: { L: 100, S: 10 },
  }
  const result = applyNotionalFundingWithSolvency(state, -0.01, 100)
  expect(result.liquidated[0]).toMatchObject({
    costBasis: 0,
    liquidationPrice: 100,
  })
  expect(result.state.positions[1].liquidationPrice).toBeLessThan(0)
  assertPerpStateSolvent(result.state, 100)
  checkConservation(state, result, 100, -0.01)
})

it('marks the long entered at 96 at 127.65 before charging funding', () => {
  const state = {
    positions: [
      row('long', 'long', 960, 100, 96),
      row('short', 'short', 500, 200, 127.65),
    ],
    pool: { L: 100, S: 1000 },
  }
  const result = applyNotionalFundingWithSolvency(state, 0.001, 127.65)
  expect(result.changes[0]).toMatchObject({ notional: 1276.5, charge: 1.2765 })
  expect(result.state.positions[0].costBasis).toBeCloseTo(98.7235, 10)
})

it('weights exposure in units and falls back to entry interest only before backfill', () => {
  const positions = [
    row('long', 'long', 1000, 500, 200),
    row('short', 'short', 800, 500, 80),
  ]
  const units = getPerpOpenUnits(positions)
  expect(units).toEqual({ long: 5, short: 10 })
  expect(getPerpOpenInterest(positions)).toEqual({ long: 1000, short: 800 })
  const contract = {
    fundingSensitivity: 1,
    maxFundingRate: 0.02,
    openInterestLong: 1000,
    openInterestShort: 800,
  }
  const marked = {
    ...contract,
    fundingBasis: 'notional' as const,
    openUnitsLong: units.long,
    openUnitsShort: units.short,
  }
  expect(getPerpFundingRate(marked)).toBe(-0.01)
  expect(getPerpFundingRate({ ...marked, openUnitsLong: 0 })).toBe(0)
  expect(getPerpFundingRate({ ...marked, openUnitsShort: undefined })).toBe(
    getPerpFundingRate(contract)
  )
  expect(
    getPerpFundingRate({ ...contract, fundingBasis: 'notional' })
  ).toBeGreaterThan(0)
  expect(
    getPerpFundingRate({ ...marked, fundingBasis: 'margin' })
  ).toBeGreaterThan(0)
  expect(getPerpFundingBasis({})).toBe('margin')
  expect(getPerpFundingBasis({ fundingBasis: 'invalid' })).toBe('margin')
  expect(
    getPerpOpenUnits([
      ...positions,
      ...[NaN, Infinity, -1, 0].flatMap((x) => [
        { ...positions[0], size: x },
        { ...positions[1], entryPrice: x },
      ]),
    ])
  ).toEqual(units)
})

it('leaves the book untouched at zero rate or with an empty side', () => {
  const positions = [
    row('long', 'long', 100, 100),
    row('short', 'short', 200, 100),
  ]
  for (const [rows, rate] of [
    [positions, 0],
    [positions.slice(0, 1), 0.01],
    [positions.slice(1), -0.01],
  ] as const) {
    const state = { positions: rows, pool: { L: 100, S: 100 } }
    const result = applyNotionalFundingWithSolvency(state, rate, 100)
    expect(result).toMatchObject({
      state,
      changes: [],
      closed: [],
      liquidated: [],
      poolLongDelta: 0,
      poolShortDelta: 0,
    })
    assertPerpStateSolvent(result.state, 100)
  }
})

it('does not turn an idle tick into ADL at a floating-point boundary', () => {
  const state = {
    positions: [row('only', 'long', 100, 100)],
    pool: { L: 100, S: 10 - 1e-14 },
  }
  expect(applyADL(state, 110).adlFactorLong).toBeLessThan(1)
  expect(applyNotionalFundingWithSolvency(state, 0, 110)).toMatchObject({
    state,
    adlFactorLong: 1,
    adlFactorShort: 1,
    crossSideTransfer: 0,
  })
})

it('keeps a merged receiver open when only floating-point dust is uncovered', () => {
  const entry = mergedEntryPrice(1003, 100, 1, 100)
  expect(entry).toBe(100.00000000000001)
  const positions = [
    row('payer', 'long', 20000, 10000),
    row('receiver', 'short', 1004, 1004, entry),
  ]
  const state = { positions, pool: { L: 10000, S: 3004 } }
  const units = getPerpOpenUnits(positions)
  const rate = computeFundingRate(units.long, units.short, 1, 0.00002)
  const result = applyNotionalFundingWithSolvency(state, rate, 100)
  expect(result).toMatchObject({
    adlFactorLong: 1,
    adlFactorShort: 1,
    crossSideTransfer: 0,
    settled: [],
  })
  expect(result.state).toBe(result.fundedState)
  expect(result.state.positions[1].costBasis).toBeCloseTo(
    1004 + rate * 1004,
    10
  )
})

it('covers a small reserve recomputed from large offsetting margin and loss', () => {
  const positions = [
    row('losing', 'long', 200000, 100002),
    row('receiver', 'short', 0.25, 0.25, 50),
  ]
  const state = { positions, pool: { L: 2, S: 1.25 } }
  expect(applyADL(state, 50)).toMatchObject({
    adlFactorLong: 1,
    adlFactorShort: 1,
  })
  const rate = computeFundingRate(2000, 0.005, 1, 0.00001)
  const result = applyNotionalFundingWithSolvency(state, rate, 50)
  expect(result.changes[0]).toMatchObject({
    charge: expect.closeTo(0.9999975, 14),
  })
  const reserve = 100002 - 0.9999975 - 100000
  expect(result.state.pool).toEqual({ L: reserve, S: 3.25 - reserve })
  expect(result.closed).toEqual([])
  assertPerpStateSolvent(result.state, 50)
})

it('keeps the smaller pool covered when rounding the larger pool back to escrow', () => {
  const positions = [
    row('payer', 'long', 20, 1),
    row('receiver', 'short', 19.2, 19.2),
  ]
  const rate = computeFundingRate(20, 19.2, 1, 0.02)
  const { state } = applyNotionalFundingWithSolvency(
    { positions, pool: { L: 1, S: 19.2 } },
    rate,
    100
  )
  expect(state.pool.L + state.pool.S).toBe(20.2)
  expect(state.pool.L).toBeGreaterThanOrEqual(1 - 20 * rate)
  expect(state.pool.S).toBeGreaterThanOrEqual(19.2 + 19.2 * rate)
})

it('covers receiver rounding out of payer surplus when collections are capped', () => {
  const collected = 1.0000025
  const state = {
    positions: [
      row('payer', 'long', 125000, collected, 50),
      row('losing', 'short', 100000, 100002, 25),
    ],
    pool: { L: 1 + collected, S: 2 },
  }
  const result = applyNotionalFundingWithSolvency(state, 0.00001, 50)
  const reserve = 100002 + collected - 100000
  expect(result.state.pool.S).toBe(reserve)
  expect(result.state.pool.L).toBe(1 + collected + 2 - reserve)
  expect(result.closed).toEqual([])
})

it('trims a payout only when neither pool has surplus for reserve rounding', () => {
  const rate = 0.000009999975
  const positions = [
    row('losing', 'long', 200000, 100002),
    row('flat', 'long', 50000, 0.01, 50),
    row('winner', 'long', 49, 0.0101, 49),
    row('receiver', 'short', 125000, 1, 50),
  ]
  const pool = { L: 2.0201, S: 2 }
  const result = applyNotionalFundingWithSolvency({ positions, pool }, rate, 50)
  const [exit] = result.closed
  const collected = 100000 * rate + 0.01 + 50 * rate
  expect(result.state.pool.L).toBe(100002 - 100000 * rate - 100000)
  expect(result.state.pool.S).toBe(1 + collected)
  expect(exit.payout).toBeLessThan(1.0101 - 50 * rate)
  expect(result.state.pool.L + result.state.pool.S).toBeCloseTo(
    pool.L + pool.S - exit.payout,
    14
  )
})

it.each([
  ['long', 120, 1000, 12],
  ['short', 80, 1500, 12],
  ['long', 100, 200, 2],
  ['short', 100, 200, 2],
  ['long', 99, 1000, 19.9],
  ['short', 101, 1000, 20.1],
] as const)(
  'uses an inclusive one-cent minimum for a %s payer at %s',
  (side, price, size, required) => {
    const isLong = side === 'long'
    const receiver = isLong ? 'short' : 'long'
    const winner = isLong ? price > 100 : price < 100
    const rate = isLong ? 0.01 : -0.01
    // The required margin covers the charge and any unrealized loss.
    for (const remainder of [0.00999999, 0.01, 0.01000001]) {
      const state = {
        positions: [
          row('payer', side, size, required + remainder),
          row('receiver', receiver, price, 50, price),
        ],
        pool: { L: 1000, S: 1000 },
      }
      const result = applyNotionalFundingWithSolvency(state, rate, price)
      const exits = remainder < 0.01
      expect(result.closed).toHaveLength(exits && winner ? 1 : 0)
      expect(result.liquidated).toHaveLength(exits && !winner ? 1 : 0)
      expect(
        result.state.positions.some((p) => p.userId === 'payer' && p.size > 0)
      ).toBe(!exits)
    }
  }
)

it('keeps escrow balanced and both pools solvent through 5000 fractional transfers', () => {
  const long = 5000001
  const short = 2500000.5
  const subsidy = 500001
  let state = {
    positions: [
      row('payer', 'long', long, long),
      row('receiver', 'short', short, short),
    ],
    pool: { L: long + subsidy, S: short + subsidy },
  }
  const ledgerBalance = long + short + 2 * subsidy
  const rate = computeFundingRate(long / 100, short / 100, 1, 0.00002)
  for (let period = 1; period <= 5000; period++) {
    state = applyNotionalFundingWithSolvency(state, rate, 100).state
    const { L, S } = state.pool
    expect(Math.abs(L + S - ledgerBalance)).toBeLessThanOrEqual(
      getPerpEscrowTolerance({ ledgerBalance, poolLong: L, poolShort: S })
    )
    assertPerpStateSolvent(state, 100)
  }
})

it('treats the receiver preview as an upper bound near payer liquidation', () => {
  const payer = row('payer', 'long', 1000, 10.01)
  const position = row('receiver', 'short', 495, 100, 99)
  const contract = {
    fundingBasis: 'notional' as const,
    poolLong: 10.01,
    poolShort: 100,
    openUnitsLong: 10,
    openUnitsShort: 5,
  }
  const preview = fundingPerPeriod({
    position,
    contract,
    price: 99,
    fundingRate: 0.01,
  })
  const result = applyNotionalFundingWithSolvency(
    { positions: [payer, position], pool: { L: 10.01, S: 100 } },
    0.01,
    99
  )
  expect(preview).toBe(4.95)
  expect(notionalFundingReturn('short', 0.01, { long: 10, short: 5 })).toBe(
    0.01
  )
  expect(result.changes[1]).toMatchObject({ credit: expect.closeTo(0.01, 10) })
  expect(result.state.positions[1].costBasis - position.costBasis).toBeLessThan(
    preview
  )
})

it('rejects invalid numbers and pre-existing insolvency before funding', () => {
  const state = {
    positions: [row('long', 'long', 200, 100), row('short', 'short', 100, 100)],
    pool: { L: 100, S: 100 },
  }
  for (const rate of [NaN, Infinity, -1, 1]) {
    expect(() => applyNotionalFundingWithSolvency(state, rate, 100)).toThrow(
      /funding rate/
    )
  }
  expect(() => applyNotionalFundingWithSolvency(state, 0.01, NaN)).toThrow(
    /oracle price/
  )
  expect(() => applyNotionalFundingWithSolvency(state, 0.01, 110)).toThrow(
    /solvency factor/
  )
})

it.each(['long', 'short'] as const)(
  'matches the %s payer and both receiver previews without changing units',
  (payer) => {
    const receiver = payer === 'long' ? 'short' : 'long'
    const positions = [
      row('payer', payer, 2000, 500),
      row('first', receiver, 250, 125, 125),
      row('second', receiver, 400, 200, 80),
    ]
    const state = { positions, pool: { L: 1000, S: 1300 } }
    const units = getPerpOpenUnits(positions)
    const contract = {
      fundingBasis: 'notional' as const,
      poolLong: 1000,
      poolShort: 1300,
      openUnitsLong: units.long,
      openUnitsShort: units.short,
    }
    const fundingRate = rateFor(positions)
    const result = applyNotionalFundingWithSolvency(state, fundingRate, 101)
    positions.forEach((p, i) => {
      const after = result.state.positions[i]
      const signedRate =
        p.direction === payer ? -Math.abs(fundingRate) : Math.abs(fundingRate)
      expect(notionalFundingReturn(p.direction, fundingRate, units)).toBe(
        signedRate
      )
      expect(
        fundingPerPeriod({ position: p, contract, price: 101, fundingRate })
      ).toBeCloseTo(signedRate * (p.size / p.entryPrice) * 101, 10)
      expect(after).toEqual({
        ...p,
        costBasis: after.costBasis,
        leverage: p.size / after.costBasis,
        liquidationPrice: liquidationPrice(
          p.direction,
          p.entryPrice,
          p.size / after.costBasis
        ),
      })
      expect(
        fundingPerPeriod({ position: p, contract, price: 101, fundingRate })
      ).toBeCloseTo(after.costBasis - p.costBasis, 10)
    })
    checkConservation(state, result, 101, fundingRate)
  }
)

it('bounds the receiver preview by payer units even for an externally supplied rate', () => {
  expect(notionalFundingReturn('short', 0.01, { long: 1, short: 4 })).toBe(
    0.0025
  )
  expect(
    notionalFundingReturn('short', 0.01, { long: 1e300, short: 1e-100 })
  ).toBe(0.01)
  expect(
    notionalFundingReturn('short', 0.01, { long: Infinity, short: 1 })
  ).toBe(0)
})

it.each(['long', 'short'] as const)(
  'prices each transfer independently across capped collections, exits and a reversal from %s',
  (payer) => {
    const sign = payer === 'long' ? 1 : -1
    const receiver = payer === 'long' ? 'short' : 'long'
    const payingPool = payer === 'long' ? 'L' : 'S'
    const receivingPool = payer === 'long' ? 'S' : 'L'
    // At 100 the 20-unit loser has 0.80 left, the 1-unit winner has 11,
    // and the flat 2-unit payer survives. The other side holds 3 + 7 units.
    const lossEntry = 100 + sign
    const winEntry = 100 - 10 * sign
    const initial = {
      pool: { L: 2000, S: 2000 },
      positions: [
        row('loss', payer, 20 * lossEntry, 20.8, lossEntry),
        row('win', payer, winEntry, 1, winEntry),
        row('flat', payer, 200, 100),
        row('a', receiver, 300, 150),
        row('b', receiver, 700, 350),
      ],
    }
    const units = getPerpOpenUnits(initial.positions)
    const rate = computeFundingRate(units.long, units.short, 0.5, 0.08)
    const perUnit = (100 * 0.08 * 13) / (13 + 0.5 * 10)
    const collected = 0.8 + perUnit + 2 * perUnit
    const payout = 11 - perUnit
    const first = applyNotionalFundingWithSolvency(initial, rate, 100)
    expect(first.liquidated.map((p) => p.userId)).toEqual(['loss'])
    expect(first.closed).toMatchObject([
      {
        position: { userId: 'win' },
        charge: expect.closeTo(perUnit, 10),
        payout: expect.closeTo(payout, 10),
      },
    ])
    expect(first.changes).toMatchObject([
      { position: { userId: 'loss' }, charge: expect.closeTo(0.8, 10) },
      { position: { userId: 'flat' }, charge: expect.closeTo(2 * perUnit, 10) },
      {
        position: { userId: 'a' },
        credit: expect.closeTo(0.3 * collected, 10),
      },
      {
        position: { userId: 'b' },
        credit: expect.closeTo(0.7 * collected, 10),
      },
    ])
    let left = 2000 - 0.8 - 1 - 2 * perUnit
    let right = 2000 + collected - 10
    let { state } = first
    expect(state.pool[payingPool]).toBeCloseTo(left, 10)
    expect(state.pool[receivingPool]).toBeCloseTo(right, 10)
    expect(state.pool.L + state.pool.S).toBe(4000 - payout)

    // The exits flip the imbalance to 10 vs 2. All payers now have
    // enough margin, so 8 units of each transfer stay with the house.
    for (const [price, k, cap] of [
      [101, 2, 0.06],
      [99, 0.25, 0.001],
      [100, 4, 0.12],
    ]) {
      const { long, short } = getPerpOpenUnits(state.positions)
      const rate = computeFundingRate(long, short, k, cap)
      const amount = (price * cap * 8) / (8 + 2 * k)
      const next = applyNotionalFundingWithSolvency(state, rate, price)
      expect(next.liquidated).toEqual([])
      expect(next.closed).toEqual([])
      expect(next.changes).toMatchObject([
        { position: { userId: 'a' }, charge: expect.closeTo(3 * amount, 10) },
        { position: { userId: 'b' }, charge: expect.closeTo(7 * amount, 10) },
        {
          position: { userId: 'flat' },
          credit: expect.closeTo(2 * amount, 10),
        },
      ])
      state = next.state
      left += 10 * amount
      right -= 10 * amount
      expect(state.pool[payingPool]).toBeCloseTo(left, 10)
      expect(state.pool[receivingPool]).toBeCloseTo(right, 10)
      expect(state.pool.L + state.pool.S).toBe(4000 - payout)
    }
  }
)

it('preserves payer surplus and escrow, credits the house and avoids ADL across 500 seeded mixed books', () => {
  let seed = 0x71357
  const random = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const noAdl = {
    adlFactorLong: 1,
    adlFactorShort: 1,
    crossSideTransfer: 0,
    settled: [],
  }
  for (let i = 0; i < 500; i++) {
    const price = 100
    const payer = i % 2 ? 'long' : 'short'
    const sign = payer === 'long' ? 1 : -1
    const receiver = payer === 'long' ? 'short' : 'long'
    const positions = [
      row('winner', payer, 4000, 1, price - sign * (1 + random() * 10)),
      row('near liquidation', payer, 1000, 10 + sign + random(), price + sign),
      row('receiver', receiver, 500, 150, 90 + 20 * random()),
    ]
    for (let j = 0; j < 10; j++) {
      const side = j % 2 ? payer : receiver
      const size = 100 + random() * 500
      const p = row(
        String(j),
        side,
        size,
        size / (1 + 99 * random()),
        80 + random() * 40
      )
      const margin = Math.max(
        p.costBasis,
        -getUnrealizedEquity(p, price) + 0.1 + random() * 20
      )
      positions.push(row(p.userId, side, size, margin, p.entryPrice))
    }
    // Include books on the exact coverage boundary as well as books with spare cover.
    const poolFor = (side: PerpDirection) => {
      const due = obligations(positions, side, price)
      return due + (i % 3 ? random() * 1000 : Number.EPSILON * due)
    }
    const state = {
      positions,
      pool: { L: poolFor('long'), S: poolFor('short') },
    }
    const fundingRate = rateFor(positions)
    expect(Math.sign(fundingRate)).toBe(sign)
    expect(applyADL(state, price)).toMatchObject(noAdl)
    const result = applyNotionalFundingWithSolvency(state, fundingRate, price)
    expect(result).toMatchObject(noAdl)
    expect(result.closed.length).toBeGreaterThanOrEqual(1)
    expect(result.liquidated.length).toBeGreaterThanOrEqual(1)
    for (const p of result.liquidated)
      expect(getUnrealizedEquity(p, price)).toBeLessThanOrEqual(0)
    checkConservation(state, result, price, fundingRate)
    expect(applyADL(result.fundedState, price)).toMatchObject(noAdl)
  }
})
