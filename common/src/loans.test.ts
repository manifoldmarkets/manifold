import { range, sumBy } from 'lodash'
import { Answer } from './answer'
import { Contract, CPMMMultiContract } from './contract'
import { ContractMetric } from './contract-metric'
import {
  canClaimDailyFreeLoan,
  canTakeLoans,
  distributeMarginLoan,
  ExactDebt,
  filterLoanEquityMetrics,
  getGeneralLoanHeadroom,
  getMarginLoanCapacity,
  getMarginLoanPositions,
  getMaxPositionLoanToValue,
  getMidnightPacific,
  getPositionProb,
  keyContractsWithLiveAnswers,
  LoanDistribution,
  MarginLoanPosition,
  sizeGeneralLoan,
  sumExcludedPerpEquity,
  withoutNegativeLoans,
} from './loans'
import { addDecimals, Decimal, toDecimal } from './util/decimal'
import { exactDecimalSum } from './util/math'

// Build minimal shapes — the helper only reads contractId and mechanism.
const metric = (contractId: string, extra?: Record<string, unknown>) => ({
  contractId,
  ...extra,
})

const contractsById = {
  perp1: { mechanism: 'perp' as const, token: 'MANA' as const },
  perp2: { mechanism: 'perp' as const, token: 'MANA' as const },
  cashPerp: { mechanism: 'perp' as const, token: 'CASH' as const },
  binary: { mechanism: 'cpmm-1' as const, token: 'MANA' as const },
  multi: { mechanism: 'cpmm-multi-1' as const, token: 'MANA' as const },
}

describe('canTakeLoans', () => {
  // Loans are borrowed against the user's own positions, so never-verified
  // accounts can take them like everyone else in good standing.
  it('allows never-verified users (bonusEligibility undefined)', () => {
    expect(canTakeLoans({})).toBe(true)
  })

  it('allows verified, grandfathered, and purchase/admin-granted users', () => {
    expect(canTakeLoans({ bonusEligibility: 'verified' })).toBe(true)
    expect(canTakeLoans({ bonusEligibility: 'grandfathered' })).toBe(true)
    expect(canTakeLoans({ bonusEligibility: 'eligible' })).toBe(true)
  })

  it('blocks admin-flagged accounts pending review', () => {
    expect(canTakeLoans({ bonusEligibility: 'requires_verification' })).toBe(
      false
    )
  })

  // 'ineligible' is written by superBanUserCore alongside permanent bans (and,
  // on older rows, by failed/expired iDenfy sessions). Allowing it would hand
  // loans back to superbanned accounts.
  it('blocks explicitly-ineligible accounts (superban, legacy failed KYC)', () => {
    expect(canTakeLoans({ bonusEligibility: 'ineligible' })).toBe(false)
  })

  // Bots self-exclude from bonuses, but that exclusion lives on isBot and the
  // bonus predicates — it must not reach through to borrowing. An unverified
  // bot borrows; the deny states still apply, bot or not.
  it('ignores bot status', () => {
    expect(canTakeLoans({ isBot: true } as any)).toBe(true)
    expect(
      canTakeLoans({ isBot: true, bonusEligibility: 'verified' } as any)
    ).toBe(true)
    expect(
      canTakeLoans({ isBot: true, bonusEligibility: 'ineligible' } as any)
    ).toBe(false)
    expect(
      canTakeLoans({
        isBot: true,
        bonusEligibility: 'requires_verification',
      } as any)
    ).toBe(false)
  })
})

describe('filterLoanEquityMetrics', () => {
  it('excludes perp positions from loan equity', () => {
    const metrics = [
      metric('perp1'),
      metric('binary'),
      metric('multi'),
      metric('perp2'),
    ]
    const result = filterLoanEquityMetrics(metrics, contractsById)
    expect(result.map((m) => m.contractId)).toEqual(['binary', 'multi'])
  })

  it('returns all metrics when none are perps', () => {
    const metrics = [metric('binary'), metric('multi')]
    expect(filterLoanEquityMetrics(metrics, contractsById)).toEqual(metrics)
  })

  it('returns empty for all-perp portfolios', () => {
    const metrics = [metric('perp1'), metric('perp2')]
    expect(filterLoanEquityMetrics(metrics, contractsById)).toEqual([])
  })

  it('keeps metrics whose contract is missing from the map', () => {
    const metrics = [metric('unknown'), metric('perp1')]
    const result = filterLoanEquityMetrics(metrics, contractsById)
    expect(result.map((m) => m.contractId)).toEqual(['unknown'])
  })

  it('preserves metric fields and order', () => {
    const metrics = [
      metric('multi', { answerId: 'a', payout: 100 }),
      metric('perp1', { payout: 5000 }),
      metric('binary', { payout: 50 }),
    ]
    const result = filterLoanEquityMetrics(metrics, contractsById)
    expect(result).toEqual([
      { contractId: 'multi', answerId: 'a', payout: 100 },
      { contractId: 'binary', payout: 50 },
    ])
  })
})

describe('sumExcludedPerpEquity', () => {
  it('sums the perp payout left out of the equity base', () => {
    const metrics = [
      metric('perp1', { payout: 5000 }),
      metric('binary', { payout: 50 }),
      metric('perp2', { payout: 250 }),
    ]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(5250)
  })

  it('is zero when the portfolio holds no perps', () => {
    const metrics = [metric('binary', { payout: 50 }), metric('multi', {})]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(0)
  })

  it('only counts perps of the requested token', () => {
    const metrics = [
      metric('perp1', { payout: 100 }),
      metric('cashPerp', { payout: 900 }),
    ]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(100)
    expect(sumExcludedPerpEquity(metrics, contractsById, 'CASH')).toEqual(900)
  })

  it('ignores non-finite payouts rather than returning NaN', () => {
    const metrics = [
      metric('perp1', { payout: NaN }),
      metric('perp2', { payout: 300 }),
    ]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(300)
  })

  it('never reports a negative excluded value', () => {
    const metrics = [metric('perp1', { payout: -40 })]
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(0)
  })

  it('agrees with what filterLoanEquityMetrics drops', () => {
    const metrics = [
      metric('perp1', { payout: 700 }),
      metric('binary', { payout: 50 }),
    ]
    const kept = filterLoanEquityMetrics(metrics, contractsById)
    expect(kept.map((m) => m.contractId)).toEqual(['binary'])
    expect(sumExcludedPerpEquity(metrics, contractsById)).toEqual(700)
  })
})

