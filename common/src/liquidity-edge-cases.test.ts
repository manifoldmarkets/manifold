import { sum } from 'lodash'
import { Answer } from './answer'
import {
  addAnswerToCpmmMulti2Pools,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  cpmmMulti2MaxDepthPools,
  cpmmMulti2SumToOneCreationPools,
  getCpmmMultiSumToOnePoolValue,
  getCpmmPoolValue,
  getCpmmProbability,
  getLiquidityIssues,
  MultiPools,
} from './calculate-cpmm'
import { Contract, CPMMContract } from './contract'
import { LiquidityProvision } from './liquidity-provision'
import {
  depositsExactly,
  DRIZZLE_PENDING_THRESHOLD,
  getAddLiquidityFields,
  getLiquidityDeployPlan,
  getPendingBucketSplit,
  getPendingReconciliation,
  getRowDeployAmount,
  isWritableDeployPlan,
  LiquidityDeployPlan,
} from './liquidity-units'
import {
  getLiquidityWithdrawalPlan,
  largestThatFits,
  LiquidityWithdrawalPlan,
  LiquidityWithdrawalRefusal,
  LiquidityWithdrawalRequest,
} from './liquidity-withdrawal'
import {
  getLiquidityPoolPayouts,
  getMultiLiquidityPoolPayouts,
} from './payouts-fixed'
import { exactDecimalSum } from './util/math'

const ON = { lpUnitsEnabled: true, linkedPoolWithdrawalEnabled: true }
const OFF = { lpUnitsEnabled: false, linkedPoolWithdrawalEnabled: false }

let nextTime = 1
const par = (userId: string, amount: number, id = userId) =>
  ({
    id,
    userId,
    amount,
    contractId: 'm',
    createdTime: nextTime++,
  } as LiquidityProvision)
const add = (userId: string, amount: number, id: string, pending = amount) =>
  ({ ...par(userId, amount, id), shares: 0, pending } as LiquidityProvision)

const binaryMarket = (
  pool: { YES: number; NO: number },
  subsidyPool = 0,
  p = 0.5
) =>
  ({
    id: 'm',
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    creatorId: 'house',
    token: 'MANA',
    isResolved: false,
    pool,
    p,
    subsidyPool,
    totalLiquidity: 0,
  } as unknown as Contract)
const linkedMarket = (pools: MultiPools, subsidyPool = 0) =>
  ({
    id: 'm',
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    creatorId: 'house',
    token: 'MANA',
    isResolved: false,
    subsidyPool,
    totalLiquidity: 0,
    answers: Object.entries(pools).map(([id, { pool, p }]) => ({
      id,
      poolYes: pool.YES,
      poolNo: pool.NO,
      p,
      prob: getCpmmProbability(pool, p),
      subsidyPool: 0,
    })),
  } as unknown as Contract)

const planFor = (
  contract: Contract,
  rows: LiquidityProvision[],
  request: LiquidityWithdrawalRequest,
  switches = ON,
  userId = 'house'
) =>
  getLiquidityWithdrawalPlan(
    { contract, liquidities: rows, userId },
    request,
    switches
  )
const accepted = (r: LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal) => {
  if (!r.ok) throw new Error(`refused: ${r.code}: ${r.message}`)
  return r
}

describe('the most a withdrawal names', () => {
  it('is never a cent under an amount that passes (the GPT reviewer: 1.15, not 1.14)', () => {
    // A pool at its floor: only the 1.15 pending can come out.
    const contract = binaryMarket({ YES: 100, NO: 100 }, 1.15)
    const rows = [par('house', 1000)]
    const plan = accepted(planFor(contract, rows, { amount: 1.15 }))
    expect(plan.mostWithdrawable).toBe(1.15)
    for (const amount of [0.07, 0.29, 0.57, 1.13, 1.14])
      expect(
        accepted(
          planFor(binaryMarket({ YES: 100, NO: 100 }, amount), rows, { amount })
        ).mostWithdrawable
      ).toBe(amount)
  })
})

describe('the search for the most that passes', () => {
  it('ends past 2^53 cents, where a double cannot hold every cent (the GPT reviewer: 1e14 pending)', () => {
    // Everything to Ṁ1e14 passes, and nothing above it: the search comes
    // down to two neighbouring doubles 2 cents apart, with none between.
    let calls = 0
    const most = largestThatFits(1e14 + 100, (amount) => {
      if (++calls > 1200) throw new Error('the search did not end')
      return amount <= 1e14
    })
    expect(most).toBe(1e14)
    expect(calls).toBeLessThan(80)
  })

  it('takes no more steps than the largest finite amount needs', () => {
    let calls = 0
    const most = largestThatFits(Number.MAX_VALUE / 200, (amount) => {
      calls++
      return amount <= 1
    })
    expect(most).toBe(1)
    expect(calls).toBeLessThanOrEqual(1102)
  })

  it('answers a small request on a market at its floor with 1e14 pending at once: past the magnitude limit (the GPT reviewer)', () => {
    const contract = binaryMarket({ YES: 100, NO: 100 }, 1e14)
    const rows = [par('house', 1e14 + 100)]
    expect(planFor(contract, rows, { amount: 5 }, OFF)).toMatchObject({
      ok: false,
      code: 'too-large',
      mostWithdrawable: 0,
    })
  })
})

