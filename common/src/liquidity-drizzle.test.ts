import {
  addCpmmLiquidity,
  addCpmmLiquidityFixedP,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  calculateCpmmAmountToProb,
  calculateCpmmShares,
  cpmmMulti2SumToOnePools,
  getCpmmLossAtProb,
  getCpmmProbability,
} from './calculate-cpmm'
import { noFees } from './fees'
import {
  DRIZZLE_MAX_LOSS_SHARE,
  DRIZZLE_PRICE_WINDOW_MS,
  getDeepeningLoss,
  getReferenceProbs,
  getTimeWeightedProb,
  isSettledDeepening,
  PricedPool,
  PriceMoves,
} from './liquidity-drizzle'

const WINDOW_SECONDS = DRIZZLE_PRICE_WINDOW_MS / 1000
const NOW = 1_800_000_000_000

// One move from `from` to `to`, `secondsAgo` before now, in a window that
// was at `from` until then.
const oneMove = (from: number, to: number, secondsAgo: number) => ({
  weightedSeconds: from * (WINDOW_SECONDS - secondsAgo),
  coveredSeconds: WINDOW_SECONDS - secondsAgo,
  lastMoveTime: NOW - secondsAgo * 1000,
  lastProbAfter: to,
  widestBreak: 0,
  minProb: Math.min(from, to),
  maxProb: Math.max(from, to),
})
const afterOneMove = (from: number, to: number, secondsAgo: number) =>
  getTimeWeightedProb({
    probNow: to,
    ...oneMove(from, to, secondsAgo),
    now: NOW,
  })

// A pool with weight `p` and `scale` of depth, priced at `prob`.
const poolAt = (prob: number, p = 0.5, scale = 1000): PricedPool => {
  // prob = pN / ((1 - p)Y + pN), so N / Y = (1 - p) prob / (p (1 - prob)).
  const ratio = ((1 - p) * prob) / (p * (1 - prob))
  const YES = scale / ratio ** (1 - p)
  return { pool: { YES, NO: ratio * YES }, p }
}
// The pool with `amount` of liquidity added the way the drizzle adds it.
const deepened = ({ pool, p }: PricedPool, amount: number): PricedPool => {
  const { newPool, newP } = addCpmmLiquidity(pool, p, amount)
  return { pool: { YES: newPool.YES, NO: newPool.NO }, p: newP }
}
// What `amount` going into a pool priced at `prob` stands to lose at
// `reference`, as a share of the amount.
const lossShare = (prob: number, reference: number, amount = 1, p = 0.5) => {
  const before = poolAt(prob, p)
  const after = deepened(before, amount)
  return (
    getDeepeningLoss([{ before, after, referenceProbs: [reference] }]) / amount
  )
}

// Trades a pool to `prob` with the market's own trading math. Returns the
// pool it leaves and what the trader is ahead by with shares valued at
// `prob`.
const tradeTo = ({ pool, p }: PricedPool, prob: number) => {
  const outcome = prob > getCpmmProbability(pool, p) ? 'YES' : 'NO'
  const amount = calculateCpmmAmountToProb(
    { pool, p, collectedFees: noFees },
    prob,
    outcome
  )
  const shares = calculateCpmmShares(pool, p, amount, outcome)
  const after =
    outcome === 'YES'
      ? { YES: pool.YES + amount - shares, NO: pool.NO + amount }
      : { YES: pool.YES + amount, NO: pool.NO + amount - shares }
  const shareValue = outcome === 'YES' ? prob : 1 - prob
  return {
    after: { pool: after, p },
    outcome,
    amount,
    shares,
    gain: shares * shareValue - amount,
  }
}

describe('the time-weighted price over the window', () => {
  it('is the price now when nothing moved in the window', () => {
    expect(getTimeWeightedProb({ probNow: 0.37, now: NOW })).toBe(0.37)
  })

  it('weights each price by how long it stood', () => {
    // At 50% for the first 10 minutes of the window, at 60% for the last 5.
    expect(afterOneMove(0.5, 0.6, 300)).toBeCloseTo(
      (0.5 * 600 + 0.6 * 300) / 900,
      12
    )
    // Three prices: 20% for 5 minutes, 30% for 5, 40% for the last 5.
    expect(
      getTimeWeightedProb({
        probNow: 0.4,
        weightedSeconds: 0.2 * 300 + 0.3 * 300,
        coveredSeconds: 600,
        lastMoveTime: NOW - 300_000,
        now: NOW,
      })
    ).toBeCloseTo(0.3, 12)
  })

  it('counts a move stamped after now as only just made', () => {
    // The API server's clock runs 2 seconds ahead of the database's.
    const twap = getTimeWeightedProb({
      probNow: 0.9,
      weightedSeconds: 0.5 * (WINDOW_SECONDS + 2),
      coveredSeconds: WINDOW_SECONDS + 2,
      lastMoveTime: NOW + 2000,
      now: NOW,
    })
    expect(twap).toBeCloseTo(0.5, 12)
  })

  it('is the price now when the window covers no time', () => {
    expect(
      getTimeWeightedProb({
        probNow: 0.8,
        weightedSeconds: 0,
        coveredSeconds: 0,
        lastMoveTime: NOW,
        now: NOW,
      })
    ).toBe(0.8)
  })
})

