import { groupBy, mapValues, sum, sumBy } from 'lodash'
import {
  addCpmmMultiLiquidityAnswersSumToOneV2,
  canDeployCpmmMulti2Liquidity,
  getCpmmLiquidityPoolWeights,
  getCpmmMulti2SumToOneMaxPayout,
  getLiquidityProvidersNetTotal,
  getCpmmMultiSumToOnePoolValue,
  getCpmmPoolValue,
  getCpmmPoolAtProb,
  getCpmmMultiSumToOneShareIssueValue,
  getLiquidityIssue,
  getCpmmPoolValueAtProb,
  getLiquiditySharesByUser,
  getLiquiditySharesGrant,
  getLiquiditySharesOffset,
  getLiquiditySharesTotal,
  getNewLiquidityShares,
  getLiquidityWithdrawalShares,
  LIQUIDITY_SHARE_MOVE_MAX_ERROR,
  LIQUIDITY_WITHDRAWAL_MAX_ERROR,
  liquiditySettlementRoundsExactly,
  cpmmMulti2SumToOneCreationPools,
  getCpmmMulti2SumToOneRemovalLimit,
  getCpmmProbability,
  MINIMUM_LIQUIDITY,
  removeCpmmMulti2SumToOneLiquidity,
} from './calculate-cpmm'
import { MAX_CPMM_PROB } from './contract'
import { Answer } from './answer'
import { LiquidityProvision } from './liquidity-provision'
import { getLiquidityWithdrawalShareShift } from './liquidity-withdrawal'
import { getMultiLiquidityPoolPayouts } from './payouts-fixed'
import { exactDecimalSum } from './util/math'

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

// A withdrawal of `amount` paid out by LP shares alone, from pools worth
// `value`, with nobody at a cap: each provider's part, and the row written
// for them, burning the same fraction of everyone's shares
// (getLiquidityWithdrawalPlan does this, and caps each part at its
// provider's net; liquidity-withdrawal-plan.test.ts covers the caps).
const uniformParts = (
  rows: LiquidityProvision[],
  amount: number,
  value: number
) => {
  const shares = getLiquiditySharesByUser(rows)
  const fraction = Math.min(1, amount / value)
  const valid = value > 0 && Number.isFinite(fraction) && fraction >= 0
  return Object.entries(getLiquidityWithdrawalShares(rows, amount)).map(
    ([userId, credit]) => ({
      userId,
      byShares: credit,
      capped: false,
      row: {
        amount: -credit,
        shares: -(valid ? (shares[userId] ?? 0) * fraction : NaN),
      },
    })
  )
}
const getLiquidityWithdrawalBurns = (
  rows: LiquidityProvision[],
  amount: number,
  value: number
) =>
  Object.fromEntries(
    uniformParts(rows, amount, value).map((p) => [p.userId, -p.row.shares])
  )
// Whether such a withdrawal keeps every provider's share of what is left,
// as the plan's share check has it.
const withdrawalKeepsProviderShares = (
  rows: LiquidityProvision[],
  amount: number,
  value: number,
  maxPayout: number,
  settlementScale = maxPayout
) =>
  liquiditySettlementRoundsExactly(maxPayout, settlementScale) &&
  getLiquidityWithdrawalShareShift(
    rows,
    uniformParts(rows, amount, value),
    value
  ) *
    maxPayout <=
    LIQUIDITY_SHARE_MOVE_MAX_ERROR
// Whether it leaves every provider's net at 0 or more, exactly.
const withdrawalKeepsProviderNets = (
  rows: LiquidityProvision[],
  amount: number
) => {
  const rowsByUser = groupBy(rows, 'userId')
  return Object.entries(getLiquidityWithdrawalShares(rows, amount)).every(
    ([userId, share]) =>
      exactDecimalSum([
        ...(rowsByUser[userId] ?? []).map((l) => l.amount),
        -share,
      ]) >= 0
  )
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

// Every double is an integer multiple of 2^-1074: this is that integer, so
// that what the pools as stored give up can be added up exactly.
const exact = (x: number) => {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x)
  const bits = view.getBigUint64(0)
  const exponent = Number((bits >> 52n) & 0x7ffn)
  const fraction = bits & ((1n << 52n) - 1n)
  const mantissa = exponent === 0 ? fraction : fraction | (1n << 52n)
  const scaled = mantissa << BigInt(Math.max(exponent, 1) - 1)
  return bits >> 63n ? -scaled : scaled
}
// The most, over the outcomes (each answer winning), by which what the pools
// as stored give up differs from the amount, in exact arithmetic.
const exactRemovalError = (before: Pools, after: Pools, amount: number) => {
  const ids = Object.keys(before)
  const noTaken = (id: string) =>
    exact(before[id].pool.NO) - exact(after[id].pool.NO)
  const allNo = ids.reduce((total, id) => total + noTaken(id), 0n)
  let most = 0n
  for (const id of ids) {
    const taken =
      allNo -
      noTaken(id) +
      exact(before[id].pool.YES) -
      exact(after[id].pool.YES)
    const error = taken - exact(amount)
    const size = error < 0n ? -error : error
    if (size > most) most = size
  }
  return most
}
// The pools' part of the bound: a quarter of it.
const MAX_ERROR = exact(LIQUIDITY_WITHDRAWAL_MAX_ERROR / 4)
const uniform = (n: number, YES: number, NO: number, p: number): Pools =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => ['a' + i, { pool: { YES, NO }, p }])
  )
// Every amount up to the limit goes through, giving up the amount to within
// the bound in exact arithmetic, and a little past it doesn't.
const expectAcceptedUpTo = (pools: Pools, limit: number, steps = 200) => {
  expect(limit).toBeGreaterThan(0)
  for (let k = 1; k <= steps; k++) {
    const amount = k === steps ? limit : (limit * k) / steps
    const result = removeCpmmMulti2SumToOneLiquidity(pools, amount)
    if (!result.newPoolsByAnswer)
      throw new Error(`${amount} of ${limit}: ${result.error}`)
    expect(
      exactRemovalError(pools, result.newPoolsByAnswer, amount) <= MAX_ERROR
    ).toBe(true)
  }
  expect(
    removeCpmmMulti2SumToOneLiquidity(pools, limit * 1.001 + 1e-6).error
  ).toBeTruthy()
}

