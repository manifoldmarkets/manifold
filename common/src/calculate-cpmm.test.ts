import { mapValues, sum, sumBy } from 'lodash'
import { Answer } from './answer'
import { LimitBet } from './bet'
import {
  addCpmmLiquidity,
  addCpmmLiquidityFixedP,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  addCpmmMultiLiquidityToAnswersIndependentlyV2,
  calculateAmountToBuyShares,
  calculateCpmmAmountToBuyShares,
  calculateCpmmAmountToBuySharesFixedP,
  calculateCpmmPurchase,
  calculateCpmmSale,
  calculateCpmmShares,
  computeFills,
  CPMM_ARBITRAGE_ERROR_PREFIX,
  cpmmMulti2SumToOnePools,
  CpmmState,
  getCpmmOutcomeProbabilityAfterBet,
  getCpmmProbability,
  isCpmmDegenerateStateError,
  isDeepenableProb,
  isDrainedPool,
  removeCpmmLiquidity,
} from './calculate-cpmm'
import { MarketContract } from './contract'
import { noFees } from './fees'
import { binarySearch } from './util/algos'

describe('CPMM Calculations', () => {
  describe('getCpmmProbability', () => {
    it('should return 0.5 for equal pool values', () => {
      const pool = { YES: 100, NO: 100 }
      const p = 0.5
      expect(getCpmmProbability(pool, p)).toBeCloseTo(0.5)
    })

    it('should return correct probability for 1 : 3', () => {
      const pool = { YES: 150, NO: 50 }
      const p = 0.5
      expect(getCpmmProbability(pool, p)).toBeCloseTo(0.25)
    })

    it('probability should be between 0 and 1', () => {
      const testCases = [
        { pool: { YES: 1000000, NO: 1 }, p: 0.5 },
        { pool: { YES: 1, NO: 1000000 }, p: 0.5 },
        { pool: { YES: 1, NO: 100 }, p: 0.000001 },
        { pool: { YES: 1, NO: 100 }, p: 0.999999 },
      ]

      testCases.forEach(({ pool, p }) => {
        const prob = getCpmmProbability(pool, p)
        expect(prob).toBeGreaterThan(0)
        expect(prob).toBeLessThan(1)
      })
    })
  })

  describe('calculateCpmmShares', () => {
    it('should return 0 shares for 0 bet amount', () => {
      const pool = { YES: 100, NO: 100 }
      const p = 0.5
      const betAmount = 0
      const betChoice = 'YES'
      expect(calculateCpmmShares(pool, p, betAmount, betChoice)).toBe(0)
    })

    it('should return positive shares for YES bet', () => {
      const pool = { YES: 100, NO: 100 }
      const p = 0.5
      const betAmount = 10
      const betChoice = 'YES'
      const shares = calculateCpmmShares(pool, p, betAmount, betChoice)
      expect(shares).toBeGreaterThan(0)
    })

    it('should return positive shares for NO bet', () => {
      const pool = { YES: 100, NO: 100 }
      const p = 0.5
      const betAmount = 10
      const betChoice = 'NO'
      const shares = calculateCpmmShares(pool, p, betAmount, betChoice)
      expect(shares).toBeGreaterThan(0)
    })
  })

  describe('calculateCpmmPurchase', () => {
    const initialState: CpmmState = {
      pool: { YES: 100, NO: 100 },
      p: 0.5,
      collectedFees: noFees,
    }

    it('should maintain constant product after bet with p = 0.5', () => {
      const { newPool } = calculateCpmmPurchase(initialState, 10, 'YES')
      const initialProduct = initialState.pool.YES * initialState.pool.NO
      const newProduct = newPool.YES * newPool.NO
      expect(newProduct).toBeCloseTo(initialProduct, 5)
    })
  })

  describe('getCpmmOutcomeProbabilityAfterBet', () => {
    const initialState: CpmmState = {
      pool: { YES: 100, NO: 100 },
      p: 0.5,
      collectedFees: noFees,
    }

    it('should increase YES probability after YES bet', () => {
      const newProb = getCpmmOutcomeProbabilityAfterBet(initialState, 'YES', 10)
      expect(newProb).toBeGreaterThan(0.5)
    })

    it('should increase NO probability after NO bet', () => {
      const newProb = getCpmmOutcomeProbabilityAfterBet(initialState, 'NO', 10)
      expect(newProb).toBeGreaterThan(0.5)
    })

    it('should not change probability for 0 bet amount', () => {
      const newProb = getCpmmOutcomeProbabilityAfterBet(initialState, 'YES', 0)
      expect(newProb).toBeCloseTo(0.5)
    })
  })

  describe('addCpmmLiquidity', () => {
    it('should increase liquidity correctly', () => {
      const pool = { YES: 100, NO: 100 }
      const p = 0.5
      const amount = 10

      const { newPool, liquidity } = addCpmmLiquidity(pool, p, amount)

      expect(newPool.YES).toBe(110)
      expect(newPool.NO).toBe(110)
      expect(liquidity).toBeGreaterThan(0)
    })

    it('should maintain probability after adding liquidity', () => {
      const pool = { YES: 150, NO: 50 }
      const p = 0.5
      const amount = 20

      const initialProb = getCpmmProbability(pool, p)
      const { newPool, newP } = addCpmmLiquidity(pool, p, amount)
      const newProb = getCpmmProbability(newPool, newP)

      expect(newProb).toBeCloseTo(initialProb, 5)
    })

    it('should not change if state if 0 liquidity is added', () => {
      const pool = { YES: 100, NO: 100 }
      const p = 0.5
      const amount = 0

      const { newPool, newP } = addCpmmLiquidity(pool, p, amount)

      expect(newPool.YES).toBeCloseTo(pool.YES, 5)
      expect(newPool.NO).toBeCloseTo(pool.NO, 5)
      expect(newP).toBeCloseTo(p, 5)
    })
  })

  describe('removeCpmmLiquidity', () => {
    const initialPool = { YES: 100, NO: 100 }
    const initialP = 0.5
    const amount = 10

    it('should not change the probability when removing liquidity', () => {
      const initialProb = getCpmmProbability(initialPool, initialP)
      const { newPool, newP } = removeCpmmLiquidity(
        initialPool,
        initialP,
        amount
      )
      const finalProb = getCpmmProbability(newPool, newP)

      expect(finalProb).toBeCloseTo(initialProb, 5)
    })

    it('should result in the same state after adding then removing liquidity', () => {
      const { newPool: poolAfterAdd, newP: pAfterAdd } = addCpmmLiquidity(
        initialPool,
        initialP,
        amount
      )
      const { newPool: finalPool, newP: finalP } = removeCpmmLiquidity(
        poolAfterAdd,
        pAfterAdd,
        amount
      )

      expect(finalPool.YES).toBeCloseTo(initialPool.YES, 5)
      expect(finalPool.NO).toBeCloseTo(initialPool.NO, 5)
      expect(finalP).toBeCloseTo(initialP, 5)
    })

    it('should result in the same state after removing then adding liquidity', () => {
      const { newPool: poolAfterRemove, newP: pAfterRemove } =
        removeCpmmLiquidity(initialPool, initialP, amount)
      const { newPool: finalPool, newP: finalP } = addCpmmLiquidity(
        poolAfterRemove,
        pAfterRemove,
        amount
      )

      expect(finalPool.YES).toBeCloseTo(initialPool.YES, 5)
      expect(finalPool.NO).toBeCloseTo(initialPool.NO, 5)
      expect(finalP).toBeCloseTo(initialP, 5)
    })
  })

  describe('calculateCpmmAmountToBuySharesFixedP (general p, cpmm-multi-2)', () => {
    const residualFor = (
      { pool, p }: CpmmState,
      shares: number,
      outcome: 'YES' | 'NO'
    ) => {
      const [own, other, pOwn] =
        outcome === 'YES' ? [pool.YES, pool.NO, p] : [pool.NO, pool.YES, 1 - p]
      return (cost: number) =>
        cost - shares <= -own
          ? -Infinity
          : pOwn * Math.log1p((cost - shares) / own) +
            (1 - pOwn) * Math.log1p(cost / other)
    }

    // The loop's own tolerance: rounding in h's two terms at the root.
    const noiseFor = (
      { pool, p }: CpmmState,
      shares: number,
      outcome: 'YES' | 'NO'
    ) => {
      const [own, other, pOwn] =
        outcome === 'YES' ? [pool.YES, pool.NO, p] : [pool.NO, pool.YES, 1 - p]
      return (cost: number) =>
        8 *
        Number.EPSILON *
        (Math.abs(pOwn * Math.log1p((cost - shares) / own)) +
          Math.abs((1 - pOwn) * Math.log1p(cost / other)))
    }

    // Independent bisection on the production residual, all the way to
    // adjacent floats. A discontinuity can leave neither endpoint near zero.
    const bisectCost = (
      state: CpmmState,
      shares: number,
      outcome: 'YES' | 'NO'
    ) => {
      const own = state.pool[outcome]
      const other = state.pool[outcome === 'YES' ? 'NO' : 'YES']
      const residual = residualFor(state, shares, outcome)
      let lo = shares > 0 ? Math.max(0, shares - own) : Math.max(shares, -other)
      let hi = shares > 0 ? shares : 0
      for (let i = 0; i < 2048; i++) {
        const mid = lo + (hi - lo) / 2
        if (!(mid > lo && mid < hi)) return { lo, hi }
        if (residual(mid) < 0) lo = mid
        else hi = mid
      }
      throw new Error('Bisection did not reach adjacent floats')
    }

    // Base loop from 72d02ef9, before the nudge and residual convergence guard.
    const baseCost = (
      state: CpmmState,
      shares: number,
      outcome: 'YES' | 'NO'
    ) => {
      const { YES: y, NO: n } = state.pool
      if (shares === 0) return { cost: 0, iterations: 0, exhausted: false }
      const { p } = state
      const [own, other, pOwn] = outcome === 'YES' ? [y, n, p] : [n, y, 1 - p]
      let lo = shares > 0 ? Math.max(0, shares - own) : Math.max(shares, -other)
      let hi = shares > 0 ? shares : 0
      if (!(hi > lo)) return { cost: hi, iterations: 0, exhausted: false }
      const h = (a: number) =>
        pOwn * Math.log1p((a - shares) / own) +
        (1 - pOwn) * Math.log1p(a / other)
      const slope = (a: number) =>
        pOwn / (own + a - shares) + (1 - pOwn) / (other + a)
      const price = (pOwn * other) / ((1 - pOwn) * own + pOwn * other)
      let cost = shares * price
      if (!(cost > lo && cost < hi)) cost = lo + (hi - lo) / 2
      for (let i = 0; i < 100; i++) {
        const value = cost - shares <= -own ? -Infinity : h(cost)
        if (isNaN(value)) throw new Error('NaN in baseCost reference')
        if (value === 0) return { cost, iterations: i + 1, exhausted: false }
        if (value < 0) lo = cost
        else hi = cost
        let next = value === -Infinity ? NaN : cost - value / slope(cost)
        if (!(next > lo && next < hi)) next = lo + (hi - lo) / 2
        if (!(next > lo && next < hi))
          return { cost: hi, iterations: i + 1, exhausted: false }
        if (Math.abs(next - cost) <= 1e-15 * Math.abs(next))
          return { cost: next, iterations: i + 1, exhausted: false }
        cost = next
      }
      return { cost, iterations: 100, exhausted: true }
    }

    // Pre-fix loop from PR head 4aecfa37, with only return-value instrumentation.
    const prefixCost = (
      state: CpmmState,
      shares: number,
      outcome: 'YES' | 'NO'
    ) => {
      const { YES: y, NO: n } = state.pool
      if (shares === 0) return { cost: 0, iterations: 0, exhausted: false }
      const { p } = state
      const [own, other, pOwn] = outcome === 'YES' ? [y, n, p] : [n, y, 1 - p]
      let lo = shares > 0 ? Math.max(0, shares - own) : Math.max(shares, -other)
      let hi = shares > 0 ? shares : 0
      if (!(hi > lo)) return { cost: hi, iterations: 0, exhausted: false }
      const h = (a: number) =>
        pOwn * Math.log1p((a - shares) / own) +
        (1 - pOwn) * Math.log1p(a / other)
      const slope = (a: number) =>
        pOwn / (own + a - shares) + (1 - pOwn) / (other + a)
      const price = (pOwn * other) / ((1 - pOwn) * own + pOwn * other)
      let cost = shares * price
      if (!(cost > lo && cost < hi)) cost = lo + (hi - lo) / 2
      const residual = (a: number) => (a - shares <= -own ? -Infinity : h(a))
      const noise = (a: number) =>
        8 *
        Number.EPSILON *
        (Math.abs(pOwn * Math.log1p((a - shares) / own)) +
          Math.abs((1 - pOwn) * Math.log1p(a / other)))
      let value = residual(cost)
      for (let i = 0; i < 100; i++) {
        if (isNaN(value)) throw new Error('NaN in prefixCost reference')
        if (value === 0) return { cost, iterations: i + 1, exhausted: false }
        if (value < 0) lo = cost
        else hi = cost
        let next = value === -Infinity ? NaN : cost - value / slope(cost)
        if (next === cost)
          next = cost + (value < 0 ? 1 : -1) * Math.abs(cost) * Number.EPSILON
        if (!(next > lo && next < hi)) next = lo + (hi - lo) / 2
        if (!(next > lo && next < hi))
          return { cost: hi, iterations: i + 1, exhausted: false }
        const nextValue = residual(next)
        if (
          Math.abs(next - cost) <= 1e-15 * Math.abs(next) &&
          Math.abs(nextValue) <= noise(next)
        )
          return { cost: next, iterations: i + 1, exhausted: false }
        cost = next
        value = nextValue
      }
      return { cost, iterations: 100, exhausted: true }
    }

    // Fixed general-p loop, copied with return-value instrumentation only.
    const fixedCost = (
      state: CpmmState,
      shares: number,
      outcome: 'YES' | 'NO'
    ) => {
      const { YES: y, NO: n } = state.pool
      if (shares === 0) return { cost: 0, iterations: 0, exhausted: false }
      const { p } = state
      const [own, other, pOwn] = outcome === 'YES' ? [y, n, p] : [n, y, 1 - p]
      let lo = shares > 0 ? Math.max(0, shares - own) : Math.max(shares, -other)
      let hi = shares > 0 ? shares : 0
      if (!(hi > lo)) return { cost: hi, iterations: 0, exhausted: false }
      const h = (a: number) =>
        pOwn * Math.log1p((a - shares) / own) +
        (1 - pOwn) * Math.log1p(a / other)
      const slope = (a: number) =>
        pOwn / (own + a - shares) + (1 - pOwn) / (other + a)
      const price = (pOwn * other) / ((1 - pOwn) * own + pOwn * other)
      let cost = shares * price
      if (!(cost > lo && cost < hi)) cost = lo + (hi - lo) / 2
      const residual = (a: number) => (a - shares <= -own ? -Infinity : h(a))
      const noise = (a: number) =>
        8 *
        Number.EPSILON *
        (Math.abs(pOwn * Math.log1p((a - shares) / own)) +
          Math.abs((1 - pOwn) * Math.log1p(a / other)))
      let value = residual(cost)
      for (let i = 0; i < 100; i++) {
        if (isNaN(value)) throw new Error('NaN in fixedCost reference')
        if (value === 0) return { cost, iterations: i + 1, exhausted: false }
        if (value < 0) lo = cost
        else hi = cost
        const derivative = slope(cost)
        let next = value === -Infinity ? NaN : cost - value / derivative
        const nudged = next === cost && Number.isFinite(derivative)
        if (nudged)
          next = cost + (value < 0 ? 1 : -1) * Math.abs(cost) * Number.EPSILON
        if (!(next > lo && next < hi)) next = lo + (hi - lo) / 2
        if (!(next > lo && next < hi))
          return { cost: hi, iterations: i + 1, exhausted: false }
        let nextValue = residual(next)
        if (
          nudged &&
          nextValue < 0 === value < 0 &&
          !(Math.abs(nextValue) <= noise(next))
        ) {
          next = lo + (hi - lo) / 2
          if (!(next > lo && next < hi))
            return { cost: hi, iterations: i + 1, exhausted: false }
          nextValue = residual(next)
        }
        if (
          Number.isFinite(nextValue) &&
          Math.abs(next - cost) <= 1e-15 * Math.abs(next) &&
          Math.abs(nextValue) <= noise(next)
        )
          return { cost: next, iterations: i + 1, exhausted: false }
        cost = next
        value = nextValue
      }
      return { cost, iterations: 100, exhausted: true }
    }

    const ulpsBetweenPositive = (a: number, b: number) => {
      const view = new DataView(new ArrayBuffer(8))
      view.setFloat64(0, a)
      const aBits = view.getBigUint64(0)
      view.setFloat64(0, b)
      const bBits = view.getBigUint64(0)
      return aBits > bBits ? aBits - bBits : bBits - aBits
    }

    const ulpsFromBracket = (
      cost: number,
      { lo, hi }: { lo: number; hi: number }
    ) => {
      const fromLo = ulpsBetweenPositive(cost, lo)
      const fromHi = ulpsBetweenPositive(cost, hi)
      return fromLo < fromHi ? fromLo : fromHi
    }

    it("prices a share count below the pool's float resolution at 0", () => {
      const state = {
        pool: { YES: 3434.500000000031, NO: 6869.687037407544 },
        p: 1e-4,
        collectedFees: noFees,
      }
      for (const shares of [1e-22, 1e-322]) {
        const amount = calculateCpmmAmountToBuySharesFixedP(
          state,
          shares,
          'YES'
        )
        expect(amount).toBeGreaterThanOrEqual(0)
        expect(amount).toBeLessThan(1e-12)
      }
      const drained = { ...state, pool: { YES: 100, NO: 0 } }
      expect(calculateCpmmAmountToBuySharesFixedP(drained, -1, 'YES')).toBe(0)
    })

    it('buys and sells the shares asked for at an extreme price', () => {
      // A favourite knocked down to about 4e-12: a share costs about that much,
      // a sliver of any linear bracket around the cost.
      const pool = { YES: 22892, NO: 2.6362e-9 }
      const p = 0.9705
      for (const shares of [2, 500, -1e-3]) {
        const amount = calculateCpmmAmountToBuySharesFixedP(
          { pool, p, collectedFees: noFees },
          shares,
          'YES'
        )
        // The shares that amount buys, in log1p form: exact to a few ulps of
        // the shares themselves.
        const exact =
          amount -
          pool.YES * Math.expm1(((p - 1) / p) * Math.log1p(amount / pool.NO))
        expect(Math.abs(exact - shares)).toBeLessThan(1e-12 * Math.abs(shares))
        // The trade itself goes through the forward map, which rounds to a few
        // ulps of the 22,892 side: up to 5 here, depending on Node's `**`.
        const traded = calculateCpmmShares(pool, p, amount, 'YES')
        expect(Math.abs(traded - shares)).toBeLessThan(
          1e-9 * Math.abs(shares) + 16 * Number.EPSILON * pool.YES
        )
      }
    })

    // The shares -> cost direction is transcendental for p != 0.5; the function
    // inverts the (general-p) forward map calculateCpmmShares by bisection. These
    // tests pin that inverse: cross-language anchors from the Python oracle
    // (manifold/amm_core.cost_for_shares, GP3), a self-validating round-trip against
    // calculateCpmmShares, and a check that the p=0.5 closed form is unchanged.
    it('matches the general-p Python oracle (amm_core.cost_for_shares)', () => {
      const cases = [
        {
          pool: { YES: 100, NO: 50 },
          p: 0.7,
          shares: 20,
          outcome: 'YES' as const,
          cost: 11.5061941179877,
        },
        {
          pool: { YES: 100, NO: 50 },
          p: 0.7,
          shares: 20,
          outcome: 'NO' as const,
          cost: 10.016299628032943,
        },
        {
          pool: { YES: 80, NO: 120 },
          p: 0.3,
          shares: 35,
          outcome: 'YES' as const,
          cost: 15.379495592014415,
        },
        {
          pool: { YES: 200, NO: 100 },
          p: 0.9,
          shares: 10,
          outcome: 'NO' as const,
          cost: 1.8886896107765505,
        },
      ]
      for (const { pool, p, shares, outcome, cost } of cases) {
        const state: CpmmState = { pool, p, collectedFees: noFees }
        expect(
          calculateCpmmAmountToBuySharesFixedP(state, shares, outcome)
        ).toBeCloseTo(cost, 6)
      }
    })

    it('round-trips against calculateCpmmShares for general p (invert ∘ forward = id)', () => {
      const ps = [0.3, 0.5, 0.7, 0.9]
      const pools = [
        { YES: 100, NO: 100 },
        { YES: 100, NO: 50 },
        { YES: 30, NO: 200 },
      ]
      const amounts = [1, 10, 50, 200]
      for (const p of ps)
        for (const pool of pools)
          for (const outcome of ['YES', 'NO'] as const)
            for (const amount of amounts) {
              const shares = calculateCpmmShares(pool, p, amount, outcome)
              const state: CpmmState = { pool, p, collectedFees: noFees }
              const recovered = calculateCpmmAmountToBuySharesFixedP(
                state,
                shares,
                outcome
              )
              expect(recovered).toBeCloseTo(amount, 4)
            }
    })

    it('finishes Newton where its first step is small only because h is steep', () => {
      // A sale of NO from a NO side below an ulp of the shares: the start
      // point, shares at the current price, is within an ulp of the bracket's
      // low end, where the slope is pOwn over that ulp. The first step is
      // below the step tolerance while h is still about -0.04, so measuring
      // the step alone returned a cost 2.5e-12 short of the root (360 ulps).
      const state: CpmmState = {
        pool: { YES: 713.6883575561092, NO: 9.046462526111048e-16 },
        p: 0.99,
        collectedFees: noFees,
      }
      const shares = -55.078061312182925
      const cost = calculateCpmmAmountToBuySharesFixedP(state, shares, 'NO')
      expect(Math.abs(cost - -55.07806131218036)).toBeLessThan(1e-13)
      // The invariant holds across the trade to within rounding of its terms:
      // the root, not a point short of it.
      const { YES, NO } = state.pool
      const h =
        (1 - state.p) * Math.log1p((cost - shares) / NO) +
        state.p * Math.log1p(cost / YES)
      expect(Math.abs(h)).toBeLessThan(1e-3)
      // And no float nearer the low end does as well: the cost is the least
      // that covers the shares, as a bracket closed to adjacent floats gives.
      const lower = cost - Math.abs(cost) * Number.EPSILON * 4
      expect(
        (1 - state.p) * Math.log1p((lower - shares) / NO) +
          state.p * Math.log1p(lower / YES)
      ).toBeLessThan(0)
    })

    it.each([
      {
        pool: { YES: 536870912, NO: 0.00000536870912 },
        p: 0.01,
        shares: 536870912,
        outcome: 'YES' as const,
      },
      {
        pool: { YES: 0.00000536870912, NO: 536870912 },
        p: 0.99,
        shares: 536870912,
        outcome: 'NO' as const,
      },
    ])(
      'bisects an infinite Newton slope for $outcome',
      ({ pool, p, shares, outcome }) => {
        const state: CpmmState = { pool, p, collectedFees: noFees }
        const cost = calculateCpmmAmountToBuySharesFixedP(
          state,
          shares,
          outcome
        )
        const bracket = bisectCost(state, shares, outcome)
        expect(ulpsBetweenPositive(bracket.lo, bracket.hi)).toBe(1n)
        expect(ulpsFromBracket(cost, bracket)).toBeLessThanOrEqual(4n)
        expect(
          ulpsBetweenPositive(cost, baseCost(state, shares, outcome).cost)
        ).toBeLessThanOrEqual(4n)
        expect(fixedCost(state, shares, outcome).cost).toBe(cost)
        expect(
          Math.abs(calculateCpmmShares(pool, p, cost, outcome) / shares - 1)
        ).toBeLessThan(1e-6)
      }
    )

    it.each(['YES', 'NO'] as const)(
      'closes the bracket at the 1024-share rounding boundary for %s',
      (outcome) => {
        const own = 1024
        const shares = own
        const p = outcome === 'YES' ? 0.01 : 0.99
        const pOwn = outcome === 'YES' ? p : 1 - p
        const ulp = own * Number.EPSILON
        const targetStart = (3 * ulp) / 8
        // Invert shares * price to place the start strictly between ulp/4 and
        // ulp/2: h is finite here, but own + cost - shares rounds to zero.
        const other =
          (targetStart * (1 - pOwn) * own) / (pOwn * (shares - targetStart))
        const state: CpmmState = {
          pool:
            outcome === 'YES'
              ? { YES: own, NO: other }
              : { YES: other, NO: own },
          p,
          collectedFees: noFees,
        }
        const start =
          shares * ((pOwn * other) / ((1 - pOwn) * own + pOwn * other))
        expect(start).toBeGreaterThan(ulp / 4)
        expect(start).toBeLessThan(ulp / 2)
        const previous = prefixCost(state, shares, outcome)
        expect(previous.iterations).toBe(100)
        expect(previous.exhausted).toBe(true)
        expect(
          Math.abs(residualFor(state, shares, outcome)(previous.cost))
        ).toBeGreaterThan(1e-3)
        const cost = calculateCpmmAmountToBuySharesFixedP(
          state,
          shares,
          outcome
        )
        expect(
          ulpsFromBracket(cost, bisectCost(state, shares, outcome))
        ).toBeLessThanOrEqual(4n)
        const fixed = fixedCost(state, shares, outcome)
        expect(fixed.cost).toBe(cost)
        expect(fixed.iterations).toBeLessThan(100)
        expect(
          Math.abs(
            calculateCpmmShares(state.pool, state.p, cost, outcome) / shares - 1
          )
        ).toBeLessThan(1e-6)
      }
    )

    it('converges to the covering adjacent float when a Newton nudge stalls from above', () => {
      const state: CpmmState = {
        pool: { YES: 536870911, NO: 0.00000536870912 },
        p: 0.01,
        collectedFees: noFees,
      }
      const shares = 536870912
      const cost = calculateCpmmAmountToBuySharesFixedP(state, shares, 'YES')
      expect(
        ulpsFromBracket(cost, bisectCost(state, shares, 'YES'))
      ).toBeLessThanOrEqual(4n)
      const previous = prefixCost(state, shares, 'YES')
      const fixed = fixedCost(state, shares, 'YES')
      expect(previous.iterations).toBe(100)
      expect(previous.exhausted).toBe(true)
      expect(fixed.cost).toBe(cost)
      expect(fixed.iterations).toBeLessThan(100)
      expect(
        calculateCpmmShares(state.pool, state.p, cost, 'YES')
      ).toBeGreaterThanOrEqual(shares * (1 - 1e-9))
    })

    it('is never further from the root than before, and at it wherever it converges, across random states', () => {
      let seed = 4124
      const random = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return seed / 2 ** 32
      }
      const logUniform = () => 10 ** (-16 + 25 * random())
      const ps = [0.01, 0.3, 0.49, 0.51, 0.7, 0.99]
      // The root here is the float root of the loop's own residual, which the
      // same-residual bisection to adjacent floats also finds. Where cost -
      // shares cancels, h is quantized and that root can sit a few ulps off
      // either endpoint, so distances are measured to the nearer one.
      let checked = 0
      let convergedBefore = 0
      let differsFromPrefix = 0
      let maxPrefixUlps = 0n
      let prefixExhausted = 0
      let fixedExhausted = 0
      let maxFixedIterations = 0
      let maxBisectionUlps = 0n
      const failures: object[] = []
      const check = (
        state: CpmmState,
        shares: number,
        outcome: 'YES' | 'NO'
      ) => {
        checked++
        const residual = residualFor(state, shares, outcome)
        const cost = calculateCpmmAmountToBuySharesFixedP(
          state,
          shares,
          outcome
        )
        const previous = prefixCost(state, shares, outcome)
        const fixed = fixedCost(state, shares, outcome)
        const bracket = bisectCost(state, shares, outcome)
        const previousUlps = ulpsBetweenPositive(cost, previous.cost)
        const bisectionUlps = ulpsFromBracket(cost, bracket)
        const previousBisectionUlps = ulpsFromBracket(previous.cost, bracket)
        if (previousUlps > 4n) {
          differsFromPrefix++
          if (previousUlps > maxPrefixUlps) maxPrefixUlps = previousUlps
        }
        if (previous.exhausted) prefixExhausted++
        if (fixed.exhausted) fixedExhausted++
        maxFixedIterations = Math.max(maxFixedIterations, fixed.iterations)
        if (bisectionUlps > maxBisectionUlps) maxBisectionUlps = bisectionUlps
        const fail = (kind: string) =>
          failures.push({
            kind,
            state,
            shares,
            outcome,
            cost,
            fixed,
            previous,
            bracket,
            bisectionUlps: bisectionUlps.toString(),
            previousBisectionUlps: previousBisectionUlps.toString(),
            h: residual(cost),
            hPrevious: residual(previous.cost),
          })
        // The test copy is the production loop.
        if (fixed.cost !== cost) fail('copy differs from production')
        if (!Number.isFinite(cost)) fail('non-finite cost')
        if (ulpsBetweenPositive(bracket.lo, bracket.hi) !== 1n)
          fail('bisection bracket not adjacent')
        // Where the loop converged before, it still lands within rounding of
        // the same cost: the change only reaches cases that stalled.
        if (Math.abs(residual(previous.cost)) <= 1e-9) {
          convergedBefore++
          if (previousUlps > 4n) fail('moved a converged cost')
        }
        // Never further from the root than before.
        if (bisectionUlps > 4n && bisectionUlps > previousBisectionUlps)
          fail('further from the root than before')
        // And at the root wherever the iterations did not run out (the
        // pre-existing 100-step budget on sub-1e-12 prices aside): within
        // rounding of the bisection's adjacent floats, or h within rounding
        // of 0. Where h rounds to 0 over a stretch of floats, Newton stops at
        // the first it reaches and the bisection at the lowest.
        if (
          !fixed.exhausted &&
          bisectionUlps > 4n &&
          !(Math.abs(residual(cost)) <= noiseFor(state, shares, outcome)(cost))
        )
          fail('converged away from the root')
      }
      // 24,000 log-uniform cases, exercising both outcomes at every p.
      for (let i = 0; i < 2000; i++) {
        const pool = { YES: logUniform(), NO: logUniform() }
        for (const p of ps)
          for (const outcome of ['YES', 'NO'] as const) {
            const shares =
              10 ** (-16 + random() * (Math.log10(pool[outcome]) + 16))
            check({ pool, p, collectedFees: noFees }, shares, outcome)
          }
      }
      // Another 2,400 cases put shares exactly on a power-of-two own pool,
      // including the cancellation boundary that made the slope infinite.
      for (let i = 0; i < 200; i++) {
        const own = 2 ** (-53 + Math.floor(83 * random()))
        const other = logUniform()
        for (const p of ps)
          for (const outcome of ['YES', 'NO'] as const) {
            const pool =
              outcome === 'YES'
                ? { YES: own, NO: other }
                : { YES: other, NO: own }
            check({ pool, p, collectedFees: noFees }, own, outcome)
          }
      }
      expect(checked).toBe(26_400)
      expect(convergedBefore).toBeGreaterThan(20_000)
      expect(fixedExhausted).toBeLessThanOrEqual(prefixExhausted)
      console.log('CPMM solver scan', {
        cases: checked,
        convergedBefore,
        differsFromPrefixByMoreThan4Ulps: differsFromPrefix,
        maxPrefixUlpDifference: maxPrefixUlps.toString(),
        prefixExhausted100: prefixExhausted,
        fixedExhausted100: fixedExhausted,
        maxFixedIterations,
        maxBisectionUlpDistance: maxBisectionUlps.toString(),
      })
      const byKind: { [kind: string]: number } = {}
      for (const f of failures as { kind: string }[])
        byKind[f.kind] = (byKind[f.kind] ?? 0) + 1
      if (failures.length)
        console.log(
          'CPMM solver scan failures',
          byKind,
          JSON.stringify(failures.slice(0, 3), null, 1)
        )
      expect(byKind).toEqual({})
    })

    it('leaves the p = 0.5 closed form unchanged', () => {
      const pool = { YES: 120, NO: 80 }
      const shares = 25
      const state: CpmmState = { pool, p: 0.5, collectedFees: noFees }
      const closed =
        (shares -
          120 -
          80 +
          Math.sqrt(4 * 80 * shares + (120 + 80 - shares) ** 2)) /
        2
      expect(
        calculateCpmmAmountToBuySharesFixedP(state, shares, 'YES')
      ).toBeCloseTo(closed, 10)
    })
  })
})