describe('getMaxPositionLoanToValue', () => {
  // A user at the tier's total limit owes maxLoanPercent × equity, which is
  // maxLoanPercent / (1 + maxLoanPercent) of their portfolio's value.
  it('matches the loan-to-value at each tier limit', () => {
    expect(getMaxPositionLoanToValue(1)).toBeCloseTo(0.5)
    expect(getMaxPositionLoanToValue(2)).toBeCloseTo(2 / 3)
    expect(getMaxPositionLoanToValue(3)).toBeCloseTo(0.75)
  })

  it('stays under 100% so a sale at value always repays the loan', () => {
    for (const percent of [0.1, 1, 10, 1000]) {
      expect(getMaxPositionLoanToValue(percent)).toBeLessThan(1)
    }
  })

  it('is zero for a non-positive or non-finite limit', () => {
    for (const percent of [0, -1, NaN, Infinity, -Infinity]) {
      expect(getMaxPositionLoanToValue(percent)).toBe(0)
    }
  })
})

const position = (
  contractId: string,
  value: number,
  marginLoan: number,
  answerId: string | null = null,
  freeLoan = 0
): MarginLoanPosition => ({
  contractId,
  answerId,
  value: toDecimal(value),
  owed: addDecimals(toDecimal(freeLoan), toDecimal(marginLoan)),
})
const toNumber = ({ digits, places }: Decimal) => Number(`${digits}e-${places}`)

describe('getMarginLoanCapacity', () => {
  const getRoom = (
    value: number,
    freeLoan: number,
    marginLoan: number,
    maxLoanPercent = 1
  ) =>
    getMarginLoanCapacity(
      [position('x', value, marginLoan, null, freeLoan)],
      maxLoanPercent
    )

  it('is the cap minus both loans already owed', () => {
    expect(getRoom(200, 0, 0)).toBe(100)
    expect(getRoom(200, 30, 10)).toBe(60)
  })

  it('is zero once the position owes its cap or more', () => {
    expect(getRoom(200, 60, 40)).toBe(0)
    // The reporter's Super Bowl answers: worth ~M$195, owing ~M$575.
    expect(getRoom(195, 0, 575, 3)).toBe(0)
  })

  it('makes no room from no value or no limit', () => {
    for (const value of [0, -50]) expect(getRoom(value, 0, 0)).toBe(0)
    for (const maxLoanPercent of [0, -1, NaN, Infinity])
      expect(getRoom(100, 0, 0, maxLoanPercent)).toBe(0)
  })

  it('never lets a position owe more than it is worth', () => {
    expect(getRoom(100, 0, 0, 1e12)).toBe(100)
  })

  it('counts whole millionths, to the nearest', () => {
    expect(getRoom(200 / 3, 0, 0)).toBe(33.333333)
    expect(getRoom(4 / 3, 0, 0)).toBe(0.666667)
    // Less than half a millionth of room is none.
    expect(getRoom(9e-7, 0, 0)).toBe(0)
  })

  it('does not lose the last M$1 to a rounding', () => {
    // 2.01 - 1.01 is 0.9999999999999998 in doubles.
    expect(getRoom(4.02, 0, 1.01)).toBe(1)
    // 0.1 + 0.2 is 0.30000000000000004.
    expect(getRoom(2.6, 0.1, 0.2)).toBe(1)
    // 1.4 × 0.75 is 1.0499999999999998.
    expect(getRoom(1.4, 0.05, 0, 3)).toBe(1)
  })

  it('does not lose the last M$1 when positions share it', () => {
    // Three rooms of a third of a mana came to 0.999999.
    const lost = [...range(2, 200), 999, 1001].filter((n) => {
      const positions = range(n).map((i) => position(`p${i}`, 100, 50 - 1 / n))
      const parts = distributeMarginLoan(1, positions, 1)
      return (
        getMarginLoanCapacity(positions, 1) !== 1 ||
        exactDecimalSum(parts.map((d) => d.loanAmount)) !== 1 ||
        parts.some((d) => d.loanAmount - 1 / n > 0.999999e-6)
      )
    })
    expect(lost).toEqual([])
  })

  it('does not lose the last M$1 however big the positions are', () => {
    // Room for 0.16 on four, 0.18 on two.
    const positions = [0.84, 0.84, 0.84, 0.84, 0.82, 0.82].map((part, i) =>
      position(`p${i}`, 100_000_000, 49_999_999 + part)
    )
    expect(getMarginLoanCapacity(positions, 1)).toBe(1)
    const parts = distributeMarginLoan(1, positions, 1)
    expect(parts.map((d) => d.loanAmount)).toEqual([
      0.16, 0.16, 0.16, 0.16, 0.18, 0.18,
    ])
  })

  it('gives the same room in any order', () => {
    // Their fractions of a millionth come to a half. In doubles that was a
    // half or just under it, by the order they were added in.
    const a = position('a', 0.9000003, 0.15)
    const b = position('b', 0.9000003, 0.15)
    const c = position('c', 0.8214394, 0.01072049999999774)
    const orders = [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ]
    expect(orders.map((ps) => getMarginLoanCapacity(ps, 1))).toEqual(
      orders.map(() => 1)
    )
  })

  it('does not take the rounding of a double for room', () => {
    // At 75% this one has exactly 0.79475 left. In doubles it is 2e-8 more,
    // which is more than each of the others has.
    const huge = position('huge', 90_792_458.849, 68_094_343.342)
    const tiny = range(30).map((i) => position(`tiny${i}`, 2.4e-8, 0))
    const positions = [huge, ...tiny]

    const capacity = getMarginLoanCapacity(positions, 3)
    expect(capacity).toBe(0.794751)
    expect(distributeMarginLoan(capacity, positions, 3)).toEqual([
      { contractId: 'huge', answerId: null, loanAmount: 0.79475 },
      { contractId: 'tiny0', answerId: null, loanAmount: 0.000001 },
    ])
  })

  it('lends at most M$100M at a time', () => {
    expect(getRoom(4e8, 0, 0)).toBe(1e8)
    const positions = ['x', 'y', 'z'].map((id) => position(id, 4e8, 0))
    expect(getMarginLoanCapacity(positions, 1)).toBe(1e8)
    const parts = distributeMarginLoan(3e8, positions, 1).map(
      (d) => d.loanAmount
    )
    expect(exactDecimalSum(parts)).toBe(1e8)
  })
})

// Deterministic PRNG (mulberry32) so a failing case reproduces.
const seededRandom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// Sums per key, as incrementLoanFieldsQuery merges duplicate keys.
const loanByKey = (distributions: LoanDistribution[]) => {
  const byKey: Record<string, number> = {}
  for (const d of distributions) {
    const key = `${d.contractId}-${d.answerId ?? ''}`
    byKey[key] = (byKey[key] ?? 0) + d.loanAmount
  }
  return byKey
}