describe('what a pool gives up when trading moves its price', () => {
  const pools = [
    poolAt(0.5),
    poolAt(0.5, 0.2),
    poolAt(0.07, 0.5, 250),
    poolAt(0.93, 0.8, 40_000),
    poolAt(0.31, 0.11, 3),
  ]
  const targets = [0.011, 0.05, 0.3, 0.5, 0.62, 0.9, 0.989]

  it('is nothing at its own price, and more the further the price goes', () => {
    for (const { pool, p } of pools) {
      const prob = getCpmmProbability(pool, p)
      expect(getCpmmLossAtProb(pool, p, prob)).toBeCloseTo(0, 15)
      for (const direction of [1, -1]) {
        let last = 0
        for (const step of [0.2, 0.5, 1, 2, 4]) {
          const odds = (prob / (1 - prob)) * Math.exp(direction * step)
          const loss = getCpmmLossAtProb(pool, p, odds / (1 + odds))
          expect(loss).toBeGreaterThan(last)
          last = loss
        }
      }
    }
  })

  it('is what the trader who moves it there is ahead by', () => {
    for (const before of pools) {
      const prob = getCpmmProbability(before.pool, before.p)
      for (const target of targets) {
        if (Math.abs(target - prob) < 1e-9) continue
        const { after, gain } = tradeTo(before, target)
        expect(getCpmmProbability(after.pool, after.p)).toBeCloseTo(target, 9)
        const loss = getCpmmLossAtProb(before.pool, before.p, target)
        expect(loss).toBeGreaterThan(0)
        expect(loss / gain).toBeCloseTo(1, 7)
        // And it is the pool's shares at that price, less the shares the
        // trade left.
        const held = target * before.pool.YES + (1 - target) * before.pool.NO
        const left = target * after.pool.YES + (1 - target) * after.pool.NO
        expect((held - left) / loss).toBeCloseTo(1, 7)
      }
    }
  })

  it('is not a number for a drained pool, and stays finite at a price of 0 or 1', () => {
    expect(
      Number.isFinite(getCpmmLossAtProb({ YES: 0, NO: 100 }, 0.5, 0.5))
    ).toBe(false)
    expect(
      Number.isFinite(getCpmmLossAtProb({ YES: 100, NO: 0 }, 0.5, 0.5))
    ).toBe(false)
    expect(Number.isNaN(getCpmmLossAtProb({ YES: 5, NO: 7 }, 0.5, NaN))).toBe(
      true
    )
    const { pool, p } = poolAt(0.5)
    expect(Number.isFinite(getCpmmLossAtProb(pool, p, 0))).toBe(true)
    expect(Number.isFinite(getCpmmLossAtProb(pool, p, 1))).toBe(true)
    expect(getCpmmLossAtProb(pool, p, 0)).toBeGreaterThan(900)
  })
})