describe('removeCpmmMulti2SumToOneLiquidity, third review', () => {
  it('takes every amount up to the most out of 100 answers at 1% with 10,000.1 shares a side', () => {
    // 800000.01 was refused while 989019.99 went through, and the limit
    // came out at 812182.60.
    const pools = uniform(100, 10000.1, 10000.1, 0.01)
    const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
    // The floor: (1 − δ)·10000.1 ≥ 100 with P = 1,000,010.
    expect(limit).toBeGreaterThan(990009.99)
    expect(limit).toBeLessThan(990010.0001)
    expectRemoval(pools, 800000.01)
    expectRemoval(pools, 989019.99)
    expectAcceptedUpTo(pools, limit)
  })

  it('names the most of 150 answers at 1%, and every cent below it goes through', () => {
    // The handler named Ṁ0.00 here although Ṁ1 went through.
    const NO = 856091.1
    const pools = uniform(150, (NO * 149) / 99, NO, 0.01)
    const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
    // The floor on the NO sides: P·(1 − 100/NO), P = YES + 149·NO.
    const worst = (NO * 149) / 99 + 149 * NO
    expect(limit).toBeCloseTo(worst * (1 - 100 / NO), 0)
    const cents = Math.floor(limit * 100) / 100
    for (const amount of [1, cents, cents - 0.01, cents - 0.02, cents - 0.03])
      expectRemoval(pools, amount)
    expectAcceptedUpTo(pools, limit)
  })

  it('takes the amounts the second reviewer found refused, and finds the most they hid', () => {
    // 3e6 shares a side: 298,279,838.91 was refused, the cents beside it not.
    const deep = uniform(100, 3e6, 3e6, 0.01)
    for (const amount of [298279838.9, 298279838.91, 298279838.92])
      expectRemoval(deep, amount)
    // 168,010 a side: the limit came out at 16,667,691.28 although
    // 16,774,209 went through.
    const pools = uniform(100, 168010, 168010, 0.01)
    const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
    expect(limit).toBeGreaterThan(16790999.99)
    expectRemoval(pools, 16774209)
    expectAcceptedUpTo(pools, limit)
  })

  it('gives up the amount to within the bound in exact arithmetic where it over-credited', () => {
    // Over-credited Ṁ0.000132 against a bound of Ṁ0.0001.
    const pools = uniform(150, 353790577.27089024, 235068907.04575926, 0.01)
    const amount = 34322410248.04
    const result = removeCpmmMulti2SumToOneLiquidity(pools, amount)
    if (result.newPoolsByAnswer)
      expect(
        exactRemovalError(pools, result.newPoolsByAnswer, amount) <= MAX_ERROR
      ).toBe(true)
    else
      expect(result.error).toBe(
        'The pools are too large to withdraw from exactly'
      )
    const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
    if (limit > 0) expectAcceptedUpTo(pools, limit, 50)
  })

  it('takes every amount up to the limit, within the bound, for random markets of 2 to 150 answers', () => {
    const random = rng(4276)
    let checked = 0
    for (let trial = 0; trial < 120; trial++) {
      const n = 2 + Math.floor(random() * 149)
      // Random probabilities that sum to one and pools from 200 to 3e6
      // shares a side, at every p an answer can have.
      const weights = Array.from({ length: n }, () => 0.05 + random())
      const total = sum(weights)
      const pools: Pools = {}
      let valid = true
      for (let i = 0; i < n && valid; i++) {
        const prob = weights[i] / total
        valid = false
        for (let t = 0; t < 50 && !valid; t++) {
          const NO = 200 + random() * 10 ** (2 + random() * 4.5)
          const YES = NO * 10 ** (random() * 4 - 1)
          // The p that gives this probability (pForProbability).
          const p = (prob * YES) / (prob * YES + (1 - prob) * NO)
          if (YES >= 200 && YES <= 3e6 && p >= 0.01 && p <= 0.99) {
            pools['a' + i] = { pool: { YES, NO }, p }
            valid = true
          }
        }
      }
      if (!valid) continue
      const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
      if (!(limit > 0.01)) continue
      expectAcceptedUpTo(pools, limit, 20)
      expectRemoval(pools, 0.01)
      checked++
    }
    expect(checked).toBeGreaterThan(40)
  })

  it('stays within the bound in exact arithmetic for random pools of every scale', () => {
    const random = rng(4277)
    for (let trial = 0; trial < 300; trial++) {
      const n = 2 + Math.floor(random() * 6)
      const pools: Pools = {}
      for (let i = 0; i < n; i++) {
        const scale = 10 ** (2 + random() * 10) // 1e2 to 1e12 shares
        pools['a' + i] = {
          pool: { YES: 100 + random() * scale, NO: 100 + random() * scale },
          p: 0.01 + random() * 0.98,
        }
      }
      const limit = getCpmmMulti2SumToOneRemovalLimit(pools)
      if (!(limit > 0)) continue
      for (const amount of [limit, limit / 3, Math.floor(limit * 100) / 100]) {
        if (!(amount > 0)) continue
        const result = removeCpmmMulti2SumToOneLiquidity(pools, amount)
        if (!result.newPoolsByAnswer) throw new Error(result.error)
        expect(
          exactRemovalError(pools, result.newPoolsByAnswer, amount) <= MAX_ERROR
        ).toBe(true)
      }
    }
  })

  it('pays out at most the best outcome', () => {
    const pools = created([0.5, 0.3, 0.2], 1000)
    const best = Math.max(...outcomes(pools).map((w) => payout(pools, w)))
    expect(getCpmmMulti2SumToOneMaxPayout(pools)).toBeCloseTo(best, 9)
  })
})