describe('distributeMarginLoan', () => {
  it('never pushes a position a millionth past its cap (randomized)', () => {
    const random = seededRandom(4231)
    for (let trial = 0; trial < 500; trial++) {
      const maxLoanPercent = 1 + Math.floor(random() * 3)
      const maxLoanToValue = getMaxPositionLoanToValue(maxLoanPercent)
      const positions = Array.from(
        { length: 1 + Math.floor(random() * 12) },
        (_, i) => {
          const value = random() < 0.1 ? 0 : random() * 1000
          // Some positions start over their cap, like the reporter's.
          const loan = random() * value * (random() < 0.3 ? 3 : maxLoanToValue)
          const freeLoan = random() < 0.5 ? 0 : random() * loan
          return position(`c${i}`, value, loan - freeLoan, null, freeLoan)
        }
      )
      const capacity = getMarginLoanCapacity(positions, maxLoanPercent)
      const amounts = [
        // Includes requests past capacity: those must not overflow either.
        random() * capacity * 1.5,
        // Full, and a millionth short of it, where what rounding leaves over
        // has the least room to go to.
        capacity,
        capacity - 1e-6,
      ]
      for (const amount of amounts) {
        const distributions = distributeMarginLoan(
          amount,
          positions,
          maxLoanPercent
        )
        const byKey = loanByKey(distributions)

        for (const p of positions) {
          const added = byKey[`${p.contractId}-`] ?? 0
          expect(added).toBeGreaterThanOrEqual(0)
          if (added === 0) continue
          const cap = toNumber(p.value) * maxLoanToValue
          const left = cap - toNumber(p.owed) - added
          expect(left).toBeGreaterThan(-1e-6)
          // A full loan leaves less than a millionth.
          if (amount === capacity) expect(left).toBeLessThan(1e-6)
        }

        // The parts, added up as the database does, are the amount cut to a
        // whole millionth: never more than was asked for or fits.
        const parts = distributions.map((d) => d.loanAmount)
        for (const part of parts) expect(part).toBe(Number(part.toFixed(6)))
        const total = exactDecimalSum(parts)
        const wanted = Math.max(0, Math.min(amount, capacity))
        expect(total).toBe(Number(total.toFixed(6)))
        expect(total).toBeLessThanOrEqual(wanted)
        expect(wanted - total).toBeLessThan(1.001e-6)
        if (amount === capacity) expect(total).toBe(capacity)
      }
    }
  })

  it('splits a loan into parts that add up to exactly it', () => {
    // Three doubles of 50 / 3 came to 49.999999999999992 as decimals.
    const positions = ['x', 'y', 'z'].map((id) => position(id, 100, 0))
    const parts = distributeMarginLoan(50, positions, 1).map(
      (d) => d.loanAmount
    )
    expect(parts).toEqual([16.666667, 16.666667, 16.666666])
    expect(exactDecimalSum(parts)).toBe(50)
  })

  it('adds up to the loan however big the positions are', () => {
    const lend = (
      amount: number,
      positions: MarginLoanPosition[],
      maxLoanPercent: number
    ) =>
      exactDecimalSum(
        distributeMarginLoan(amount, positions, maxLoanPercent).map(
          (d) => d.loanAmount
        )
      )
    // Together these have more room than a double can count in millionths.
    const many = Array.from({ length: 200 }, (_, i) =>
      position(`p${i}`, 1e8, 0)
    )
    expect(lend(99_999_999.999999, many, 2)).toBe(99_999_999.999999)

    const whale = [
      position('whale', 99_999_999, 0),
      ...Array.from({ length: 11 }, (_, i) =>
        position(`small${i}`, 0.000174, 0)
      ),
    ]
    expect(getMarginLoanCapacity(whale, 1)).toBe(49_999_999.500957)
    expect(lend(1e8, whale, 1)).toBe(49_999_999.500957)
  })

  it('drops anything finer than a millionth', () => {
    const lend = (amount: number) =>
      distributeMarginLoan(amount, [position('x', 100, 0)], 1).map(
        (d) => d.loanAmount
      )
    expect(lend(1.2345678)).toEqual([1.234567])
    expect(lend(0.1 * 3)).toEqual([0.3])
    expect(lend(9e-7)).toEqual([])
  })

  it('puts nothing on over-loaned positions, everything on ones with room', () => {
    // Six Super Bowl answers owing ~3x their value, plus one clean position.
    const answers = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) =>
      position('superbowl', 195, 575, id)
    )
    const clean = position('binary', 1000, 0)
    expect(distributeMarginLoan(300, [...answers, clean], 1)).toEqual([
      { contractId: 'binary', answerId: null, loanAmount: 300 },
    ])
  })

  it('uses up the same share of every position’s room', () => {
    const positions = [
      position('x', 1000, 0), // room 500
      position('y', 400, 100), // room 100
      position('z', 100, 50), // room 0
    ]
    const byKey = loanByKey(distributeMarginLoan(300, positions, 1))
    expect(byKey['x-']).toBeCloseTo(250)
    expect(byKey['y-']).toBeCloseTo(50)
    expect(byKey['z-']).toBeUndefined()
  })

  it('weights by value, not cost basis, when nothing is borrowed yet', () => {
    const positions = [position('small', 100, 0), position('large', 300, 0)]
    const byKey = loanByKey(distributeMarginLoan(100, positions, 1))
    expect(byKey['small-']).toBeCloseTo(25)
    expect(byKey['large-']).toBeCloseTo(75)
  })

  it('fills every position exactly to its cap at full capacity', () => {
    const positions = [position('x', 1000, 100), position('y', 300, 0)]
    const maxLoanPercent = 3
    const capacity = getMarginLoanCapacity(positions, maxLoanPercent)
    expect(capacity).toBeCloseTo(650 + 225)
    const byKey = loanByKey(
      distributeMarginLoan(capacity, positions, maxLoanPercent)
    )
    expect(100 + byKey['x-']).toBeCloseTo(750)
    expect(byKey['y-']).toBeCloseTo(225)
  })

  it('distributes only the capacity when asked for more', () => {
    expect(distributeMarginLoan(1000, [position('x', 100, 0)], 1)).toEqual([
      { contractId: 'x', answerId: null, loanAmount: 50 },
    ])
  })

  it('returns nothing when no position has room', () => {
    const positions = [position('x', 100, 60), position('y', 0, 0)]
    expect(getMarginLoanCapacity(positions, 1)).toBe(0)
    expect(distributeMarginLoan(10, positions, 1)).toEqual([])
    expect(distributeMarginLoan(10, [], 1)).toEqual([])
  })

  it('returns nothing for a non-positive or non-finite amount', () => {
    const positions = [position('x', 100, 0)]
    for (const amount of [0, -5, NaN, Infinity]) {
      expect(distributeMarginLoan(amount, positions, 1)).toEqual([])
    }
  })

  it('gives a position listed twice no room', () => {
    // Its increments would merge into one row and could pass the cap.
    const positions = [
      position('dup', 100, 0),
      position('dup', 100, 0),
      position('ok', 100, 0),
    ]
    expect(getMarginLoanCapacity(positions, 1)).toBe(50)
    const byKey = loanByKey(distributeMarginLoan(50, positions, 1))
    expect(byKey['dup-']).toBeUndefined()
    expect(byKey['ok-']).toBeCloseTo(50)
  })

  it('tells answers of one market apart', () => {
    const positions = [position('m', 100, 0, 'a'), position('m', 100, 0, 'b')]
    expect(getMarginLoanCapacity(positions, 1)).toBe(100)
  })
})