// --- cpmm-multi-2: lossless whole-market liquidity add (2b.5) ------------------------------
// A valid v2 sum-to-one market is per-answer (pool, p) with Σ prob_i = 1. Balanced pools
// (Y = N = L) give prob_i = p_i, so any {p_i} that sums to 1 is a valid market. There is NO
// external p != 0.5 oracle (vendor v1 throws), so losslessness is validated by the invariants:
// each answer's probability is preserved exactly, Σ prob stays 1, k strictly increases, and
// nothing is discarded — versus v1's addCpmmLiquidityFixedP, which throws shares away on a
// skewed pool. At p = 0.5 v2 reduces to the v1 fixed-p add (the regression anchor).
describe('cpmm-multi-2 lossless liquidity add (addCpmmMultiLiquidityAnswersSumToOneV2)', () => {
  const market = (ps: number[], L = 100) =>
    Object.fromEntries(
      ps.map((p, i) => [`a${i}`, { pool: { YES: L, NO: L }, p }])
    )

  const probsOf = (byId: {
    [id: string]: { pool: { YES: number; NO: number }; p: number }
  }) => mapValues(byId, ({ pool, p }) => getCpmmProbability(pool, p))

  it('preserves every answer probability and Σ prob = 1 (lossless), deepening each pool', () => {
    for (const ps of [
      [0.5, 0.3, 0.2],
      [0.7, 0.2, 0.1],
      [0.9, 0.05, 0.05],
      [0.4, 0.3, 0.2, 0.1],
    ]) {
      const before = market(ps)
      const probsBefore = probsOf(before)
      const after = addCpmmMultiLiquidityAnswersSumToOneV2(before, 50)
      const probsAfter = probsOf(after)
      for (const id of Object.keys(before)) {
        // probability preserved exactly (the invariant), p floated to absorb the mana
        expect(probsAfter[id]).toBeCloseTo(probsBefore[id], 10)
        // pool deepened in BOTH reserves; positive k added; nothing discarded
        expect(after[id].liquidity).toBeGreaterThan(0)
        expect(after[id].pool.YES).toBeGreaterThan(before[id].pool.YES)
        expect(after[id].pool.NO).toBeGreaterThan(before[id].pool.NO)
      }
      expect(sum(Object.values(probsAfter))).toBeCloseTo(1, 10)
    }
  })

  it('at p = 0.5 reduces to the v1 fixed-p add (both reserves +amount, p stays 0.5, no discard)', () => {
    const before = market([0.5, 0.5]) // uniform 2-answer market, Σ prob = 1
    const after = addCpmmMultiLiquidityAnswersSumToOneV2(before, 50) // 25 per answer
    for (const id of Object.keys(before)) {
      const v1 = addCpmmLiquidityFixedP(before[id].pool, 25)
      expect(after[id].p).toBeCloseTo(0.5, 10)
      expect(after[id].pool.YES).toBeCloseTo(v1.newPool.YES, 8)
      expect(after[id].pool.NO).toBeCloseTo(v1.newPool.NO, 8)
      expect(v1.sharesThrownAway.YES).toBeCloseTo(0, 10)
      expect(v1.sharesThrownAway.NO).toBeCloseTo(0, 10)
    }
  })

  it('on a SKEWED pool v1 discards shares to hold prob; v2 keeps both reserves whole', () => {
    const skewed = { YES: 30, NO: 270 } // prob = 0.9
    const v1 = addCpmmLiquidityFixedP(skewed, 50)
    // v1 holds prob by topping up the deep side and DISCARDING the shallow side's excess
    expect(v1.sharesThrownAway.YES).toBeGreaterThan(0)
    // v2 injects the full amount into both reserves and floats p instead — nothing thrown away
    const v2 = addCpmmMultiLiquidityAnswersSumToOneV2(
      { only: { pool: skewed, p: 0.5 } },
      50
    ).only
    expect(v2.pool.YES).toBeCloseTo(skewed.YES + 50, 8)
    expect(v2.pool.NO).toBeCloseTo(skewed.NO + 50, 8)
    expect(getCpmmProbability(v2.pool, v2.p)).toBeCloseTo(
      getCpmmProbability(skewed, 0.5),
      10
    )
  })

  // GP17 — the whole-market add follows the √variance CREATION shape (not a flat equal-split):
  // it MERGES a Δ-ante √variance creation computed at the current probs, then re-prices each p.
  // proofs/liquidity_add_split.py is the reference; these lock the key consequences in jest.
  it('GP17: concentrates added depth in uncertain answers (NOT a flat equal-split)', () => {
    // Skewed 4-answer market at q = [.55,.25,.12,.08], created on the √variance manifold, then a
    // whole-market add. The added geometric depth Δk should be far from flat (uncertain answers get
    // much more) — the deliberate departure from the old amount/n equal-split.
    const q = [0.55, 0.25, 0.12, 0.08]
    const created = cpmmMulti2SumToOnePools(q, 1000)
    const before = Object.fromEntries(
      created.map((c, i) => [
        `a${i}`,
        { pool: { YES: c.poolYes, NO: c.poolNo }, p: c.p },
      ])
    )
    const after = addCpmmMultiLiquidityAnswersSumToOneV2(before, 500)
    const dk = Object.keys(before).map((id) => after[id].liquidity)
    // ratio of most-uncertain to least-uncertain added depth ≫ 1 (≈5; equal-split would be ≈1.17)
    expect(Math.max(...dk) / Math.min(...dk)).toBeGreaterThan(4)
    // every prob preserved + Σ = 1 still holds under the new shape
    const probsAfter = Object.keys(before).map((id) =>
      getCpmmProbability(after[id].pool, after[id].p)
    )
    q.forEach((qi, i) => expect(probsAfter[i]).toBeCloseTo(qi, 10))
    expect(sum(probsAfter)).toBeCloseTo(1, 10)
  })

  it('GP17: on an untraded market, add(Δ) == create(A+Δ) (homogeneity / scale)', () => {
    const q = [0.55, 0.25, 0.12, 0.08]
    const A = 1000
    const D = 500
    const base = cpmmMulti2SumToOnePools(q, A)
    const before = Object.fromEntries(
      base.map((c, i) => [
        `a${i}`,
        { pool: { YES: c.poolYes, NO: c.poolNo }, p: c.p },
      ])
    )
    const after = addCpmmMultiLiquidityAnswersSumToOneV2(before, D)
    const created = cpmmMulti2SumToOnePools(q, A + D)
    created.forEach((c, i) => {
      expect(after[`a${i}`].pool.YES).toBeCloseTo(c.poolYes, 6)
      expect(after[`a${i}`].pool.NO).toBeCloseTo(c.poolNo, 6)
      expect(after[`a${i}`].p).toBeCloseTo(c.p, 8)
    })
  })
})

