import { mapValues, sum, sumBy } from 'lodash'
import {
  addCpmmMultiLiquidityAnswersSumToOneV2,
  canDeployCpmmMulti2Liquidity,
  getCpmmLiquidityPoolWeights,
  getLiquidityWithdrawalCap,
  getLiquidityWithdrawalShares,
  withdrawalKeepsProviderShares,
  cpmmMulti2SumToOneCreationPools,
  getCpmmMulti2SumToOneRemovalLimit,
  getCpmmProbability,
  MINIMUM_LIQUIDITY,
  removeCpmmMulti2SumToOneLiquidity,
} from './calculate-cpmm'
import { MAX_CPMM_PROB } from './contract'

type Pools = {
  [answerId: string]: { pool: { YES: number; NO: number }; p: number }
}

// The market a linked cpmm-multi-2 creation opens at these odds.
const created = (probs: number[], ante: number): Pools =>
  Object.fromEntries(
    cpmmMulti2SumToOneCreationPools(probs, ante).map((x, i) => [
      'a' + i,
      { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
    ])
  )

// What the pools pay their providers if the market resolves to these weights
// (one answer at 1, or a split summing to 1).
const payout = (pools: Pools, weights: { [answerId: string]: number }) =>
  sum(
    Object.entries(pools).map(([id, { pool }]) => {
      const w = weights[id] ?? 0
      return w * pool.YES + (1 - w) * pool.NO
    })
  )
const outcomes = (pools: Pools) => {
  const ids = Object.keys(pools)
  const split = Object.fromEntries(ids.map((id, i) => [id, i + 1]))
  const total = sum(Object.values(split))
  return [...ids.map((id) => ({ [id]: 1 })), mapValues(split, (w) => w / total)]
}
const probs = (pools: Pools) =>
  mapValues(pools, ({ pool, p }) => getCpmmProbability(pool, p))

// A seeded generator, so a failure can be reproduced.
const rng = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed / 2147483648
}

const expectRemoval = (pools: Pools, amount: number) => {
  const result = removeCpmmMulti2SumToOneLiquidity(pools, amount)
  const after = result.newPoolsByAnswer
  if (!after) throw new Error(result.error)
  // Every price is where it was.
  const before = probs(pools)
  for (const [id, prob] of Object.entries(probs(after)))
    expect(prob).toBeCloseTo(before[id], 9)
  // Every outcome pays the providers exactly `amount` less.
  for (const weights of outcomes(pools))
    expect(payout(pools, weights) - payout(after, weights)).toBeCloseTo(
      amount,
      6
    )
  // Every pool side is above the floor.
  for (const { pool } of Object.values(after)) {
    expect(pool.YES).toBeGreaterThanOrEqual(MINIMUM_LIQUIDITY * (1 - 1e-9))
    expect(pool.NO).toBeGreaterThanOrEqual(MINIMUM_LIQUIDITY * (1 - 1e-9))
  }
  return after
}