describe('provider shares through a withdrawal', () => {
  type Row = {
    id: string
    userId: string
    amount: number
    contractId: string
    createdTime: number
    shares?: number
  }
  const lp = (
    userId: string,
    amount: number,
    id: string,
    shares?: number
  ): Row => ({
    id,
    userId,
    amount,
    contractId: 'm',
    createdTime: 0,
    ...(shares === undefined ? {} : { shares }),
  })
  const shuffle = <T>(xs: T[], random: () => number) => {
    const ys = [...xs]
    for (let i = ys.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1))
      const t = ys[i]
      ys[i] = ys[j]
      ys[j] = t
    }
    return ys
  }
  // The rows once a withdrawal of `amount`, from pools worth `value`, has
  // taken each provider's share off their net and burned the same fraction
  // of their shares.
  const withdrawn = (rows: Row[], amount: number, value: number) => {
    const burns = getLiquidityWithdrawalBurns(rows, amount, value)
    return [
      ...rows,
      ...Object.entries(getLiquidityWithdrawalShares(rows, amount)).map(
        ([id, share]) => lp(id, -share, 'w-' + id, -burns[id])
      ),
    ]
  }
  // If the pools pay `payout` in some outcome, every provider's share of
  // what they then pay (payout − amount), read in any order, plus what the
  // withdrawal gave them, is what their share of `payout` was.
  const expectPayoutsKept = (
    rows: Row[],
    amount: number,
    payout: number,
    value: number,
    random: () => number
  ) => {
    const before = getCpmmLiquidityPoolWeights(rows)
    const shares = getLiquidityWithdrawalShares(rows, amount)
    const after = withdrawn(rows, amount, value)
    for (let t = 0; t < 10; t++) {
      const weights = getCpmmLiquidityPoolWeights(shuffle(after, random))
      for (const id of Object.keys({ ...before, ...weights })) {
        const now = (weights[id] ?? 0) * (payout - amount) + (shares[id] ?? 0)
        expect(Math.abs(now - (before[id] ?? 0) * payout)).toBeLessThanOrEqual(
          LIQUIDITY_WITHDRAWAL_MAX_ERROR
        )
      }
    }
  }
  // Bob's rows come to about 2.3e-9: 0 added up in one order, more in
  // another (the first reviewer's).
  const bob = [
    lp('bob', 1e6, 'b0'),
    ...Array.from({ length: 100 }, (_, i) => lp('bob', 0.1, 'b' + (i + 1))),
    lp('bob', -1000009.9999999977, 'bw'),
  ]
  // The second reviewer's: 1,000,000, 0.2 and -1,000,000.2.
  const carol = [
    lp('carol', 1e6, 'c0'),
    lp('carol', 0.2, 'c1'),
    lp('carol', -1000000.2, 'cw'),
  ]

  it('are worked out the same in whatever order the rows are read', () => {
    const random = rng(1)
    for (const rows of [
      [lp('alice', 100, 'a'), ...bob],
      [lp('alice', 100, 'a'), ...carol],
    ]) {
      const weights = getCpmmLiquidityPoolWeights(rows)
      // Bob's rows come to 2.3e-9 as decimals; Carol's to nothing.
      expect(Object.keys(weights).sort()).toEqual(
        rows.length > 10 ? ['alice', 'bob'] : ['alice']
      )
      expect(getCpmmLiquidityPoolWeights([...rows].reverse())).toEqual(weights)
      for (let t = 0; t < 50; t++)
        expect(getCpmmLiquidityPoolWeights(shuffle(rows, random))).toEqual(
          weights
        )
      expect(getLiquidityProvidersNetTotal(shuffle(rows, random))).toBe(
        getLiquidityProvidersNetTotal(rows)
      )
    }
  })

  it('count rows that come to nothing as decimals as nothing, whatever they round to', () => {
    // Alice's 1,000 and -1,000, and Bob's ten 0.1s and a -1, which as doubles
    // come to 5.6e-17: the pools went to Bob instead of to Alice, the first
    // provider, as they would with both at 0 (the second reviewer's).
    const random = rng(5)
    const rows = [
      lp('alice', 1000, 'a1'),
      lp('alice', -1000, 'a2'),
      ...Array.from({ length: 10 }, (_, i) => lp('bob', 0.1, 'b' + i)),
      lp('bob', -1, 'bw'),
    ].map((row, i) => ({ ...row, createdTime: i }))
    expect(getCpmmLiquidityPoolWeights(rows)).toEqual({ alice: 1 })
    for (let t = 0; t < 20; t++)
      expect(getCpmmLiquidityPoolWeights(shuffle(rows, random))).toEqual({
        alice: 1,
      })
    expect(getLiquidityProvidersNetTotal(rows)).toBe(0)
    // 0.1 + 0.2 - 0.3, which comes to 5.6e-17 added one by one.
    expect(
      getLiquidityProvidersNetTotal([
        lp('c', 0.1, 'c1'),
        lp('c', 0.2, 'c2'),
        lp('c', -0.3, 'c3'),
      ])
    ).toBe(0)
  })

  it('keep a real remainder however small, which doubles would round to within their error', () => {
    // Bob's 1,000 and -999.9999999999999 come to 1e-13 as decimals, and he
    // is the only provider with anything left: he is paid the pools, as
    // before (the first reviewer case).
    const random = rng(6)
    const rows = [
      lp('alice', 1000, 'a1'),
      lp('alice', -1000, 'a2'),
      lp('bob', 1000, 'b1'),
      lp('bob', -999.9999999999999, 'b2'),
    ].map((row, i) => ({ ...row, createdTime: i }))
    for (let t = 0; t < 20; t++)
      expect(getCpmmLiquidityPoolWeights(shuffle(rows, random))).toEqual({
        bob: 1,
      })
    expect(getLiquidityProvidersNetTotal(rows)).toBe(1e-13)
  })

  it('keep every payout when all but a sliver comes out beside rows that nearly cancel', () => {
    const random = rng(2)
    for (const [rows, perSide] of [
      [[lp('alice', 100, 'a'), ...bob], 1e6],
      [[lp('alice', 100, 'a'), ...carol], 3e6],
    ] as const) {
      // 100 answers at 1% with this many shares a side.
      const maxPayout = getCpmmMulti2SumToOneMaxPayout(
        uniform(100, perSide, perSide, 0.01)
      )
      expect(maxPayout).toBeCloseTo(100 * perSide, 0)
      expect(
        withdrawalKeepsProviderShares([...rows], 99.98, maxPayout, maxPayout)
      ).toBe(true)
      expectPayoutsKept([...rows], 99.98, maxPayout, maxPayout, random)
    }
  })

  it('let fresh funding out after a withdrawal of nearly everything', () => {
    // Alice and Bob put in 1,000 each, worth that, 1,999.60 comes out, Bob
    // adds 1,000 (the first reviewer's), issued shares at the pools' value
    // then.
    const random = rng(3)
    const maxPayout = 5000
    const first = [lp('alice', 1000, 'a'), lp('bob', 1000, 'b')]
    expect(withdrawalKeepsProviderNets(first, 1999.6)).toBe(true)
    expect(withdrawalKeepsProviderShares(first, 1999.6, 2000, maxPayout)).toBe(
      true
    )
    const afterFirst = withdrawn(first, 1999.6, 2000)
    // The pools then held 0.40 of value, and 0.40 of shares were left.
    expect(getLiquiditySharesTotal(afterFirst)).toBeCloseTo(0.4, 12)
    const rows = [
      ...afterFirst,
      lp('bob', 1000, 'b2', getNewLiquidityShares(afterFirst, 1000, 0.4)),
    ]
    expect(getCpmmLiquidityPoolWeights(rows).bob).toBeCloseTo(
      1000.2 / 1000.4,
      9
    )
    for (const amount of [1, 500, 1000])
      expect(
        withdrawalKeepsProviderShares(rows, amount, 1000.4, maxPayout)
      ).toBe(true)
    expectPayoutsKept(rows, 1000, maxPayout, 1000.4, random)
  })

  it('let a market withdraw beside a provider with a small net left from old rows', () => {
    // The second reviewer's: A's rows 1,000 and -999.9, B's 1,000.
    for (const back of [999.9, 999.8]) {
      const rows = [
        lp('a', 1000, 'a1'),
        lp('a', -back, 'a2'),
        lp('b', 1000, 'b'),
      ]
      expect(withdrawalKeepsProviderShares(rows, 1, 2000, 5000)).toBe(true)
      expect(withdrawalKeepsProviderNets(rows, 1)).toBe(true)
    }
  })

  it('burn the same fraction of every share, refusing only what rounding would move too far', () => {
    // A withdrawal burns everyone's shares in proportion, which moves no
    // share but for rounding, and that grows as what is left shrinks: all
    // but a hair of the pools' value is refused (the first reviewer's
    // amount), most of it is not.
    const rows = [lp('alice', 2560.4, 'a'), lp('bob', 3640.6, 'b')]
    const value = 6201
    expect(
      getLiquidityWithdrawalShareShift(
        rows,
        uniformParts(rows, 6200.999999999998, value),
        value
      )
    ).toBeGreaterThan(1e-6)
    expect(
      withdrawalKeepsProviderShares(rows, 6200.999999999998, value, 40000)
    ).toBe(false)
    expect(withdrawalKeepsProviderShares(rows, 6000, value, 40000)).toBe(true)
    const after = withdrawn(rows, 6000, value)
    // The shares outstanding fell with the value: 201 are left, at par.
    expect(getLiquiditySharesTotal(after)).toBeCloseTo(201, 9)
    expect(getCpmmLiquidityPoolWeights(after).alice).toBeCloseTo(
      2560.4 / 6201,
      12
    )
    expect(withdrawalKeepsProviderNets(rows, 6200.999999999998)).toBe(true)
    // All of it would leave someone owed more than nothing at a cancellation.
    expect(withdrawalKeepsProviderNets(rows, 6201.000000000001)).toBe(false)
    // Pools with no value to burn at: refused.
    expect(withdrawalKeepsProviderShares(rows, 1, 0, 40000)).toBe(false)
    expect(withdrawalKeepsProviderShares(rows, 1, NaN, 40000)).toBe(false)
  })

  it('refuses payouts too large to round within the bound', () => {
    const rows = [lp('a', 100, 'a'), lp('b', 200, 'b')]
    expect(withdrawalKeepsProviderShares(rows, 1, 300, 4e10)).toBe(false)
  })

  it('keep every payout, for random providers and pools', () => {
    const random = rng(4)
    for (let trial = 0; trial < 300; trial++) {
      const providers = 1 + Math.floor(random() * 6)
      let rows: Row[] = []
      // The pools' value moves with trading between adds.
      let value = 0
      for (let r = 0; r < providers * 3; r++) {
        const id = 'u' + Math.floor(random() * providers)
        if (rows.length > 0 && random() < 0.3) {
          const amount = value * random() * 0.9
          if (amount > 0 && withdrawalKeepsProviderNets(rows, amount)) {
            rows = withdrawn(rows, amount, value)
            value -= amount
          }
        } else {
          const amount = 10 ** (random() * 6) + random()
          rows.push(
            lp(
              id,
              amount,
              id + '-' + r,
              getNewLiquidityShares(rows, amount, value)
            )
          )
          value += amount
        }
        value *= 0.5 + random()
      }
      const maxPayout = Math.max(value, 1) * 10 ** (random() * 2)
      // Nine tenths of the pools' value.
      const amount = value * 0.9
      if (amount > 0 && value > 0) {
        expect(
          withdrawalKeepsProviderShares(rows, amount, value, maxPayout)
        ).toBe(true)
        expectPayoutsKept(rows, amount, maxPayout, value, random)
      }
      // A share keeps its value: never more shares out than value / the
      // price the first add paid, give or take what trading moved.
      expect(Number.isFinite(getLiquiditySharesTotal(rows))).toBe(true)
    }
  })
})