describe('cpmm-multi-2 lossless liquidity add — INDEPENDENT / "Set" (addCpmmMultiLiquidityToAnswersIndependentlyV2)', () => {
  const market = (ps: number[], L = 100) =>
    Object.fromEntries(
      ps.map((p, i) => [`a${i}`, { pool: { YES: L, NO: L }, p }])
    )

  const probsOf = (byId: {
    [id: string]: { pool: { YES: number; NO: number }; p: number }
  }) => mapValues(byId, ({ pool, p }) => getCpmmProbability(pool, p))

  it('REGRESSION: a balanced Set answer with p != 0.5 keeps prob == p (NOT clobbered to 0.5)', () => {
    // The bug: the lossy fixed-p path recomputed prob as getCpmmProbability(newPool, 0.5) on the
    // balanced (Y=N) Set pool, writing 0.5 and overwriting the real probability p. The float-p add
    // must preserve prob == p exactly.
    for (const p of [0.6, 0.75, 0.9, 0.1, 0.5]) {
      const before = { only: { pool: { YES: 100, NO: 100 }, p } }
      const after = addCpmmMultiLiquidityToAnswersIndependentlyV2(
        before,
        40
      ).only
      expect(getCpmmProbability(after.pool, after.p)).toBeCloseTo(p, 10)
      // both reserves deepened, k added, nothing discarded
      expect(after.pool.YES).toBeGreaterThan(100)
      expect(after.pool.NO).toBeGreaterThan(100)
      expect(after.liquidity).toBeGreaterThan(0)
    }
  })

  it('preserves each independent answer probability — and they need NOT sum to 1', () => {
    // Independent answers are each their own binary CPMM: no Σ prob = 1 coupling.
    const before = market([0.8, 0.65, 0.3]) // Σ prob = 1.75, deliberately != 1
    const probsBefore = probsOf(before)
    const after = addCpmmMultiLiquidityToAnswersIndependentlyV2(before, 60)
    const probsAfter = probsOf(after)
    for (const id of Object.keys(before)) {
      expect(probsAfter[id]).toBeCloseTo(probsBefore[id], 10)
      expect(after[id].pool.YES).toBeGreaterThan(before[id].pool.YES)
      expect(after[id].pool.NO).toBeGreaterThan(before[id].pool.NO)
    }
    expect(sum(Object.values(probsAfter))).toBeCloseTo(1.75, 10)
  })

  it('gives every answer an equal share, holding it as pending where the answer is outside 1%-99%', () => {
    // Resolution credits each whole-market provider with amount / n of every
    // answer, so every answer must take exactly that, deepened or pending.
    const before = {
      a0: { pool: { YES: 100, NO: 100 }, p: 0.6 },
      a1: { pool: { YES: 100, NO: 100 }, p: 0.3 },
      a2: { pool: { YES: 1e6, NO: 1 }, p: 0.5 }, // ~0.0001%, can't be deepened
    }
    const after = addCpmmMultiLiquidityToAnswersIndependentlyV2(before, 90)
    expect(after.a2.pool).toEqual(before.a2.pool)
    expect(after.a2.p).toBe(before.a2.p)
    expect(after.a2.pendingSubsidy).toBe(30)
    for (const id of ['a0', 'a1'] as const) {
      expect(after[id].pendingSubsidy).toBe(0)
      // A balanced pool at p takes 30 into both reserves.
      expect(after[id].pool.YES).toBeCloseTo(130, 10)
      expect(after[id].pool.NO).toBeCloseTo(130, 10)
    }
  })

  it('at p = 0.5 on a balanced pool reduces to the v1 fixed-p add (no discard)', () => {
    const before = market([0.5, 0.5])
    const after = addCpmmMultiLiquidityToAnswersIndependentlyV2(before, 50) // 25 per answer
    for (const id of Object.keys(before)) {
      const v1 = addCpmmLiquidityFixedP(before[id].pool, 25)
      expect(after[id].p).toBeCloseTo(0.5, 10)
      expect(after[id].pool.YES).toBeCloseTo(v1.newPool.YES, 8)
      expect(after[id].pool.NO).toBeCloseTo(v1.newPool.NO, 8)
      expect(v1.sharesThrownAway.YES).toBeCloseTo(0, 10)
      expect(v1.sharesThrownAway.NO).toBeCloseTo(0, 10)
    }
  })
})