describe('what liquidity stands to lose', () => {
  it('is what taking the price away and back around the liquidity going in comes out ahead by', () => {
    const cases = [
      { p: 0.5, reference: 0.5, moved: 0.6, amount: 100 },
      { p: 0.5, reference: 0.5, moved: 0.99, amount: 2000 },
      { p: 0.5, reference: 0.5, moved: 0.03, amount: 1 },
      { p: 0.3, reference: 0.2, moved: 0.45, amount: 500 },
      { p: 0.9, reference: 0.85, moved: 0.02, amount: 50 },
      { p: 0.12, reference: 0.4, moved: 0.37, amount: 10_000 },
    ]
    for (const { p, reference, moved, amount } of cases) {
      // The price is taken from the reference to `moved`; the liquidity
      // goes in there; the price is taken back.
      const start = poolAt(reference, p)
      const away = tradeTo(start, moved)
      const after = deepened(away.after, amount)
      expect(getCpmmProbability(after.pool, after.p)).toBeCloseTo(moved, 9)
      const back = tradeTo(after, reference)
      expect(back.outcome).not.toBe(away.outcome)
      // Shares valued at the reference price, where the pools end up.
      const valueOf = (t: { outcome: string; shares: number }) =>
        t.shares * (t.outcome === 'YES' ? reference : 1 - reference)
      const ahead = valueOf(away) + valueOf(back) - away.amount - back.amount
      const loss = getDeepeningLoss([
        { before: away.after, after, referenceProbs: [reference] },
      ])
      expect(ahead).toBeGreaterThan(0)
      expect(loss / ahead).toBeCloseTo(1, 6)
    }
  })

  it('can be more than the liquidity itself', () => {
    // Liquidity re-weights the whole pool to the price it goes in at, so in
    // a pool much larger than it, far from where the pool was made, the
    // price going back costs the pool more than the amount that went in.
    const moved = tradeTo(poolAt(0.5), 0.03).after
    const loss = getDeepeningLoss([
      { before: moved, after: deepened(moved, 1), referenceProbs: [0.5] },
    ])
    expect(loss).toBeGreaterThan(2)
  })

  it('is the same for a pool that keeps its weight at 0.5', () => {
    const start = poolAt(0.5)
    const away = tradeTo(start, 0.8)
    const { newPool } = addCpmmLiquidityFixedP(away.after.pool, 300)
    const after = { pool: newPool, p: 0.5 }
    expect(getCpmmProbability(after.pool, 0.5)).toBeCloseTo(0.8, 12)
    const back = tradeTo(after, 0.5)
    const ahead =
      away.shares * 0.5 + back.shares * 0.5 - away.amount - back.amount
    const loss = getDeepeningLoss([
      { before: away.after, after, referenceProbs: [0.5] },
    ])
    expect(loss / ahead).toBeCloseTo(1, 6)
  })

  it('is nothing where the prices are where they were', () => {
    const before = poolAt(0.37)
    const after = deepened(before, 500)
    const prob = getCpmmProbability(before.pool, before.p)
    expect(
      getDeepeningLoss([{ before, after, referenceProbs: [prob] }])
    ).toBeCloseTo(0, 9)
  })

  it('adds up the pools, each at the worst of its reference prices', () => {
    const a = poolAt(0.5)
    const b = poolAt(0.2)
    const one = (
      before: PricedPool,
      amount: number,
      referenceProbs: number[]
    ) => ({ before, after: deepened(before, amount), referenceProbs })
    const worst = getDeepeningLoss([one(a, 100, [0.4, 0.75])])
    expect(worst).toBeCloseTo(getDeepeningLoss([one(a, 100, [0.75])]), 12)
    expect(worst).toBeGreaterThan(getDeepeningLoss([one(a, 100, [0.4])]))
    expect(getDeepeningLoss([one(a, 100, [0.75, 0.4])])).toBeCloseTo(worst, 12)
    expect(
      getDeepeningLoss([one(a, 100, [0.4, 0.75]), one(b, 50, [0.1])])
    ).toBeCloseTo(worst + getDeepeningLoss([one(b, 50, [0.1])]), 12)
    // A pool that takes none of the liquidity counts for nothing, wherever
    // its price was.
    expect(
      getDeepeningLoss([
        one(a, 100, [0.75]),
        { before: b, after: b, referenceProbs: [0.9] },
      ])
    ).toBeCloseTo(worst, 12)
  })

  it('never counts a pool as a gain', () => {
    // A pool written smaller than it was would lose less at any price.
    const big = poolAt(0.5)
    const small = poolAt(0.5, 0.5, 10)
    expect(
      getDeepeningLoss([{ before: big, after: small, referenceProbs: [0.9] }])
    ).toBe(0)
  })

  it('is not a number when it cannot be worked out', () => {
    const before = poolAt(0.5)
    const after = deepened(before, 10)
    expect(getDeepeningLoss([{ before, after, referenceProbs: [] }])).toBeNaN()
    expect(
      getDeepeningLoss([{ before, after, referenceProbs: [NaN] }])
    ).toBeNaN()
    expect(
      getDeepeningLoss([
        { before, after, referenceProbs: [0.5] },
        {
          before: { pool: { YES: 0, NO: 10 }, p: 0.5 },
          after: { pool: { YES: 1, NO: 11 }, p: 0.5 },
          referenceProbs: [0.5],
        },
      ])
    ).toBeNaN()
    expect(
      getDeepeningLoss([
        { before, after: { ...after, p: NaN }, referenceProbs: [0.6] },
      ])
    ).toBeNaN()
  })
})

