import { sum } from 'lodash'
import {
  cpmmMulti2SumToOneCreationPools,
  getCpmmLiquidityPoolWeights,
  getCpmmPoolAtProb,
  getCpmmProbability,
  getLiquidityIssues,
  getLiquiditySharesByUser,
  getLiquiditySharesTotal,
  MultiPools,
} from './calculate-cpmm'
import { Answer } from './answer'
import { CPMMContract, marketUsesLpUnits, usesLpUnits } from './contract'
import { LiquidityProvision } from './liquidity-provision'
import {
  getJointPending,
  getLiquidityDeployPlan,
  getLiquidityPoolsValue,
  getOwnPendingByUser,
  getPendingBucketSplit,
  getRowDeployAmount,
  LiquidityDeployPlan,
  LiquidityPools,
  PendingBuckets,
} from './liquidity-units'
import {
  getLiquidityPoolPayouts,
  getLiquidityPoolProbPayouts,
  getMarketCancelPayouts,
  getMultiLiquidityPoolPayouts,
} from './payouts-fixed'

let nextTime = 1
// A row from before LP shares: it counts its amount.
const par = (
  userId: string,
  amount: number,
  id = userId
): LiquidityProvision => ({
  id,
  userId,
  amount,
  contractId: 'm',
  createdTime: nextTime++,
})
// An add recorded as its provider's own pending liquidity.
const add = (
  userId: string,
  amount: number,
  id = userId,
  answerId?: string
): LiquidityProvision => ({
  ...par(userId, amount, id),
  shares: 0,
  pending: amount,
  ...(answerId ? { answerId } : {}),
})

