import { sum } from 'lodash'
import { Answer } from './answer'
import {
  calculateCpmmAmountToBuySharesFixedP,
  calculateCpmmShares,
  calculateCpmmMultiSumsToOneSale,
  getCpmmProbability,
} from './calculate-cpmm'
import { calculateCpmmMultiArbitrageBet } from './calculate-cpmm-arbitrage'
import { noFees } from './fees'

// The p = 0.5 cost of a number of shares (calculateCpmmAmountToBuySharesFixedP),
// checked against the exact root of its quadratic, computed in double-double
// arithmetic: about 106 bits, from error-free sums and products of doubles.
// (No BigInt: backend/shared's jest targets ES2017.)

type DD = [number, number] // hi + lo, |lo| <= ulp(hi) / 2

const twoSum = (a: number, b: number): DD => {
  const s = a + b
  const bb = s - a
  return [s, a - (s - bb) + (b - bb)]
}
const quickTwoSum = (a: number, b: number): DD => {
  const s = a + b
  return [s, b - (s - a)]
}
const SPLITTER = 134217729 // 2^27 + 1
const split = (a: number): DD => {
  const t = SPLITTER * a
  const hi = t - (t - a)
  return [hi, a - hi]
}
const twoProd = (a: number, b: number): DD => {
  const p = a * b
  const [ah, al] = split(a)
  const [bh, bl] = split(b)
  return [p, ah * bh - p + ah * bl + al * bh + al * bl]
}
const ddAdd = (x: DD, y: DD): DD => {
  const [s, e] = twoSum(x[0], y[0])
  return quickTwoSum(s, e + x[1] + y[1])
}
const ddNeg = (x: DD): DD => [-x[0], -x[1]]
const ddMul = (x: DD, y: DD): DD => {
  const [p, e] = twoProd(x[0], y[0])
  return quickTwoSum(p, e + x[0] * y[1] + x[1] * y[0])
}
const ddDiv = (x: DD, y: DD): DD => {
  const q1 = x[0] / y[0]
  const r1 = ddAdd(x, ddNeg(ddMul(y, [q1, 0])))
  const q2 = r1[0] / y[0]
  const r2 = ddAdd(r1, ddNeg(ddMul(y, [q2, 0])))
  return ddAdd(quickTwoSum(q1, q2), [r2[0] / y[0], 0])
}
const ddSqrt = (x: DD): DD => {
  if (!(x[0] > 0)) return [0, 0]
  const q = Math.sqrt(x[0])
  const r = ddAdd(x, ddNeg(twoProd(q, q)))
  return quickTwoSum(q, r[0] / (2 * q))
}
const dd = (v: number): DD => [v, 0]
const ddValue = (x: DD) => x[0] + x[1]

// The exact cost a of `shares` s of `outcome` from the pool (y, n) at p = 0.5:
// the larger root of a^2 + b a - other * s = 0, b = y + n - s, each step in
// double-double. The discriminant b^2 + 4 other s is taken as
// (own - s - other)^2 + 4 own other, the same number and a sum of positives
// for either sign of s (and not the form the code uses), and the root in the
// form that doesn't subtract.
const exactCost = (y: number, n: number, s: number, outcome: 'YES' | 'NO') => {
  const own = outcome === 'YES' ? y : n
  const other = outcome === 'YES' ? n : y
  const b = ddAdd(ddAdd(dd(own), dd(-s)), dd(other))
  const quarterD = twoProd(other, s)
  const c = ddAdd(ddAdd(dd(own), dd(-s)), dd(-other))
  const r = ddSqrt(ddAdd(ddMul(c, c), ddMul(dd(4), twoProd(own, other))))
  return b[0] > 0
    ? ddDiv(ddMul(dd(2), quarterD), ddAdd(b, r))
    : ddMul(ddAdd(r, ddNeg(b)), dd(0.5))
}