describe('removeCpmmMulti2SumToOneLiquidity', () => {
  it('shrinks an untraded market to the one opened with what is left', () => {
    const odds = [0.5, 0.3, 0.2]
    const after = expectRemoval(created(odds, 10000), 9000)
    const expected = created(odds, 1000)
    for (const [id, { pool, p }] of Object.entries(after)) {
      expect(pool.YES).toBeCloseTo(expected[id].pool.YES, 6)
      expect(pool.NO).toBeCloseTo(expected[id].pool.NO, 6)
      expect(p).toBeCloseTo(expected[id].p, 9)
    }
  })

  it.each([
    [[0.5, 0.5]],
    [[0.62, 0.38]],
    [[0.45, 0.28, 0.27]],
    [[0.7, 0.2, 0.1]],
  ])('undoes a liquidity add at the same prices (%j)', (odds) => {
    const before = created(odds, 1000)
    const added = mapValues(
      addCpmmMultiLiquidityAnswersSumToOneV2(before, 9000),
      ({ pool, p }) => ({ pool, p })
    )
    const after = expectRemoval(added, 9000)
    for (const [id, { pool, p }] of Object.entries(after)) {
      expect(pool.YES).toBeCloseTo(before[id].pool.YES, 6)
      expect(pool.NO).toBeCloseTo(before[id].pool.NO, 6)
      expect(p).toBeCloseTo(before[id].p, 9)
    }
  })

  it('takes the same amount off every outcome of a traded market, leaving the extra where the pools pay more', () => {
    // Pools after trading: the providers would be paid least if a0 wins.
    const pools: Pools = {
      a0: { pool: { YES: 2600, NO: 6200 }, p: 0.71 },
      a1: { pool: { YES: 5400, NO: 2100 }, p: 0.3 },
      a2: { pool: { YES: 6100, NO: 1900 }, p: 0.24 },
    }
    const worst = Math.min(...outcomes(pools).map((w) => payout(pools, w)))
    expect(worst).toBeCloseTo(2600 - 6200 + 6200 + 2100 + 1900, 9)
    const after = expectRemoval(pools, 5000)
    // The worst outcome shrinks in proportion; the others keep their extra.
    expect(payout(after, { a0: 1 })).toBeCloseTo(worst - 5000, 6)
    expect(payout(after, { a2: 1 })).toBeCloseTo(
      payout(pools, { a2: 1 }) - 5000,
      6
    )
    // a0's pool is what the worst outcome pays out of: it keeps its p.
    expect(after.a0.p).toBeCloseTo(pools.a0.p, 12)
    // Nothing comes out past the worst outcome.
    expect(removeCpmmMulti2SumToOneLiquidity(pools, worst).error).toBe(
      'Remaining liquidity too low'
    )
  })

  it('refuses what would leave the worst outcome unfunded, or a side below the floor, and changes nothing', () => {
    const pools = created([0.5, 0.3, 0.2], 10000)
    const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
    expect(limit).toBeGreaterThan(9000)
    expect(limit).toBeLessThan(10000)
    expectRemoval(pools, limit)
    expect(removeCpmmMulti2SumToOneLiquidity(pools, limit * 1.0001).error).toBe(
      'Remaining liquidity too low'
    )
    expect(removeCpmmMulti2SumToOneLiquidity(pools, 10000).error).toBe(
      'Remaining liquidity too low'
    )
    expect(removeCpmmMulti2SumToOneLiquidity(pools, 1e9).error).toBe(
      'Remaining liquidity too low'
    )
    for (const bad of [0, -1, NaN, Infinity])
      expect(removeCpmmMulti2SumToOneLiquidity(pools, bad).error).toBeTruthy()
  })

  it('refuses pools already below the floor, a single answer, and invalid pools', () => {
    const thin: Pools = {
      a0: { pool: { YES: 90, NO: 500 }, p: 0.5 },
      a1: { pool: { YES: 500, NO: 400 }, p: 0.5 },
    }
    expect(getCpmmMulti2SumToOneRemovalLimit(thin)).toBe(0)
    expect(removeCpmmMulti2SumToOneLiquidity(thin, 10).error).toBeTruthy()
    const one: Pools = { a0: { pool: { YES: 500, NO: 500 }, p: 0.5 } }
    expect(getCpmmMulti2SumToOneRemovalLimit(one)).toBe(0)
    expect(removeCpmmMulti2SumToOneLiquidity(one, 10).error).toBeTruthy()
    const nan: Pools = {
      a0: { pool: { YES: NaN, NO: 500 }, p: 0.5 },
      a1: { pool: { YES: 500, NO: 500 }, p: 0.5 },
    }
    expect(getCpmmMulti2SumToOneRemovalLimit(nan)).toBe(0)
    expect(removeCpmmMulti2SumToOneLiquidity(nan, 10).error).toBeTruthy()
  })

  it('keeps an answer p inside 1%-99% where it would rise past it', () => {
    // a1, at 90%, pays the providers far more than a0 does: withdrawing
    // raises its p, already at 98%. It stops a1's p at 99% (λ = 0.6), well
    // before the floors (λ = 0.2).
    const pools: Pools = {
      a0: { pool: { YES: 500, NO: 3000 }, p: 50 / 2750 },
      a1: { pool: { YES: 6000, NO: 1000 }, p: 5400 / 5500 },
    }
    expect(probs(pools).a1).toBeCloseTo(0.9, 12)
    expect(probs(pools).a0).toBeCloseTo(0.1, 12)
    const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
    // (1 − 0.6) × 1,500, and a hair more: the removal allows p 1e-9 over 99%.
    expect(limit).toBeGreaterThan(600 - 1e-6)
    expect(limit).toBeLessThan(600 * (1 + 1e-6))
    const after = expectRemoval(pools, limit)
    expect(after.a1.p).toBeLessThanOrEqual(MAX_CPMM_PROB + 1e-9)
    expect(removeCpmmMulti2SumToOneLiquidity(pools, limit * 1.01).error).toBe(
      'Remaining liquidity too low at these prices'
    )
  })

  it('holds for random markets: up to the limit it goes through and keeps every price and outcome; past it, it is refused', () => {
    const random = rng(4102)
    let checked = 0
    for (let trial = 0; trial < 400; trial++) {
      const n = 2 + Math.floor(random() * 5)
      // Random positive pools and p: any is a state a cpmm-multi-2 market
      // can be in once traded (the price is what p and the pool give).
      const pools: Pools = {}
      for (let i = 0; i < n; i++)
        pools['a' + i] = {
          pool: { YES: 150 + random() * 20000, NO: 150 + random() * 20000 },
          p: 0.02 + random() * 0.96,
        }
      const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
      expect(Number.isFinite(limit)).toBe(true)
      expect(limit).toBeGreaterThanOrEqual(0)
      const worst = Math.min(...outcomes(pools).map((w) => payout(pools, w)))
      expect(limit).toBeLessThan(Math.max(worst, 0) + 1e-9)
      if (limit <= 1) continue
      for (const fraction of [0.1, 0.5, 0.9, 1])
        expectRemoval(pools, limit * fraction)
      expect(
        removeCpmmMulti2SumToOneLiquidity(pools, limit * 1.001 + 1e-6).error
      ).toBeTruthy()
      checked++
    }
    // Most draws leave something to withdraw.
    expect(checked).toBeGreaterThan(200)
  })

  it('takes nothing out of pools too large to take the amount off exactly', () => {
    // A pool of 2^54 shares can't lose half a share: the pools would keep
    // what is paid out.
    const huge: Pools = {
      a0: { pool: { YES: 2 ** 54, NO: 2 ** 54 }, p: 0.5 },
      a1: { pool: { YES: 2 ** 54, NO: 2 ** 54 }, p: 0.5 },
    }
    expect(removeCpmmMulti2SumToOneLiquidity(huge, 1).error).toBe(
      'The pools are too large to withdraw from exactly'
    )
    // Nor a large amount, which they would give up only to within Ṁ64.
    expect(removeCpmmMulti2SumToOneLiquidity(huge, 8000002).error).toBe(
      'The pools are too large to withdraw from exactly'
    )
    // Reserves whose sum overflows.
    const overflowing: Pools = {
      a0: { pool: { YES: 1e308, NO: 1e308 }, p: 0.5 },
      a1: { pool: { YES: 1e308, NO: 1e308 }, p: 0.5 },
    }
    expect(
      removeCpmmMulti2SumToOneLiquidity(overflowing, 100).error
    ).toBeTruthy()
    expect(getCpmmMulti2SumToOneRemovalLimit(overflowing)).toBe(0)
    // Whatever the limit says can be withdrawn can be, and nothing past it.
    for (const pools of [huge, overflowing]) {
      const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
      expect(Number.isFinite(limit)).toBe(true)
      if (limit > 0)
        expect(
          removeCpmmMulti2SumToOneLiquidity(pools, limit).error
        ).toBeUndefined()
    }
  })

  it('advertises only what it will take out of very lopsided pools', () => {
    // ΣN + min c would lose digits here; the limit is what the removal takes.
    const lopsided: Pools = {
      a0: { pool: { YES: 100.0075, NO: 3e7 }, p: 0.5 },
      a1: { pool: { YES: 3e7, NO: 100.0075 }, p: 0.5 },
    }
    const limit = getCpmmMulti2SumToOneRemovalLimit(lopsided)
    expect(limit).toBeGreaterThan(0)
    expect(
      removeCpmmMulti2SumToOneLiquidity(lopsided, limit).error
    ).toBeUndefined()
    const cents = Math.floor(limit * 100) / 100
    expect(cents).toBe(0.01)
    expect(
      removeCpmmMulti2SumToOneLiquidity(lopsided, cents).error
    ).toBeUndefined()
    // Sides of 1e12 can't be trusted to the Ṁ0.0001: nothing comes out.
    const far: Pools = {
      a0: { pool: { YES: 1000.009999, NO: 1e12 }, p: 0.5 },
      a1: { pool: { YES: 1e12, NO: 1000.009999 }, p: 0.5 },
    }
    expect(getCpmmMulti2SumToOneRemovalLimit(far)).toBe(0)
    expect(removeCpmmMulti2SumToOneLiquidity(far, 1000).error).toBe(
      'The pools are too large to withdraw from exactly'
    )
  })

  it('finds the most even when an answer sits right at 99%', () => {
    // A strict 99% in the limit used to say Ṁ0.00 here.
    const pools: Pools = {
      a0: { pool: { YES: 1000001, NO: 1000000 }, p: 0.99 },
      a1: { pool: { YES: 1000000, NO: 1000001 }, p: 0.01 },
    }
    const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
    expect(limit).toBeGreaterThan(10000)
    expectRemoval(pools, 10000)
    expectRemoval(pools, limit)
  })

  it('handles the cases from the second review: cents beside a floor, cancellation in the bounds, extreme p', () => {
    // 100 balanced answers at 1,000,000 shares and p = 0.01: cents come out.
    const balanced = (n: number): Pools =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          'a' + i,
          { pool: { YES: 1e6, NO: 1e6 }, p: 0.01 },
        ])
      )
    expectRemoval(balanced(100), 0.01)
    expectRemoval(balanced(100), 0.02)
    // One answer just above the floor: the most is a few cents, and the
    // cent figure named for it goes through.
    const nearFloor = balanced(99)
    nearFloor.z = { pool: { YES: 100.000000025, NO: 100.000000025 }, p: 0.01 }
    const limit = getCpmmMulti2SumToOneRemovalLimit(nearFloor)
    const cents = Math.floor(limit * 100) / 100
    expect(cents).toBeGreaterThan(0)
    expectRemoval(nearFloor, cents)
    // Bounds that cancel to nothing in floating point used to make the limit
    // 0 while Ṁ1,000 went through.
    const cancelling: Pools = {
      a: { pool: { YES: 1100.02, NO: 1000.01 }, p: 0.01153224561029927 },
      b: { pool: { YES: 2100.11, NO: 2000.1 }, p: 0.99 },
    }
    expect(getCpmmMulti2SumToOneRemovalLimit(cancelling)).toBeGreaterThan(1000)
    expectRemoval(cancelling, 1000)
    // A p a hair under 1 beside pools of 1e21 shares: refused outright.
    const extreme: Pools = {
      a: {
        pool: { YES: 4.45856363109679e20, NO: 1000 },
        p: 1 - Number.EPSILON,
      },
      b: { pool: { YES: 1e21, NO: 1e21 }, p: 0.99 },
    }
    expect(removeCpmmMulti2SumToOneLiquidity(extreme, 1e13).error).toBe(
      'The pools are too large to withdraw from exactly'
    )
  })

  it('takes cents out of a large many-answer market', () => {
    const pools: Pools = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [
        'a' + i,
        { pool: { YES: 1e6, NO: 1e6 / 99 }, p: 0.5 },
      ])
    )
    expectRemoval(pools, 0.01)
  })

  it('leaves answers at exactly 1% deepenable', () => {
    // 100 answers at 1% each: re-solving p could put every price a few ulps
    // under 1%, and adds and the drizzle would stop deepening the market.
    const pools = created(Array(100).fill(0.01), 100000)
    expect(canDeployCpmmMulti2Liquidity(pools)).toBe(true)
    const after = expectRemoval(pools, 1)
    expect(canDeployCpmmMulti2Liquidity(after)).toBe(true)
    for (const prob of Object.values(probs(after)))
      expect(prob).toBeGreaterThanOrEqual(0.01)
  })

  it('advertises only withdrawable amounts for random pools of every scale', () => {
    const random = rng(4275)
    for (let trial = 0; trial < 300; trial++) {
      const n = 2 + Math.floor(random() * 6)
      const pools: Pools = {}
      for (let i = 0; i < n; i++) {
        const scale = 10 ** (2 + random() * 10) // 1e2 to 1e12 shares
        pools['a' + i] = {
          pool: {
            YES: 100 + random() * scale,
            NO: 100 + random() * scale,
          },
          p: 0.01 + random() * 0.98,
        }
      }
      const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
      expect(Number.isFinite(limit)).toBe(true)
      if (!(limit > 0)) continue
      expect(
        removeCpmmMulti2SumToOneLiquidity(pools, limit).error
      ).toBeUndefined()
      const cents = Math.floor(limit * 100) / 100
      if (cents > 0)
        expect(
          removeCpmmMulti2SumToOneLiquidity(pools, cents).error
        ).toBeUndefined()
    }
  })

  it('keeps every provider payout when the providers are paid by weight', () => {
    // A provider holding a share w of the pools gets w·amount now and w of
    // what the pools then pay: the same as before, whichever way it resolves.
    const pools = created([0.4, 0.35, 0.25], 10000)
    const after = expectRemoval(pools, 6000)
    const w = 0.3
    for (const weights of outcomes(pools))
      expect(w * 6000 + w * payout(after, weights)).toBeCloseTo(
        w * payout(pools, weights),
        6
      )
    expect(sumBy(Object.values(after), (a) => a.pool.NO)).toBeCloseTo(
      0.4 * sumBy(Object.values(pools), (a) => a.pool.NO),
      6
    )
  })
})