describe('withoutNegativeLoans', () => {
  it('counts a negative loan as none and leaves the rest alone', () => {
    const metrics = [
      { contractId: 'a', loan: -10, marginLoan: 5 },
      { contractId: 'b', loan: 3, marginLoan: -2 },
      { contractId: 'c', loan: 1, marginLoan: 2 },
    ]
    expect(withoutNegativeLoans(metrics)).toEqual([
      { contractId: 'a', loan: 0, marginLoan: 5 },
      { contractId: 'b', loan: 3, marginLoan: 0 },
      { contractId: 'c', loan: 1, marginLoan: 2 },
    ])
    expect(metrics[0].loan).toBe(-10)
  })

  it('keeps NaN, which the limits refuse', () => {
    const [m] = withoutNegativeLoans([{ loan: NaN, marginLoan: 0 }])
    expect(m.loan).toBeNaN()
    const headroom = getGeneralLoanHeadroom(100, 1, m.loan, 0)
    expect(sizeGeneralLoan(1, false, headroom)).toEqual({ exceeded: 'total' })
    expect(sizeGeneralLoan(1, true, headroom)).toEqual({ exceeded: 'total' })
  })
})

describe('getMarginLoanPositions', () => {
  const eligible = {
    token: 'MANA',
    isResolved: false,
    visibility: 'public',
    isRanked: true,
    uniqueBettorCount: 50,
    createdTime: Date.now() - 7 * 24 * 60 * 60 * 1000,
  }
  const binaryAt = (prob: number, extra?: Record<string, unknown>) => ({
    ...eligible,
    mechanism: 'cpmm-1',
    prob,
    ...extra,
  })
  const contracts = {
    binary: binaryAt(0.25),
    set: {
      ...eligible,
      mechanism: 'cpmm-multi-1',
      shouldAnswersSumToOne: false,
      answers: [
        { id: 'open', prob: 0.1 },
        { id: 'resolved', prob: 1, resolution: 'YES', resolutionTime: 1 },
      ],
    },
    multi2: {
      ...eligible,
      mechanism: 'cpmm-multi-2',
      shouldAnswersSumToOne: true,
      answers: [{ id: 'v2', prob: 0.6 }],
    },
    resolved: binaryAt(0.5, { isResolved: true }),
    cash: binaryAt(0.5, { token: 'CASH' }),
    unlisted: binaryAt(0.5, { visibility: 'unlisted' }),
    unranked: binaryAt(0.5, { isRanked: false }),
    fewTraders: binaryAt(0.5, { uniqueBettorCount: 3 }),
    perp: { ...eligible, mechanism: 'perp' },
  } as unknown as Record<string, Contract>

  const metricOn = (
    contractId: string,
    answerId: string | null,
    totalShares: Record<string, number>,
    extra?: Partial<ContractMetric>
  ) =>
    ({
      contractId,
      answerId,
      totalShares,
      // Stale stored payout: positions must be valued at the current prob.
      payout: 12345,
      invested: 0,
      loan: 0,
      marginLoan: 0,
      ...extra,
    } as ContractMetric)

  it('values positions at the current probability, with both loans', () => {
    const positions = getMarginLoanPositions(
      [
        metricOn('binary', null, { YES: 100 }, { loan: 3, marginLoan: 7 }),
        metricOn('set', 'open', { NO: 200 }),
        metricOn('multi2', 'v2', { YES: 10 }),
      ],
      contracts
    )
    expect(
      positions.map((p) => [
        p.contractId,
        p.answerId,
        toNumber(p.value),
        toNumber(p.owed),
      ])
    ).toEqual([
      ['binary', null, 25, 10],
      ['set', 'open', 180, 0],
      ['multi2', 'v2', 6, 0],
    ])
  })

  // Selling all of one side repays the whole loan, so the cap must hold
  // against the smaller side's value, not the payout of both.
  it('values a position holding both sides by its smaller side', () => {
    const [mixed] = getMarginLoanPositions(
      [metricOn('binary', null, { YES: 100, NO: 20 })],
      contracts
    )
    expect(toNumber(mixed.value)).toBe(15)
    // A side too small to sell doesn't drag the value down.
    const [dust] = getMarginLoanPositions(
      [metricOn('binary', null, { YES: 100, NO: 1e-12 })],
      contracts
    )
    expect(toNumber(dust.value)).toBe(25)
  })

  // A few hundred old positions have a negative side.
  it.each([
    [{ YES: 100, NO: -20 }, 10],
    [{ YES: -20, NO: 100 }, 70],
    [{ YES: 100, NO: -40 }, 0],
    [{ YES: -100, NO: -20 }, 0],
  ])('counts shares that are owed against the rest: %j', (shares, worth) => {
    const positions = getMarginLoanPositions(
      [metricOn('binary', null, shares)],
      contracts
    )
    // At the lowest tier, half of what it is worth.
    expect(getMarginLoanCapacity(positions, 1)).toBe(worth / 2)
  })

  // The payout counts them, however few. Each of these positions pays 2.
  it('counts the least that is owed', () => {
    const ids = range(200).map(String)
    const shares = { YES: 4.00000001, NO: -0.00000001 }
    const byId = Object.fromEntries(ids.map((id) => [id, binaryAt(0.5)]))
    const positions = getMarginLoanPositions(
      ids.map((id) => metricOn(id, null, shares)),
      byId as unknown as Record<string, Contract>
    )
    expect(getMarginLoanCapacity(positions, 1)).toBe(200)
  })

  // The room of one position, and what it is in whole numbers, which have no
  // roundings: at a price in hundredths of a percent, a share is worth price ×
  // 100 millionths of a mana. The debt is in millionths too.
  const getRoomBothWays = (p: {
    side: 'YES' | 'NO'
    price: number
    shares: number
    owed: number
    maxLoanPercent: number
  }) => {
    const { side, price, shares, owed, maxLoanPercent } = p
    const prob = (side === 'YES' ? price : 10_000 - price) / 10_000
    const byId = { m: binaryAt(prob) } as unknown as Record<string, Contract>
    const room = getMarginLoanCapacity(
      getMarginLoanPositions(
        [metricOn('m', null, { [side]: shares }, { loan: owed / 1e6 })],
        byId
      ),
      maxLoanPercent
    )
    const cap = (shares * price * 100 * maxLoanPercent) / (1 + maxLoanPercent)
    return { room, exact: Math.max(0, Math.round(cap - owed)) / 1e6 }
  }

  it('gives the exact room at every whole percent', () => {
    const wrong: unknown[] = []
    for (const maxLoanPercent of [1, 2, 3])
      for (let price = 100; price < 10_000; price += 100)
        for (let shares = 1; shares <= 40; shares++)
          for (const side of ['YES', 'NO'] as const)
            for (const owed of [0, 50_000, 1_010_000]) {
              const p = { side, price, shares, owed, maxLoanPercent }
              const { room, exact } = getRoomBothWays(p)
              if (room !== exact) wrong.push({ ...p, room, exact })
            }
    expect(wrong).toEqual([])
  })

  // 1 - 0.9884 is off by 6e-17 in doubles. That times billions of shares was a
  // millionth of a mana.
  it('gives the exact room on billions of shares', () => {
    const wrong: unknown[] = []
    for (const maxLoanPercent of [1, 2, 3])
      for (let price = 1; price < 10_000; price += 7)
        for (const value of [100_000_000, 70_000_000, 3_000_000])
          for (const side of ['YES', 'NO'] as const)
            for (const owed of [0, 1_010_000]) {
              const shares = Math.floor((value * 10_000) / price)
              const p = { side, price, shares, owed, maxLoanPercent }
              const { room, exact } = getRoomBothWays(p)
              if (room !== exact) wrong.push({ ...p, room, exact })
            }
    expect(wrong).toEqual([])
  })

  it('gives the last M$1 of room at a price that is itself a rounding off', () => {
    const byId = { m: binaryAt(0.8000000000000002) } as unknown as Record<
      string,
      Contract
    >
    const positions = getMarginLoanPositions(
      [metricOn('m', null, { NO: 10 })],
      byId
    )
    expect(getMarginLoanCapacity(positions, 1)).toBe(1)
  })

  // Both have room for a whole number of millionths and a half. In doubles the
  // value of the first, and two thirds of the second's, come out a bit lower.
  it.each([
    { shares: 1.01, prob: 0.1007, maxLoanPercent: 1, room: 0.050854 },
    { shares: 2.000001, prob: 0.75, maxLoanPercent: 2, room: 1.000001 },
  ])(
    'rounds half a millionth up, on $shares shares at $prob',
    ({ shares, prob, maxLoanPercent, room }) => {
      const byId = { m: binaryAt(prob) } as unknown as Record<string, Contract>
      const positions = getMarginLoanPositions(
        [metricOn('m', null, { YES: shares })],
        byId
      )
      expect(getMarginLoanCapacity(positions, maxLoanPercent)).toBe(room)
    }
  )

  // unresolve works prices out in SQL, to twenty digits. Taking what a double
  // keeps of these from 1 left a millionth too much room, and one too little.
  it.each([
    ['0.98955613577023498695', 9_192_000_000],
    ['0.98911564625850340136', 8_820_000_000],
  ])('counts every digit of a price of %s', (exactProb, shares) => {
    const answer = { id: 'v2', prob: Number(exactProb), exactProb }
    const positions = getMarginLoanPositions(
      [metricOn('multi2', 'v2', { NO: shares }, { marginLoan: 71_999_999 })],
      {
        multi2: {
          ...contracts.multi2,
          answers: [answer],
        } as unknown as Contract,
      }
    )
    expect(getMarginLoanCapacity(positions, 3)).toBe(1)
  })

  it('counts every digit of what is owed', () => {
    const exactDebt = '49999998.9999995000000001'
    const metric = metricOn(
      'binary',
      null,
      { YES: 400_000_000 },
      { marginLoan: Number(exactDebt) }
    )
    const getRoom = (m: ContractMetric & ExactDebt) =>
      getMarginLoanCapacity(getMarginLoanPositions([m], contracts), 1)

    // It can owe 50 million. The digits a double drops are what keeps the
    // fraction under half a millionth.
    expect(getRoom({ ...metric, exactDebt })).toBe(1)
    expect(getRoom(metric)).toBe(1.000001)
  })

  it('leaves out positions with a negative or non-finite loan', () => {
    const positions = getMarginLoanPositions(
      [
        // Nets to zero, but the SQL floors each column separately.
        metricOn('binary', null, { YES: 100 }, { loan: -100, marginLoan: 100 }),
        metricOn('multi2', 'v2', { YES: 10 }, { marginLoan: -1 }),
        metricOn('set', 'open', { NO: 200 }, { loan: NaN }),
      ],
      contracts
    )
    expect(positions).toEqual([])
  })

  it('leaves out a position that a loan could not be collected from', () => {
    const metric = metricOn('binary', null, { YES: 100 })
    const [checked, broken] = [true, false].map((collectable) =>
      getMarginLoanPositions([{ ...metric, collectable }], contracts)
    )
    expect(checked).toHaveLength(1)
    expect(broken).toEqual([])
  })

  it('makes no room from a price or shares that are not numbers', () => {
    const byId = { ...contracts, noPrice: binaryAt(NaN) } as unknown as Record<
      string,
      Contract
    >
    const positions = getMarginLoanPositions(
      [
        metricOn('noPrice', null, { YES: 100 }),
        metricOn('binary', null, { YES: NaN }),
        metricOn('multi2', 'v2', { NO: Infinity }),
      ],
      byId
    )
    expect(getMarginLoanCapacity(positions, 1)).toBe(0)
  })

  it('keeps positions with no cost basis left', () => {
    const positions = getMarginLoanPositions(
      [metricOn('binary', null, { YES: 100 }, { invested: 0 })],
      contracts
    )
    expect(positions).toHaveLength(1)
  })

  it('leaves out everything a new loan may not go on', () => {
    const positions = getMarginLoanPositions(
      [
        metricOn('set', null, { NO: 200 }), // multi summary row
        metricOn('set', 'resolved', { YES: 50 }),
        metricOn('set', 'missing', { YES: 50 }),
        metricOn('resolved', null, { YES: 50 }),
        metricOn('cash', null, { YES: 50 }),
        metricOn('unlisted', null, { YES: 50 }),
        metricOn('unranked', null, { YES: 50 }),
        metricOn('fewTraders', null, { YES: 50 }),
        metricOn('perp', null, { YES: 50 }),
        metricOn('unknown', null, { YES: 50 }),
      ],
      contracts
    )
    expect(positions).toEqual([])
  })
})