describe('whether liquidity can go in', () => {
  const canGoIn = (prob: number, reference: number, amount = 1, p = 0.5) =>
    isSettledDeepening(lossShare(prob, reference, amount, p) * amount, amount)

  it('can within about 5 points of the average at 50%, on either side', () => {
    expect(canGoIn(0.549, 0.5)).toBe(true)
    expect(canGoIn(0.551, 0.5)).toBe(false)
    expect(canGoIn(0.451, 0.5)).toBe(true)
    expect(canGoIn(0.449, 0.5)).toBe(false)
    expect(lossShare(0.55, 0.5)).toBeCloseTo(DRIZZLE_MAX_LOSS_SHARE, 4)
  })

  it('goes by log-odds in a pool of even weight, wherever its price is', () => {
    // The same 0.2 in log-odds as 50% to 55%.
    const fromOdds = (odds: number) => odds / (1 + odds)
    for (const average of [0.02, 0.2, 0.8, 0.98]) {
      const odds = average / (1 - average)
      expect(canGoIn(fromOdds(odds * Math.exp(0.19)), average)).toBe(true)
      expect(canGoIn(fromOdds(odds * Math.exp(0.21)), average)).toBe(false)
      expect(canGoIn(fromOdds(odds * Math.exp(-0.19)), average)).toBe(true)
      expect(canGoIn(fromOdds(odds * Math.exp(-0.21)), average)).toBe(false)
    }
  })

  it('waits out a move for longer the further it went', () => {
    // 50% to 60% can go in between 7 and 8 minutes after the move.
    expect(canGoIn(0.6, afterOneMove(0.5, 0.6, 7 * 60))).toBe(false)
    expect(canGoIn(0.6, afterOneMove(0.5, 0.6, 8 * 60))).toBe(true)
    // 50% to 99% takes all but the last seconds of the window.
    expect(canGoIn(0.99, afterOneMove(0.5, 0.99, 14 * 60))).toBe(false)
    expect(canGoIn(0.99, afterOneMove(0.5, 0.99, 899))).toBe(true)
    // And a small move can at once.
    expect(canGoIn(0.52, afterOneMove(0.5, 0.52, 0))).toBe(true)
  })

  it('can again as soon as a price that moved comes back', () => {
    // 50% to 99% for two seconds and back: the average is barely off 50%.
    const twap = getTimeWeightedProb({
      probNow: 0.5,
      weightedSeconds: 0.5 * (WINDOW_SECONDS - 62) + 0.99 * 2,
      coveredSeconds: WINDOW_SECONDS - 60,
      lastMoveTime: NOW - 60_000,
      now: NOW,
    })
    expect(canGoIn(0.5, twap)).toBe(true)
    // While it is away, it cannot.
    expect(canGoIn(0.99, afterOneMove(0.5, 0.99, 1))).toBe(false)
  })

  it('is not held up by a long shot, and is by a favourite', () => {
    // A market of ten answers that sum to one, with 100 going in.
    const probs = [0.4, 0.3, 0.15, 0.05, 0.03, 0.02, 0.02, 0.01, 0.01, 0.01]
    const pools = cpmmMulti2SumToOnePools(probs, 1000)
    const before = Object.fromEntries(
      pools.map(({ poolYes, poolNo, p }, i) => [
        `a${i}`,
        { pool: { YES: poolYes, NO: poolNo }, p },
      ])
    )
    const amount = 100
    const after = addCpmmMultiLiquidityAnswersSumToOneV2(before, amount)
    // Every price is at its average, but for the ones in `references`.
    const lossWith = (references: { [id: string]: number }) =>
      getDeepeningLoss(
        probs.map((prob, i) => ({
          before: before[`a${i}`],
          after: after[`a${i}`],
          referenceProbs: [references[`a${i}`] ?? prob],
        }))
      )
    expect(lossWith({})).toBeCloseTo(0, 9)

    // An answer at 2% that was at 1%, and one at 1% that was at 3%: far in
    // log-odds, in pools that take little of the liquidity.
    const longShots = lossWith({ a5: 0.01, a9: 0.03 })
    expect(longShots).toBeGreaterThan(0)
    expect(isSettledDeepening(longShots, amount)).toBe(true)

    // The favourite at 40% that was at 25%.
    const favourite = lossWith({ a0: 0.25 })
    expect(isSettledDeepening(favourite, amount)).toBe(false)
    // Both together cannot either.
    expect(
      isSettledDeepening(lossWith({ a0: 0.25, a5: 0.01, a9: 0.03 }), amount)
    ).toBe(false)
  })

  it('cannot on numbers that are not usable', () => {
    expect(isSettledDeepening(0, 10)).toBe(true)
    expect(isSettledDeepening(0.05, 10)).toBe(true)
    expect(isSettledDeepening(0.0500001, 10)).toBe(false)
    expect(isSettledDeepening(NaN, 10)).toBe(false)
    expect(isSettledDeepening(0, NaN)).toBe(false)
    expect(isSettledDeepening(0, 0)).toBe(false)
    expect(isSettledDeepening(-1, -10)).toBe(false)
    expect(isSettledDeepening(Infinity, 10)).toBe(false)
  })
})