describe('degenerate pool states', () => {
  const state = (p: number) => ({
    pool: { YES: 100, NO: 100 },
    p,
    collectedFees: noFees,
  })

  it('fails on a NaN p the way it always has, for the diagnostics keyed on it', () => {
    expect(() =>
      calculateCpmmAmountToBuySharesFixedP(state(NaN), 10, 'YES')
    ).toThrow(CPMM_ARBITRAGE_ERROR_PREFIX + 'NaN')
  })

  it('deepens an answer only inside the 1%-99% band', () => {
    expect(isDeepenableProb(0.5)).toBe(true)
    expect(isDeepenableProb(0.01)).toBe(true)
    expect(isDeepenableProb(0.99)).toBe(true)
    expect(isDeepenableProb(0.004)).toBe(false)
    expect(isDeepenableProb(0.996)).toBe(false)
    expect(isDeepenableProb(NaN)).toBe(false)
  })

  it('calls a pool drained only when a side is gone or not a number', () => {
    expect(isDrainedPool({ YES: 100, NO: 0 })).toBe(true)
    expect(isDrainedPool({ YES: -1e-12, NO: 100 })).toBe(true)
    expect(isDrainedPool({ YES: NaN, NO: 100 })).toBe(true)
    expect(isDrainedPool({ YES: Infinity, NO: 100 })).toBe(true)
    // A cpmm-multi-2 long shot's NO side can be tiny and still fine.
    expect(isDrainedPool({ YES: 5000, NO: 0.0028 })).toBe(false)
  })

  it('keeps p on a drained pool only off p = 0.5', () => {
    const drained = { YES: 0, NO: 100 }
    expect(addCpmmLiquidity(drained, 0.8, 0).newP).toBe(0.8)
    // cpmm-multi-1's arbitrage reports the drained pool through this NaN.
    expect(addCpmmLiquidity(drained, 0.5, 0).newP).toBeNaN()
  })

  it('still prices a finite general p', () => {
    const amount = calculateCpmmAmountToBuySharesFixedP(state(0.3), 10, 'YES')
    expect(amount).toBeGreaterThan(0)
    expect(amount).toBeLessThan(10)
  })

  it('recognises both ways a degenerate state fails', () => {
    let nanP: unknown
    try {
      calculateCpmmAmountToBuySharesFixedP(state(NaN), 10, 'YES')
    } catch (e) {
      nanP = e
    }
    let nanSearch: unknown
    try {
      binarySearch(0, 1, () => NaN)
    } catch (e) {
      nanSearch = e
    }
    expect(isCpmmDegenerateStateError(nanP)).toBe(true)
    expect(isCpmmDegenerateStateError(nanSearch)).toBe(true)
    expect(isCpmmDegenerateStateError(new Error('something else'))).toBe(false)
    expect(isCpmmDegenerateStateError(undefined)).toBe(false)
  })
})