describe('getPositionProb', () => {
  const binary = { mechanism: 'cpmm-1', prob: 0.3 }
  const open = { id: 'open', prob: 0.1 }
  const set = {
    mechanism: 'cpmm-multi-2',
    // Some have one of their own. It isn't any answer's.
    prob: 0.5,
    answers: [open, { id: 'done', prob: 0.2, resolutionTime: 1 }],
  }
  const priceOf = (
    contract: unknown,
    metric: { answerId?: string | null; totalShares?: unknown } = {}
  ) =>
    getPositionProb(
      { answerId: null, totalShares: { YES: 5 }, ...metric } as ContractMetric,
      contract as Contract | undefined
    )
  const probOf = (...args: Parameters<typeof priceOf>) => priceOf(...args)?.prob

  it("is the market's, or the answer's", () => {
    expect(probOf(binary)).toBe(0.3)
    expect(probOf(set, { answerId: 'open' })).toBe(0.1)
    for (const prob of [0, 1]) expect(probOf({ ...binary, prob })).toBe(prob)
    for (const totalShares of [{}, { YES: null, NO: 5 }, { YES: 5, NO: -2 }])
      expect(probOf(binary, { totalShares })).toBe(0.3)
  })

  it("has every digit of an answer's, and nothing else of a market's", () => {
    const exact = { exactProb: '0.123' }
    const answered = { ...set, answers: [{ ...open, ...exact }] }
    expect(priceOf(answered, { answerId: 'open' })).toMatchObject(exact)
    expect(priceOf({ ...binary, ...exact })).toEqual({ prob: 0.3 })
  })

  const missing: [string, unknown, Parameters<typeof probOf>[1]][] = [
    ['there is no market', undefined, {}],
    ['a bounty', { mechanism: 'none' }, {}],
    ['a perp', { mechanism: 'perp', prob: 0.5 }, {}],
    ['the summary of a market with answers', set, {}],
    ['an answer that is gone', set, { answerId: 'gone' }],
    ['an answer that has resolved', set, { answerId: 'done' }],
    ['no answers', { ...set, answers: undefined }, { answerId: 'open' }],
  ]
  for (const prob of [undefined, null, NaN, Infinity, 1.01, 20, -0.01, '0.5'])
    missing.push([`a probability of ${prob}`, { ...binary, prob }, {}])
  for (const totalShares of [undefined, null, { YES: NaN }, { NO: '-180' }])
    missing.push([
      `shares of ${JSON.stringify(totalShares)}`,
      binary,
      { totalShares },
    ])
  it.each(missing)('is missing for %s', (_, contract, metric) => {
    expect(probOf(contract, metric)).toBeUndefined()
  })
})