describe('the prices liquidity going in is checked against', () => {
  const references = (probNow: number, moves: PriceMoves | undefined) =>
    getReferenceProbs({ probNow, moves, now: NOW })

  it('is the price now where it has not moved', () => {
    expect(references(0.37, undefined)).toEqual({
      probNow: 0.37,
      timeWeightedProb: 0.37,
      unbroken: true,
      referenceProbs: [0.37],
    })
  })

  it('is the average when the moves join up and end at the price now', () => {
    const { unbroken, referenceProbs, timeWeightedProb } = references(
      0.6,
      oneMove(0.5, 0.6, 300)
    )
    expect(unbroken).toBe(true)
    expect(timeWeightedProb).toBeCloseTo((0.5 * 600 + 0.6 * 300) / 900, 12)
    expect(referenceProbs).toEqual([timeWeightedProb])
  })

  it('is the lowest and the highest price in the window when the moves do not join up', () => {
    // A move that did not start where the one before it ended.
    expect(
      references(0.6, { ...oneMove(0.5, 0.6, 300), widestBreak: 0.01 })
    ).toMatchObject({ unbroken: false, referenceProbs: [0.5, 0.6] })
    // The last move did not leave the price now: something else changed it.
    expect(references(0.5, oneMove(0.4, 0.45, 300))).toMatchObject({
      unbroken: false,
      referenceProbs: [0.4, 0.45],
    })
    // Rounding is not a break.
    expect(
      references(0.6 + 1e-9, { ...oneMove(0.5, 0.6, 300), widestBreak: 1e-9 })
        .unbroken
    ).toBe(true)
    // A break that is not a number is one.
    expect(
      references(0.6, { ...oneMove(0.5, 0.6, 300), widestBreak: NaN }).unbroken
    ).toBe(false)
    expect(
      references(0.6, { ...oneMove(0.5, 0.6, 300), lastProbAfter: NaN })
        .unbroken
    ).toBe(false)
  })

  it('is not taken in by two bets read the wrong way round', () => {
    // The price stood at 50%. Two seconds ago, in one millisecond, a bet took
    // it to 99% and another brought it back; a second ago a third took it to
    // 99% again. Read with the second bet first, the long stretch before
    // them looks like 99%.
    const wrongWayRound = {
      weightedSeconds: 0.99 * (WINDOW_SECONDS - 2) + 0.5 * 0 + 0.5 * 1,
      coveredSeconds: WINDOW_SECONDS - 1,
      lastMoveTime: NOW - 1000,
      lastProbAfter: 0.99,
      // The third bet found 50%, where the bet read before it left 99%.
      widestBreak: 0.49,
      minProb: 0.5,
      maxProb: 0.99,
    }
    const read = references(0.99, wrongWayRound)
    const before = poolAt(0.99)
    const after = deepened(before, 100)
    const lossAt = (referenceProbs: number[]) =>
      getDeepeningLoss([{ before, after, referenceProbs }])
    // The average alone would let the liquidity in at 99%.
    expect(read.timeWeightedProb).toBeGreaterThan(0.98)
    expect(isSettledDeepening(lossAt([read.timeWeightedProb]), 100)).toBe(true)
    // The check goes by every price in the window, and does not.
    expect(read.unbroken).toBe(false)
    expect(read.referenceProbs).toEqual([0.5, 0.99])
    expect(isSettledDeepening(lossAt(read.referenceProbs), 100)).toBe(false)

    // Read the right way round, the average is near 50%.
    const right = references(0.99, {
      ...wrongWayRound,
      weightedSeconds: 0.5 * (WINDOW_SECONDS - 2) + 0.99 * 0 + 0.5 * 1,
      widestBreak: 0,
    })
    expect(right.unbroken).toBe(true)
    expect(right.referenceProbs[0]).toBeCloseTo(0.5, 2)
    expect(isSettledDeepening(lossAt(right.referenceProbs), 100)).toBe(false)
  })
})