// The shares the exact invariant gives for a cost a: own * a / (other + a) + a.
const exactShares = (
  y: number,
  n: number,
  a: number,
  outcome: 'YES' | 'NO'
) => {
  const own = outcome === 'YES' ? y : n
  const other = outcome === 'YES' ? n : y
  return ddAdd(ddDiv(twoProd(own, a), twoSum(other, a)), dd(a))
}

// The formula this file replaced, kept to show which of the two is closer.
const formerCost = (y: number, n: number, s: number, outcome: 'YES' | 'NO') =>
  outcome === 'YES'
    ? (s - y - n + Math.sqrt(4 * n * s + (y + n - s) ** 2)) / 2
    : (s - y - n + Math.sqrt(4 * y * s + (y + n - s) ** 2)) / 2

const cost = (y: number, n: number, s: number, outcome: 'YES' | 'NO') =>
  calculateCpmmAmountToBuySharesFixedP(
    { pool: { YES: y, NO: n }, p: 0.5, collectedFees: noFees },
    s,
    outcome
  )

const relError = (value: number, exact: DD) =>
  Math.abs(value - exact[0] - exact[1]) / Math.abs(ddValue(exact))

const U = 2 ** -53 // unit roundoff
// Relative error bounds, in units of U. Measured worst over the sweep below:
// 4.3 U on the cost, and 4.3 U on the shares a purchase buys. Asserted with
// margin: 8 U = 2^-50, about 8.9e-16 relative.
const BOUND = 8 * U

// A seeded generator, so a failure replays. Math.imul keeps the product exact
// (a plain * past 2^53 rounds, and the sequence repeats early).
const seeded = (seed: number) => () => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
  return seed / 2147483648
}

// A pool at probability q (= NO / (YES + NO) at p = 0.5) with YES * NO = k.
const poolAt = (q: number, k: number) => ({
  y: Math.sqrt((k * (1 - q)) / q),
  n: Math.sqrt((k * q) / (1 - q)),
})