describe('keyContractsWithLiveAnswers', () => {
  const answer = (id: string, contractId: string, prob: number) =>
    ({ id, contractId, prob } as Answer)
  const multi = {
    id: 'multi',
    mechanism: 'cpmm-multi-1',
    answers: [answer('a', 'multi', 0.9), answer('b', 'multi', 0.3)],
  } as unknown as CPMMMultiContract
  const binary = {
    id: 'binary',
    mechanism: 'cpmm-1',
    prob: 0.4,
  } as unknown as Contract

  it('uses only the answers table, never the denormalized copy', () => {
    const byId = keyContractsWithLiveAnswers(
      [multi, binary],
      [answer('a', 'multi', 0.1), answer('c', 'multi', 0.2)]
    )
    const answers = (byId.multi as CPMMMultiContract).answers
    // a is live, b wasn't returned (dropped), c was missing from the copy.
    expect(answers.map((a) => [a.id, a.prob])).toEqual([
      ['a', 0.1],
      ['c', 0.2],
    ])
    expect(byId.binary).toBe(binary)
    // The input contract is not mutated.
    expect(multi.answers.map((a) => a.id)).toEqual(['a', 'b'])
  })

  it('caps margin loan at the live value when the copy is stale', () => {
    const eligibleMulti = {
      ...multi,
      token: 'MANA',
      isResolved: false,
      visibility: 'public',
      isRanked: true,
      uniqueBettorCount: 50,
      createdTime: Date.now() - 7 * 24 * 60 * 60 * 1000,
    } as unknown as CPMMMultiContract
    const metric = {
      contractId: 'multi',
      answerId: 'a',
      totalShares: { YES: 1000 },
      loan: 0,
      marginLoan: 0,
    } as unknown as ContractMetric
    const stale = getMarginLoanCapacity(
      getMarginLoanPositions([metric], { multi: eligibleMulti }),
      1
    )
    const live = getMarginLoanCapacity(
      getMarginLoanPositions(
        [metric],
        keyContractsWithLiveAnswers(
          [eligibleMulti],
          [answer('a', 'multi', 0.1)]
        )
      ),
      1
    )
    expect(stale).toBeCloseTo(450)
    expect(live).toBeCloseTo(50)

    // The answer resolved between the metrics read and the answers read, so
    // the live read left it out: it backs nothing, whatever the copy says.
    const resolvedBetweenReads = getMarginLoanPositions(
      [metric],
      keyContractsWithLiveAnswers([eligibleMulti], [])
    )
    expect(resolvedBetweenReads).toEqual([])
    expect(distributeMarginLoan(50, resolvedBetweenReads, 1)).toEqual([])
  })
})

describe('getGeneralLoanHeadroom', () => {
  it('leaves room under the total and daily limits', () => {
    expect(getGeneralLoanHeadroom(1000, 1, 300, 40)).toEqual({
      maxLoan: 1000,
      dailyLimit: 100,
      availableTotal: 700,
      availableToday: 60,
    })
  })

  it('never goes negative', () => {
    const headroom = getGeneralLoanHeadroom(1000, 1, 1200, 150)
    expect(headroom.availableTotal).toBe(0)
    expect(headroom.availableToday).toBe(0)
  })
})