describe('LP shares issued at the pools value', () => {
  type Row = {
    id: string
    userId: string
    amount: number
    contractId: string
    createdTime: number
    shares?: number
  }
  const lp = (
    userId: string,
    amount: number,
    id: string,
    shares?: number,
    createdTime = 0
  ): Row => ({
    id,
    userId,
    amount,
    contractId: 'm',
    createdTime,
    ...(shares === undefined ? {} : { shares }),
  })
  // A binary pool at this probability, with p = 0.5.
  const binaryAt = (prob: number, NO: number) => ({
    YES: (NO * (1 - prob)) / prob,
    NO,
  })

  it('values pools at market prices, pending in full', () => {
    expect(getCpmmPoolValue({ YES: 1000, NO: 1000 }, 0.5, 0)).toBeCloseTo(
      1000,
      9
    )
    expect(getCpmmPoolValue({ YES: 1000, NO: 1000 }, 0.5, 250)).toBeCloseTo(
      1250,
      9
    )
    // A new linked market is worth its ante, whatever its odds.
    for (const probs of [
      [0.5, 0.5],
      [0.7, 0.2, 0.1],
      [0.9, 0.05, 0.03, 0.02],
    ])
      expect(
        getCpmmMultiSumToOnePoolValue(created(probs, 1000), 0)
      ).toBeCloseTo(1000, 6)
    expect(
      getCpmmMultiSumToOnePoolValue(created([0.6, 0.4], 2000), 300)
    ).toBeCloseTo(2300, 6)
  })

  it('give a late provider what they put in, not a share of what traders took from the early one (Tod)', () => {
    // A put in 100,000, which traders have taken 90% of: the pool is worth
    // 10,000 at its price. B puts in 100,000 more.
    const pool = binaryAt(0.9, 50000)
    const value = getCpmmPoolValue(pool, 0.5, 0)
    expect(value).toBeCloseTo(0.9 * pool.YES + 0.1 * pool.NO, 6)
    const rows = [lp('a', 100000, 'a')]
    const bShares = getNewLiquidityShares(rows, 100000, value)
    const after = [...rows, lp('b', 100000, 'b', bShares)]
    const weights = getCpmmLiquidityPoolWeights(after)
    // B holds 100,000 of the 110,000 or so the pools are now worth.
    expect(weights.b).toBeCloseTo(100000 / (value + 100000), 9)
    expect(weights.b).toBeGreaterThan(0.9)
    // A withdrawal of 100,000 right after gives B about 90,000 of it, A 10,000.
    const back = getLiquidityWithdrawalShares(after, 100000)
    expect(back.b).toBeCloseTo((100000 * 100000) / (value + 100000), 6)
    expect(back.b / back.a).toBeCloseTo(100000 / value, 6)
    // Weighting by mana put in, as before, gave each half.
    const atPar = getCpmmLiquidityPoolWeights([...rows, lp('b', 100000, 'b')])
    expect(atPar.b).toBeCloseTo(0.5, 12)
  })

  it('give a late provider no part of what the early one won from traders', () => {
    // A put in 100,000 and traders lost to the pool: it is worth 200,000.
    const pool = binaryAt(0.5, 200000)
    const value = getCpmmPoolValue(pool, 0.5, 0)
    expect(value).toBeCloseTo(200000, 6)
    const rows = [lp('a', 100000, 'a')]
    const after = [
      ...rows,
      lp('b', 100000, 'b', getNewLiquidityShares(rows, 100000, value)),
    ]
    const weights = getCpmmLiquidityPoolWeights(after)
    expect(weights.b).toBeCloseTo(1 / 3, 9)
    // So whichever way it resolves, B is paid a third of what the pools then
    // pay, and A keeps the 100,000 it won before B came in.
    const payYes = pool.YES + 100000
    expect(weights.b * payYes).toBeCloseTo(payYes / 3, 6)
  })

  it('keep what everyone is worth at market prices through a later add, on linked markets too', () => {
    const random = rng(4280)
    for (let trial = 0; trial < 200; trial++) {
      const n = 2 + Math.floor(random() * 4)
      const weights = Array.from({ length: n }, () => 0.1 + random())
      const total = sum(weights)
      const pools = created(
        weights.map((w) => w / total),
        1000 + random() * 10000
      )
      const pending = random() < 0.5 ? random() * 1000 : 0
      // Earlier providers with arbitrary nets; the pools' value has drifted.
      const rows: Row[] = [
        lp('a', 1000 + random() * 5000, 'a'),
        lp('b', 100 + random() * 1000, 'b', 50 + random() * 2000),
      ]
      const value = getCpmmMultiSumToOnePoolValue(pools, pending)
      const before = getCpmmLiquidityPoolWeights(rows)
      const amount = 10 + random() * 20000
      const after = [
        ...rows,
        lp('c', amount, 'c', getNewLiquidityShares(rows, amount, value)),
      ]
      const weightsAfter = getCpmmLiquidityPoolWeights(after)
      // The newcomer holds what they put in, at market prices...
      expect(weightsAfter.c * (value + amount)).toBeCloseTo(amount, 6)
      // ... and everyone else holds what they held.
      for (const id of ['a', 'b'])
        expect(weightsAfter[id] * (value + amount)).toBeCloseTo(
          before[id] * value,
          6
        )
    }
  })

  it('grant the first provider the pools before anyone adds to a market where nobody holds shares', () => {
    // Everyone has taken out at least what they put in; the pools are worth
    // 5,000 and resolution would pay them to the first provider.
    const rows = [
      lp('a', 1000, 'a1', undefined, 1),
      lp('a', -1000, 'a2', undefined, 2),
      lp('b', 500, 'b1', undefined, 3),
      lp('b', -600, 'b2', undefined, 4),
    ]
    expect(getCpmmLiquidityPoolWeights(rows)).toEqual({ a: 1 })
    const grant = getLiquiditySharesGrant(rows, 5000)
    expect(grant).toEqual({ userId: 'a', shares: 5000 })
    const granted = [...rows, lp('a', 0, 'g', grant!.shares, 5)]
    // Someone adding 100 then holds 100 of the 5,100, not all of it.
    const after = [
      ...granted,
      lp('c', 100, 'c', getNewLiquidityShares(granted, 100, 5000), 6),
    ]
    const weights = getCpmmLiquidityPoolWeights(after)
    expect(weights.c).toBeCloseTo(100 / 5100, 12)
    expect(weights.a).toBeCloseTo(5000 / 5100, 12)
    // No grant where someone holds shares, or there is nothing to pay.
    expect(getLiquiditySharesGrant([lp('a', 10, 'a')], 5000)).toBeUndefined()
    expect(getLiquiditySharesGrant(rows, 0)).toBeUndefined()
  })

  it('move a pool along its curve to a price', () => {
    for (const [pool, p, prob] of [
      [{ YES: 1000, NO: 1000 }, 0.5, 0.9],
      [{ YES: 30, NO: 4000 }, 0.5, 0.5],
      [{ YES: 250, NO: 1700 }, 0.3, 0.12],
      [{ YES: 1e6, NO: 2e3 }, 0.8, 0.999],
    ] as const) {
      const at = getCpmmPoolAtProb(pool, p, prob)
      expect(getCpmmProbability(at, p)).toBeCloseTo(prob, 12)
      const k = pool.YES ** p * pool.NO ** (1 - p)
      expect((at.YES ** p * at.NO ** (1 - p)) / k).toBeCloseTo(1, 12)
    }
    // At its own price, where it is.
    const pool = { YES: 321, NO: 987 }
    const at = getCpmmPoolAtProb(pool, 0.4, getCpmmProbability(pool, 0.4))
    expect(at.YES).toBeCloseTo(321, 9)
    expect(at.NO).toBeCloseTo(987, 9)
  })

  it("price a new answer's liquidity at the most the pools were worth at any price the window passed through, so a price moved and moved back buys nothing", () => {
    // A's Ṁ2,000 ante on two answers at 50%. A trader moves the first to
    // 99%: fees are 0, so moving it back costs nothing. Priced at the moved
    // value, Ṁ2,000 more would hold most of the pools once the price is
    // back.
    const L = 2000
    const start = created([0.5, 0.5], L)
    const pushed = {
      a0: {
        pool: getCpmmPoolAtProb(start.a0.pool, start.a0.p, 0.99),
        p: start.a0.p,
      },
      a1: {
        pool: getCpmmPoolAtProb(start.a1.pool, start.a1.p, 0.01),
        p: start.a1.p,
      },
    }
    const now = getCpmmMultiSumToOnePoolValue(pushed, 0)
    expect(now).toBeLessThan(L / 2)
    const rows = [lp('a', L, 'a')]
    const cheap = getNewLiquidityShares(rows, 2000, now)
    const aCheap = getCpmmLiquidityPoolWeights([
      ...rows,
      lp('b', 2000, 'b', cheap),
    ]).a
    expect(aCheap * (L + 2000) - L).toBeLessThan(-500)
    // The move's own bets started at 50%: A is whole, and so is B.
    const value = getCpmmMultiSumToOneShareIssueValue(pushed, 0, {
      a0: [0.5, 0.99],
      a1: [0.5, 0.01],
    })
    expect(value).toBeCloseTo(L, 6)
    const fair = getNewLiquidityShares(rows, 2000, value)
    const w = getCpmmLiquidityPoolWeights([...rows, lp('b', 2000, 'b', fair)])
    expect(w.a * (L + 2000)).toBeCloseTo(L, 6)
    expect(w.b * (L + 2000)).toBeCloseTo(2000, 6)
    // Prices that stayed where they were moved to, untraded back, the whole
    // window are priced in.
    expect(
      getCpmmMultiSumToOneShareIssueValue(pushed, 0, {
        a0: [0.99],
        a1: [0.01],
      })
    ).toBeCloseTo(now, 6)
    // And never below the value now: old prices worth less give no
    // discount.
    expect(
      getCpmmMultiSumToOneShareIssueValue(start, 0, { a0: [0.99], a1: [0.01] })
    ).toBeCloseTo(L, 6)
  })

  it('value a pool most at its centre, less the further its price is from it on either side', () => {
    const random = rng(4291)
    for (let t = 0; t < 2000; t++) {
      const p = 0.02 + random() * 0.96
      const pool = { YES: 10 + random() * 1e5, NO: 10 + random() * 1e5 }
      const centre = getCpmmPoolValueAtProb(pool, p, p)
      const [a, b] = [random(), random()].sort()
      for (const q of [a, b])
        expect(getCpmmPoolValueAtProb(pool, p, q)).toBeLessThanOrEqual(
          centre * (1 + 1e-12)
        )
      if (b <= p)
        expect(getCpmmPoolValueAtProb(pool, p, b)).toBeGreaterThanOrEqual(
          getCpmmPoolValueAtProb(pool, p, a) * (1 - 1e-12)
        )
      if (a >= p)
        expect(getCpmmPoolValueAtProb(pool, p, a)).toBeGreaterThanOrEqual(
          getCpmmPoolValueAtProb(pool, p, b) * (1 - 1e-12)
        )
    }
    // At its own price, what it is worth now.
    const pool = { YES: 321, NO: 987 }
    expect(
      getCpmmPoolValueAtProb(pool, 0.4, getCpmmProbability(pool, 0.4))
    ).toBeCloseTo(getCpmmPoolValue(pool, 0.4, 0), 9)
  })

  it('count the price every bet moved it back to, however briefly it was there (all three reviewers)', () => {
    // Moved to 99% before the window opened, back to 50% inside it, moved
    // to 99% again now (the second reviewer's); or moved to 99% for a few
    // seconds around fixed moments and back each time (the third's): either
    // way a bet in the window ended, or started, at 50%.
    const L = 2000
    const start = created([0.5, 0.5], L)
    const pushed = {
      a0: {
        pool: getCpmmPoolAtProb(start.a0.pool, start.a0.p, 0.99),
        p: start.a0.p,
      },
      a1: {
        pool: getCpmmPoolAtProb(start.a1.pool, start.a1.p, 0.01),
        p: start.a1.p,
      },
    }
    const mirrored = (visited: number[]) => ({
      a0: visited,
      a1: visited.map((q) => 1 - q),
    })
    for (const visited of [
      [0.99, 0.5, 0.99],
      [0.5, 0.99, 0.5, 0.99, 0.5],
      // Where the window's prices were all far from the pools' centres,
      // the one nearest them (the first reviewer's: 95% a day ago, then
      // 50%, then 99%).
      [0.95, 0.5, 0.99],
    ])
      expect(
        getCpmmMultiSumToOneShareIssueValue(pushed, 0, mirrored(visited))
      ).toBeCloseTo(L, 6)
    expect(
      getCpmmMultiSumToOneShareIssueValue(pushed, 0, mirrored([0.95]))
    ).toBeCloseTo(
      getCpmmPoolValueAtProb(pushed.a0.pool, pushed.a0.p, 0.95) +
        getCpmmPoolValueAtProb(pushed.a1.pool, pushed.a1.p, 0.05),
      6
    )
  })

  it("price linked markets at each answer's most valuable price in the window, never below the value now", () => {
    const random = rng(4290)
    for (let trial = 0; trial < 100; trial++) {
      const n = 2 + Math.floor(random() * 4)
      const weights = Array.from({ length: n }, () => 0.1 + random())
      const total = sum(weights)
      const start = created(
        weights.map((w) => w / total),
        1000 + random() * 10000
      )
      const startProbs = probs(start)
      // Trades move each answer along its curve.
      const moved = mapValues(start, ({ pool, p }) => ({
        pool: getCpmmPoolAtProb(
          pool,
          p,
          Math.min(
            0.98,
            Math.max(0.02, getCpmmProbability(pool, p) * (0.2 + random() * 3))
          )
        ),
        p,
      }))
      const pending = random() < 0.5 ? random() * 500 : 0
      const now = getCpmmMultiSumToOnePoolValue(moved, pending)
      // At least what the pools were worth at the window's first prices
      // and now; more where answers' best prices came at different moments.
      const value = getCpmmMultiSumToOneShareIssueValue(
        moved,
        pending,
        mapValues(startProbs, (q) => [q])
      )
      expect(value).toBeGreaterThanOrEqual(
        getCpmmMultiSumToOnePoolValue(start, pending) - 1e-6
      )
      expect(value).toBeGreaterThanOrEqual(now - 1e-9)
      // At most every pool at its centre (or the value now, where these
      // made-up prices don't sum to one, as a market's do).
      const most =
        sum(
          Object.values(moved).map(({ pool, p }) =>
            getCpmmPoolValueAtProb(pool, p, p)
          )
        ) + pending
      expect(value).toBeLessThanOrEqual(Math.max(most, now) + 1e-9)
      expect(
        getCpmmMultiSumToOneShareIssueValue(
          moved,
          pending,
          mapValues(moved, ({ p }) => [p])
        )
      ).toBeCloseTo(Math.max(most, now), 6)
      // No prices visited: at least the value now.
      expect(
        getCpmmMultiSumToOneShareIssueValue(moved, pending, {})
      ).toBeGreaterThanOrEqual(now - 1e-9)
    }
  })

  it('keep shares in step with the value through add and withdraw cycles (no overflow)', () => {
    // One provider, Ṁ100 left in the pools, adding and withdrawing Ṁ100,000
    // 200 times (the reviewers' 101 overflowed to Infinity).
    let rows: Row[] = [lp('a', 100, 'a0')]
    const value = 100
    for (let i = 0; i < 200; i++) {
      const shares = getNewLiquidityShares(rows, 100000, value)
      rows = [...rows, lp('a', 100000, 'a' + i, shares)]
      const burns = getLiquidityWithdrawalBurns(rows, 100000, value + 100000)
      rows = [...rows, lp('a', -100000, 'w' + i, -burns.a)]
    }
    expect(getLiquiditySharesTotal(rows)).toBeCloseTo(100, 6)
    // A newcomer's Ṁ100 then holds half.
    const issue = getLiquidityIssue(rows, 'b', 100, value)
    expect(issue.shares).toBeCloseTo(100, 6)
  })

  it('grant the first provider the pools however deep a hole their old rows left (the second reviewer)', () => {
    // A's old rows come to -1e30; the pools are worth Ṁ1,000. A grant of
    // 1,000 + 1e30 rounded to 1e30 and left A nothing, so a newcomer's Ṁ100
    // took all Ṁ1,100. The offset and the grant are now two rows.
    const rows = [
      lp('a', 1e30, 'a1', undefined, 1),
      lp('a', -2e30, 'a2', undefined, 2),
    ]
    const issue = getLiquidityIssue(rows, 'b', 100, 1000)
    expect(issue.adjustments).toEqual([
      { userId: 'a', shares: 1e30 },
      { userId: 'a', shares: 1000 },
    ])
    const after = [
      ...rows,
      ...issue.adjustments.map((a, i) => lp(a.userId, 0, 'g' + i, a.shares, 3)),
      lp('b', 100, 'b', issue.shares, 4),
    ]
    const w = getCpmmLiquidityPoolWeights(after)
    expect(w.b).toBeCloseTo(100 / 1100, 12)
    expect(w.a).toBeCloseTo(1000 / 1100, 12)
    // A hole no single double fills is filled exactly by more than one row.
    const ragged = [
      lp('a', 1e30, 'a1', undefined, 1),
      lp('a', -2e30, 'a2', undefined, 2),
      lp('a', 0.5, 'a3', undefined, 3),
    ]
    const filled = getLiquidityIssue(ragged, 'b', 100, 1000)
    expect(filled.adjustments.filter((a) => a.userId === 'a')).toHaveLength(3)
    const aRows = [
      ...ragged,
      ...filled.adjustments.map((a, i) =>
        lp(a.userId, 0, 'f' + i, a.shares, 3)
      ),
    ]
    // Offset to exactly 0, then granted the pools' value.
    expect(getLiquiditySharesByUser(aRows).a).toBe(1000)
    expect(filled.shares).toBeCloseTo(100, 9)
    // One no rows can fill (rows past what a double holds) refuses the
    // issue: the price itself depends on the first provider's grant.
    const overflow = [
      lp('a', -1e308, 'a1', undefined, 1),
      lp('a', -1e308, 'a2', undefined, 2),
    ]
    expect(getLiquidityIssue(overflow, 'b', 100, 1000).shares).toBeNaN()
  })

  it('bring an adder exactly to 0 before issuing, with as many offset rows as the decimals need (the GPT reviewer)', () => {
    // Old rows +1e30, -2e30 and +1e13 come to -1e30 + 1e13, which no double
    // cancels: one offset rounded to +1e30 left 1e13 free shares, and one of
    // -1e13 swallowed the payment. Two rows cancel it exactly.
    const other = lp('o', 1000, 'o', 1000, 0)
    for (const last of [1e13, -1e13]) {
      const rows = [
        other,
        lp('a', 1e30, 'a1', undefined, 1),
        lp('a', -2e30, 'a2', undefined, 2),
        lp('a', last, 'a3', undefined, 3),
      ]
      const issue = getLiquidityIssue(rows, 'a', 100, 1000)
      expect(issue.adjustments.length).toBeGreaterThan(1)
      const offset = [
        ...rows,
        ...issue.adjustments.map((a, i) =>
          lp(a.userId, 0, 'f' + i, a.shares, 4)
        ),
      ]
      // No free shares and nothing swallowed: exactly 0, then the issue.
      expect(getLiquiditySharesByUser(offset).a).toBe(0)
      expect(issue.shares).toBeCloseTo(100, 9)
    }
    // One no rows can bring to 0 waits, alone (getLiquidityIssues defers it).
    const overflow = [
      other,
      lp('a', -1e308, 'a1', undefined, 1),
      lp('a', -1e308, 'a2', undefined, 2),
    ]
    expect(getLiquidityIssue(overflow, 'a', 100, 1000).shares).toBeNaN()
    // One that cancels exactly is issued as before.
    const exact = [
      other,
      lp('a', 1e30, 'a1', undefined, 1),
      lp('a', -2e30, 'a2', undefined, 2),
    ]
    const issue = getLiquidityIssue(exact, 'a', 100, 1000)
    expect(issue.adjustments).toEqual([{ userId: 'a', shares: 1e30 }])
    expect(issue.shares).toBeCloseTo(100, 9)
  })

  it('refuse an issue that is not a positive finite number of shares', () => {
    const rows = [lp('a', 1e300, 'a', 1e300)]
    expect(getLiquidityIssue(rows, 'b', 1e300, 1e-300).shares).toBeNaN()
    expect(getLiquidityIssue(rows, 'b', 100, 0).shares).toBeNaN()
    expect(getLiquidityIssue(rows, 'b', 100, NaN).shares).toBeNaN()
    expect(getLiquidityIssue(rows, 'b', 100, 1e300).shares).toBeCloseTo(100, 6)
  })

  it('bring a provider below 0 shares back to 0 before issuing to them (old rows)', () => {
    // The first reviewer's: A's old rows +100 and -200, B's 100 shares,
    // pools worth Ṁ100. A's new Ṁ100 used to fill A's hole and leave B
    // all Ṁ200.
    const rows = [
      lp('a', 100, 'a1', undefined, 1),
      lp('a', -200, 'a2', undefined, 2),
      lp('b', 100, 'b', 100, 3),
    ]
    expect(getLiquiditySharesOffset(rows, 'a')).toBe(100)
    expect(getLiquiditySharesOffset(rows, 'b')).toBeUndefined()
    const issue = getLiquidityIssue(rows, 'a', 100, 100)
    expect(issue.adjustments).toEqual([{ userId: 'a', shares: 100 }])
    expect(issue.shares).toBeCloseTo(100, 9)
    const after = [
      ...rows,
      lp('a', 0, 'o', issue.adjustments[0].shares, 4),
      lp('a', 100, 'a3', issue.shares, 5),
    ]
    const w = getCpmmLiquidityPoolWeights(after)
    expect(w.a).toBeCloseTo(0.5, 12)
    expect(w.b).toBeCloseTo(0.5, 12)
    // Nobody else's share moved for the offset alone.
    const offsetOnly = [...rows, lp('a', 0, 'o', 100, 4)]
    expect(getCpmmLiquidityPoolWeights(offsetOnly)).toEqual(
      getCpmmLiquidityPoolWeights(rows)
    )
  })
})