describe('pricing at extreme states', () => {
  it('stops filling a pool too degenerate to price instead of looping', () => {
    // A cpmm-multi-2 answer whose p was floated to 1e-12 (before liquidity adds
    // stopped deepening answers that close to 0%). Every fill toward the 99%
    // bound comes out a sliver short of it, so the fill loop never finished.
    const { takers, cpmmState } = computeFills(
      {
        pool: { YES: 28.493145893492805, NO: 123.01466405954169 },
        p: 1.0800949297938046e-12,
        collectedFees: noFees,
      },
      'YES',
      93.3484766886036,
      undefined,
      [],
      {},
      { max: 0.99, min: 0.01 },
      true
    )
    expect(takers.length).toBeLessThanOrEqual(100)
    expect(getCpmmProbability(cpmmState.pool, cpmmState.p)).toBeLessThan(0.99)
    expect(isDrainedPool(cpmmState.pool)).toBe(false)
  })

  it('leaves a lopsided pool a tiny positive side instead of rounding it to 0', () => {
    // A 95% favourite with p = 0.955 hit by a big NO purchase: its NO side
    // falls to about 4e-24 of its YES side, which side + amount - shares can't
    // represent.
    const state = {
      pool: { YES: 30.1711, NO: 15.3499 },
      p: 0.9547,
      collectedFees: noFees,
    }
    const { newPool } = calculateCpmmPurchase(state, 411.6, 'NO', true)
    expect(isDrainedPool(newPool)).toBe(false)
    const exact =
      15.3499 * Math.exp(-(0.9547 / (1 - 0.9547)) * Math.log1p(411.6 / 30.1711))
    expect(newPool.NO / exact).toBeCloseTo(1, 12)
  })

  it('computes cpmm-multi-1 pools exactly as before, however lopsided', () => {
    // At p = 0.5 the pool update is the subtraction it always was.
    const pool = { YES: 1000, NO: 1e-9 }
    const { newPool } = calculateCpmmPurchase(
      { pool, p: 0.5, collectedFees: noFees },
      1e6,
      'NO',
      true
    )
    const shares = calculateCpmmShares(pool, 0.5, 1e6, 'NO')
    expect(newPool.NO).toBe(1e-9 - shares + 1e6)
  })

  it('charges a mana a share for shares of a side below an ulp of them', () => {
    // A favourite ground down to 2e-18: its NO side is 4e-16, and NO is a
    // near-certain Ṁ1 a share. Pricing these at 0 let a sale elsewhere in the
    // market count shares it never bought, and pay the seller for them.
    const state = {
      pool: { YES: 4952.7484905759, NO: 3.598175308605255e-16 },
      p: 0.9689050277972809,
      collectedFees: noFees,
    }
    const cost = calculateCpmmAmountToBuySharesFixedP(state, 99.7, 'NO')
    expect(cost).toBe(99.7)
    const { shares } = calculateCpmmPurchase(state, cost, 'NO', true)
    expect(shares).toBeCloseTo(99.7, 12)
  })

  it('sells exactly the shares asked within an ulp of 100%', () => {
    // An answer at p = 0.037 bought up to 1 - 4e-15. Selling 0.0456 YES buys
    // 0.0456 NO for 2e-16, a sliver of any linear bracket; bisecting it found an
    // amount that bought a fifth more, and paid the seller for them.
    const state = {
      pool: { YES: 9.2754427869599e-15, NO: 60.76966773165374 },
      p: 0.03664829821400758,
      collectedFees: noFees,
    }
    const shares = 0.0455886479608074
    const { takers, saleValue, cpmmState } = calculateCpmmSale(
      state,
      shares,
      'YES',
      [],
      {}
    )
    const sold = -sum(takers.map((t) => t.shares))
    expect(sold / shares).toBeCloseTo(1, 12)
    // No more than a mana a share.
    expect(saleValue).toBeLessThanOrEqual(sold)
    // The pool pays out what the seller gained, whichever way it resolves.
    const { YES, NO } = cpmmState.pool
    expect(YES - state.pool.YES - shares + saleValue).toBeCloseTo(0, 12)
    expect(NO - state.pool.NO + saleValue).toBeCloseTo(0, 12)
  })
})