describe('sizeGeneralLoan', () => {
  // Here (d - t) + t rounds above d, so the old `todayLoans + amount >
  // dailyLimit` check rejected the exact figure get-next-loan-amount had
  // just shown.
  it('accepts the exact headroom it reported despite float rounding', () => {
    const todayLoans = 340.937559505199
    const headroom = getGeneralLoanHeadroom(9097.196438903555, 1, 0, todayLoans)
    expect(todayLoans + headroom.availableToday).toBeGreaterThan(
      headroom.dailyLimit
    )
    expect(sizeGeneralLoan(headroom.availableToday, false, headroom)).toEqual({
      loanAmount: headroom.availableToday,
    })
  })

  it('lends an amount within the headroom unchanged', () => {
    const headroom = { availableTotal: 700, availableToday: 60 }
    expect(sizeGeneralLoan(59.5, false, headroom)).toEqual({ loanAmount: 59.5 })
    expect(sizeGeneralLoan(59.5, true, headroom)).toEqual({ loanAmount: 59.5 })
  })

  it('rejects an exact amount over the headroom, naming the limit', () => {
    expect(
      sizeGeneralLoan(701, false, { availableTotal: 700, availableToday: 800 })
    ).toEqual({ exceeded: 'total' })
    expect(
      sizeGeneralLoan(60.01, false, { availableTotal: 700, availableToday: 60 })
    ).toEqual({ exceeded: 'daily' })
  })

  describe('with clampToLimit', () => {
    it('cuts a stale max down to the live limit', () => {
      // The modal showed 15.29 available; a price move since left 15.1.
      expect(
        sizeGeneralLoan(15.29, true, {
          availableTotal: 500,
          availableToday: 15.1,
        })
      ).toEqual({ loanAmount: 15.1 })
    })

    it('takes the tighter of the two limits', () => {
      expect(
        sizeGeneralLoan(100, true, { availableTotal: 42, availableToday: 60 })
      ).toEqual({ loanAmount: 42 })
    })

    it('never lends more than asked when the limit has grown', () => {
      expect(
        sizeGeneralLoan(15.29, true, {
          availableTotal: 500,
          availableToday: 90,
        })
      ).toEqual({ loanAmount: 15.29 })
    })

    it('fails rather than lend under M$1', () => {
      expect(
        sizeGeneralLoan(15, true, { availableTotal: 0.4, availableToday: 50 })
      ).toEqual({ exceeded: 'total' })
      expect(
        sizeGeneralLoan(15, true, { availableTotal: 50, availableToday: 0.99 })
      ).toEqual({ exceeded: 'daily' })
    })
  })

  it.each([false, true])(
    'fails on empty or non-finite headroom (clampToLimit: %s)',
    (clampToLimit) => {
      expect(
        sizeGeneralLoan(10, clampToLimit, {
          availableTotal: NaN,
          availableToday: 50,
        })
      ).toEqual({ exceeded: 'total' })
      expect(
        sizeGeneralLoan(10, clampToLimit, {
          availableTotal: 50,
          availableToday: 0,
        })
      ).toEqual({ exceeded: 'daily' })
    }
  )

  it.each([false, true])(
    'fails on a non-finite amount (clampToLimit: %s)',
    (clampToLimit) => {
      const headroom = { availableTotal: 700, availableToday: 60 }
      expect(sizeGeneralLoan(Infinity, clampToLimit, headroom)).toEqual({
        exceeded: 'total',
      })
      expect(sizeGeneralLoan(NaN, clampToLimit, headroom)).toEqual({
        exceeded: 'total',
      })
    }
  )

  it('tolerates float error at the limit, but no more', () => {
    const headroom = { availableTotal: 700, availableToday: 60 }
    expect(sizeGeneralLoan(60 + 1e-9, false, headroom)).toEqual({
      loanAmount: 60 + 1e-9,
    })
    expect(sizeGeneralLoan(60 + 1e-6, false, headroom)).toEqual({
      exceeded: 'daily',
    })
  })

  it('lends an amount under M$1 that fits, with or without clampToLimit', () => {
    const headroom = { availableTotal: 0.8, availableToday: 60 }
    expect(sizeGeneralLoan(0.5, false, headroom)).toEqual({ loanAmount: 0.5 })
    expect(sizeGeneralLoan(0.5, true, headroom)).toEqual({ loanAmount: 0.5 })
    // Asked for less than M$1, so the clamp won't go below what was asked.
    expect(
      sizeGeneralLoan(0.5, true, { availableTotal: 0.3, availableToday: 60 })
    ).toEqual({ exceeded: 'total' })
  })

  // availableRoom is the room under each eligible position's loan-to-value cap
  // (getMarginLoanCapacity), a third bound beside the total and daily limits.
  describe('with availableRoom', () => {
    const roomy = { availableTotal: 700, availableToday: 60 }

    it('lends an amount within the room unchanged', () => {
      const headroom = { ...roomy, availableRoom: 40 }
      expect(sizeGeneralLoan(39.5, false, headroom)).toEqual({
        loanAmount: 39.5,
      })
      expect(sizeGeneralLoan(39.5, true, headroom)).toEqual({
        loanAmount: 39.5,
      })
    })

    it('rejects an exact amount over the room', () => {
      expect(
        sizeGeneralLoan(41, false, { ...roomy, availableRoom: 40 })
      ).toEqual({ exceeded: 'room' })
    })

    it('names the total and daily limits before the room', () => {
      expect(
        sizeGeneralLoan(800, false, { ...roomy, availableRoom: 5 })
      ).toEqual({ exceeded: 'total' })
      expect(
        sizeGeneralLoan(100, false, { ...roomy, availableRoom: 5 })
      ).toEqual({ exceeded: 'daily' })
    })

    it('cuts a max down to the room when the room is tightest', () => {
      expect(
        sizeGeneralLoan(55, true, { ...roomy, availableRoom: 32.5 })
      ).toEqual({ loanAmount: 32.5 })
    })

    // With room supplied, the total or daily limit can still be the one that
    // binds: the max must come down to it, not just to the room.
    it('cuts a max down to the total or daily limit when either is tightest', () => {
      expect(
        sizeGeneralLoan(125, true, {
          availableTotal: 700,
          availableToday: 100,
          availableRoom: 500,
        })
      ).toEqual({ loanAmount: 100 })
      expect(
        sizeGeneralLoan(125, true, {
          availableTotal: 80,
          availableToday: 100,
          availableRoom: 500,
        })
      ).toEqual({ loanAmount: 80 })
    })

    // The distribution stops at the room, so lending even a float's width
    // more would pay out mana that no position records as owed.
    it('never lends past the room, even within the float tolerance', () => {
      const room = 40
      expect(
        sizeGeneralLoan(room + 1e-9, false, { ...roomy, availableRoom: room })
      ).toEqual({ loanAmount: room })
    })

    it('fails rather than lend under M$1 of room on a max', () => {
      expect(
        sizeGeneralLoan(15, true, { ...roomy, availableRoom: 0.6 })
      ).toEqual({ exceeded: 'room' })
    })

    it.each([false, true])(
      'fails on empty or non-finite room (clampToLimit: %s)',
      (clampToLimit) => {
        for (const availableRoom of [0, -1, NaN, Infinity]) {
          expect(
            sizeGeneralLoan(10, clampToLimit, { ...roomy, availableRoom })
          ).toEqual({ exceeded: 'room' })
        }
      }
    )

    it('pays out exactly what the positions record at a stale max', () => {
      const positions = [position('a', 300, 100), position('b', 90, 0)]
      const room = getMarginLoanCapacity(positions, 1)
      // The modal showed a max from before a price move; the room is now less.
      const sized = sizeGeneralLoan(room + 3.7, true, {
        availableTotal: 700,
        availableToday: 500,
        availableRoom: room,
      })
      if (!('loanAmount' in sized)) throw new Error('expected a loan')
      expect(sized.loanAmount).toBe(room)
      const recorded = sumBy(
        distributeMarginLoan(sized.loanAmount, positions, 1),
        'loanAmount'
      )
      expect(recorded).toBe(sized.loanAmount)
    })
  })

  // The cases below come from PR #4489 (bobalobascrob), which fixed the same
  // bug with an always-on sub-M$1 tolerance instead of the opt-in clamp.

  it('refuses any loan when there is no equity', () => {
    const headroom = getGeneralLoanHeadroom(0, 1, 0, 0)
    expect(sizeGeneralLoan(1, false, headroom)).toEqual({ exceeded: 'total' })
    expect(sizeGeneralLoan(1, true, headroom)).toEqual({ exceeded: 'total' })
  })

  // 0.3 + (0.9 - 0.3) is 0.9000000000000001, so the old
  // `loanTotal + amount <= maxLoan` check refused the room it reported.
  it('accepts the exact total headroom despite float rounding', () => {
    const loanTotal = 0.3
    const { maxLoan, availableTotal } = getGeneralLoanHeadroom(
      0.9,
      1,
      loanTotal,
      0
    )
    expect(loanTotal + availableTotal).toBeGreaterThan(maxLoan)
    const headroom = { availableTotal, availableToday: 50 }
    expect(sizeGeneralLoan(availableTotal, false, headroom)).toEqual({
      loanAmount: availableTotal,
    })
  })

  // Only the slider/input max asks with clampToLimit. Any other request,
  // including a quick-loan button, lends exactly what it names or fails,
  // however small the overshoot.
  it('cuts a sub-M$1 overshoot only when clampToLimit is set', () => {
    const headroom = { availableTotal: 99.4, availableToday: 500 }
    expect(sizeGeneralLoan(100, false, headroom)).toEqual({
      exceeded: 'total',
    })
    expect(sizeGeneralLoan(100, true, headroom)).toEqual({ loanAmount: 99.4 })
  })

  it('cuts an overshoot of M$1 or more when clampToLimit is set', () => {
    // #4489 left this case refused; the modal's max now gets the live room.
    expect(
      sizeGeneralLoan(150, true, { availableTotal: 100, availableToday: 500 })
    ).toEqual({ loanAmount: 100 })
  })

  it('does not clamp a request down to a dust loan', () => {
    expect(
      sizeGeneralLoan(1, true, { availableTotal: 0.01, availableToday: 500 })
    ).toEqual({ exceeded: 'total' })
  })
})