describe('what every provider ends with through a withdrawal and the resolution after it', () => {
  const lp = (userId: string, amount: number, id: string) => ({
    id,
    userId,
    amount,
    contractId: 'm',
    createdTime: 0,
  })
  type Row = ReturnType<typeof lp>
  const answersOf = (pools: Pools, subsidy: { [id: string]: number } = {}) =>
    Object.entries(pools).map(
      ([id, { pool, p }]) =>
        ({
          id,
          poolYes: pool.YES,
          poolNo: pool.NO,
          p,
          subsidyPool: subsidy[id] ?? 0,
        } as Answer)
    )
  const resolutionsOf = (pools: Pools) => {
    const ids = Object.keys(pools)
    const split = Object.fromEntries(
      ids.map((id, i) => [id, (i + 1) / ((ids.length * (ids.length + 1)) / 2)])
    )
    return [...ids.map((id) => ({ [id]: 1 })), split]
  }
  const payoutsOf = (
    answers: Answer[],
    resolutions: { [id: string]: number },
    rows: Row[],
    pending: number
  ) =>
    Object.fromEntries(
      getMultiLiquidityPoolPayouts(answers, resolutions, rows, pending).map(
        ({ userId, payout }) => [userId, payout]
      )
    )
  // Withdraws `amount` as the handler does (pending first, then the pools)
  // if it would accept it, and checks in exact arithmetic that every
  // provider's credit plus what resolution then pays them is within the
  // bound of what resolution would have paid them, in every outcome.
  const expectEveryoneKept = (
    pools: Pools,
    pending: number,
    rows: Row[],
    amount: number
  ) => {
    const answers = answersOf(pools)
    const maxPayout = getCpmmMulti2SumToOneMaxPayout(pools) + pending
    const netTotal = getLiquidityProvidersNetTotal(rows)
    const fromPending = Math.min(pending, amount)
    const fromPools = amount - fromPending
    const removal =
      fromPools > 0
        ? removeCpmmMulti2SumToOneLiquidity(pools, fromPools)
        : undefined
    const value = getCpmmMultiSumToOnePoolValue(pools, pending)
    const accepted =
      amount < netTotal &&
      withdrawalKeepsProviderNets(rows, amount) &&
      withdrawalKeepsProviderShares(rows, amount, value, maxPayout) &&
      !removal?.error
    if (!accepted) return false
    const after = removal?.newPoolsByAnswer ?? pools
    const shares = getLiquidityWithdrawalShares(rows, amount)
    const burns = getLiquidityWithdrawalBurns(rows, amount, value)
    const rowsAfter = [
      ...rows,
      ...Object.entries(shares).map(([id, s]) => ({
        ...lp(id, -s, 'w-' + id),
        shares: -burns[id],
      })),
    ]
    for (const resolutions of resolutionsOf(pools)) {
      const before = payoutsOf(answers, resolutions, rows, pending)
      const now = payoutsOf(
        answersOf(after),
        resolutions,
        rowsAfter,
        pending - fromPending
      )
      for (const id of Object.keys({ ...before, ...shares })) {
        const error =
          exact(shares[id] ?? 0) + exact(now[id] ?? 0) - exact(before[id] ?? 0)
        expect(
          (error < 0n ? -error : error) <= exact(LIQUIDITY_WITHDRAWAL_MAX_ERROR)
        ).toBe(true)
      }
    }
    return true
  }

  it('keeps a provider with a sliver whole: resolution pays a payout however small', () => {
    // Two answers at 1,000 shares a side, Alice's 1,999.999 and Bob's 0.001:
    // after a withdrawal of 1,000, Bob's Ṁ0.0005 still comes back to him at
    // resolution, where it used to be under the Ṁ0.001 cut-off (the first
    // reviewer's).
    const pools = uniform(2, 1000, 1000, 0.5)
    const rows = [lp('alice', 1999.999, 'a'), lp('bob', 0.001, 'b')]
    expect(expectEveryoneKept(pools, 0, rows, 1000)).toBe(true)
    const answers = answersOf(pools)
    expect(payoutsOf(answers, { a0: 1 }, rows, 0).bob).toBeCloseTo(0.001, 12)
    // 1,999.9989 and 0.0011, withdrawing 400 (the second reviewer's).
    expect(
      expectEveryoneKept(
        pools,
        0,
        [lp('alice', 1999.9989, 'a'), lp('bob', 0.0011, 'b')],
        400
      )
    ).toBe(true)
  })

  it('still pays out pools too large to add up exactly, as plain sums did', () => {
    // Reserves of 1e302: exactSum gives NaN past 2^1000, and resolution
    // paid nobody (the second reviewer case); likewise a contribution of
    // 1e302 (the first reviewer case).
    const answers = answersOf(uniform(2, 1e302, 1e302, 0.5))
    const payouts = payoutsOf(answers, { a0: 1 }, [lp('alice', 100, 'a')], 0)
    expect(payouts.alice).toBe(2e302)
    const big = payoutsOf(
      answers,
      { a0: 1 },
      [lp('alice', 1e302, 'a'), lp('bob', 1e302, 'b')],
      0
    )
    expect(big).toEqual({ alice: 1e302, bob: 1e302 })
  })

  it('refuses where a provider could be credited too much for a double to hold the bound', () => {
    // Resolution adds a provider's liquidity payout to their own trading
    // payout, and a cancellation refunds their rows, each in one amount:
    // past about 1.4e10 an ulp of it is over the bound (the reviewers'
    // 1e13 cases).
    const rows = [lp('alice', 100, 'a'), lp('bob', 100, 'b')]
    expect(
      withdrawalKeepsProviderShares(rows, 10, 2000, 2000, 2000 + 1e6)
    ).toBe(true)
    expect(
      withdrawalKeepsProviderShares(rows, 10, 2000, 2000, 2000 + 1e13)
    ).toBe(false)
  })

  it('refuses markets too large for the payouts to be added up exactly enough', () => {
    // 150 answers of 3.6e8 shares, which resolution's plain sum over-paid by
    // Ṁ0.000149 (the first reviewer's), and two answers of 1.8e10 a side,
    // where the share move and the pools' rounding came to Ṁ0.000102
    // together.
    const many = uniform(150, 360699111.8403302, 239659141.42411202, 0.01)
    expect(
      expectEveryoneKept(many, 0, [lp('alice', 1e11, 'a')], 17209590729.28)
    ).toBe(false)
    // 100 answers of 3.5e8 a side, where Alice lost Ṁ0.000136 through the
    // resolution function (the second reviewer's).
    const wide = uniform(100, 350000000, 350000000, 0.01)
    expect(
      expectEveryoneKept(
        wide,
        0,
        [lp('alice', 3437.98, 'a'), lp('bob', 3440.08, 'b')],
        6867.47
      )
    ).toBe(false)
    const deep = uniform(2, 17846815636.847168, 17846815636.847168, 0.5)
    expect(
      expectEveryoneKept(
        deep,
        0,
        [
          lp('alice', 17.65649068634957, 'a'),
          lp('bob', 47.280566431581974, 'b'),
        ],
        64.65
      )
    ).toBe(false)
  })

  it('holds for random markets, providers and withdrawals, pending and pools', () => {
    const random = rng(4278)
    let checked = 0
    for (let trial = 0; trial < 200; trial++) {
      const n = 2 + Math.floor(random() * 30)
      const weights = Array.from({ length: n }, () => 0.05 + random())
      const total = sum(weights)
      const pools: Pools = {}
      let valid = true
      for (let i = 0; i < n && valid; i++) {
        const prob = weights[i] / total
        valid = false
        for (let t = 0; t < 50 && !valid; t++) {
          const NO = 200 + random() * 10 ** (2 + random() * 5)
          const YES = NO * 10 ** (random() * 4 - 1)
          const p = (prob * YES) / (prob * YES + (1 - prob) * NO)
          if (YES >= 200 && YES <= 3e7 && p >= 0.01 && p <= 0.99) {
            pools['a' + i] = { pool: { YES, NO }, p }
            valid = true
          }
        }
      }
      if (!valid) continue
      const pending = random() < 0.5 ? random() * 5000 : 0
      const rows: Row[] = []
      const providers = 1 + Math.floor(random() * 5)
      for (let i = 0; i < providers; i++) {
        const id = 'u' + i
        rows.push(lp(id, 10 ** (random() * 5) + random(), id + '-0'))
        if (random() < 0.4)
          rows.push(
            lp(id, -rows[rows.length - 1].amount * random() * 0.99, id + '-1')
          )
        if (random() < 0.2) rows.push(lp(id, 0.001 * random(), id + '-2'))
      }
      const limit = pending + getCpmmMulti2SumToOneRemovalLimit(pools)
      const most = Math.min(limit, getLiquidityProvidersNetTotal(rows))
      for (const fraction of [0.01, 0.5, 0.9, 0.999, 1])
        if (
          expectEveryoneKept(
            pools,
            pending,
            rows,
            most * fraction * (1 - 1e-12)
          )
        )
          checked++
    }
    expect(checked).toBeGreaterThan(300)
  })
})