// An order has its orderAmount to spend, and has spent its amount. What a
// fill can take of it is what is left of that, within the maker's balance:
// never less than nothing, whatever the stored numbers say.
describe('matching a resting order by what it has left to spend', () => {
  // A pool at 50%.
  const state = (): CpmmState => ({
    pool: { YES: 1000, NO: 1000 },
    p: 0.5,
    collectedFees: noFees,
  })
  // A resting order that has spent `amount` of its `orderAmount`.
  const order = (
    id: string,
    outcome: 'YES' | 'NO',
    limitProb: number,
    orderAmount: number,
    amount: number
  ): LimitBet => ({
    id,
    userId: 'maker',
    contractId: 'c1',
    createdTime: 0,
    amount,
    loanAmount: 0,
    outcome,
    shares: amount / (outcome === 'YES' ? limitProb : 1 - limitProb),
    probBefore: 0.5,
    probAfter: 0.5,
    fees: noFees,
    isRedemption: false,
    orderAmount,
    limitProb,
    isFilled: false,
    isCancelled: false,
    fills: [],
  })
  // A taker of either outcome meets the orders of the other.
  const SIDES = [
    { taker: 'YES', maker: 'NO', further: 0.51 },
    { taker: 'NO', maker: 'YES', further: 0.49 },
  ] as const
  const BALANCES: [string, { [userId: string]: number }][] = [
    ['no cap on the maker', {}],
    ['a maker with 1000', { maker: 1000 }],
  ]
  const fill = (
    taker: 'YES' | 'NO',
    amount: number,
    orders: LimitBet[],
    balances: { [userId: string]: number },
    freeFees?: boolean
  ) =>
    computeFills(
      state(),
      taker,
      amount,
      undefined,
      orders,
      balances,
      undefined,
      freeFees
    )
  // Fills without the time they were made at.
  const sharesAndAmounts = (
    fills: { matchedBetId: string | null; shares: number; amount: number }[]
  ) =>
    fills.map(({ matchedBetId, shares, amount }) => ({
      matchedBetId,
      shares,
      amount,
    }))
  const expectPositive = (fills: { shares: number; amount: number }[]) => {
    for (const { shares, amount } of fills) {
      expect(Number.isFinite(shares)).toBe(true)
      expect(Number.isFinite(amount)).toBe(true)
      expect(shares).toBeGreaterThan(0)
      expect(amount).toBeGreaterThan(0)
    }
  }

  describe.each(SIDES)('a $taker taker', ({ taker, maker, further }) => {
    describe.each(BALANCES)('%s', (_name, balances) => {
      // The stored amount of an order can pass its orderAmount, and the order
      // stays open. 1 - 2 left to spend is not -1: it is nothing.
      it.each([
        ['filled past its amount', 2],
        ['with an amount that is not a number', NaN],
      ])('never matches an order %s', (_what, amount) => {
        const spent = order('spent', maker, 0.5, 1, amount)
        const result = fill(taker, 10, [spent], balances)

        expect(result.makers).toEqual([])
        expect(result.ordersToCancel).toEqual([])
        // The whole bet is filled by the pool, as if the order were not there.
        expectPositive(result.takers)
        expect(result.takers.every((t) => t.matchedBetId === null)).toBe(true)
        expect(sum(result.takers.map((t) => t.amount))).toBeCloseTo(10, 9)
        const without = fill(taker, 10, [], balances)
        expect(sharesAndAmounts(result.takers)).toEqual(
          sharesAndAmounts(without.takers)
        )
        expect(result.cpmmState.pool).toEqual(without.cpmmState.pool)
      })

      it('passes over an order with exactly nothing left, on to the next order and the pool', () => {
        const spent = order('spent', maker, 0.5, 5, 5)
        const live = order('live', maker, further, 5, 0)
        const result = fill(taker, 40, [spent, live], balances)

        expect(result.makers.map((m) => m.bet.id)).toEqual(['live'])
        expectPositive(result.makers)
        expectPositive(result.takers)
        // The pool up to the live order's price, the order, the pool again.
        expect(result.takers.map((t) => t.matchedBetId)).toEqual([
          null,
          'live',
          null,
        ])
        expect(sum(result.takers.map((t) => t.amount))).toBeCloseTo(40, 9)
        const without = fill(taker, 40, [live], balances)
        expect(sharesAndAmounts(result.takers)).toEqual(
          sharesAndAmounts(without.takers)
        )
        expect(result.cpmmState.pool).toEqual(without.cpmmState.pool)
      })
    })

    // An order of 10 with 4 spent has 6 left, at 0.5 a share for each side.
    it('fills a partly filled order as before, up to the taker’s amount', () => {
      const partly = order('partly', maker, 0.5, 10, 4)
      const result = fill(taker, 2, [partly], {}, true)

      expect(sharesAndAmounts(result.takers)).toEqual([
        { matchedBetId: 'partly', shares: 4, amount: 2 },
      ])
      expect(result.makers).toHaveLength(1)
      expect(result.makers[0]).toMatchObject({
        bet: partly,
        shares: 4,
        amount: 2,
      })
      expect(result.ordersToCancel).toEqual([])
    })

    it('fills a partly filled order as before, up to what it has left', () => {
      const partly = order('partly', maker, 0.5, 10, 4)
      const result = fill(taker, 10, [partly], { maker: 1000 }, true)

      expect(result.makers).toHaveLength(1)
      expect(result.makers[0]).toMatchObject({
        bet: partly,
        shares: 12,
        amount: 6,
      })
      expect(sharesAndAmounts(result.takers.slice(0, 1))).toEqual([
        { matchedBetId: 'partly', shares: 12, amount: 6 },
      ])
      // The other 4 from the pool.
      expect(result.takers.slice(1).map((t) => t.matchedBetId)).toEqual([null])
      expect(result.takers[1].amount).toBeCloseTo(4, 9)
      expect(result.ordersToCancel).toEqual([])
    })

    it('fills a partly filled order as before, up to the maker’s balance', () => {
      const partly = order('partly', maker, 0.5, 10, 4)
      const result = fill(taker, 10, [partly], { maker: 1.5 }, true)

      expect(result.makers).toHaveLength(1)
      expect(result.makers[0]).toMatchObject({
        bet: partly,
        shares: 3,
        amount: 1.5,
      })
      expect(sharesAndAmounts(result.takers.slice(0, 1))).toEqual([
        { matchedBetId: 'partly', shares: 3, amount: 1.5 },
      ])
      // The maker has nothing left, so the order is cancelled, as before.
      expect(result.ordersToCancel).toEqual([partly])
    })
  })
})