describe('getMidnightPacific', () => {
  const midnight = (iso: string) =>
    getMidnightPacific(new Date(iso)).toISOString()

  it('returns 00:00 PT on ordinary PST and PDT days', () => {
    expect(midnight('2026-12-15T20:00:00Z')).toBe('2026-12-15T08:00:00.000Z')
    expect(midnight('2026-07-01T20:00:00Z')).toBe('2026-07-01T07:00:00.000Z')
  })

  it('starts the fall-back day at 00:00 PDT, never in the future', () => {
    // 2026-11-01: midnight is still PDT (07:00Z); clocks fall back at 09:00Z.
    expect(midnight('2026-11-01T07:30:00Z')).toBe('2026-11-01T07:00:00.000Z')
    expect(midnight('2026-11-01T20:00:00Z')).toBe('2026-11-01T07:00:00.000Z')
    expect(midnight('2026-11-02T07:30:00Z')).toBe('2026-11-01T07:00:00.000Z')
    expect(midnight('2026-11-02T08:30:00Z')).toBe('2026-11-02T08:00:00.000Z')
  })

  it('starts the spring-forward day at 00:00 PST, not the evening before', () => {
    // 2027-03-14: midnight is still PST (08:00Z); clocks spring forward at 10:00Z.
    expect(midnight('2027-03-14T07:30:00Z')).toBe('2027-03-13T08:00:00.000Z')
    expect(midnight('2027-03-14T08:30:00Z')).toBe('2027-03-14T08:00:00.000Z')
    expect(midnight('2027-03-14T20:00:00Z')).toBe('2027-03-14T08:00:00.000Z')
  })

  it('is a past Pacific midnight within the last 25 hours, 2026 to 2028', () => {
    const pacificClock = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    const HOUR = 60 * 60 * 1000
    const instants: number[] = []
    // Every 7h17m over three years (it walks through every hour of the day)...
    for (
      let t = Date.parse('2026-01-01T00:00:00Z');
      t < Date.parse('2029-01-01T00:00:00Z');
      t += 7 * HOUR + 17 * 60 * 1000
    )
      instants.push(t)
    // ...and every 10 minutes for two days around each DST change.
    for (const day of [
      '2026-03-08',
      '2026-11-01',
      '2027-03-14',
      '2027-11-07',
      '2028-03-12',
      '2028-11-05',
    ]) {
      const from = Date.parse(`${day}T00:00:00Z`) - 12 * HOUR
      for (let t = from; t < from + 48 * HOUR; t += 10 * 60 * 1000)
        instants.push(t + 1)
    }
    for (const t of instants) {
      const at = new Date(t)
      const m = getMidnightPacific(at)
      const elapsed = at.getTime() - m.getTime()
      expect(elapsed).toBeGreaterThanOrEqual(0)
      expect(elapsed).toBeLessThan(25 * 60 * 60 * 1000)
      expect(pacificClock.format(m).replace(/^24/, '00')).toBe('00:00')
      // Same Pacific calendar day as `at`.
      expect(
        m.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
      ).toBe(
        at.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
      )
    }
  })
})

describe('canClaimDailyFreeLoan', () => {
  it('allows one claim per Pacific day', () => {
    const now = new Date('2026-12-15T20:00:00Z')
    expect(canClaimDailyFreeLoan(null, now)).toBe(true)
    expect(canClaimDailyFreeLoan(new Date('2026-12-15T07:59:00Z'), now)).toBe(
      true
    )
    expect(canClaimDailyFreeLoan(new Date('2026-12-15T08:01:00Z'), now)).toBe(
      false
    )
  })

  it('counts a claim at exactly 00:00 PT as today', () => {
    const now = new Date('2026-12-15T20:00:00Z')
    expect(
      canClaimDailyFreeLoan(new Date('2026-12-15T08:00:00.000Z'), now)
    ).toBe(false)
    expect(
      canClaimDailyFreeLoan(new Date('2026-12-15T07:59:59.999Z'), now)
    ).toBe(true)
  })

  it('blocks a second claim in the first hour of the fall-back day', () => {
    const now = new Date('2026-11-01T07:40:00Z')
    expect(canClaimDailyFreeLoan(new Date('2026-11-01T07:10:00Z'), now)).toBe(
      false
    )
    expect(canClaimDailyFreeLoan(new Date('2026-11-01T06:50:00Z'), now)).toBe(
      true
    )
  })

  it('allows a claim on the spring-forward day after one late the evening before', () => {
    // 07:30Z on 2027-03-14 is 23:30 PST on the 13th.
    const now = new Date('2027-03-14T20:00:00Z')
    expect(canClaimDailyFreeLoan(new Date('2027-03-14T07:30:00Z'), now)).toBe(
      true
    )
  })
})