describe('a market that keeps no LP shares', () => {
  it('takes the most up to the target before falling back to the pending alone (the GPT reviewer)', () => {
    // A sole provider at par, a pool of 200 a side and 20 pending: 170 is
    // wanted, the floor allows 120.
    const contract = binaryMarket({ YES: 200, NO: 200 }, 20)
    const plan = accepted(
      planFor(
        contract,
        [par('house', 220)],
        { allPendingThenPoolsDownTo: 50 },
        OFF
      )
    )
    expect(plan.snapshot.mode).toBe('legacy')
    expect(plan.amountPlanned).toBe(120)
    expect(plan.after.pool).toEqual({ YES: 100, NO: 100 })
  })

  it('takes a lopsided pool down to its floor, as branch A did (the GPT reviewer: 1e8 / 1e7 at p 0.9)', () => {
    // Its price and value as stored come back a hair off, which a market
    // that keeps LP shares refuses (below); branch A paid it, and so does
    // this. Every amount up to the floor passes, so the most is the floor.
    const contract = binaryMarket({ YES: 1e8, NO: 1e7 }, 0, 0.9)
    const rows = [par('house', 1e8)]
    const plan = accepted(planFor(contract, rows, { amount: 9999900 }, OFF))
    expect(plan.snapshot.mode).toBe('legacy')
    expect(plan.after.pool).toEqual({ YES: 90000100, NO: 100 })
    expect(plan.mostWithdrawable).toBe(9999900)
    for (const amount of [1, 5e6, 9999000, 9999899.99, 9999900]) {
      const each = accepted(planFor(contract, rows, { amount }, OFF))
      expect(each.mostWithdrawable).toBe(9999900)
    }
    expect(planFor(contract, rows, { amount: 9999900.01 }, OFF)).toMatchObject({
      ok: false,
      code: 'floor',
      mostWithdrawable: 9999900,
    })
    // Lopsided enough that the price comes back 1.04e-9 off: branch A paid
    // it (the branch A cases), and a market that keeps LP shares refuses it.
    const off = binaryMarket({ YES: 1e9, NO: 1e8 }, 0, 0.999)
    const big = [par('house', 1e9)]
    expect(accepted(planFor(off, big, { amount: 99999900 }, OFF)).after.p).toBe(
      0.9999999988877769
    )
    expect(planFor(off, big, { amount: 99999900 }, ON)).toMatchObject({
      ok: false,
      code: 'price',
    })
  })

  it('never names a most below an amount it accepts, where rounding near everything refuses less (the GPT reviewer)', () => {
    // Pending only, so no pool limit binds: near the providers' whole net,
    // the share-shift check's rounding refuses some amounts just under ones
    // it passes. A plan names at least what it plans.
    const contract = binaryMarket({ YES: 1000, NO: 1000 }, 9e8)
    const rows = [par('house', 4e8), par('bob', 2.9e8)]
    const searched = accepted(
      planFor(contract, rows, { amount: 1 }, OFF)
    ).mostWithdrawable
    const amount = 689326508.76
    expect(amount).toBeGreaterThan(searched)
    const plan = accepted(planFor(contract, rows, { amount }, OFF))
    expect(plan.amountPlanned).toBe(amount)
    expect(plan.mostWithdrawable).toBeGreaterThanOrEqual(amount)
    // What it names passes.
    accepted(planFor(contract, rows, { amount: plan.mostWithdrawable }, OFF))
  })

  it('names at least what a request down to a target plans, there too', () => {
    // 6e8 pending and a pool of 1e8 a side, down to a target that asks
    // for an amount the share-shift check passes above the searched most.
    const contract = binaryMarket({ YES: 1e8, NO: 1e8 }, 6e8)
    const rows = [par('house', 4e8), par('bob', 2.9e8)]
    const searched = accepted(
      planFor(contract, rows, { amount: 1 }, OFF)
    ).mostWithdrawable
    const plan = accepted(
      planFor(contract, rows, { allPendingThenPoolsDownTo: 10673802.78 }, OFF)
    )
    expect(plan.amountPlanned).toBe(plan.amountAsked)
    expect(plan.amountPlanned).toBeGreaterThan(searched)
    expect(plan.mostWithdrawable).toBeGreaterThanOrEqual(plan.amountPlanned)
  })

  it('refuses pools past the magnitude limit, which branch A withdrew from (#4391), in either mode', () => {
    // The settlement bound binds only above the limit, so a market that
    // keeps no LP shares meets the limit first, and is refused there.
    const contract = binaryMarket({ YES: 1e10, NO: 1e10 })
    for (const switches of [OFF, ON])
      expect(
        planFor(contract, [par('house', 1e10)], { amount: 1 }, switches)
      ).toMatchObject({ ok: false, code: 'too-large', mostWithdrawable: 0 })
  })
})

describe('what a withdrawal leaves in the pools', () => {
  it('keeps every side at 100 as stored, not a hair under (the GPT reviewer)', () => {
    const pools: MultiPools = {
      a: { pool: { YES: 100, NO: 100 }, p: 0.5 },
      b: { pool: { YES: 100, NO: 100 }, p: 0.5 },
    }
    const refused = planFor(linkedMarket(pools), [par('house', 200)], {
      amount: 1e-7,
    })
    expect(refused).toMatchObject({ ok: false, code: 'floor' })
  })

  it("refuses a binary removal whose pools as stored aren't worth exactly the credit less (the GPT reviewer)", () => {
    // YES 1e8, NO 1e7, p 0.9: the price comes back a hair off, and the
    // pool would be worth 0.0019 more or less than what was paid out.
    const contract = binaryMarket({ YES: 1e8, NO: 1e7 }, 0, 0.9)
    const result = planFor(contract, [par('house', 1e8)], { amount: 9999900 })
    expect(result.ok).toBe(false)
    // An ordinary removal passes, and the pool is worth exactly the
    // credit less, at the same price.
    const ok = accepted(
      planFor(
        binaryMarket({ YES: 3000, NO: 2000 }, 0, 0.5),
        [par('house', 3000)],
        {
          amount: 700,
        }
      )
    )
    const before = getCpmmPoolValue({ YES: 3000, NO: 2000 }, 0.5, 0)
    const after = getCpmmPoolValue(ok.after.pool!, ok.after.p!, 0)
    expect(Math.abs(before - after - 700)).toBeLessThanOrEqual(2.5e-5)
  })
})

