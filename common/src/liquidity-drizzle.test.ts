import { Answer } from './answer'
import {
  addCpmmLiquidity,
  addCpmmLiquidityFixedP,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  calculateCpmmAmountToProb,
  calculateCpmmShares,
  cpmmMulti2SumToOnePools,
  getCpmmLogValueScale,
  getCpmmLossAtProb,
  getCpmmLossPartsAtLogOdds,
  getCpmmLossPartsAtProb,
  getCpmmProbability,
} from './calculate-cpmm'
import { calculateCpmmMultiArbitrageBet } from './calculate-cpmm-arbitrage'
import { noFees } from './fees'
import {
  DRIZZLE_CHECK_LIFETIME_MS,
  DRIZZLE_CLOCK_ERROR_MS,
  DRIZZLE_MAX_LOSS_SHARE,
  DRIZZLE_PRICE_WINDOW_MS,
  getDeepeningLoss,
  getReferenceProbs,
  getTimeWeightedProb,
  isSamePrice,
  isSettledDeepening,
  PricedPool,
  PriceMoves,
} from './liquidity-drizzle'
import { logSigmoid } from './util/math'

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
  hasTie: false,
  openedInWindow: false,
  minProb: Math.min(from, to),
  maxProb: Math.max(from, to),
  totalMovement: Math.abs(to - from),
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

  it('is over the time the pool has had a price, when that is less than the window', () => {
    // A pool made a minute ago at 50%: at 80% from its first second, back
    // at 50% just now. The 14 minutes before it was made count for nothing.
    expect(
      getTimeWeightedProb({
        probNow: 0.5,
        weightedSeconds: 0.5 * 1 + 0.8 * 59,
        coveredSeconds: 60,
        lastMoveTime: NOW,
        now: NOW,
      })
    ).toBeCloseTo(0.795, 12)
  })

  it('counts a move stamped after now as only just made', () => {
    const twap = getTimeWeightedProb({
      probNow: 0.9,
      weightedSeconds: 0.5 * WINDOW_SECONDS,
      coveredSeconds: WINDOW_SECONDS,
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
      expect(getCpmmLossAtProb(pool, p, prob)).toBeCloseTo(0, 12)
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

  it("is the pool's NO shares at a price of 0 and its YES shares at 1", () => {
    for (const { pool, p } of pools) {
      expect(getCpmmLossAtProb(pool, p, 0)).toBe(pool.NO)
      expect(getCpmmLossAtProb(pool, p, 1)).toBe(pool.YES)
      // And it comes up to them as the price nears either.
      expect(getCpmmLossAtProb(pool, p, 1e-300) / pool.NO).toBeCloseTo(1, 6)
      expect(getCpmmLossAtProb(pool, p, 1 - 1e-16)).toBeLessThan(pool.YES)
      expect(getCpmmLossAtProb(pool, p, 1 - 1e-16)).toBeGreaterThan(0)
    }
  })

  it('keeps its odds for a pool priced closer to 0 or 1 than a float can say', () => {
    // A pool at 1e-15: nothing at its own price.
    const lopsided = { YES: 1e15, NO: 1 }
    expect(
      Math.abs(
        getCpmmLossAtProb(lopsided, 0.5, getCpmmProbability(lopsided, 0.5))
      )
    ).toBeLessThan(1e-9)
    // A pool whose price rounds to 1: still a number, nearly all of its NO
    // shares at 50%.
    const rounded = { YES: 1e-20, NO: 1e20 }
    expect(getCpmmProbability(rounded, 0.5)).toBe(1)
    const loss = getCpmmLossAtProb(rounded, 0.5, 0.5)
    expect(Number.isFinite(loss)).toBe(true)
    expect(loss / (0.5 * rounded.NO)).toBeCloseTo(1, 9)
  })

  it('is exact for a small move in a large pool', () => {
    // A billion shares a side at 50%, and the price taken to 50.000001%: the
    // pool gives up 2e-7, a difference of two parts of about 10 each, which
    // the rounding of shares worth 5e8 would swamp.
    const loss = getCpmmLossAtProb({ YES: 1e9, NO: 1e9 }, 0.5, 0.5 + 1e-8)
    expect(loss / 2e-7).toBeCloseTo(1, 4)
  })

  it('stays finite where a factor of it alone would not', () => {
    // A weight near 0 and a price far below the pool's: e^(0.99 * 736)
    // overflows, the price times it does not.
    const [yesPart, noPart] = getCpmmLossPartsAtProb(
      { YES: 100, NO: 100 },
      0.01,
      1e-320
    )
    expect(Number.isFinite(yesPart)).toBe(true)
    expect(Number.isFinite(noPart)).toBe(true)
    expect(yesPart + noPart).toBeGreaterThan(0)
    expect(yesPart + noPart).toBeLessThanOrEqual(100)
  })

  it('agrees with the value of the pool worked out another way, out in the tails', () => {
    // A pool's loss at price q is qY + (1 - q)N less C q^p (1 - q)^(1 - p):
    // in logs, that has no factor that rounds q to 0 or 1.
    const lossByValue = (pool: PricedPool, logOdds: number) => {
      const logQ = logSigmoid(logOdds)
      const logNotQ = logSigmoid(-logOdds)
      return (
        Math.exp(logQ + Math.log(pool.pool.YES)) +
        Math.exp(logNotQ + Math.log(pool.pool.NO)) -
        Math.exp(
          getCpmmLogValueScale(pool.pool, pool.p) +
            pool.p * logQ +
            (1 - pool.p) * logNotQ
        )
      )
    }
    for (const pool of [poolAt(0.5, 0.99, 100), poolAt(0.3, 0.02), poolAt(0.9)])
      for (const logOdds of [-700, -120, -40, 40, 102, 500]) {
        const [yesPart, noPart] = getCpmmLossPartsAtLogOdds(
          pool.pool,
          pool.p,
          logOdds
        )
        const expected = lossByValue(pool, logOdds)
        expect((yesPart + noPart) / expected).toBeCloseTo(1, 9)
      }
  })

  it('is not a number for a pool, a weight or a price that is not one', () => {
    const { pool, p } = poolAt(0.5)
    for (const bad of [
      getCpmmLossAtProb({ YES: 0, NO: 100 }, 0.5, 0.5),
      getCpmmLossAtProb({ YES: 100, NO: 0 }, 0.5, 0.5),
      getCpmmLossAtProb({ YES: -1, NO: 100 }, 0.5, 0.5),
      getCpmmLossAtProb({ YES: Infinity, NO: 100 }, 0.5, 0.5),
      getCpmmLossAtProb({ YES: 5, NO: NaN }, 0.5, 0.5),
      getCpmmLossAtProb(pool, 0, 0.5),
      getCpmmLossAtProb(pool, 1, 0.5),
      getCpmmLossAtProb(pool, NaN, 0.5),
      getCpmmLossAtProb(pool, p, NaN),
      getCpmmLossAtProb(pool, p, -0.1),
      getCpmmLossAtProb(pool, p, 1.1),
      getCpmmLossAtProb(pool, p, Infinity),
    ])
      expect(bad).toBeNaN()
  })

  it('is one part gained and a larger part lost', () => {
    const { pool, p } = poolAt(0.3, 0.4)
    const [up, down] = [
      getCpmmLossPartsAtProb(pool, p, 0.6),
      getCpmmLossPartsAtProb(pool, p, 0.1),
    ]
    // Trading the price up takes YES shares out and leaves more NO shares.
    expect(up[0]).toBeGreaterThan(0)
    expect(up[1]).toBeLessThan(0)
    expect(up[0] + up[1]).toBeGreaterThan(0)
    expect(down[0]).toBeLessThan(0)
    expect(down[1]).toBeGreaterThan(0)
    expect(down[0] + down[1]).toBeGreaterThan(0)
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

  const one = (
    before: PricedPool,
    amount: number,
    referenceProbs: number[]
  ) => ({ before, after: deepened(before, amount), referenceProbs })

  it('adds up the pools, each at the worst price of its range', () => {
    const a = poolAt(0.5)
    const b = poolAt(0.2)
    // From 40% to 75%, around a pool at 50%: the far end is the worst.
    const worst = getDeepeningLoss([one(a, 100, [0.4, 0.75])])
    const atFarEnd = getDeepeningLoss([one(a, 100, [0.75])])
    expect(worst).toBeCloseTo(atFarEnd, 9)
    expect(worst).toBeGreaterThan(getDeepeningLoss([one(a, 100, [0.4])]))
    // Whichever way round the range is given, and whatever lies inside it.
    expect(getDeepeningLoss([one(a, 100, [0.75, 0.4])])).toBeCloseTo(worst, 9)
    expect(getDeepeningLoss([one(a, 100, [0.4, 0.6, 0.75])])).toBeCloseTo(
      worst,
      9
    )
    expect(
      getDeepeningLoss([one(a, 100, [0.4, 0.75]), one(b, 50, [0.1])])
    ).toBeCloseTo(worst + getDeepeningLoss([one(b, 50, [0.1])]), 9)
    // A pool that takes none of the liquidity counts for nothing, wherever
    // its price was.
    expect(
      getDeepeningLoss([
        one(a, 100, [0.75]),
        { before: b, after: b, referenceProbs: [0.9] },
      ])
    ).toBeCloseTo(atFarEnd, 9)
  })

  it('finds the worst price inside a range, where that is not at either end', () => {
    // An answer at 1.01% taking its share of 1 going into a linked market.
    // The liquidity changes the pool's weight, and the most it stands to
    // lose is at a price between the ends of this range.
    const before = { pool: { YES: 100, NO: 5.781729 }, p: 0.15 }
    const after = { pool: { YES: 100.306811, NO: 5.782937 }, p: 0.150364314 }
    expect(getCpmmProbability(before.pool, before.p)).toBeCloseTo(0.0101, 6)
    expect(getCpmmProbability(after.pool, after.p)).toBeCloseTo(0.0101, 6)
    const at = (referenceProbs: number[]) =>
      getDeepeningLoss([{ before, after, referenceProbs }])
    const ends = Math.max(at([1e-9]), at([0.0101]))
    const inside = at([1e-5])
    expect(inside).toBeGreaterThan(ends)
    const overRange = at([1e-9, 0.0101])
    expect(overRange).toBeGreaterThanOrEqual(inside)
    // The ends alone would let 1 in; the range does not.
    expect(isSettledDeepening(ends, 1)).toBe(true)
    expect(isSettledDeepening(overRange, 1)).toBe(false)
    // No price in the range does worse than the one found.
    for (let exponent = -9; exponent <= -2; exponent += 0.05)
      expect(at([10 ** exponent])).toBeLessThanOrEqual(overRange * (1 + 1e-9))
  })

  it('finds the worst price far out in a tail, beyond any price a float can hold', () => {
    // A pool at 50% with a weight of 0.99. Its loss with 1 more in it, less
    // without, rises towards a price of 1 for a long way: to about 36 at
    // log-odds 102, a price a float rounds to 1, against 24.5 at the highest
    // price below 1 a float can hold, and to 1 at a price of 1 itself.
    const before = { pool: { YES: 9900, NO: 100 }, p: 0.99 }
    expect(getCpmmProbability(before.pool, before.p)).toBeCloseTo(0.5, 12)
    const after = deepened(before, 1)
    const at = (referenceProbs: number[]) =>
      getDeepeningLoss([{ before, after, referenceProbs }])
    expect(at([1])).toBeCloseTo(1, 6)
    expect(at([1 - 2 ** -53])).toBeCloseTo(24.5035, 3)
    expect(at([0.5, 1 - 2 ** -53])).toBeCloseTo(24.5035, 3)
    expect(at([0.5, 1])).toBeCloseTo(36.1444, 3)
  })

  it('finds the worst price in a range, for any two pools, as well as a fine scan of it does', () => {
    // A seeded spread of pools, adds of each kind, and ranges.
    let seed = 20261129
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const between = (low: number, high: number) => low + (high - low) * random()
    const logOdds = (prob: number) => Math.log(prob) - Math.log1p(-prob)
    const probOf = (x: number) =>
      x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x))
    const pairs: [PricedPool, PricedPool][] = []
    for (let i = 0; i < 40; i++) {
      const before = poolAt(
        probOf(between(-6, 6)),
        between(0.02, 0.98),
        10 ** between(0, 5)
      )
      const amount = 10 ** between(-1, 4)
      pairs.push([before, deepened(before, amount)])
      const { newPool } = addCpmmLiquidityFixedP(
        poolAt(probOf(between(-6, 6))).pool,
        amount
      )
      pairs.push([
        poolAt(getCpmmProbability(newPool, 0.5)),
        { pool: newPool, p: 0.5 },
      ])
    }
    // Linked markets, whose adds put different amounts into YES and NO.
    for (let i = 0; i < 8; i++) {
      const raw = [1, 2, 3, 4, 5].map(() => 10 ** between(-2, 0))
      const total = raw.reduce((sum, x) => sum + x, 0)
      const pools = cpmmMulti2SumToOnePools(
        raw.map((x) => x / total),
        10 ** between(2, 5)
      )
      const before = Object.fromEntries(
        pools.map(({ poolYes, poolNo, p }, k) => [
          `a${k}`,
          { pool: { YES: poolYes, NO: poolNo }, p },
        ])
      )
      const after = addCpmmMultiLiquidityAnswersSumToOneV2(
        before,
        10 ** between(0, 4)
      )
      for (const id of Object.keys(before))
        pairs.push([before[id], { pool: after[id].pool, p: after[id].p }])
    }
    for (const [before, after] of pairs) {
      const ends = [between(-14, 14), between(-14, 14)].sort((a, b) => a - b)
      const found = getDeepeningLoss([
        { before, after, referenceProbs: ends.map(probOf) },
      ])
      let scanned = 0
      const steps = 1000
      for (let k = 0; k <= steps; k++) {
        const x = ends[0] + ((ends[1] - ends[0]) * k) / steps
        const at = getDeepeningLoss([
          { before, after, referenceProbs: [probOf(x)] },
        ])
        scanned = Math.max(scanned, at)
      }
      expect(found).toBeGreaterThanOrEqual(scanned * (1 - 1e-9) - 1e-9)
      expect(found).toBeLessThanOrEqual(scanned * (1 + 1e-3) + 1e-9)
    }
    expect(logOdds(0.5)).toBe(0)
  })

  it('counts nothing for a pool that takes none of the liquidity, whatever its state', () => {
    // An answer whose pool has run out of YES shares keeps its share of the
    // liquidity pending, and its pool as it is.
    const empty = { pool: { YES: 0, NO: 100 }, p: 0.5 }
    const healthy = poolAt(0.5)
    const loss = getDeepeningLoss([
      { before: empty, after: empty, referenceProbs: [0.5] },
      { before: healthy, after: deepened(healthy, 5), referenceProbs: [0.5] },
    ])
    expect(Number.isFinite(loss)).toBe(true)
    expect(loss).toBeCloseTo(0, 9)
    // A pool that changes is still checked.
    expect(
      getDeepeningLoss([
        {
          before: empty,
          after: { pool: { YES: 1, NO: 101 }, p: 0.5 },
          referenceProbs: [0.5],
        },
      ])
    ).toBeNaN()
  })

  it('never counts a pool as a gain', () => {
    // A pool written smaller than it was would lose less at any price.
    const big = poolAt(0.5)
    const small = poolAt(0.5, 0.5, 10)
    expect(
      getDeepeningLoss([{ before: big, after: small, referenceProbs: [0.9] }])
    ).toBe(0)
    expect(
      getDeepeningLoss([
        { before: big, after: small, referenceProbs: [0.1, 0.9] },
      ])
    ).toBe(0)
  })

  it('allows for rounding where a small amount goes into a large pool', () => {
    // A millionth of a mana into a pool of a billion shares a side: the
    // difference it makes at 57% is lost in the rounding of the two losses,
    // which are taken to be that much apart.
    const before = { pool: { YES: 1e9, NO: 1e9 }, p: 0.5 }
    const { newPool, newP } = addCpmmLiquidity(before.pool, before.p, 1e-6)
    const after = { pool: { YES: newPool.YES, NO: newPool.NO }, p: newP }
    const loss = getDeepeningLoss([{ before, after, referenceProbs: [0.57] }])
    expect(loss).toBeGreaterThan(DRIZZLE_MAX_LOSS_SHARE * 1e-6)
    expect(isSettledDeepening(loss, 1e-6)).toBe(false)
    // At its own price it can go in.
    expect(
      isSettledDeepening(
        getDeepeningLoss([{ before, after, referenceProbs: [0.5] }]),
        1e-6
      )
    ).toBe(true)
  })

  it('is not a number when it cannot be worked out', () => {
    const before = poolAt(0.5)
    const after = deepened(before, 10)
    expect(getDeepeningLoss([{ before, after, referenceProbs: [] }])).toBeNaN()
    expect(
      getDeepeningLoss([{ before, after, referenceProbs: [NaN] }])
    ).toBeNaN()
    expect(
      getDeepeningLoss([{ before, after, referenceProbs: [0.4, NaN] }])
    ).toBeNaN()
    expect(
      getDeepeningLoss([{ before, after, referenceProbs: [0.4, 1.5] }])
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

  describe('on a market of ten answers that sum to one', () => {
    const probs = [0.4, 0.3, 0.15, 0.05, 0.03, 0.02, 0.02, 0.01, 0.01, 0.01]
    const answersOf = (ante: number) =>
      cpmmMulti2SumToOnePools(probs, ante).map(
        ({ poolYes, poolNo, p, prob }, i) =>
          ({
            id: `a${i}`,
            contractId: 'c',
            index: i,
            text: `a${i}`,
            poolYes,
            poolNo,
            p,
            prob,
            subsidyPool: 0,
            totalLiquidity: 0,
          } as unknown as Answer)
      )
    const poolsOf = (answers: Answer[]) =>
      Object.fromEntries(
        answers.map((a) => [
          a.id,
          { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
        ])
      )
    // The share of `amount` that stands to be lost, going into `answers`
    // with each price's reference in `references` (by answer id).
    const lossShareOf = (
      answers: Answer[],
      amount: number,
      references: { [id: string]: number }
    ) => {
      const before = poolsOf(answers)
      const after = addCpmmMultiLiquidityAnswersSumToOneV2(before, amount)
      return (
        getDeepeningLoss(
          answers.map((a) => ({
            before: before[a.id],
            after: after[a.id],
            referenceProbs: [references[a.id]],
          }))
        ) / amount
      )
    }
    // The answers after a real bet of `amount` on YES of answer `index`.
    const afterBet = (answers: Answer[], index: number, amount: number) => {
      const { newBetResult, otherBetResults } = calculateCpmmMultiArbitrageBet(
        answers,
        answers[index],
        'YES',
        amount,
        undefined,
        [],
        {},
        noFees,
        'cpmm-multi-2'
      )
      const states = Object.fromEntries(
        [newBetResult, ...otherBetResults].map((r) => [
          r.answer.id,
          r.cpmmState,
        ])
      )
      return answers.map((a) => {
        const state = states[a.id]
        if (!state) return a
        return {
          ...a,
          poolYes: state.pool.YES,
          poolNo: state.pool.NO,
          p: state.p,
          prob: getCpmmProbability(state.pool, state.p),
        }
      })
    }
    const pricesOf = (answers: Answer[]) =>
      Object.fromEntries(answers.map((a) => [a.id, a.prob]))

    it('counts each answer by how much of the liquidity its pool takes', () => {
      const answers = answersOf(1000)
      const prices = pricesOf(answers)
      expect(lossShareOf(answers, 100, prices)).toBeCloseTo(0, 9)
      // A long shot at 1% whose average is 3%, against the favourite at 40%
      // whose average is 25%: the long shot is further off in log-odds and
      // stands to lose far less.
      const longShot = lossShareOf(answers, 100, { ...prices, a9: 0.03 })
      const favourite = lossShareOf(answers, 100, { ...prices, a0: 0.25 })
      expect(longShot).toBeGreaterThan(0)
      expect(longShot).toBeLessThan(DRIZZLE_MAX_LOSS_SHARE)
      expect(favourite).toBeGreaterThan(DRIZZLE_MAX_LOSS_SHARE)
      expect(favourite).toBeGreaterThan(10 * longShot)
    })

    it('still waits after a bet that moves a long shot far, and for longer on a thin market', () => {
      // A real bet of 1 on a 1% answer of a market with 1,000 of liquidity
      // takes it to about 6% and moves every other answer.
      const thin = answersOf(1000)
      const thinAfter = afterBet(thin, 9, 1)
      expect(thinAfter[9].prob).toBeGreaterThan(0.03)
      const justAfter = lossShareOf(thinAfter, 100, pricesOf(thin))
      expect(justAfter).toBeGreaterThan(DRIZZLE_MAX_LOSS_SHARE)
      // With the averages a fifth of the way to the new prices (three
      // minutes on), it can go in.
      const partWay = Object.fromEntries(
        thin.map((a, i) => [a.id, a.prob + (thinAfter[i].prob - a.prob) / 5])
      )
      expect(lossShareOf(thinAfter, 100, partWay)).toBeLessThan(
        DRIZZLE_MAX_LOSS_SHARE
      )

      // The same bet on a market with 10,000 of liquidity barely moves it.
      const deep = answersOf(10_000)
      const deepAfter = afterBet(deep, 9, 1)
      expect(deepAfter[9].prob).toBeLessThan(0.02)
      expect(lossShareOf(deepAfter, 100, pricesOf(deep))).toBeLessThan(
        DRIZZLE_MAX_LOSS_SHARE
      )
    })

    it('is not held up by an ordinary bet on the favourite', () => {
      const answers = answersOf(1000)
      // 50 on the favourite takes it from 40% to about 46%.
      const after = afterBet(answers, 0, 50)
      expect(after[0].prob).toBeGreaterThan(0.45)
      expect(lossShareOf(after, 100, pricesOf(answers))).toBeLessThan(
        DRIZZLE_MAX_LOSS_SHARE
      )
      // 100 takes it past 50%, and waits.
      const further = afterBet(answers, 0, 100)
      expect(lossShareOf(further, 100, pricesOf(answers))).toBeGreaterThan(
        DRIZZLE_MAX_LOSS_SHARE
      )
    })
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
    expect(isSettledDeepening(Infinity, Infinity)).toBe(false)
    expect(isSettledDeepening(-Infinity, 10)).toBe(false)
    expect(isSettledDeepening(0, Infinity)).toBe(false)
  })
})

describe('the same price', () => {
  it('is the same to rounding, as a share of the price', () => {
    expect(isSamePrice(0.5, 0.5)).toBe(true)
    expect(isSamePrice(0.5, 0.5 * (1 + 1e-12))).toBe(true)
    expect(isSamePrice(1e-12, 1e-12 * (1 + 1e-12))).toBe(true)
    expect(isSamePrice(0.5, 0.5 * (1 + 1e-8))).toBe(false)
    expect(isSamePrice(1e-12, 2e-12)).toBe(false)
    expect(isSamePrice(0, 0)).toBe(true)
    expect(isSamePrice(NaN, NaN)).toBe(false)
    expect(isSamePrice(0.5, NaN)).toBe(false)
  })
})

describe('the prices liquidity going in is checked against', () => {
  const references = (probNow: number, moves: PriceMoves | undefined) =>
    getReferenceProbs({ probNow, moves, now: NOW })
  const CLOCK_SECONDS = DRIZZLE_CLOCK_ERROR_MS / 1000
  const LIFETIME_SECONDS = DRIZZLE_CHECK_LIFETIME_MS / 1000

  it('is the price now where it has not moved', () => {
    expect(references(0.37, undefined)).toEqual({
      probNow: 0.37,
      timeWeightedProb: 0.37,
      unbroken: true,
      referenceProbs: [0.37],
    })
  })

  it('is the average, give or take what the times of its moves being out could do', () => {
    const { unbroken, referenceProbs, timeWeightedProb } = references(
      0.6,
      oneMove(0.5, 0.6, 300)
    )
    expect(unbroken).toBe(true)
    expect(timeWeightedProb).toBeCloseTo((0.5 * 600 + 0.6 * 300) / 900, 12)
    // One move of 10 points, its time out by the clock error, and the window
    // moving on for as long as a check may take: that many seconds of 10
    // points, over the window.
    const slack = ((CLOCK_SECONDS + LIFETIME_SECONDS) * 0.1) / WINDOW_SECONDS
    expect(referenceProbs).toHaveLength(2)
    expect(referenceProbs[0]).toBeCloseTo(timeWeightedProb - slack, 12)
    expect(referenceProbs[1]).toBeCloseTo(timeWeightedProb + slack, 12)
    expect(slack).toBeLessThan(0.0005)
  })

  it("allows for the window opening when a young pool's making was stamped", () => {
    // A pool made at 50%, its making stamped a second late; a bet two seconds
    // early taking it to 75%; the check 30 seconds after it was made. The
    // window it is read over is 29 seconds long, and its average is 73.3%,
    // while the price over the pool's real 30 seconds averaged 70.8%.
    const now = 1_800_000_030_000
    const moves = {
      weightedSeconds: 0.5 * 2,
      coveredSeconds: 2,
      lastMoveTime: now - 27_000,
      lastProbAfter: 0.75,
      widestBreak: 0,
      hasTie: false,
      minProb: 0.5,
      maxProb: 0.75,
      totalMovement: 0.25,
      openedInWindow: true,
    }
    const read = getReferenceProbs({ probNow: 0.75, moves, now })
    expect(read.timeWeightedProb).toBeCloseTo((1 + 0.75 * 27) / 29, 9)
    const trueAverage = (0.5 * 5 + 0.75 * 25) / 30
    expect(read.referenceProbs[0]).toBeLessThan(trueAverage)
    // 100 into a pool of 1,000 YES and 3,000 NO would lose more than 0.5%
    // if the price went back to its real average: it waits.
    const before = { pool: { YES: 1000, NO: 3000 }, p: 0.5 }
    const after = deepened(before, 100)
    expect(
      getDeepeningLoss([{ before, after, referenceProbs: [trueAverage] }])
    ).toBeGreaterThan(0.5)
    expect(
      isSettledDeepening(
        getDeepeningLoss([
          { before, after, referenceProbs: read.referenceProbs },
        ]),
        100
      )
    ).toBe(false)
    // The same moves in a pool made before the window: no uncertainty about
    // when the window opened, so a narrower range.
    const old = getReferenceProbs({
      probNow: 0.75,
      moves: { ...moves, openedInWindow: false },
      now,
    })
    expect(old.referenceProbs[0]).toBeGreaterThan(read.referenceProbs[0])
  })

  it('stays inside the prices the window saw', () => {
    // A move made this instant: the average is still the old price, and no
    // price below it was seen.
    const { referenceProbs, timeWeightedProb } = references(
      0.6,
      oneMove(0.5, 0.6, 0)
    )
    expect(timeWeightedProb).toBeCloseTo(0.5, 12)
    expect(referenceProbs[0]).toBe(0.5)
    expect(referenceProbs[1]).toBeGreaterThan(0.5)
    expect(referenceProbs[1]).toBeLessThan(0.501)
  })

  it('widens to every price seen when the price was thrown back and forth all through the window', () => {
    // 40% to 60% and back every ten milliseconds or so, read in an order in
    // which the moves join up, with times that put nearly all of the window
    // at 60%. Times out by a couple of seconds could do that only with this
    // many moves, and with this many the average isn't relied on.
    const thrown = {
      weightedSeconds: 0.4 * 30 + 0.6 * (WINDOW_SECONDS - 30),
      coveredSeconds: WINDOW_SECONDS,
      lastMoveTime: NOW,
      lastProbAfter: 0.6,
      widestBreak: 0,
      hasTie: false,
      openedInWindow: false,
      minProb: 0.4,
      maxProb: 0.6,
      totalMovement: 0.2 * 2700,
    }
    const read = references(0.6, thrown)
    expect(read.unbroken).toBe(true)
    expect(read.timeWeightedProb).toBeGreaterThan(0.59)
    expect(read.referenceProbs).toEqual([0.4, 0.6])
    const before = poolAt(0.6)
    const after = deepened(before, 100)
    const loss = getDeepeningLoss([
      { before, after, referenceProbs: read.referenceProbs },
    ])
    expect(isSettledDeepening(loss, 100)).toBe(false)

    // An ordinary busy quarter of an hour, 200 moves of half a point: the
    // range is under half a point wide.
    const busy = {
      ...oneMove(0.5, 0.505, 450),
      totalMovement: 200 * 0.005,
      minProb: 0.49,
      maxProb: 0.51,
    }
    const [low, high] = references(0.505, busy).referenceProbs
    expect(high - low).toBeLessThan(0.005)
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
    // Rounding is not a break, as a share of the price.
    expect(
      references(0.6 * (1 + 5e-10), {
        ...oneMove(0.5, 0.6, 300),
        widestBreak: 5e-10,
      }).unbroken
    ).toBe(true)
    // A millionth at a price of 1% is a hundredth of it, and is one.
    expect(references(0.01 + 1e-6, oneMove(0.012, 0.01, 300)).unbroken).toBe(
      false
    )
    // Two moves at the same time are read either way round.
    expect(
      references(0.6, { ...oneMove(0.5, 0.6, 300), hasTie: true })
    ).toMatchObject({ unbroken: false, referenceProbs: [0.5, 0.6] })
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
      widestBreak: 0.49 / 0.99,
      hasTie: false,
      openedInWindow: false,
      minProb: 0.5,
      maxProb: 0.99,
      totalMovement: 3 * 0.49,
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