describe('withdrawalKeepsProviderShares', () => {
  const lp = (userId: string, amount: number, id: string) => ({
    id,
    userId,
    amount,
    contractId: 'm',
    createdTime: 0,
  })
  const permutations = <T>(xs: T[]): T[][] =>
    xs.length <= 1
      ? [xs]
      : xs.flatMap((x, i) =>
          permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [
            x,
            ...p,
          ])
        )

  it('refuses what would leave providers rounding errors, in whatever order the rows are read', () => {
    const rows = [
      lp('alice', 1000, 'a1'),
      lp('alice', 0.1, 'a2'),
      lp('bob', 1000, 'b1'),
      lp('bob', 0.1, 'b2'),
    ]
    for (const order of permutations(rows))
      expect(withdrawalKeepsProviderShares(order, 2000.1999999999998)).toBe(
        false
      )
  })

  it('refuses the near-total withdrawal from the second review in every row order', () => {
    const rows = [
      lp('alice', 1000.1, 'a1'),
      lp('alice', 2000.2, 'a2'),
      lp('bob', 1000.1, 'b1'),
      lp('bob', 2000.2, 'b2'),
    ]
    for (const order of permutations(rows))
      expect(withdrawalKeepsProviderShares(order, 6000.599999999999)).toBe(
        false
      )
  })

  it('allows up to its cap, under which shares come out the same however the rows are summed', () => {
    const rows = [
      lp('alice', 3000, 'a1'),
      lp('alice', -1200, 'a2'),
      lp('bob', 7000, 'b1'),
      lp('bob', 0.1, 'b2'),
    ]
    const cap = getLiquidityWithdrawalCap(rows)
    expect(cap).toBeGreaterThan(8000)
    expect(cap).toBeLessThan(8800.1)
    expect(withdrawalKeepsProviderShares(rows, cap)).toBe(true)
    expect(withdrawalKeepsProviderShares(rows, cap * 1.0001)).toBe(false)
    const weightsOf = (order: typeof rows, amount: number) => {
      const shares = getLiquidityWithdrawalShares(order, amount)
      return getCpmmLiquidityPoolWeights([
        ...order,
        ...Object.entries(shares).map(([id, s]) => lp(id, -s, 'w-' + id)),
      ])
    }
    const before = getCpmmLiquidityPoolWeights(rows)
    for (const order of permutations(rows)) {
      const after = weightsOf(order, cap)
      for (const id of ['alice', 'bob'])
        expect(after[id]).toBeCloseTo(before[id], 9)
    }
  })
})