describe('the drizzle', () => {
  const run = (
    pools: Parameters<typeof getLiquidityDeployPlan>[0]['pools'],
    buckets: Parameters<typeof getLiquidityDeployPlan>[0]['buckets'],
    liquidities: LiquidityProvision[]
  ) =>
    getLiquidityDeployPlan({
      pools,
      buckets,
      liquidities,
      jointPace: { market: 0.5, answer: 0.5 },
      now: 1,
    })

  it('puts a tiny add in whole rather than leave a remainder it never comes back for (the GPT reviewer)', () => {
    expect(getRowDeployAmount({ amount: 1.2e-7, pending: 1.2e-7 })).toBe(1.2e-7)
    const plan = run(
      { kind: 'binary', pool: { YES: 1000, NO: 1000 }, p: 0.5 },
      { market: 1.2e-7, answers: {} },
      [par('a', 1000), add('b', 1.2e-7, 'b1')]
    )
    expect(plan.rows).toEqual([
      expect.objectContaining({ id: 'b1', amount: 1.2e-7, pending: 0 }),
    ])
    // A larger add still goes in a quarter at a time.
    expect(getRowDeployAmount({ amount: 100, pending: 100 })).toBe(25)
  })

  it("puts in a part the pools hold to within their own rounding, and takes nothing off pending that they can't hold (the GPT reviewer)", () => {
    // Sides of 605,326,998.234: Ṁ4e-6 (in whole, under Ṁ0.04) is stored
    // a hair off on each side, within the side's own rounding (an ulp there
    // is 1.2e-7): it goes in.
    const near = run(
      {
        kind: 'binary',
        pool: { YES: 605326998.234, NO: 605326998.234 },
        p: 0.5,
      },
      { market: 4e-6, answers: {} },
      [par('a', 605326998), add('b', 4e-6, 'b1')]
    )
    expect(near.rows).toEqual([
      expect.objectContaining({ id: 'b1', amount: 4e-6, pending: 0 }),
    ])
    // Joint pending the sides can't take at all: 3e-8 on sides of
    // 999,999,999.9, under half an ulp, moves neither. It waits, and
    // nothing comes off pending.
    const lost = run(
      { kind: 'binary', pool: { YES: 999999999.9, NO: 999999999.9 }, p: 0.5 },
      { market: 3e-8, answers: {} },
      [{ ...par('a', 999999999), shares: 999999999 }]
    )
    expect(lost.amount).toBe(0)
    expect(lost.buckets[0]).toMatchObject({ after: 3e-8, own: 0, joint: 0 })
    expect(lost.buckets[0].waits).toMatch(/so little/)
    // A row's own pending that small is dust there: its claim is cleared,
    // with no LP shares, and what it funds stays as joint pending.
    const dust = run(
      { kind: 'binary', pool: { YES: 999999999.9, NO: 999999999.9 }, p: 0.5 },
      { market: 3e-8, answers: {} },
      [par('a', 999999999), add('b', 3e-8, 'b1')]
    )
    expect(dust.amount).toBe(0)
    expect(dust.rows).toEqual([
      expect.objectContaining({ id: 'b1', amount: 0, issued: 0, pending: 0 }),
    ])
    expect(dust.buckets[0]).toMatchObject({ after: 3e-8 })
  })

  it('leaves a market past the magnitude limit pending, writing nothing (the GPT reviewer: 2^55)', () => {
    const plan = run(
      { kind: 'binary', pool: { YES: 2 ** 55, NO: 2 ** 55 }, p: 0.5 },
      { market: 4, answers: {} },
      [par('a', 2 ** 55), add('b', 4, 'b1')]
    )
    expect(plan).toMatchObject({
      amount: 0,
      rows: [],
      adjustments: [],
      pools: [],
    })
    expect(plan.buckets[0]).toMatchObject({ after: 4, own: 0, joint: 0 })
    expect(plan.rowsWait).toMatch(/too large/)
  })

  it('leaves a bucket that gives nothing exactly as it was, however large (the GPT reviewer)', () => {
    const answers = Object.fromEntries(
      cpmmMulti2SumToOneCreationPools([0.5, 0.3, 0.2], 3000).map((x, i) => [
        'a' + i,
        { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
      ])
    )
    // Answer a2's bucket holds a huge add of its provider's own, but its
    // pool is moved out of band, so it waits; a0's add goes in.
    answers.a2 = {
      pool: { YES: answers.a2.pool.YES * 1e6, NO: answers.a2.pool.NO },
      p: answers.a2.p,
    }
    const plan = run(
      { kind: 'linked', answers },
      { market: 0, answers: { a0: 20, a1: 0, a2: 2 ** 1020 } },
      [
        par('a', 3000),
        { ...add('b', 20, 'b1'), answerId: 'a0' },
        { ...add('z', 2 ** 1020, 'z1'), answerId: 'a2' },
      ]
    )
    // Past the magnitude limit the whole run waits, and every bucket keeps
    // exactly what it holds.
    const a2 = plan.buckets.find((b) => b.answerId === 'a2')!
    expect(a2.after).toBe(2 ** 1020)
    expect(plan.buckets.map((b) => b.after)).toEqual([0, 20, 0, 2 ** 1020])
    expect(plan.rows).toEqual([])
    expect(isWritableDeployPlan(plan)).toBe(true)
  })

  it('says a plan with a number that cannot be stored is not to be written', () => {
    const plan = run(
      { kind: 'binary', pool: { YES: 1000, NO: 1000 }, p: 0.5 },
      { market: 100, answers: {} },
      [par('a', 1000), add('b', 100, 'b1')]
    )
    expect(isWritableDeployPlan(plan)).toBe(true)
    const broken = (change: (p: LiquidityDeployPlan) => void) => {
      const copy = structuredClone(plan)
      change(copy)
      return isWritableDeployPlan(copy)
    }
    expect(broken((p) => (p.buckets[0].after = NaN))).toBe(false)
    expect(broken((p) => (p.buckets[0].after = -1))).toBe(false)
    expect(broken((p) => (p.pools[0].after.pool.YES = Infinity))).toBe(false)
    expect(broken((p) => (p.pools[0].after.p = 1))).toBe(false)
    expect(broken((p) => (p.rows[0].shares = NaN))).toBe(false)
    expect(broken((p) => (p.rows[0].pending = -0.5))).toBe(false)
  })
})

describe('resolution', () => {
  it('pays out exactly what the pool holds, as the decimals it is credited as (the GPT reviewer)', () => {
    const contract = {
      pool: { YES: 100, NO: 50 },
      subsidyPool: 0,
    } as unknown as CPMMContract
    const rows = [par('a', 10, 'a'), par('b', 10, 'b'), par('c', 10, 'c')]
    const payouts = getLiquidityPoolPayouts(contract, 'YES', rows)
    expect(payouts).toHaveLength(3)
    expect(exactDecimalSum(payouts.map((p) => p.payout))).toBe(100)
    // Off by no more than rounding for anyone.
    for (const p of payouts) expect(p.payout).toBeCloseTo(100 / 3, 12)
    // The same with pending of a provider's own.
    const own = getLiquidityPoolPayouts(
      {
        pool: { YES: 100, NO: 50 },
        subsidyPool: 30,
      } as unknown as CPMMContract,
      'YES',
      [...rows, add('d', 30, 'd')]
    )
    expect(exactDecimalSum(own.map((p) => p.payout))).toBe(130)
    expect(sum(own.map((p) => p.payout))).toBeCloseTo(130, 9)
  })
})

describe('pending of a scheduler from before LP shares', () => {
  it('is brought down to what its bucket holds before an add is counted in (the GPT reviewer)', () => {
    // B added 100, an old scheduler put it all in as if it were joint, and
    // the bucket is empty: B's row still says 100.
    const rows = [par('a', 1000), add('b', 100, 'b1')]
    expect(getPendingReconciliation({ market: 0, answers: {} }, rows)).toEqual([
      { id: 'b1', before: 100, after: 0 },
    ])
    // Half of it put in: B's row says 100, the bucket holds 50.
    expect(getPendingReconciliation({ market: 50, answers: {} }, rows)).toEqual(
      [{ id: 'b1', before: 100, after: 50 }]
    )
    // A bucket that holds what its rows say needs nothing.
    expect(
      getPendingReconciliation({ market: 100, answers: {} }, rows)
    ).toEqual([])
    // C then adds 100: once B's row is down to 0, C owns all of it, and
    // resolution pays it back to C whole.
    const reconciled = [
      par('a', 1000),
      add('b', 100, 'b1', 0),
      add('c', 100, 'c1'),
    ]
    const contract = {
      pool: { YES: 1100, NO: 1100 },
      subsidyPool: 100,
    } as unknown as CPMMContract
    const paid = Object.fromEntries(
      getLiquidityPoolPayouts(contract, 'YES', reconciled).map((p) => [
        p.userId,
        p.payout,
      ])
    )
    expect(paid.c).toBe(100)
    expect(paid.a).toBe(1100)
    expect(paid.b).toBeUndefined()
  })

  it('lets nobody withdraw on the strength of a row whose bucket is empty', () => {
    const contract = binaryMarket({ YES: 1000, NO: 1000 }, 0)
    // Bob is the creator here; his only stake is an emptied row.
    const result = planFor(
      { ...contract, creatorId: 'bob' } as Contract,
      [par('a', 1000), add('bob', 100, 'b1')],
      { amount: 10 },
      ON,
      'bob'
    )
    expect(result).toMatchObject({ ok: false, code: 'no-liquidity' })
  })
})

describe('an add on a market that keeps LP shares', () => {
  it('is its provider’s own pending once a row carries shares, with the switch off (the GPT reviewer)', () => {
    const binary = { mechanism: 'cpmm-1' }
    // keepsUnits is marketUsesLpUnits: the switch, or a row with shares.
    expect(getAddLiquidityFields(binary, 100, true)).toEqual({
      shares: 0,
      pending: 100,
    })
    expect(getAddLiquidityFields(binary, 100, false)).toEqual({})
    // Never on a market that keeps none.
    expect(
      getAddLiquidityFields(
        { mechanism: 'cpmm-multi-2', shouldAnswersSumToOne: false },
        100,
        true
      )
    ).toEqual({})
  })
})

describe('the review of be92da915', () => {
  it('lets nobody withdraw on the strength of being the first provider where nobody holds a share (finding 2)', () => {
    // The house put 1,000 in and took it all out; Bob's 100 is his own
    // pending. Nobody holds a share, so resolution would pay the pools to
    // the house, the first provider; that is no stake to withdraw on.
    const contract = binaryMarket({ YES: 100, NO: 100 }, 100)
    const rows = [
      { ...par('house', 1000, 'h1'), shares: 1000 },
      { ...par('house', -1000, 'h2'), shares: -1000 },
      add('bob', 100, 'b1'),
    ]
    expect(planFor(contract, rows, { amount: 50 }, OFF)).toMatchObject({
      ok: false,
      code: 'no-liquidity',
    })
    // Bob, his own pending in the bucket, still could (were he the
    // creator).
    expect(
      planFor(
        { ...contract, creatorId: 'bob' } as Contract,
        rows,
        { amount: 50 },
        OFF,
        'bob'
      ).ok
    ).toBe(true)
  })

  it('writes nothing of an issue whose first provider no offset brings to 0 (finding 5)', () => {
    // The first provider's rows come to a hole no double can hold, so the
    // grant to them can't be made exact: no grant, no offsets, no joint
    // part, no row.
    const liquidities = [
      par('a', -1e308, 'a1'),
      par('a', -1e308, 'a2'),
      add('b', 20, 'b1'),
    ]
    const issue = getLiquidityIssues(
      liquidities,
      [{ userId: 'b', amount: 5 }],
      1000
    )
    expect(issue.valid).toBe(false)
    expect(issue.adjustments).toEqual([])
    const plan = getLiquidityDeployPlan({
      pools: { kind: 'binary', pool: { YES: 500, NO: 500 }, p: 0.5 },
      buckets: { market: 30, answers: {} },
      liquidities,
      jointPace: { market: 0.5, answer: 0.5 },
      now: 1,
    })
    expect(plan).toMatchObject({
      amount: 0,
      rows: [],
      adjustments: [],
      pools: [],
    })
    expect(plan.buckets[0]).toMatchObject({ before: 30, after: 30 })
    expect(plan.rowsWait).toMatch(/can't be issued/)
  })

  it('never names a most below an amount it accepts, on a market that keeps LP shares (finding 13)', () => {
    // The reviewer's: 1e8 / 1e7 at p 0.9, where the pools' value as stored
    // refuses some amounts and passes larger ones.
    const contract = binaryMarket({ YES: 1e8, NO: 1e7 }, 0, 0.9)
    const rows = [{ ...par('house', 1e8), shares: 1e8 }]
    const most = planFor(contract, rows, { amount: 0.01 }).mostWithdrawable!
    expect(most).toBeGreaterThan(0)
    for (const amount of [
      most,
      most + 0.004,
      most + 0.01,
      9993564.25,
      9999899.44,
      9999900,
    ]) {
      const result = planFor(contract, rows, { amount })
      if (result.ok) {
        expect(Math.floor(amount * 100)).toBeLessThanOrEqual(
          Math.round(most * 100)
        )
        expect(result.mostWithdrawable).toBeGreaterThanOrEqual(amount)
      } else expect(result.mostWithdrawable).toBe(most)
    }
    // The search stops at 9,993,564.24; 9,999,899.44 passes the checks
    // but is above it, so it is refused, naming it.
    expect(most).toBe(9993564.24)
    expect(planFor(contract, rows, { amount: 9999899.44 })).toMatchObject({
      ok: false,
      code: 'over-most',
      mostWithdrawable: most,
    })
    // A target goes no further than the most either.
    const target = planFor(contract, rows, { allPendingThenPoolsDownTo: 100 })
    expect(target).toMatchObject({ ok: true, amountPlanned: most })
  })

  it('leaves no remainder of an add the drizzle never comes back for, and puts a tiny add in whole (finding 14)', () => {
    // 4e-7: three parts of 1e-7 used to leave exactly 1e-7, which the
    // scheduler, selecting over 1e-7, never came back for.
    const parts: number[] = []
    let pending = 4e-7
    while (pending > 0 && parts.length < 10) {
      const part = getRowDeployAmount({ amount: 4e-7, pending })
      parts.push(part)
      pending = pending - part > 1e-9 ? pending - part : 0
    }
    expect(parts.length).toBeLessThanOrEqual(4)
    expect(sum(parts)).toBeCloseTo(4e-7, 20)
    // What is left after any part is more than the threshold, or nothing.
    let left = 4e-7
    for (const part of parts) {
      left -= part
      if (left > 1e-12) expect(left).toBeGreaterThan(DRIZZLE_PENDING_THRESHOLD)
    }
    // An add at or under the threshold goes in whole, at once.
    for (const amount of [DRIZZLE_PENDING_THRESHOLD, 5e-8])
      expect(getRowDeployAmount({ amount, pending: amount })).toBe(amount)
  })

  it('refuses a withdrawal past the magnitude limit, naming none (the GPT reviewer: 1e307 and two providers)', () => {
    const contract = binaryMarket({ YES: 100, NO: 100 }, 1e307)
    const rows = [par('house', 1e307), par('bob', 100)]
    for (const switches of [OFF, ON])
      expect(
        planFor(contract, rows, { amount: 6e306 }, switches)
      ).toMatchObject({ ok: false, code: 'too-large', mostWithdrawable: 0 })
    // An amount past it on a market within it.
    expect(
      planFor(binaryMarket({ YES: 1000, NO: 1000 }, 10), [par('house', 2000)], {
        amount: 2e9,
      })
    ).toMatchObject({ ok: false, code: 'too-large' })
    // The limit itself is within it.
    expect(
      planFor(
        binaryMarket({ YES: 100, NO: 100 }, 1e9),
        [par('house', 2e9)],
        {
          amount: 1,
        },
        OFF
      ).ok
    ).toBe(true)
  })
})

describe('the review of c7716fb24', () => {
  const run = (
    pools: Parameters<typeof getLiquidityDeployPlan>[0]['pools'],
    buckets: Parameters<typeof getLiquidityDeployPlan>[0]['buckets'],
    liquidities: LiquidityProvision[]
  ) =>
    getLiquidityDeployPlan({
      pools,
      buckets,
      liquidities,
      jointPace: { market: 0.5, answer: 0.5 },
      now: 1,
    })

  it("refuses the reviewer's large withdrawals at the limit of Ṁ1e9 (8e14, 5e14)", () => {
    // The legacy intent from 8e14 pending and 8e14 a side credited
    // Ṁ1,599,999,999,999,900; and 5e14 out of 1e15 pending, to providers of
    // 3e14, 7e14 and 0.02, came to a cent more in credits than the debit.
    expect(
      planFor(
        binaryMarket({ YES: 8e14, NO: 8e14 }, 8e14),
        [par('house', 1.6e15)],
        { allPendingThenPoolsDownTo: 100 },
        OFF
      )
    ).toMatchObject({ ok: false, code: 'too-large', mostWithdrawable: 0 })
    expect(
      planFor(
        binaryMarket({ YES: 100, NO: 100 }, 1e15),
        [par('house', 3e14), par('bob', 7e14), par('carol', 0.02)],
        { amount: 5e14 },
        OFF
      )
    ).toMatchObject({ ok: false, code: 'too-large' })
  })

  it('refuses an intent whose own amount is past the limit on a market within it', () => {
    // 9e8 pending and 9e8 a side: the intent comes to about 1.8e9.
    for (const switches of [OFF, ON])
      expect(
        planFor(
          binaryMarket({ YES: 9e8, NO: 9e8 }, 9e8),
          [par('house', 2e9)],
          { allPendingThenPoolsDownTo: 100 },
          switches
        )
      ).toMatchObject({ ok: false, code: 'too-large', mostWithdrawable: 0 })
  })

  it("leaves a deploy that would take a pool past the limit pending, and the reviewer's 8e14 and 1.2e15", () => {
    // Sides of 9.9e8 and an add of 2e8: a quarter would take them to
    // 1.04e9. The run waits whole; the add stays pending, to be withdrawn
    // or paid out at resolution.
    const crossing = run(
      { kind: 'binary', pool: { YES: 9.9e8, NO: 9.9e8 }, p: 0.5 },
      { market: 2e8, answers: {} },
      [par('a', 9.9e8), add('b', 2e8, 'b1')]
    )
    expect(crossing).toMatchObject({ amount: 0, rows: [], pools: [] })
    expect(crossing.buckets[0]).toMatchObject({ before: 2e8, after: 2e8 })
    expect(crossing.rowsWait).toMatch(/too large/)
    // 8e14 a side, and four buckets of 3e14.
    expect(
      run(
        { kind: 'binary', pool: { YES: 8e14, NO: 8e14 }, p: 0.5 },
        { market: 4, answers: {} },
        [par('a', 8e14), add('b', 4, 'b1')]
      )
    ).toMatchObject({ amount: 0, rows: [] })
    const answers = Object.fromEntries(
      cpmmMulti2SumToOneCreationPools([0.25, 0.25, 0.25, 0.25], 4000).map(
        (x, i) => ['a' + i, { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p }]
      )
    )
    expect(
      run(
        { kind: 'linked', answers },
        { market: 3e14, answers: { a0: 3e14, a1: 3e14, a2: 3e14 } },
        [par('a', 4000)]
      )
    ).toMatchObject({ amount: 0, rows: [], pools: [] })
  })

  it('puts dust of a row in whole with no LP shares, and the joint part and other rows go in (P3)', () => {
    // Pools of 1,000 a side, 500 shares out, Ṁ100 joint, and one row of a
    // subnormal: its issue would round to 0 shares, which used to make the
    // whole run wait.
    const plan = run(
      { kind: 'binary', pool: { YES: 1000, NO: 1000 }, p: 0.5 },
      { market: 100 + 5e-324 + 8, answers: {} },
      [
        { ...par('a', 500), shares: 500 },
        add('b', 5e-324, 'b1'),
        add('c', 8, 'c1'),
      ]
    )
    expect(plan.amount).toBeGreaterThan(50)
    const rows = Object.fromEntries(plan.rows.map((r) => [r.id, r]))
    expect(rows.b1).toMatchObject({ issued: 0, pending: 0 })
    expect(rows.c1.issued).toBeGreaterThan(0)
    expect(rows.c1.amount).toBe(2)
  })
})

describe("a new answer's LP shares, priced on the split of #4124", () => {
  // The new answer's liquidity is issued shares at what the pools are worth
  // after the split less its fee (getNewAnswerLiquidityIssue): the old
  // pools at the prices the split left. That holds because the split pays
  // every outcome exactly the fee more than it did, which it checks and
  // refuses to break; these are splits that take price from the listed
  // answers as well as from Other, and one at its opening floor.
  // What each answer winning pays.
  const payouts = (pools: MultiPools): { [id: string]: number } =>
    Object.fromEntries(
      Object.keys(pools).map((j) => [
        j,
        sum(
          Object.entries(pools).map(([id, { pool }]) =>
            id === j ? pool.YES : pool.NO
          )
        ),
      ])
    )
  for (const [name, probs] of [
    ['Other at 25%', [0.45, 0.3, 0.25]],
    ['Other at 3%, so price comes from the listed answers', [0.6, 0.37, 0.03]],
    ['Other at 1.5%, at its floor', [0.7, 0.285, 0.015]],
  ] as const)
    it(`is the old pools at the prices the split left: ${name}`, () => {
      const before: MultiPools = Object.fromEntries(
        cpmmMulti2SumToOneCreationPools([...probs], 3000).map((x, i) => [
          i === probs.length - 1 ? 'other' : 'a' + i,
          { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
        ])
      )
      const cost = 100
      const split = addAnswerToCpmmMulti2Pools(before, 'other', 'new', cost)
      if (!split.pools) throw new Error(JSON.stringify(split.refusal))
      const after = split.pools
      // Every outcome pays the fee more; the new answer's as Other's did.
      const was = payouts(before)
      const now = payouts(after)
      for (const id of Object.keys(after))
        expect(now[id] - (id === 'new' ? was.other : was[id])).toBeCloseTo(
          cost,
          6
        )
      // So the value the issue is priced at, less the fee, is the old pools
      // valued at the new prices.
      const probsAfter = Object.fromEntries(
        Object.entries(after).map(([id, { pool, p }]) => [
          id,
          getCpmmProbability(pool, p),
        ])
      )
      const total = sum(Object.values(probsAfter))
      const oldAtNewPrices = sum(
        Object.keys(after).map(
          (id) =>
            (probsAfter[id] / total) * (id === 'new' ? was.other : was[id])
        )
      )
      expect(getCpmmMultiSumToOnePoolValue(after, 0) - cost).toBeCloseTo(
        oldAtNewPrices,
        6
      )
    })
})

describe('the review of 130270e49', () => {
  const run = (
    pools: Parameters<typeof getLiquidityDeployPlan>[0]['pools'],
    buckets: Parameters<typeof getLiquidityDeployPlan>[0]['buckets'],
    liquidities: LiquidityProvision[]
  ) =>
    getLiquidityDeployPlan({
      pools,
      buckets,
      liquidities,
      jointPace: { market: 0.5, answer: 0.5 },
      now: 1,
    })
  const linked = (probs: number[], ante: number): MultiPools =>
    Object.fromEntries(
      cpmmMulti2SumToOneCreationPools(probs, ante).map((x, i) => [
        'a' + i,
        { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
      ])
    )

  it("puts an ordinary Ṁ4 add in, a quarter a run, on a quiet linked market of 50/30/20 (the GPT reviewer's 5,209,761.21)", () => {
    // An outcome gains 0.9999999988 on Ṁ1 there, which 1e-9 alone refused
    // on every run.
    let answers = linked([0.5, 0.3, 0.2], 9e6)
    expect(
      Math.max(
        ...Object.values(answers).flatMap((a) => [a.pool.YES, a.pool.NO])
      )
    ).toBeCloseTo(5209761.21, 2)
    let rows: LiquidityProvision[] = [par('h', 9e6), add('b', 4, 'b1')]
    let bucket = 4
    for (let i = 0; i < 4; i++) {
      const plan = run(
        { kind: 'linked', answers },
        { market: bucket, answers: {} },
        rows
      )
      expect(plan.amount).toBe(1)
      for (const changed of plan.pools)
        answers = { ...answers, [changed.answerId!]: changed.after }
      bucket = plan.buckets[0].after
      rows = rows.map((r) => {
        const w = plan.rows.find((x) => x.id === r.id)
        return w
          ? { ...r, pending: w.pending, shares: w.shares, deploys: w.deploys }
          : r
      })
    }
    expect(bucket).toBe(0)
    expect(rows.find((r) => r.id === 'b1')!.pending).toBe(0)
  })

  it('puts a row in whole, with no LP shares, where its bucket backs it with a subnormal, and the joint part goes in (P3)', () => {
    // 500 shares out, Ṁ100 joint, and a Ṁ0.1 row whose answer bucket holds
    // 1e-323: its funded part rounded to 5e-324 and its issue to 0 shares,
    // which held up the whole run.
    const plan = run(
      { kind: 'linked', answers: linked([0.5, 0.5], 1000) },
      { market: 100, answers: { a0: 1e-323 } },
      [
        { ...par('h', 1000), shares: 500 },
        { ...add('b', 0.1, 'b1'), answerId: 'a0' },
      ]
    )
    expect(plan.amount).toBeGreaterThanOrEqual(50)
    expect(plan.rowsWait ?? '').not.toMatch(/can't be issued/)
    const market = plan.buckets.find((b) => b.answerId === undefined)!
    expect(market.after).toBeCloseTo(50, 9)
  })

  it('names a most no larger than the magnitude limit, in either mode (Ṁ1,799,999,900 was named, then refused)', () => {
    const contract = binaryMarket({ YES: 9e8, NO: 9e8 }, 9e8)
    const rows = [par('house', 2e9)]
    for (const switches of [OFF, ON]) {
      const probe = planFor(contract, rows, { amount: 0.01 }, switches)
      expect(probe.mostWithdrawable).toBeLessThanOrEqual(1e9)
      expect(
        planFor(contract, rows, { amount: probe.mostWithdrawable! }, switches)
          .ok
      ).toBe(true)
    }
  })
})

const linkedPools = (probs: number[], ante: number): MultiPools =>
  Object.fromEntries(
    cpmmMulti2SumToOneCreationPools(probs, ante).map((x, i) => [
      'a' + i,
      { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
    ])
  )

describe('the review of 1411cd2e5', () => {
  const run = (
    pools: Parameters<typeof getLiquidityDeployPlan>[0]['pools'],
    buckets: Parameters<typeof getLiquidityDeployPlan>[0]['buckets'],
    liquidities: LiquidityProvision[]
  ) =>
    getLiquidityDeployPlan({
      pools,
      buckets,
      liquidities,
      jointPace: { market: 0.5, answer: 0.5 },
      now: 1,
    })

  it("clears dust in the market's bucket without the allocation solver, and the answer's joint part goes in (the GPT reviewer: it hung)", () => {
    // 40 answers at Ṁ100 a side, one at 55% and the rest sharing 45%; a
    // Ṁ0.1 row backed by 1e-323 in the market's bucket; Ṁ100 pending on one
    // answer.
    const answers: MultiPools = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        'a' + i,
        { pool: { YES: 100, NO: 100 }, p: i === 0 ? 0.55 : 0.45 / 39 },
      ])
    )
    const started = Date.now()
    const plan = run(
      { kind: 'linked', answers },
      { market: 1e-323, answers: { a1: 100 } },
      [{ ...par('h', 4000), shares: 4000 }, add('b', 0.1, 'b1')]
    )
    expect(Date.now() - started).toBeLessThan(1000)
    // Its claim cleared, with no shares; what the bucket funds it with
    // stays there, as joint pending (the bucket has no joint part going in).
    expect(plan.rows).toEqual([
      expect.objectContaining({ id: 'b1', pending: 0, issued: 0, amount: 0 }),
    ])
    const market = plan.buckets.find((b) => b.answerId === undefined)!
    expect(market).toMatchObject({ before: 1e-323, after: 1e-323, joint: 0 })
    // The answer's joint part goes in.
    expect(plan.amount).toBe(50)
  })

  it('puts dust in with the joint part, where its bucket has one going in', () => {
    const plan = run(
      { kind: 'binary', pool: { YES: 1000, NO: 1000 }, p: 0.5 },
      { market: 100 + 5e-10, answers: {} },
      [{ ...par('h', 1000), shares: 1000 }, add('b', 5e-10, 'b1')]
    )
    expect(plan.rows).toEqual([
      expect.objectContaining({ id: 'b1', pending: 0, issued: 0 }),
    ])
    expect(plan.buckets[0].joint).toBe(50 + 5e-10)
  })

  it('ends at once in the allocation solver for an amount a double cannot scale', () => {
    const started = Date.now()
    for (const ante of [0, 5e-324, 1e-323]) {
      const pools = cpmmMulti2MaxDepthPools([0.55, 0.3, 0.15], ante)
      expect(pools).toHaveLength(3)
    }
    // At 40 answers the scale's first bound, ante / Σ√(q(1 − q)), rounds
    // to 0 for these, and doubling 0 never reaches the ante.
    const forty = Array.from({ length: 40 }, () => 1 / 40)
    for (const ante of [5e-324, 1e-323]) {
      const pools = cpmmMulti2MaxDepthPools(forty, ante)
      expect(pools).toHaveLength(40)
    }
    const answers = linkedPools([0.55, 0.3, 0.15], 3000)
    addCpmmMultiLiquidityAnswersSumToOneV2(answers, 1e-323)
    expect(Date.now() - started).toBeLessThan(1000)
    // An ordinary amount is as it was: every scenario pays the ante.
    const ordinary = cpmmMulti2MaxDepthPools([0.55, 0.3, 0.15], 1000)
    for (let j = 0; j < 3; j++)
      expect(
        sum(ordinary.map((x, i) => (i === j ? x.poolYes : x.poolNo)))
      ).toBeCloseTo(1000, 6)
  })

  it('holds a deposit to the arithmetic, not a fraction of it: Ṁ5e8 paid 0.125 more is refused', () => {
    const before = [{ YES: 1e8, NO: 1e8 }]
    expect(
      depositsExactly(before, [{ YES: 6e8 + 0.125, NO: 6e8 + 0.125 }], 5e8)
    ).toBe(false)
    expect(depositsExactly(before, [{ YES: 6e8, NO: 6e8 }], 5e8)).toBe(true)
    // At sides of 6e8 an outcome may be off by the rounding there, up to
    // 2^-22 as stored, and no more. The reviewer's binary case: the sides
    // store 12.000001 more for a deposit of 12.000000655651093, 1.44e-7
    // over; taken off pending exactly as the deposit, that is all the run
    // is off by (with the balance rounded on its own it was 3e-7).
    const side = 600000000.0000002
    const part = 12.000000655651093
    const ulp = 2 ** -22
    expect(
      depositsExactly(
        [{ YES: side, NO: side }],
        [{ YES: side + part, NO: side + part }],
        part
      )
    ).toBe(true)
    expect(
      depositsExactly(
        [{ YES: side, NO: side }],
        [{ YES: side + part + 3 * ulp, NO: side + part }],
        part
      )
    ).toBe(false)
  })

  it('puts in a Ṁ1.6e-7 add on 25 answers at 4% with sides of Ṁ9M: dust, then joint (the GPT reviewer: it retried for ever)', () => {
    // Its quarter, 4e-8, gained exactly 2e-8 on every outcome, which the
    // half rule refused on every run. It is dust on pools that large (4 ulps
    // for each of 25 sides is 3.7e-7): the row's claim is cleared on the
    // first run, and the next puts it in as joint.
    let answers: MultiPools = Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [
        'a' + i,
        { pool: { YES: 9e6, NO: 9e6 }, p: 0.04 },
      ])
    )
    let rows: LiquidityProvision[] = [
      { ...par('h', 9e6), shares: 9e6 },
      add('b', 1.6e-7, 'b1'),
    ]
    let bucket = 1.6e-7
    const first = run(
      { kind: 'linked', answers },
      { market: bucket, answers: {} },
      rows
    )
    expect(first.amount).toBe(0)
    expect(first.rows).toEqual([
      expect.objectContaining({ id: 'b1', pending: 0, issued: 0 }),
    ])
    rows = rows.map((r) => (r.id === 'b1' ? { ...r, pending: 0 } : r))
    const second = run(
      { kind: 'linked', answers },
      { market: bucket, answers: {} },
      rows
    )
    expect(second.amount).toBe(1.6e-7)
    for (const changed of second.pools)
      answers = { ...answers, [changed.answerId!]: changed.after }
    bucket = second.buckets[0].after
    expect(bucket).toBe(0)
  })

  it('leaves dust it clears joint where a bucket holds less than its rows say, in the drizzle, a withdrawal and resolution (the GPT reviewer: Bob was paid Ṁ1)', () => {
    // 25 answers with sides of Ṁ9M. One, at 0.5%, outside the band, holds
    // Ṁ1 against rows that say 2^16 times that (an old scheduler put the
    // rest in as if it were joint): Alice's 128 rows of 0.015625 and Bob's
    // 65,534. Each of Alice's is backed by 2^-22, dust on these pools
    // (3.7e-7); Bob's by 0.999969482421875. Clearing Alice's rows used to
    // scale Bob's up to the whole Ṁ1.
    const answers: MultiPools = Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [
        'a' + i,
        { pool: { YES: 9e6, NO: 9e6 }, p: i === 0 ? 0.005 : 0.995 / 24 },
      ])
    )
    const buckets = {
      market: 0,
      answers: Object.fromEntries(
        Object.keys(answers).map((id) => [id, id === 'a0' ? 1 : 0])
      ),
    }
    let rows: LiquidityProvision[] = [
      { ...par('house', 9e6), shares: 9e6 },
      ...Array.from({ length: 128 }, (_, i) => ({
        ...add('alice', 0.015625, 'alice' + i),
        answerId: 'a0',
      })),
      { ...add('bob', 65534, 'b1'), answerId: 'a0' },
    ]
    const plan = run({ kind: 'linked', answers }, buckets, rows)
    // Bob's row comes down to what the bucket holds for it, Alice's are
    // cleared, and the bucket keeps its Ṁ1: 2^-15 of it now joint.
    expect(plan.amount).toBe(0)
    const written = Object.fromEntries(plan.rows.map((r) => [r.id, r]))
    expect(written.b1).toMatchObject({ pending: 0.999969482421875, issued: 0 })
    for (let i = 0; i < 128; i++)
      expect(written['alice' + i]).toMatchObject({ pending: 0, issued: 0 })
    expect(plan.buckets.find((b) => b.answerId === 'a0')).toMatchObject({
      before: 1,
      after: 1,
    })
    rows = rows.map((l) =>
      written[l.id] ? { ...l, pending: written[l.id].pending } : l
    )
    // The next run of the drizzle finds nothing to bring down or clear.
    expect(run({ kind: 'linked', answers }, buckets, rows).rows).toEqual([])
    // A withdrawal of all of it gives Bob what the bucket held for him, and
    // the 2^-15 to the holder of the LP shares.
    const contract = {
      ...(linkedMarket(answers) as unknown as Record<string, unknown>),
      answers: (
        linkedMarket(answers) as unknown as { answers: object[] }
      ).answers.map((a, i) => ({ ...a, subsidyPool: i === 0 ? 1 : 0 })),
    } as unknown as Contract
    const withdrawal = accepted(planFor(contract, rows, { amount: 1 }))
    expect(
      Object.fromEntries(withdrawal.providers.map((p) => [p.userId, p.credit]))
    ).toEqual({ bob: 0.999969482421875, house: 2 ** -15 })
    // Resolution pays the same: Bob his part, the LP shares the 2^-15 with
    // the pools.
    const resolved = getMultiLiquidityPoolPayouts(
      (contract as unknown as { answers: Answer[] }).answers,
      { a1: 1 },
      rows,
      0
    )
    const paid = Object.fromEntries(resolved.map((p) => [p.userId, p.payout]))
    expect(paid.bob).toBe(0.999969482421875)
    expect(paid.house - 25 * 9e6).toBeCloseTo(2 ** -15, 7)
    expect(exactDecimalSum(resolved.map((p) => p.payout))).toBe(25 * 9e6 + 1)
  })

  it("keeps what a bucket doesn't put in, however little (the GPT reviewer: three buckets emptied, 2.8e-9 lost)", () => {
    // Two answers at Ṁ100 a side. The market's bucket and each answer's
    // hold Ṁ0.03125, for the last part of an add of 2^21 (524,287.984375
    // left of it) and an add of 0.015625: the rows say 2^24 times what
    // the bucket holds. The larger row's part is all of the bucket but
    // 2^-30, and the smaller's, 2^-30, is dust, which stays.
    const answers: MultiPools = {
      a: { pool: { YES: 100, NO: 100 }, p: 0.5 },
      b: { pool: { YES: 100, NO: 100 }, p: 0.5 },
    }
    const left = 2 ** 19 - 2 ** -6
    const inBucket = (answerId: string | undefined) =>
      answerId === undefined ? {} : { answerId }
    const rows: LiquidityProvision[] = [
      { ...par('h', 200), shares: 200 },
      ...[undefined, 'a', 'b'].flatMap((answerId, i) => [
        { ...add('big', 2 ** 21, 'big' + i, left), ...inBucket(answerId) },
        { ...add('small', 0.015625, 'small' + i), ...inBucket(answerId) },
      ]),
    ]
    const plan = run(
      { kind: 'linked', answers },
      { market: 0.03125, answers: { a: 0.03125, b: 0.03125 } },
      rows
    )
    expect(plan.buckets.map((b) => [b.own, b.after])).toEqual([
      [2 ** -5 - 2 ** -30, 2 ** -30],
      [2 ** -5 - 2 ** -30, 2 ** -30],
      [2 ** -5 - 2 ** -30, 2 ** -30],
    ])
    // What comes off pending as the drizzle takes it (taken down by what
    // went in, or set to 0 where the bucket is emptied) is what every
    // outcome gains, to within the bound (Ṁ1e-9 on these pools).
    const debit = exactDecimalSum(
      plan.buckets.map((b) =>
        b.after === 0 ? b.before : exactDecimalSum([b.joint, b.own])
      )
    )
    expect(debit).toBe(0.09375 - 3 * 2 ** -30)
    const after = Object.fromEntries(
      plan.pools.map((x) => [x.answerId!, x.after.pool])
    )
    for (const [wins, loses] of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      const gain = exactDecimalSum([
        after[wins].YES,
        -answers[wins].pool.YES,
        after[loses].NO,
        -answers[loses].pool.NO,
      ])
      expect(Math.abs(gain - debit)).toBeLessThanOrEqual(1e-9)
    }
  })

  it('names exactly the limit as the most of an intent that reaches it (it named 1,000,000,000.0000001)', () => {
    const contract = binaryMarket({ YES: 9e8, NO: 9e8 }, 9e8)
    const rows = [
      { ...par('house', 5e8, 'h'), shares: 5e8 },
      { ...par('bob', 9e8, 'b'), shares: 9e8 },
      { ...par('carol', 9e8, 'c'), shares: 9e8 },
    ]
    const plan = accepted(
      planFor(contract, rows, { allPendingThenPoolsDownTo: 8e8 })
    )
    expect(plan.mostWithdrawable).toBe(1e9)
    expect(planFor(contract, rows, { amount: 1e9 }).ok).toBe(true)
  })

  it('accepts no amount above the most it names, on a market that keeps LP shares', () => {
    // The reviewer's 1e8 / 1e7 at p 0.9: the most named is 9,993,564.24, and
    // 9,999,899.44, which passes the checks, is refused; so is a hair over
    // the most, inside its cent.
    const contract = binaryMarket({ YES: 1e8, NO: 1e7 }, 0, 0.9)
    const rows = [{ ...par('house', 1e8), shares: 1e8 }]
    const most = planFor(contract, rows, { amount: 0.01 }).mostWithdrawable!
    expect(most).toBe(9993564.24)
    // 9,993,564.2403 passes the checks and is in the most's cent: only the
    // most refuses it.
    expect(planFor(contract, rows, { amount: most + 0.0003 })).toMatchObject({
      ok: false,
      code: 'over-most',
      mostWithdrawable: most,
    })
    for (const amount of [most + 0.001, 9999899.44])
      expect(planFor(contract, rows, { amount })).toMatchObject({
        ok: false,
        mostWithdrawable: most,
      })
    expect(
      accepted(planFor(contract, rows, { amount: most })).mostWithdrawable
    ).toBe(most)
    // All pending of a sub-cent amount is the most, exactly.
    const pending = binaryMarket({ YES: 100, NO: 100 }, 123.456)
    const units = [{ ...par('house', 1000), shares: 1000 }]
    expect(planFor(pending, units, { amount: 0.01 }).mostWithdrawable).toBe(
      123.456
    )
    expect(planFor(pending, units, { amount: 123.456 }).ok).toBe(true)
  })
})