describe('calculateCpmmAmountToBuySharesFixedP at p = 0.5: precision', () => {
  it('prices every state within 8 U (relative) of the exact root, and buys the shares asked within 8 U', () => {
    const rand = seeded(4450)
    const logUniform = (lo: number, hi: number) =>
      Math.exp(Math.log(lo) + rand() * (Math.log(hi) - Math.log(lo)))
    let worstCost = 0
    let worstShares = 0
    let checked = 0
    while (checked < 20000) {
      let q = logUniform(1e-13, 0.5)
      if (rand() < 0.5) q = 1 - q
      const { y, n } = poolAt(q, logUniform(1e-12, 1e26))
      if (!(y >= 1e-6 && n >= 1e-6 && y <= 1e13 && n <= 1e13)) continue
      // A fifth of the trades ask for about the whole pool, where the old
      // formula's b = y + n - s cancels. A fifth are negative (a sale priced
      // as a negative purchase), where b^2 + 4 other s cancels instead.
      const kind = rand()
      const s =
        kind < 0.2
          ? (y + n) * (1 + (rand() - 0.5) * 1e-3)
          : kind < 0.4
          ? -logUniform(1e-6, 1e9)
          : logUniform(1e-6, 1e9)
      const outcome = rand() < 0.5 ? 'YES' : 'NO'
      const a = cost(y, n, s, outcome)
      worstCost = Math.max(worstCost, relError(a, exactCost(y, n, s, outcome)))
      // Buying, the shares move less than the cost does (relatively), so the
      // cost's bound carries over to the shares it buys. Selling near the
      // other side's whole pool, other + a nearly cancels and the shares turn
      // on the cost's last digits: no check on the root there.
      if (s > 0)
        worstShares = Math.max(
          worstShares,
          Math.abs(ddValue(ddAdd(exactShares(y, n, a, outcome), dd(-s)))) / s
        )
      checked++
    }
    expect(worstCost).toBeLessThanOrEqual(BOUND)
    expect(worstShares).toBeLessThanOrEqual(BOUND)
  })

  it.each([
    // [YES pool, NO pool, shares, outcome]: a long shot's YES bought against
    // its deep side, the cases the old formula got wrong.
    [873990362.8739547, 0.000205777037733745, 873994205.8661124, 'YES'],
    [1e10, 1e-3, 1, 'YES'],
    [1e-3, 1e10, 1, 'NO'],
    [1e6, 1e6, 0.01, 'YES'],
    [1e12, 1e-6, 5, 'YES'],
    // Negative shares against a deep side, where b^2 + 4 other s rounded
    // below zero: the square root of that was NaN.
    [2 ** -13, 2 ** 40 + 2 ** -12, -(2 ** 40), 'YES'],
    [2 ** 40 + 2 ** -12, 2 ** -13, -(2 ** 40), 'NO'],
  ] as const)(
    'prices pool %p / %p, %p %p shares, within 8 U',
    (y, n, s, outcome) => {
      const a = cost(y, n, s, outcome)
      const exact = exactCost(y, n, s, outcome)
      expect(relError(a, exact)).toBeLessThanOrEqual(BOUND)
      // And the old formula was the one off.
      expect(relError(formerCost(y, n, s, outcome), exact)).toBeGreaterThan(
        relError(a, exact)
      )
    }
  )

  it('fails as the old formula did, not at a price of 0, when the pool overflows', () => {
    // 1e200 squared is Infinity. The old formula gave Infinity here, and NaN
    // for an infinite pool; 0 would read as a free trade.
    expect(cost(1e200, 1e200, 1, 'YES')).toBe(Infinity)
    expect(cost(Infinity, 1, 1, 'YES')).toBeNaN()
  })

  it('buys, at p = 0.5, the shares a mana takes within 8 U', () => {
    // The forward function (calculateCpmmShares) the trades book shares with.
    // Its general form subtracts two numbers the size of the pool, so it was
    // off by up to a spacing of the pool, whatever the amount.
    const rand = seeded(4452)
    const logUniform = (lo: number, hi: number) =>
      Math.exp(Math.log(lo) + rand() * (Math.log(hi) - Math.log(lo)))
    let worst = 0
    for (let i = 0; i < 20000; i++) {
      const y = logUniform(1e-6, 1e13)
      const n = logUniform(1e-6, 1e13)
      const a = logUniform(1e-6, 1e9)
      const outcome = rand() < 0.5 ? 'YES' : 'NO'
      const shares = calculateCpmmShares({ YES: y, NO: n }, 0.5, a, outcome)
      worst = Math.max(worst, relError(shares, exactShares(y, n, a, outcome)))
    }
    expect(worst).toBeLessThanOrEqual(BOUND)
    // 0.001 shares' worth from a pool of 1e13 a side: the general form gives
    // 0 or a multiple of 0.00195.
    const y = 1e13
    const a = cost(y, y, 0.001, 'YES')
    expect(
      relError(
        calculateCpmmShares({ YES: y, NO: y }, 0.5, a, 'YES'),
        exactShares(y, y, a, 'YES')
      )
    ).toBeLessThanOrEqual(BOUND)
  })

  it('moves an everyday state by no more than the old formula was off', () => {
    // Pools from Ṁ10 to Ṁ1,000,000 at 1%-99%, trades of 0.1 to 100,000
    // shares: the new cost is within 8 U of the exact one, and it moves
    // from the old cost by at most the old cost's own error plus that.
    for (const q of [0.01, 0.1, 0.3, 0.5, 0.7, 0.9, 0.99]) {
      for (const k of [1e2, 1e6, 1e12]) {
        const { y, n } = poolAt(q, k)
        for (const s of [0.1, 10, 1000, 100000]) {
          for (const outcome of ['YES', 'NO'] as const) {
            const exact = exactCost(y, n, s, outcome)
            const a = cost(y, n, s, outcome)
            const former = formerCost(y, n, s, outcome)
            expect(relError(a, exact)).toBeLessThanOrEqual(BOUND)
            expect(Math.abs(a - former) / a).toBeLessThanOrEqual(
              relError(former, exact) + BOUND
            )
          }
        }
      }
    }
  })
})