// The trade panel's "To win" box: the amount that buys a number of shares.
describe('calculateCpmmAmountToBuyShares', () => {
  const answerAt = (p?: number) =>
    ({
      id: 'a',
      contractId: 'c',
      poolYes: 100,
      poolNo: 100,
      ...(p === undefined ? {} : { p }),
    } as unknown as Answer)
  const contract = (
    mechanism: 'cpmm-multi-1' | 'cpmm-multi-2',
    shouldAnswersSumToOne = true
  ) =>
    ({
      mechanism,
      shouldAnswersSumToOne,
      collectedFees: noFees,
    } as unknown as MarketContract)
  // A NO order resting at 40% on an answer at 50%: a book left crossed (an
  // answer added the cpmm-multi-2 way can leave one). Its maker sells YES at
  // 40%, under the pool's price, for up to Ṁ90 of NO: 150 shares.
  const crossed: LimitBet = {
    id: 'order',
    userId: 'maker',
    contractId: 'c',
    answerId: 'a',
    createdTime: 1,
    amount: 0,
    loanAmount: 0,
    outcome: 'NO',
    shares: 0,
    probBefore: 0.5,
    probAfter: 0.5,
    fees: noFees,
    isRedemption: false,
    orderAmount: 90,
    limitProb: 0.4,
    isFilled: false,
    isCancelled: false,
    fills: [],
  } as LimitBet
  const balances = { maker: 1000 }
  const sharesFor = (answer: Answer, amount: number, orders: LimitBet[]) =>
    sumBy(
      computeFills(
        {
          pool: { YES: answer.poolYes, NO: answer.poolNo },
          p: answer.p ?? 0.5,
          collectedFees: noFees,
        },
        'YES',
        amount,
        undefined,
        orders,
        balances
      ).takers,
      (t) => t.shares
    )

  it.each([
    ['a crossed book', [crossed]],
    ['an empty book', []],
  ])(
    'gives a converted market (cpmm-multi-2, p = 0.5) what cpmm-multi-1 gives, on %s',
    (_, orders) => {
      for (const answer of [answerAt(), answerAt(0.5)]) {
        const answers = [answer, { ...answerAt(0.5), id: 'b' } as Answer]
        const v1 = calculateCpmmAmountToBuyShares(
          contract('cpmm-multi-1'),
          100,
          'YES',
          orders,
          balances,
          answer,
          answers
        )
        const v2 = calculateCpmmAmountToBuyShares(
          contract('cpmm-multi-2'),
          100,
          'YES',
          orders,
          balances,
          answer,
          answers
        )
        expect(v2).toBe(v1)
        expect(sharesFor(answer, v2, orders)).toBeCloseTo(100, 9)
      }
    }
  )

  it('buys 100 shares from the crossed order for Ṁ40, not Ṁ50', () => {
    const amount = calculateCpmmAmountToBuyShares(
      contract('cpmm-multi-2'),
      100,
      'YES',
      [crossed],
      balances,
      answerAt()
    )
    expect(amount).toBeCloseTo(40, 9)
  })

  it("keeps the general-p search on a market where another answer's p is off 0.5", () => {
    // A native cpmm-multi-2 market: this answer at p = 0.5, another not.
    const answer = answerAt()
    const other = { ...answerAt(0.25), id: 'b', poolNo: 300 } as Answer
    const amount = calculateCpmmAmountToBuyShares(
      contract('cpmm-multi-2'),
      100,
      'YES',
      [crossed],
      balances,
      answer,
      [answer, other]
    )
    expect(amount).toBe(
      calculateAmountToBuyShares(
        { pool: { YES: 100, NO: 100 }, p: 0.5, collectedFees: noFees },
        100,
        'YES',
        [crossed],
        balances
      )
    )
    expect(amount).toBeCloseTo(50, 6)
  })

  it("prices an independent market's answer on its own p, not a sibling's", () => {
    // Independent: the trade is priced on this answer alone, so a resolved
    // sibling at p = 0.25 doesn't move the box off the walk through the fills.
    const answer = answerAt()
    const sibling = { ...answerAt(0.25), id: 'b', poolNo: 300 } as Answer
    for (const mechanism of ['cpmm-multi-1', 'cpmm-multi-2'] as const) {
      const amount = calculateCpmmAmountToBuyShares(
        contract(mechanism, false),
        100,
        'YES',
        [crossed],
        balances,
        answer,
        [answer, sibling]
      )
      expect(amount).toBeCloseTo(40, 9)
      expect(sharesFor(answer, amount, [crossed])).toBeCloseTo(100, 9)
    }
  })

  it('keeps the general-p search for an answer whose p is off 0.5', () => {
    const answer = answerAt(0.3)
    const amount = calculateCpmmAmountToBuyShares(
      contract('cpmm-multi-2'),
      20,
      'YES',
      [],
      balances,
      answer
    )
    expect(amount).toBe(
      calculateAmountToBuyShares(
        {
          pool: { YES: answer.poolYes, NO: answer.poolNo },
          p: 0.3,
          collectedFees: noFees,
        },
        20,
        'YES',
        [],
        balances
      )
    )
    expect(sharesFor(answer, amount, [])).toBeCloseTo(20, 6)
  })
})