describe('rows that say more than the limit, in a bucket that holds less', () => {
  const run = (subsidyPool: number, rows: LiquidityProvision[]) =>
    getLiquidityDeployPlan({
      pools: { kind: 'binary', pool: { YES: 1000, NO: 1000 }, p: 0.5 },
      buckets: { market: subsidyPool, answers: {} },
      liquidities: rows,
      jointPace: { market: 0.5, answer: 0.5 },
      now: 1,
    })
  const house = { ...par('house', 1000), shares: 1000 }

  it('hold the run, as recorded, whatever they are brought down to (the GPT reviewer: it went in)', () => {
    // Ṁ1 against two rows of Ṁ1,000,000,001: brought down, each would be
    // 0.5, under the limit; as recorded they are past it.
    const plan = run(1, [
      house,
      add('a', 1000000001, 'a1'),
      add('b', 1000000001, 'b1'),
    ])
    expect(plan).toMatchObject({
      amount: 0,
      rows: [],
      rowsWait: 'the market is too large to add liquidity to exactly',
    })
    expect(plan.buckets[0].after).toBe(1)
  })

  it('keep their parts of the bucket past what a double holds (the GPT reviewer: at 1e308 each, all of it went in as joint)', () => {
    const rows = [house, add('a', 1e308, 'a1'), add('b', 1e308, 'b1')]
    const [bucket] = getPendingBucketSplit({ market: 1, answers: {} }, rows)
    expect(bucket.rows.map((r) => r.own)).toEqual([0.5, 0.5])
    expect(bucket).toMatchObject({ own: 1, joint: 0 })
    expect(bucket.scale).toBeGreaterThan(0)
    // The drizzle holds it, and resolution pays each row its half.
    expect(run(1, rows)).toMatchObject({ amount: 0, rows: [] })
    const paid = Object.fromEntries(
      getLiquidityPoolPayouts(
        {
          pool: { YES: 1000, NO: 1000 },
          subsidyPool: 1,
        } as unknown as CPMMContract,
        'YES',
        rows
      ).map((p) => [p.userId, p.payout])
    )
    expect(paid).toEqual({ house: 1000, a: 0.5, b: 0.5 })
  })
})