const binary = (YES: number, NO: number, p = 0.5): LiquidityPools => ({
  kind: 'binary',
  pool: { YES, NO },
  p,
})
const linked = (probs: number[], ante: number): LiquidityPools => ({
  kind: 'linked',
  answers: Object.fromEntries(
    cpmmMulti2SumToOneCreationPools(probs, ante).map((x, i) => [
      'a' + i,
      { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
    ])
  ),
})

// The state a run of the drizzle leaves, as its writes would.
type State = {
  pools: LiquidityPools
  buckets: PendingBuckets
  rows: LiquidityProvision[]
}
const apply = (state: State, plan: LiquidityDeployPlan): State => {
  const pools: LiquidityPools =
    state.pools.kind === 'binary'
      ? plan.pools.length > 0
        ? { kind: 'binary', ...plan.pools[0].after }
        : state.pools
      : {
          kind: 'linked',
          answers: {
            ...state.pools.answers,
            ...Object.fromEntries(
              plan.pools.map((x) => [x.answerId as string, x.after])
            ),
          },
        }
  const buckets: PendingBuckets = { market: 0, answers: {} }
  for (const b of plan.buckets)
    if (b.answerId === undefined) buckets.market = b.after
    else buckets.answers[b.answerId] = b.after
  const updated = Object.fromEntries(plan.rows.map((r) => [r.id, r]))
  return {
    pools,
    buckets,
    rows: [
      ...state.rows.map((l) =>
        updated[l.id]
          ? {
              ...l,
              pending: updated[l.id].pending,
              shares: updated[l.id].shares,
              deploys: updated[l.id].deploys,
            }
          : l
      ),
      ...plan.adjustments.map((a, i) => ({
        ...par(a.userId, 0, `adj-${nextTime}-${i}`),
        shares: a.shares,
      })),
    ],
  }
}
const run = (state: State, pace = 0.5, now = 1000) =>
  getLiquidityDeployPlan({
    pools: state.pools,
    buckets: state.buckets,
    liquidities: state.rows,
    jointPace: { market: pace, answer: pace },
    now,
  })
// What a share is worth, and what each provider's shares are.
const valueOf = (state: State) =>
  getLiquidityPoolsValue(
    state.pools,
    getJointPending(getPendingBucketSplit(state.buckets, state.rows))
  )
const worth = (state: State, userId: string) =>
  ((getLiquiditySharesByUser(state.rows)[userId] ?? 0) * valueOf(state)) /
  getLiquiditySharesTotal(state.rows)

describe('which markets keep LP shares', () => {
  it('binary markets and cpmm-multi-2 markets whose answers sum to one', () => {
    expect(usesLpUnits({ mechanism: 'cpmm-1' })).toBe(true)
    expect(
      usesLpUnits({ mechanism: 'cpmm-multi-2', shouldAnswersSumToOne: true })
    ).toBe(true)
    expect(
      usesLpUnits({ mechanism: 'cpmm-multi-2', shouldAnswersSumToOne: false })
    ).toBe(false)
    expect(
      usesLpUnits({ mechanism: 'cpmm-multi-1', shouldAnswersSumToOne: true })
    ).toBe(false)
    expect(usesLpUnits({ mechanism: 'none' })).toBe(false)
  })

  it('count in them once the switch is on or a row carries them, and never otherwise', () => {
    const binaryMarket = { mechanism: 'cpmm-1' }
    const independent = {
      mechanism: 'cpmm-multi-2',
      shouldAnswersSumToOne: false,
    }
    const legacy = [par('a', 100)]
    const withShares = [par('a', 100), add('b', 10)]
    expect(marketUsesLpUnits(binaryMarket, legacy, false)).toBe(false)
    expect(marketUsesLpUnits(binaryMarket, legacy, true)).toBe(true)
    expect(marketUsesLpUnits(binaryMarket, withShares, false)).toBe(true)
    // The switch is committed off.
    expect(marketUsesLpUnits(binaryMarket, legacy)).toBe(false)
    for (const on of [true, false]) {
      expect(marketUsesLpUnits(independent, withShares, on)).toBe(false)
      expect(marketUsesLpUnits(independent, legacy, on)).toBe(false)
    }
  })
})

describe('buckets of pending liquidity', () => {
  it('split each bucket between the rows that own part of it and what is joint', () => {
    const rows = [
      par('a', 1000),
      add('b', 40, 'b1'),
      add('b', 10, 'b2'),
      add('c', 25, 'c1', 'a0'),
    ]
    const split = getPendingBucketSplit(
      { market: 80, answers: { a0: 25, a1: 7 } },
      rows
    )
    expect(split.map((b) => b.answerId)).toEqual([undefined, 'a0', 'a1'])
    const [market, a0, a1] = split
    expect(market.rows.map((r) => [r.id, r.own])).toEqual([
      ['b1', 40],
      ['b2', 10],
    ])
    expect(market).toMatchObject({ total: 80, own: 50, joint: 30, scale: 1 })
    expect(a0).toMatchObject({ total: 25, own: 25, joint: 0, scale: 1 })
    expect(a0.rows.map((r) => r.userId)).toEqual(['c'])
    // Nobody's row names a1: all of it is joint.
    expect(a1).toMatchObject({ total: 7, own: 0, joint: 7, rows: [] })
    expect(getOwnPendingByUser(split)).toEqual({ b: 50, c: 25 })
    expect(getJointPending(split)).toBe(37)
  })

  it('scale every row down where the rows say more than the bucket holds, so no more is ever paid than it has', () => {
    const rows = [add('b', 60, 'b1'), add('c', 40, 'c1')]
    // An old scheduler put 50 of the 100 into the pools without lowering
    // the rows.
    const [market] = getPendingBucketSplit({ market: 50, answers: {} }, rows)
    expect(market.scale).toBeCloseTo(0.5, 12)
    expect(market.rows.map((r) => r.own)).toEqual([30, 20])
    expect(market.rows.map((r) => r.pending)).toEqual([60, 40])
    expect(market.own).toBeLessThanOrEqual(50)
    expect(market.joint).toBe(0)
    // An empty bucket gives its rows nothing.
    const [empty] = getPendingBucketSplit({ market: 0, answers: {} }, rows)
    expect(empty).toMatchObject({ total: 0, own: 0, joint: 0 })
    expect(empty.rows.map((r) => r.own)).toEqual([0, 0])
    // Odd amounts: the scaled parts never add up to more than the bucket.
    const odd = [0.1, 0.2, 0.7, 1 / 3, 17.17].map((x, i) => add('u' + i, x))
    for (const holds of [0.3, 1 / 7, 1e-9, 18.5033333]) {
      const [b] = getPendingBucketSplit({ market: holds, answers: {} }, odd)
      expect(b.own).toBeLessThanOrEqual(holds)
      expect(sum(b.rows.map((r) => r.own))).toBeLessThanOrEqual(
        holds * (1 + 1e-15)
      )
    }
  })

  it('count only rows that keep LP shares, and only their own bucket', () => {
    const rows = [
      // A row without shares counts its amount at par, pending or not.
      { ...par('a', 100), pending: 100 },
      // Not numbers a row can own.
      { ...add('b', 10, 'b1'), pending: NaN },
      { ...add('b', 10, 'b2'), pending: -5 },
      { ...add('b', 10, 'b3'), pending: 0 },
      // An answer with no bucket (not on an open market).
      add('c', 10, 'c1', 'gone'),
    ]
    const split = getPendingBucketSplit({ market: 30, answers: {} }, rows)
    expect(split).toHaveLength(1)
    expect(split[0]).toMatchObject({ rows: [], own: 0, joint: 30 })
    // A bucket stored as a hair under 0, or not a number, holds nothing.
    for (const stored of [-1e-12, NaN, -5]) {
      const [b] = getPendingBucketSplit({ market: stored, answers: {} }, [
        add('b', 10),
      ])
      expect(b).toMatchObject({ total: 0, own: 0, joint: 0 })
    }
  })
})

describe('LP shares issued as the drizzle puts liquidity in', () => {
  it("leave an add its provider's own until it is in, and issue each part at the pools' value then (Tod's example)", () => {
    // A has 100 LP shares in a pool worth 100. B adds 10.
    let state: State = {
      pools: binary(100, 100),
      buckets: { market: 10, answers: {} },
      rows: [par('a', 100), add('b', 10)],
    }
    expect(valueOf(state)).toBeCloseTo(100, 9)
    // Before any of it is in: B holds no shares, and A's are worth what
    // they were. B's 10 is B's own.
    expect(getLiquiditySharesByUser(state.rows)).toEqual({ a: 100, b: 0 })
    expect(worth(state, 'a')).toBeCloseTo(100, 9)
    const contract = {
      pool: { YES: 100, NO: 100 },
      subsidyPool: 10,
    } as unknown as CPMMContract
    for (const outcome of ['YES', 'NO'])
      expect(getLiquidityPoolPayouts(contract, outcome, state.rows)).toEqual([
        { userId: 'a', payout: 100 },
        { userId: 'b', payout: 10 },
      ])

    // Four runs, the pool's value moving between them as traders win and
    // lose: each puts a quarter in, at what a share is worth then.
    const moves = [1, 0.8, 1.3, 0.55]
    let bought = 0
    for (let i = 0; i < 4; i++) {
      // Trading since the last run: the pool is worth this much of what it
      // was.
      if (state.pools.kind !== 'binary') throw new Error('binary')
      state = {
        ...state,
        pools: binary(
          state.pools.pool.YES * moves[i],
          state.pools.pool.NO * moves[i]
        ),
      }
      const before = { a: worth(state, 'a'), b: worth(state, 'b') }
      const plan = run(state, 0.5, 1000 + i)
      expect(plan.amount).toBeCloseTo(2.5, 12)
      expect(plan.rows).toHaveLength(1)
      // The price of a share before the run.
      const price = valueOf(state) / getLiquiditySharesTotal(state.rows)
      expect(plan.rows[0].issued).toBeCloseTo(2.5 / price, 9)
      state = apply(state, plan)
      // B's part bought exactly its mana's worth; nobody else's value
      // moved.
      expect(worth(state, 'b') - before.b).toBeCloseTo(2.5, 9)
      expect(worth(state, 'a')).toBeCloseTo(before.a, 9)
      bought += plan.rows[0].issued
    }
    const row = state.rows.find((l) => l.id === 'b')!
    expect(row.pending).toBe(0)
    expect(row.shares).toBeCloseTo(bought, 12)
    expect(row.deploys).toHaveLength(4)
    expect(row.deploys!.map((d) => d.time)).toEqual([1000, 1001, 1002, 1003])
    expect(sum(row.deploys!.map((d) => d.amount))).toBeCloseTo(10, 12)
    expect(state.buckets.market).toBe(0)
    // The amount it put in is still the row's amount: what a cancellation
    // refunds.
    expect(row.amount).toBe(10)
    // With the price where it was, B's shares would be 10 of 110.
    const still: State = {
      pools: binary(100, 100),
      buckets: { market: 10, answers: {} },
      rows: [par('a', 100), add('b', 10)],
    }
    let s = still
    for (let i = 0; i < 4; i++) s = apply(s, run(s))
    expect(getCpmmLiquidityPoolWeights(s.rows).b).toBeCloseTo(10 / 110, 12)
  })

  it('take a quarter of the amount on each run, the last part taking what is left', () => {
    expect(getRowDeployAmount({ amount: 10, pending: 10 })).toBe(2.5)
    expect(getRowDeployAmount({ amount: 10, pending: 5 })).toBe(2.5)
    expect(getRowDeployAmount({ amount: 10, pending: 2.5 })).toBe(2.5)
    // A hair over a quarter left goes with it; under a quarter, all of it.
    expect(getRowDeployAmount({ amount: 10, pending: 2.5000000001 })).toBe(
      2.5000000001
    )
    expect(getRowDeployAmount({ amount: 10, pending: 1 })).toBe(1)
    // Clearly more than a quarter left: a quarter.
    expect(getRowDeployAmount({ amount: 10, pending: 2.6 })).toBe(2.5)
    // An amount that isn't a positive number: all of it at once.
    expect(getRowDeployAmount({ amount: 0, pending: 3 })).toBe(3)

    // An add of less than Ṁ0.04 goes in whole: its quarters would be under
    // LP_SMALLEST_PART.
    expect(getRowDeployAmount({ amount: 1e-3, pending: 1e-3 })).toBe(1e-3)
    expect(getRowDeployAmount({ amount: 0.04, pending: 0.04 })).toBe(0.01)

    // Amounts whose quarters don't add back up exactly still end at 0 in
    // four runs, with nothing left in the bucket.
    for (const amount of [
      0.1,
      1 / 3,
      7.77,
      0.04,
      123456.789,
      0.30000000000000004,
    ]) {
      let state: State = {
        pools: binary(1000, 1000),
        buckets: { market: amount, answers: {} },
        rows: [par('a', 1000), add('b', amount)],
      }
      for (let i = 0; i < 4; i++) {
        const plan = run(state)
        expect(plan.rows).toHaveLength(1)
        state = apply(state, plan)
      }
      const row = state.rows.find((l) => l.id === 'b')!
      expect(row.pending).toBe(0)
      expect(row.deploys).toHaveLength(4)
      // The parts add back up to the amount, to a few ulps of it.
      expect(
        Math.abs(sum(row.deploys!.map((d) => d.amount)) - amount)
      ).toBeLessThanOrEqual(4 * Number.EPSILON * amount)
      expect(state.buckets.market).toBe(0)
      // A fifth run has nothing to do.
      expect(run(state).amount).toBe(0)
    }

    // After a withdrawal returned part of it, what is left goes in in four
    // parts of it: 6 of 10 as 1.5 four times, not as 2.5, 2.5 and 1.
    let state: State = {
      pools: binary(1000, 1000),
      buckets: { market: 6, answers: {} },
      rows: [par('a', 1000), { ...add('b', 10), pending: 6 }],
    }
    const parts: number[] = []
    for (let i = 0; i < 4; i++) {
      const plan = run(state)
      parts.push(plan.rows[0].amount)
      state = apply(state, plan)
    }
    expect(parts).toEqual([1.5, 1.5, 1.5, 1.5])
    expect(state.rows.find((l) => l.id === 'b')!.pending).toBe(0)
  })

  it('issue every row of one run its shares at one price', () => {
    // The pool is worth 80 on 100 shares out: a share is worth 0.8.
    const state: State = {
      pools: binary(80, 80),
      buckets: { market: 300, answers: {} },
      rows: [
        par('a', 100),
        add('b', 100, 'b1'),
        add('c', 40, 'c1'),
        add('b', 160, 'b2'),
      ],
    }
    const plan = run(state)
    expect(plan.poolValue).toBeCloseTo(80, 9)
    expect(plan.shares).toBe(100)
    expect(plan.rows.map((r) => [r.id, r.amount])).toEqual([
      ['b1', 25],
      ['c1', 10],
      ['b2', 40],
    ])
    for (const row of plan.rows)
      expect(row.issued / row.amount).toBeCloseTo(100 / 80, 12)
    // All of it goes into the pool in one add.
    expect(plan.amount).toBeCloseTo(75, 12)
    expect(plan.pools).toHaveLength(1)
    expect(plan.pools[0].after.pool.YES).toBeCloseTo(155, 9)
    expect(plan.buckets[0]).toMatchObject({ before: 300, own: 75, joint: 0 })
    expect(plan.buckets[0].after).toBeCloseTo(225, 12)
    // The same through getLiquidityIssues: one price, whatever the order.
    const issue = getLiquidityIssues(
      state.rows,
      [
        { userId: 'c', amount: 10 },
        { userId: 'b', amount: 25 },
      ],
      80
    )
    expect(issue.shares).toEqual([12.5, 31.25])
    expect(issue.totalShares).toBe(100)
  })

  it('issue the joint part no shares: it belongs to the shares already', () => {
    // 60 pending from before rows carried `pending`, beside B's own 40.
    const state: State = {
      pools: binary(500, 500),
      buckets: { market: 100, answers: {} },
      rows: [par('a', 500), par('old', 60), add('b', 40)],
    }
    // What the holders own between them: the pool and the joint 60.
    expect(valueOf(state)).toBeCloseTo(560, 9)
    const before = { a: worth(state, 'a'), old: worth(state, 'old') }
    const plan = run(state, 0.25)
    // A quarter of the joint 60 at this pace, and a quarter of B's 40.
    expect(plan.buckets[0]).toMatchObject({ joint: 15, own: 10 })
    expect(plan.amount).toBeCloseTo(25, 12)
    expect(plan.rows.map((r) => r.id)).toEqual(['b'])
    expect(plan.rows[0].issued).toBeCloseTo((10 * 560) / 560, 9)
    const after = apply(state, plan)
    expect(worth(after, 'a')).toBeCloseTo(before.a, 9)
    expect(worth(after, 'old')).toBeCloseTo(before.old, 9)
    expect(worth(after, 'b')).toBeCloseTo(10, 9)
    // Joint pending of Ṁ1 or less goes in whole.
    const small = run(
      { ...state, buckets: { market: 40.5, answers: {} } },
      0.25
    )
    expect(small.buckets[0]).toMatchObject({ joint: 0.5, own: 10 })
  })

  it('grant the first provider the pools before issuing where nobody holds shares', () => {
    // Everyone has taken out at least what they had: resolution would pay
    // the pool to A, the first provider. B's add may not take it.
    const state: State = {
      pools: binary(200, 200),
      buckets: { market: 40, answers: {} },
      rows: [par('a', 100, 'a1'), par('a', -150, 'a2'), add('b', 40)],
    }
    expect(getLiquiditySharesTotal(state.rows)).toBe(0)
    const plan = run(state)
    // A's offset to 0, then the grant of the pools' value, at par.
    expect(plan.adjustments).toEqual([
      { userId: 'a', shares: 50 },
      { userId: 'a', shares: 200 },
    ])
    expect(plan.shares).toBe(200)
    expect(plan.rows[0].issued).toBeCloseTo(10, 9)
    const after = apply(state, plan)
    expect(worth(after, 'a')).toBeCloseTo(200, 9)
    expect(worth(after, 'b')).toBeCloseTo(10, 9)

    // A provider below 0 shares is brought back to 0 before being issued
    // any, so their part buys what it is worth.
    const hole: State = {
      pools: binary(100, 100),
      buckets: { market: 40, answers: {} },
      rows: [
        par('a', 100, 'a1'),
        par('b', 50, 'b1'),
        par('b', -80, 'b2'),
        add('b', 40, 'b3'),
      ],
    }
    const filled = run(hole)
    expect(filled.adjustments).toEqual([{ userId: 'b', shares: 30 }])
    expect(filled.rows[0].issued).toBeCloseTo(10, 9)
    expect(worth(apply(hole, filled), 'b')).toBeCloseTo(10, 9)
  })

  it("offset an old hole no single double fills with several exact rows, so nobody's part waits for it (the GPT reviewer)", () => {
    // B's old rows +10.000000000000002 and -110 need 99.999999999999998.
    const state: State = {
      pools: binary(500, 500),
      buckets: { market: 120, answers: {} },
      rows: [
        par('a', 500, 'a1'),
        par('b', 10.000000000000002, 'b1'),
        par('b', -110, 'b2'),
        add('b', 20, 'b3'),
        add('c', 100, 'c1'),
      ],
    }
    const plan = run(state, 0.5)
    expect(plan.rowsWait).toBeUndefined()
    expect(plan.rows.map((r) => r.id).sort()).toEqual(['b3', 'c1'])
    const after = apply(state, plan)
    // B comes to exactly 0 before their part, then holds what it bought.
    expect(getLiquiditySharesByUser(after.rows).b).toBeCloseTo(5, 9)
    expect(worth(after, 'c')).toBeCloseTo(25, 9)
  })

  it('defer only a provider whose old rows no rows can offset, issue everyone else at the same price, and still put the joint part in', () => {
    // B's old rows are past what a double holds: no offset brings them to 0.
    const state: State = {
      pools: binary(100, 100),
      buckets: { market: 150, answers: {} },
      rows: [
        par('a', 100, 'a1'),
        par('b', -1e308, 'b1'),
        par('b', -1e308, 'b2'),
        add('b', 40, 'b4'),
        add('c', 100, 'c1'),
      ],
    }
    const plan = run(state, 0.5)
    expect(plan.rowsWait).toContain('b')
    // C's quarter goes in at the price before the run; B's waits.
    expect(plan.rows.map((r) => r.id)).toEqual(['c1'])
    // At the price before the run: 100 shares for the pool's 100 and the
    // joint 10.
    expect(plan.rows[0].issued).toBeCloseTo((25 * 100) / 110, 9)
    expect(plan.adjustments).toEqual([])
    // The joint 10 still goes in at its pace, with C's 25.
    expect(plan.buckets[0]).toMatchObject({ joint: 5, own: 25 })
    expect(plan.amount).toBe(30)
    expect(plan.buckets[0].after).toBe(120)
  })

  it('put each bucket into its own pools on a linked market, and leave a bucket whose pools cannot take it', () => {
    const pools = linked([0.5, 0.3, 0.2], 3000)
    if (pools.kind !== 'linked') throw new Error('linked')
    const state: State = {
      pools,
      buckets: { market: 80, answers: { a0: 0, a1: 20, a2: 0 } },
      rows: [par('a', 3000), add('b', 80, 'b1'), add('c', 20, 'c1', 'a1')],
    }
    const probs = (x: MultiPools) =>
      Object.values(x).map(({ pool, p }) => getCpmmProbability(pool, p))
    const before = probs(pools.answers)
    const plan = run(state)
    expect(plan.buckets.map((b) => [b.answerId, b.own, b.after])).toEqual([
      [undefined, 20, 60],
      ['a0', 0, 0],
      ['a1', 5, 15],
      ['a2', 0, 0],
    ])
    expect(plan.amount).toBeCloseTo(25, 12)
    // One price for both rows, though they go into different pools.
    expect(plan.rows.map((r) => r.id)).toEqual(['b1', 'c1'])
    expect(plan.rows[0].issued / 20).toBeCloseTo(plan.rows[1].issued / 5, 12)
    const after = apply(state, plan)
    if (after.pools.kind !== 'linked') throw new Error('linked')
    // No price moved, and the pools are worth 25 more.
    probs(after.pools.answers).forEach((q, i) =>
      expect(q).toBeCloseTo(before[i], 9)
    )
    expect(valueOf(after) - valueOf(state)).toBeCloseTo(25, 6)
    expect(worth(after, 'b')).toBeCloseTo(20, 6)
    expect(worth(after, 'c')).toBeCloseTo(5, 6)
    expect(worth(after, 'a')).toBeCloseTo(worth(state, 'a'), 6)
    // Every answer's pool changed: the market's part goes into all three.
    expect(plan.pools.map((x) => x.answerId).sort()).toEqual(['a0', 'a1', 'a2'])

    // An answer pushed outside 1%-99% takes none of its own bucket now.
    const a1 = pools.answers.a1
    const outside: State = {
      ...state,
      pools: {
        kind: 'linked',
        answers: {
          ...pools.answers,
          a1: { pool: getCpmmPoolAtProb(a1.pool, a1.p, 0.004), p: a1.p },
        },
      },
    }
    const waiting = run(outside)
    const a1Bucket = waiting.buckets.find((b) => b.answerId === 'a1')!
    expect(a1Bucket.waits).toBeDefined()
    expect(a1Bucket).toMatchObject({ own: 0, joint: 0, after: 20 })
    expect(waiting.rows.map((r) => r.id)).toEqual(['b1'])
    // With every answer outside, nothing goes in at all.
    const none: State = {
      ...state,
      pools: {
        kind: 'linked',
        answers: Object.fromEntries(
          Object.entries(pools.answers).map(([id, { pool, p }], i) => [
            id,
            { pool: getCpmmPoolAtProb(pool, p, i === 0 ? 0.995 : 0.0025), p },
          ])
        ),
      },
    }
    const stuck = run(none)
    expect(stuck.amount).toBe(0)
    expect(stuck.rows).toEqual([])
    expect(stuck.pools).toEqual([])
    expect(stuck.rowsWait).toBeDefined()
    expect(stuck.buckets.map((b) => b.after)).toEqual([80, 0, 20, 0])
  })

  it('put in only what the bucket holds where the rows say more, and bring the rows back in step', () => {
    // An old scheduler put half of B's 80 into the pools without issuing
    // shares or lowering the row.
    let state: State = {
      pools: binary(1000, 1000),
      buckets: { market: 40, answers: {} },
      rows: [par('a', 1000), add('b', 80)],
    }
    const plan = run(state)
    // The row comes down to the 40 the bucket holds for it, and a quarter
    // of that goes in and is issued shares.
    expect(plan.rows[0]).toMatchObject({ amount: 10, pending: 30 })
    expect(plan.amount).toBe(10)
    expect(plan.buckets[0].after).toBe(30)
    for (let i = 0; i < 4; i++) state = apply(state, run(state))
    const row = state.rows.find((l) => l.id === 'b')!
    expect(row.pending).toBe(0)
    expect(state.buckets.market).toBe(0)
    expect(sum(row.deploys!.map((d) => d.amount))).toBeCloseTo(40, 12)
    // B holds shares for the 40 that went in with them.
    expect(worth(state, 'b')).toBeCloseTo(40, 6)
  })
})

describe('what resolution pays the providers with pending liquidity of their own', () => {
  const answersOf = (pools: MultiPools, subsidy: { [id: string]: number }) =>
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
  const byUser = (payouts: { userId: string; payout: number }[]) =>
    Object.fromEntries(payouts.map((x) => [x.userId, x.payout]))

  it('is their own pending whole, and their share of the pool payout and the joint pending', () => {
    // A and old hold 400 and 100 at par; 30 of pending is joint, 50 is
    // B's own and 20 C's.
    const rows = [par('a', 400), par('old', 100), add('b', 50), add('c', 20)]
    const contract = {
      pool: { YES: 700, NO: 300 },
      subsidyPool: 100,
    } as unknown as CPMMContract
    const yes = byUser(getLiquidityPoolPayouts(contract, 'YES', rows))
    expect(yes).toEqual({
      a: 0.8 * (700 + 30),
      old: 0.2 * (700 + 30),
      b: 50,
      c: 20,
    })
    const no = byUser(getLiquidityPoolPayouts(contract, 'NO', rows))
    expect(no.b).toBe(50)
    expect(no.a).toBeCloseTo(0.8 * 330, 9)
    // Nothing is made or lost: the pool's payout and everything pending.
    expect(sum(Object.values(yes))).toBeCloseTo(700 + 100, 9)
    expect(sum(Object.values(no))).toBeCloseTo(300 + 100, 9)
    // A resolution to a probability, the same way.
    const mkt = byUser(
      getLiquidityPoolProbPayouts(contract, { YES: 0.25, NO: 0.75 }, rows)
    )
    expect(mkt.b).toBe(50)
    expect(mkt.c).toBe(20)
    expect(sum(Object.values(mkt))).toBeCloseTo(
      0.25 * 700 + 0.75 * 300 + 100,
      9
    )
    // A provider with shares and pending of their own gets both.
    const both = [par('a', 400), { ...add('b', 60), shares: 100, pending: 20 }]
    const paid = byUser(getLiquidityPoolPayouts(contract, 'YES', both))
    expect(paid.b).toBeCloseTo(20 + 0.2 * (700 + 80), 9)
    expect(sum(Object.values(paid))).toBeCloseTo(800, 9)
  })

  it('never pays out more than the buckets and pools hold where rows say more than a bucket has', () => {
    const rows = [par('a', 400), add('b', 60), add('c', 40)]
    // The rows say 100; the bucket holds 25.
    const contract = {
      pool: { YES: 700, NO: 300 },
      subsidyPool: 25,
    } as unknown as CPMMContract
    for (const outcome of ['YES', 'NO'] as const) {
      const paid = byUser(getLiquidityPoolPayouts(contract, outcome, rows))
      expect(paid.b).toBeCloseTo(15, 12)
      expect(paid.c).toBeCloseTo(10, 12)
      expect(paid.a).toBeCloseTo(contract.pool[outcome], 9)
      expect(sum(Object.values(paid))).toBeLessThanOrEqual(
        contract.pool[outcome] + 25 + 1e-9
      )
    }
    // An emptied bucket: the rows' pending pays nothing.
    const empty = { ...contract, subsidyPool: 0 } as unknown as CPMMContract
    expect(byUser(getLiquidityPoolPayouts(empty, 'YES', rows))).toEqual({
      a: 700,
    })
  })

  it('on a linked market, over the market bucket and every answer bucket', () => {
    const pools = linked([0.6, 0.3, 0.1], 5000)
    if (pools.kind !== 'linked') throw new Error('linked')
    const rows = [
      par('a', 5000),
      add('b', 80, 'b1'),
      add('c', 20, 'c1', 'a1'),
      add('b', 5, 'b2', 'a2'),
    ]
    const subsidy = { a0: 0, a1: 20, a2: 12 }
    const answers = answersOf(pools.answers, subsidy)
    const pending = 80 + 20 + 12 + 33
    for (const resolutions of [
      { a0: 1 },
      { a1: 1 },
      { a2: 1 },
      { a0: 0.5, a1: 0.25, a2: 0.25 },
    ] as { [id: string]: number }[]) {
      const paid = byUser(
        getMultiLiquidityPoolPayouts(answers, resolutions, rows, 80 + 33)
      )
      const poolPayout = sum(
        answers.map((a) => {
          const w = resolutions[a.id] ?? 0
          return w * a.poolYes + (1 - w) * a.poolNo
        })
      )
      // B's own 85 and C's own 20, whichever way it resolves.
      expect(paid.b).toBeCloseTo(85, 9)
      expect(paid.c).toBeCloseTo(20, 9)
      // A holds every share: the pools' payout and the joint 33 + 7.
      expect(paid.a).toBeCloseTo(poolPayout + 40, 6)
      expect(sum(Object.values(paid))).toBeCloseTo(poolPayout + pending, 6)
    }
  })

  it('is unchanged where no row carries pending of its own', () => {
    const rows = [par('a', 400), par('b', 100)]
    const contract = {
      pool: { YES: 700, NO: 300 },
      subsidyPool: 100,
    } as unknown as CPMMContract
    expect(getLiquidityPoolPayouts(contract, 'YES', rows)).toEqual([
      { userId: 'a', payout: 0.8 * 800 },
      { userId: 'b', payout: 0.2 * 800 },
    ])
  })

  it("leaves a cancellation refunding each provider's net, pending included", () => {
    const rows = [
      par('a', 400),
      { ...add('b', 60), pending: 15, shares: 44 },
      { ...par('b', -10, 'bw'), shares: -9 },
    ]
    const { liquidityPayouts } = getMarketCancelPayouts([], rows)
    expect(byUser(liquidityPayouts)).toEqual({ a: 400, b: 50 })
  })
})

describe('the review of cbf5b5cd4', () => {
  // A quiet answer at 1%, Ṁ100 a side, with Ṁ3,055 in its bucket for a row
  // that says 6,110 (an old scheduler put the rest in as if it were joint).
  const quiet = (p = 0.01): State => ({
    pools: {
      kind: 'linked',
      answers: {
        a: { pool: { YES: 100, NO: 100 }, p },
        b: { pool: { YES: 100, NO: 100 }, p: 0.99 },
      },
    },
    buckets: { market: 0, answers: { a: 3055, b: 0 } },
    rows: [{ ...par('h', 200), shares: 200 }, add('u', 6110, 'u1', 'a')],
  })

  it('puts a row brought down to its part of its bucket in in four parts of that (the GPT reviewer: 1,527.50 once, then stuck)', () => {
    let state = quiet()
    const parts: number[] = []
    for (let i = 0; i < 4; i++) {
      const plan = run(state)
      expect(plan.buckets.find((b) => b.answerId === 'a')?.waits).toBe(
        undefined
      )
      parts.push(plan.amount)
      state = apply(state, plan)
    }
    expect(parts).toEqual([763.75, 763.75, 763.75, 763.75])
    expect(state.rows.find((l) => l.id === 'u1')!.pending).toBe(0)
    expect(state.buckets.answers.a).toBe(0)
  })

  it('takes quarters of what an add puts in, where its row says less than its amount', () => {
    // Brought down to half, nothing in yet: quarters of the half.
    expect(
      getRowDeployAmount({ amount: 6110, pending: 3055, deployed: 0 })
    ).toBe(763.75)
    // A row whose pending and parts in make up its amount: quarters of it.
    expect(getRowDeployAmount({ amount: 100, pending: 75, deployed: 25 })).toBe(
      25
    )
    expect(getRowDeployAmount({ amount: 100, pending: 100, deployed: 0 })).toBe(
      25
    )
  })
})

describe('the review of 575ccaa97', () => {
  it('takes quarters of what is there however little less it is than the amount (the GPT reviewer: 2,500,000 three times)', () => {
    // A Ṁ10,000,000 add backed by Ṁ9,999,999.99 of its bucket.
    expect(
      getRowDeployAmount({ amount: 1e7, pending: 9999999.99, deployed: 0 })
    ).toBe(2499999.9975)
    let state: State = {
      pools: binary(1e7, 1e7),
      buckets: { market: 9999999.99, answers: {} },
      rows: [{ ...par('h', 1e7), shares: 1e7 }, add('u', 1e7, 'u1')],
    }
    const parts: number[] = []
    for (let i = 0; i < 4; i++) {
      const plan = run(state)
      parts.push(plan.amount)
      state = apply(state, plan)
    }
    // Each a quarter of the 9,999,999.99, to the rounding of what is left.
    for (const part of parts) expect(part).toBeCloseTo(2499999.9975, 6)
    expect(sum(parts)).toBeCloseTo(9999999.99, 6)
    expect(state.rows.find((l) => l.id === 'u1')!.pending).toBe(0)
    expect(state.buckets.market).toBe(0)
  })
})