// The trades GPT found minting shares in review of #4450, run on main's own
// path: every answer at p = 0.5, as on a cpmm-multi-1 market and on a
// cpmm-multi-2 one whose p's haven't moved (calculateCpmmMultiArbitrageBet and
// calculateCpmmMultiSumsToOneSale don't take the mechanism; they use p = 0.5
// math while every p is 0.5). A cpmm-multi-2 market also refuses a trade that
// leaves the answers off summing to one (placeBet's 403), but cpmm-multi-1 takes
// every one of these, so the trade itself must keep the books.
describe('linked trades at p = 0.5 keep the books (GPT fixtures from #4450)', () => {
  const answersAt = (qs: number[], ks: number[], pools?: number[][]) =>
    qs.map((q, i) => {
      const { y, n } = pools
        ? { y: pools[i][0], n: pools[i][1] }
        : poolAt(q, ks[i])
      const pool = { YES: y, NO: n }
      return {
        id: 'ABC'[i],
        contractId: 'c',
        userId: 'u',
        text: 'ABC'[i],
        createdTime: 0,
        index: i,
        isOther: false,
        poolYes: y,
        poolNo: n,
        p: 0.5,
        prob: getCpmmProbability(pool, 0.5),
        totalLiquidity: 0,
        subsidyPool: 0,
        probChanges: { day: 0, week: 0, month: 0 },
      } as unknown as Answer
    })

  type Trade =
    | { kind: 'buy'; answerId: string; outcome: 'YES' | 'NO'; amount: number }
    | { kind: 'sell'; answerId: string; outcome: 'YES' | 'NO'; shares: number }

  // Runs the trade through the math placeBet and sell-shares use. Returns how
  // much more the pools and the trader are owed in the worst outcome than the
  // trader put in (minted mana), and the shares booked.
  const run = (answers: Answer[], trade: Trade) => {
    const answer = answers.find((a) => a.id === trade.answerId)!
    const { newBetResult, otherBetResults } =
      trade.kind === 'buy'
        ? calculateCpmmMultiArbitrageBet(
            answers,
            answer,
            trade.outcome,
            trade.amount,
            undefined,
            [],
            {},
            noFees
          )
        : calculateCpmmMultiSumsToOneSale(
            answers,
            answer,
            trade.shares,
            trade.outcome,
            undefined,
            [],
            {},
            noFees
          )
    const legs = [
      { ...newBetResult, answer, outcome: trade.outcome },
      ...otherBetResults,
    ]
    const poolsAfter = Object.fromEntries(
      legs.map((l) => [l.answer.id, l.cpmmState.pool])
    )
    const moneyIn = sum(legs.flatMap((l) => l.takers.map((t) => t.amount)))
    const traderShares: { [id: string]: { YES: number; NO: number } } = {}
    for (const l of legs) {
      const s = sum(l.takers.map((t) => t.shares))
      traderShares[l.answer.id] ??= { YES: 0, NO: 0 }
      traderShares[l.answer.id][l.outcome as 'YES' | 'NO'] += s
    }
    // In each outcome w (answer w wins): what the pools pay their providers
    // (YES shares of w, NO shares of the rest) plus what the trader's shares
    // pay, against what the trader paid in. The worst case over w is mana
    // created. This checks one side only: a trade that leaves less owed than
    // was paid in burns a sliver of the trader's mana instead (the tiny-pools
    // sale burns 3.5e-9, before this change and after it).
    const minted =
      Math.max(
        ...answers.map((_, w) =>
          sum(
            answers.map((a, i) => {
              const before = { YES: a.poolYes, NO: a.poolNo }
              const after = poolsAfter[a.id] ?? before
              const side = i === w ? 'YES' : 'NO'
              return (
                after[side] - before[side] + (traderShares[a.id]?.[side] ?? 0)
              )
            })
          )
        )
      ) - moneyIn
    return {
      minted,
      sharesBooked: sum(newBetResult.takers.map((t) => t.shares)),
      moneyIn,
    }
  }

  it.each([
    {
      name: 'sale of 100,000 NO next to a 1e-13 long shot',
      qs: [1e-13, 0.34999999999996495, 0.6499999999999351],
      ks: [10000, 1e-10, 100],
      trade: { kind: 'sell', answerId: 'A', outcome: 'NO', shares: 100000 },
    },
    {
      name: 'Ṁ1 of NO next to a 1e-12 long shot',
      qs: [1e-12, 0.6 - 1e-12, 0.4],
      ks: [100, 1, 1e-6],
      trade: { kind: 'buy', answerId: 'C', outcome: 'NO', amount: 1 },
    },
    {
      name: 'Ṁ1 of NO next to a deep 1e-12 long shot',
      qs: [1e-12, 0.6 - 1e-12, 0.4],
      ks: [1e14, 1, 1e-6],
      trade: { kind: 'buy', answerId: 'C', outcome: 'NO', amount: 1 },
    },
    {
      name: 'sale of 1,000,000 NO at 1e-6',
      qs: [0.000001, 0.1999998, 0.7999992],
      ks: [1e12, 1e-16, 1e8],
      trade: { kind: 'sell', answerId: 'A', outcome: 'NO', shares: 1000000 },
    },
    {
      name: 'sale of 100,000 YES across tiny pools',
      qs: [0.25, 0.5, 0.25],
      ks: [1e-5, 1e-6, 1e-18],
      trade: { kind: 'sell', answerId: 'B', outcome: 'YES', shares: 100000 },
    },
    {
      // Found in review of this change: the exact cost, booked through the
      // general forward form, sold a third more shares than asked.
      name: 'sale of 0.0029296875 YES from two pools of 2.56e12 a side',
      qs: [0.5, 0.5],
      ks: [],
      pools: [
        [2.56e12, 2.56e12],
        [2.56e12, 2.56e12],
      ],
      trade: {
        kind: 'sell',
        answerId: 'A',
        outcome: 'YES',
        shares: 0.0029296875,
      },
    },
    {
      name: 'sale of 0.001 NO next to a deep 1e-12 long shot',
      qs: [1e-12, 0.6 - 1e-12, 0.4],
      ks: [1e14, 1, 1e-6],
      trade: { kind: 'sell', answerId: 'A', outcome: 'NO', shares: 0.001 },
    },
  ] as {
    name: string
    qs: number[]
    ks: number[]
    pools?: number[][]
    trade: Trade
  }[])(
    '$name: fills, mints nothing and sells no more than asked',
    ({ qs, ks, pools, trade }) => {
      const answers = answersAt(qs, ks, pools)
      const result = run(answers, trade)
      // A pool side is a double, so it can't record a change finer than its
      // own spacing (up to 2 U times its size: Ṁ0.002 at Ṁ1e13). The books
      // balance to 8 U of the largest pool side or amount in the trade; below
      // about Ṁ1.1e6 that is under 1e-9.
      const tolerance =
        8 *
        U *
        Math.max(
          1,
          ...answers.flatMap((a) => [a.poolYes, a.poolNo]),
          Math.abs(result.moneyIn),
          trade.kind === 'sell' ? trade.shares : 0
        )
      expect(result.minted).toBeLessThanOrEqual(tolerance)
      if (trade.kind === 'sell') {
        // Shares come back negative on a sale. All of them sell (to the
        // books' resolution), and never more than asked, to the request's own
        // scale.
        expect(trade.shares + result.sharesBooked).toBeLessThanOrEqual(
          tolerance
        )
        expect(-result.sharesBooked - trade.shares).toBeLessThanOrEqual(
          8 * U * trade.shares
        )
      } else {
        // The whole amount goes in, and buys shares.
        expect(Number.isFinite(result.moneyIn)).toBe(true)
        expect(Math.abs(result.moneyIn - trade.amount)).toBeLessThanOrEqual(
          tolerance
        )
        expect(result.sharesBooked).toBeGreaterThan(trade.amount)
      }
    }
  )
})