describe('the review of 575ccaa97', () => {
  const house = { ...par('house', 1000), shares: 1000 }
  const resolve = (subsidyPool: number, rows: LiquidityProvision[]) =>
    Object.fromEntries(
      getLiquidityPoolPayouts(
        {
          pool: { YES: 1000, NO: 1000 },
          subsidyPool,
        } as unknown as CPMMContract,
        'YES',
        rows
      ).map((p) => [p.userId, p.payout])
    )

  it('splits a bucket past what a double holds among every claim on it (the GPT reviewer: 272 rows of 1e308 got nothing)', () => {
    const rows = [
      house,
      ...Array.from({ length: 272 }, (_, i) => add('u' + i, 1e308, 'r' + i)),
    ]
    const [bucket] = getPendingBucketSplit({ market: 1e308, answers: {} }, rows)
    expect(bucket.rows).toHaveLength(272)
    // Each its 272nd, the largest giving up what rounding leaves over.
    for (const row of bucket.rows)
      expect(row.own / (1e308 / 272)).toBeCloseTo(1, 9)
    expect(bucket.own).toBeLessThanOrEqual(1e308)
    // Resolution pays each claim its part, and the house the pool.
    const paid = resolve(1e308, rows)
    expect(paid.house).toBeCloseTo(1000, 6)
    for (let i = 0; i < 272; i++)
      expect(paid['u' + i] / (1e308 / 272)).toBeCloseTo(1, 9)
  })

  it('takes the largest claim of 150,000 without a call per claim (the GPT reviewer: the stack overflowed)', () => {
    const rows = [
      house,
      add('a', 1e308, 'a1'),
      add('b', 1e308, 'b1'),
      ...Array.from({ length: 149998 }, (_, i) => add('c', 0.01, 'c' + i)),
    ]
    const plan = getLiquidityDeployPlan({
      pools: { kind: 'binary', pool: { YES: 1000, NO: 1000 }, p: 0.5 },
      buckets: { market: 1, answers: {} },
      liquidities: rows,
      jointPace: { market: 0.5, answer: 0.5 },
      now: 1,
    })
    expect(plan).toMatchObject({
      amount: 0,
      rowsWait: 'the market is too large to add liquidity to exactly',
    })
    // Resolution: the two large claims half the bucket each, to rounding.
    const paid = resolve(1, rows)
    expect(paid.a).toBeCloseTo(0.5, 9)
    expect(paid.b).toBeCloseTo(0.5, 9)
  })
})
