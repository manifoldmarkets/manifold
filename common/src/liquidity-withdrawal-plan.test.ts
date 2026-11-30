import { groupBy, mapValues, sum } from 'lodash'
import { Answer } from './answer'
import {
  cpmmMulti2SumToOneCreationPools,
  getCpmmLiquidityPoolWeights,
  getCpmmPoolAtProb,
  getCpmmProbability,
  getLiquiditySharesByUser,
  getLiquiditySharesTotal,
  LIQUIDITY_WITHDRAWAL_MAX_ERROR,
  MINIMUM_LIQUIDITY,
  MultiPools,
} from './calculate-cpmm'
import {
  Contract,
  CPMMContract,
  LINKED_MULTI_POOL_WITHDRAWAL_ENABLED,
  LP_UNITS_ENABLED,
} from './contract'
import { HOUSE_LIQUIDITY_PROVIDER_ID } from './antes'
import { LiquidityProvision } from './liquidity-provision'
import {
  getJointPending,
  getLiquidityDeployPlan,
  getLiquidityPoolsAndBuckets,
  getLiquidityPoolsValue,
  getPendingBucketSplit,
  hasOwnPending,
} from './liquidity-units'
import {
  getCommittedLiquidityWithdrawalSwitches,
  getLiquidityWithdrawalPlan,
  LiquidityWithdrawalPlan,
  LiquidityWithdrawalRefusal,
  LiquidityWithdrawalRequest,
  LiquidityWithdrawalSwitches,
} from './liquidity-withdrawal'
import { BRANCH_A_WITHDRAWALS } from './liquidity-withdrawal-branch-a.fixture'
import {
  getLiquidityPoolPayouts,
  getMarketCancelPayouts,
  getMultiLiquidityPoolPayouts,
} from './payouts-fixed'
import { exactDecimalSum } from './util/math'

const ON: LiquidityWithdrawalSwitches = {
  lpUnitsEnabled: true,
  linkedPoolWithdrawalEnabled: true,
}
const OFF: LiquidityWithdrawalSwitches = {
  lpUnitsEnabled: false,
  linkedPoolWithdrawalEnabled: false,
}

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

const binaryMarket = (
  pool: { YES: number; NO: number },
  subsidyPool = 0,
  p = 0.5,
  extra: object = {}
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
    ...extra,
  } as unknown as Contract)

const created = (probs: number[], ante: number): MultiPools =>
  Object.fromEntries(
    cpmmMulti2SumToOneCreationPools(probs, ante).map((x, i) => [
      'a' + i,
      { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
    ])
  )
const linkedMarket = (
  pools: MultiPools,
  subsidyPool = 0,
  answerSubsidy: { [id: string]: number } = {},
  extra: object = {}
) =>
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
      subsidyPool: answerSubsidy[id] ?? 0,
    })),
    ...extra,
  } as unknown as Contract)

type Market = { contract: Contract; rows: LiquidityProvision[] }

const planFor = (
  market: Market,
  request: LiquidityWithdrawalRequest,
  switches = ON,
  userId = 'house'
) =>
  getLiquidityWithdrawalPlan(
    { contract: market.contract, liquidities: market.rows, userId },
    request,
    switches
  )
const accepted = (
  result: LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal
) => {
  if (!result.ok) throw new Error(`refused: ${result.code}: ${result.message}`)
  return result
}
const refused = (
  result: LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal
) => {
  if (result.ok) throw new Error('accepted')
  return result
}
const creditsOf = (plan: LiquidityWithdrawalPlan) =>
  Object.fromEntries(plan.providers.map((p) => [p.userId, p.credit]))

// The market once the plan is written, as removeContractLiquidityInTx
// writes it.
const written = (market: Market, plan: LiquidityWithdrawalPlan): Market => {
  const c = market.contract as unknown as {
    pool: { YES: number; NO: number }
    p: number
    answers?: Answer[]
  }
  const lowered = Object.fromEntries(plan.pendingRows.map((r) => [r.id, r]))
  const poolsAfter = Object.fromEntries(
    (plan.after.answers ?? []).map((a) => [a.id, a])
  )
  return {
    contract: {
      ...market.contract,
      subsidyPool: plan.after.subsidyPool,
      ...(plan.after.pool ? { pool: plan.after.pool, p: plan.after.p } : {}),
      ...(c.answers
        ? {
            answers: c.answers.map((a) => ({
              ...a,
              ...(poolsAfter[a.id] ?? {}),
              subsidyPool: plan.after.answerSubsidyPools[a.id] ?? 0,
            })),
          }
        : {}),
    } as unknown as Contract,
    rows: [
      ...market.rows.map((l) =>
        lowered[l.id] ? { ...l, pending: lowered[l.id].after } : l
      ),
      ...plan.providers.map((p) => ({
        ...par(p.userId, 0, `w-${p.userId}-${nextTime}`),
        ...p.row,
      })),
    ],
  }
}

const poolsOf = (market: Market) => {
  const found = getLiquidityPoolsAndBuckets(market.contract)
  if (!found) throw new Error('not a market that keeps LP shares')
  return found
}
// What the holders of LP shares own between them, and a share's value.
const valueOf = (market: Market) => {
  const { pools, buckets } = poolsOf(market)
  return getLiquidityPoolsValue(
    pools,
    getJointPending(getPendingBucketSplit(buckets, market.rows))
  )
}
const shareValue = (market: Market) =>
  valueOf(market) / getLiquiditySharesTotal(market.rows)
// What the pools and pending liquidity pay each provider in every outcome
// (each answer winning, YES and NO).
const payoutsByOutcome = (market: Market) => {
  const c = market.contract as unknown as CPMMContract & { answers: Answer[] }
  const toMap = (payouts: { userId: string; payout: number }[]) =>
    Object.fromEntries(payouts.map((x) => [x.userId, x.payout]))
  if (market.contract.mechanism === 'cpmm-1')
    return ['YES', 'NO'].map((o) =>
      toMap(getLiquidityPoolPayouts(c, o, market.rows))
    )
  return c.answers.map((a) =>
    toMap(
      getMultiLiquidityPoolPayouts(
        c.answers,
        { [a.id]: 1 },
        market.rows,
        c.subsidyPool
      )
    )
  )
}
const netOf = (rows: LiquidityProvision[], userId: string) =>
  exactDecimalSum(rows.filter((l) => l.userId === userId).map((l) => l.amount))
const saidPendingOf = (rows: LiquidityProvision[], userId: string) =>
  exactDecimalSum(
    rows
      .filter((l) => l.userId === userId && hasOwnPending(l))
      .map((l) => l.pending ?? 0)
  )

// Everything a plan has to keep, on a market that keeps LP shares.
const expectSound = (market: Market, plan: LiquidityWithdrawalPlan) => {
  const after = written(market, plan)
  // The credits are what leaves the buckets and the pools.
  expect(sum(plan.providers.map((p) => p.credit))).toBeCloseTo(
    plan.amountPlanned,
    9
  )
  expect(plan.pendingTaken + plan.poolAmount).toBeCloseTo(plan.amountPlanned, 9)
  expect(plan.amountPlanned).toBeLessThanOrEqual(plan.amountAsked + 1e-9)
  for (const b of plan.buckets) {
    expect(b.before - b.after).toBeCloseTo(b.ownTaken + b.jointTaken, 9)
    expect(b.after).toBeGreaterThanOrEqual(0)
  }
  expect(sum(plan.buckets.map((b) => b.ownTaken + b.jointTaken))).toBeCloseTo(
    plan.pendingTaken,
    9
  )
  // The pools pay exactly the pool part less in every outcome, at the same
  // prices, and stay above the floor.
  const before = poolsOf(market).pools
  const now = poolsOf(after).pools
  if (before.kind === 'binary' && now.kind === 'binary') {
    expect(before.pool.YES - now.pool.YES).toBeCloseTo(plan.poolAmount, 9)
    expect(before.pool.NO - now.pool.NO).toBeCloseTo(plan.poolAmount, 9)
    expect(getCpmmProbability(now.pool, now.p)).toBeCloseTo(
      getCpmmProbability(before.pool, before.p),
      9
    )
    if (plan.poolAmount > 0)
      expect(Math.min(now.pool.YES, now.pool.NO)).toBeGreaterThanOrEqual(
        MINIMUM_LIQUIDITY
      )
  } else if (before.kind === 'linked' && now.kind === 'linked') {
    const ids = Object.keys(before.answers)
    const pays = (pools: MultiPools, winner: string) =>
      sum(
        ids.map((id) =>
          id === winner ? pools[id].pool.YES : pools[id].pool.NO
        )
      )
    for (const id of ids) {
      expect(pays(before.answers, id) - pays(now.answers, id)).toBeCloseTo(
        plan.poolAmount,
        6
      )
      expect(
        getCpmmProbability(now.answers[id].pool, now.answers[id].p)
      ).toBeCloseTo(
        getCpmmProbability(before.answers[id].pool, before.answers[id].p),
        9
      )
      if (plan.poolAmount > 0) {
        expect(now.answers[id].pool.YES).toBeGreaterThanOrEqual(
          MINIMUM_LIQUIDITY * (1 - 1e-9)
        )
        expect(now.answers[id].pool.NO).toBeGreaterThanOrEqual(
          MINIMUM_LIQUIDITY * (1 - 1e-9)
        )
      }
    }
  }
  expect(plan.worstCasePayout.before - plan.worstCasePayout.after).toBeCloseTo(
    plan.poolAmount,
    6
  )
  // A share is worth what it was.
  const sharesAfter = getLiquiditySharesTotal(after.rows)
  if (sharesAfter > 0 && getLiquiditySharesTotal(market.rows) > 0) {
    const was = shareValue(market)
    expect(Math.abs(shareValue(after) - was)).toBeLessThanOrEqual(
      1e-9 * Math.max(1, was)
    )
  }
  // Everyone holds, in what they were paid by shares and what their shares
  // are still worth, what their shares were worth.
  const sharesBefore = getLiquiditySharesByUser(market.rows)
  const sharesNow = getLiquiditySharesByUser(after.rows)
  const paid = Object.fromEntries(plan.providers.map((p) => [p.userId, p]))
  if (sharesAfter > 0)
    for (const id of Object.keys(sharesBefore)) {
      const worthBefore = sharesBefore[id] * shareValue(market)
      const worthNow = sharesNow[id] * shareValue(after)
      expect(worthNow + (paid[id]?.byShares ?? 0)).toBeCloseTo(worthBefore, 6)
    }
  for (const p of plan.providers) {
    expect(p.credit).toBeGreaterThan(0)
    expect(p.credit).toBeCloseTo(p.ownPending + p.byShares, 9)
    expect(p.byShares).toBeLessThanOrEqual(p.entitled)
    expect(p.capped).toBe(p.byShares < p.entitled)
    expect(p.sharesBurned).toBeLessThanOrEqual(p.sharesBefore)
    expect(p.row.amount).toBe(-p.credit)
    // No provider is paid back more than they have put in, net, and what
    // is still pending of theirs stays within their net.
    const netBefore = netOf(market.rows, p.userId)
    const net = netOf(after.rows, p.userId)
    const pending = saidPendingOf(after.rows, p.userId)
    expect(pending).toBeGreaterThanOrEqual(0)
    if (netBefore >= saidPendingOf(market.rows, p.userId))
      expect(net).toBeGreaterThanOrEqual(pending)
  }
  // Every provider held at their cap is listed, paid or not, and binds.
  const cappedIds = plan.capped.map((c) => c.userId)
  for (const p of plan.providers.filter((p) => p.capped))
    expect(cappedIds).toContain(p.userId)
  for (const c of plan.capped) {
    expect(c.byShares).toBeLessThan(c.entitled)
    expect(plan.binds).toContainEqual({ check: 'net', userId: c.userId })
  }
  // Each row's pending comes down by what its provider got back.
  for (const r of plan.pendingRows) {
    expect(r.after).toBeLessThan(r.before)
    expect(r.after).toBeGreaterThanOrEqual(0)
    expect(r.returned).toBeLessThanOrEqual(r.before - r.after + 1e-9)
  }
  // With nobody at a cap, everyone ends with what resolution would have
  // paid them, whichever way the market resolves.
  if (
    !plan.providers.some((p) => p.capped) &&
    plan.binds.every((b) => b.check !== 'net')
  ) {
    const was = payoutsByOutcome(market)
    const then = payoutsByOutcome(after)
    was.forEach((payouts, i) => {
      for (const id of Object.keys({ ...payouts, ...then[i] }))
        expect(
          Math.abs(
            (then[i][id] ?? 0) + (paid[id]?.credit ?? 0) - (payouts[id] ?? 0)
          )
        ).toBeLessThanOrEqual(LIQUIDITY_WITHDRAWAL_MAX_ERROR)
    })
  }
  return after
}

// A market through adds and runs of the drizzle, as the scheduler leaves
// it: every part that went in was issued its LP shares.
const drizzle = (market: Market, runs = 1, pace = 1): Market => {
  let current = market
  for (let i = 0; i < runs; i++) {
    const { pools, buckets } = poolsOf(current)
    const plan = getLiquidityDeployPlan({
      pools,
      buckets,
      liquidities: current.rows,
      jointPace: { market: pace, answer: pace },
      now: 5000 + i,
    })
    const updated = Object.fromEntries(plan.rows.map((r) => [r.id, r]))
    const poolAfter = plan.pools.find((x) => x.answerId === undefined)?.after
    const answersAfter = Object.fromEntries(
      plan.pools.flatMap((x) => (x.answerId ? [[x.answerId, x.after]] : []))
    )
    const bucketAfter = Object.fromEntries(
      plan.buckets.map((b) => [b.answerId ?? '', b.after])
    )
    const c = current.contract as unknown as { answers?: Answer[] }
    current = {
      contract: {
        ...current.contract,
        subsidyPool: bucketAfter[''],
        ...(poolAfter ? { pool: poolAfter.pool, p: poolAfter.p } : {}),
        ...(c.answers
          ? {
              answers: c.answers.map((a) => ({
                ...a,
                ...(answersAfter[a.id]
                  ? {
                      poolYes: answersAfter[a.id].pool.YES,
                      poolNo: answersAfter[a.id].pool.NO,
                      p: answersAfter[a.id].p,
                    }
                  : {}),
                subsidyPool: bucketAfter[a.id] ?? 0,
              })),
            }
          : {}),
      } as unknown as Contract,
      rows: [
        ...current.rows.map((l) =>
          updated[l.id]
            ? {
                ...l,
                pending: updated[l.id].pending,
                shares: updated[l.id].shares,
                deploys: updated[l.id].deploys,
              }
            : l
        ),
        ...plan.adjustments.map((a, j) => ({
          ...par(a.userId, 0, `adj-${nextTime}-${j}`),
          shares: a.shares,
        })),
      ],
    }
  }
  return current
}
// Adds to a market's own bucket, or to one answer's.
const withAdd = (
  market: Market,
  userId: string,
  amount: number,
  id: string,
  answerId?: string
): Market => {
  const c = market.contract as unknown as {
    subsidyPool: number
    answers?: Answer[]
  }
  return {
    contract: {
      ...market.contract,
      ...(answerId
        ? {
            answers: c.answers!.map((a) =>
              a.id === answerId
                ? { ...a, subsidyPool: a.subsidyPool + amount }
                : a
            ),
          }
        : { subsidyPool: c.subsidyPool + amount }),
    } as unknown as Contract,
    rows: [...market.rows, add(userId, amount, id, answerId)],
  }
}
// Trading: every pool moved along its curve to these prices.
const traded = (market: Market, probs: number[]): Market => {
  const c = market.contract as unknown as {
    pool: { YES: number; NO: number }
    p: number
    answers?: Answer[]
  }
  if (!c.answers)
    return {
      ...market,
      contract: {
        ...market.contract,
        pool: getCpmmPoolAtProb(c.pool, c.p, probs[0]),
      } as unknown as Contract,
    }
  return {
    ...market,
    contract: {
      ...market.contract,
      answers: c.answers.map((a, i) => {
        const pool = getCpmmPoolAtProb(
          { YES: a.poolYes, NO: a.poolNo },
          a.p ?? 0.5,
          probs[i]
        )
        return { ...a, poolYes: pool.YES, poolNo: pool.NO, prob: probs[i] }
      }),
    } as unknown as Contract,
  }
}

// A seeded generator, so a failure can be reproduced.
const rng = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed / 2147483648
}

describe('the switches', () => {
  it('are both committed off, and are what the plan goes by unless told otherwise', () => {
    expect(LP_UNITS_ENABLED).toBe(false)
    expect(LINKED_MULTI_POOL_WITHDRAWAL_ENABLED).toBe(false)
    expect(getCommittedLiquidityWithdrawalSwitches()).toEqual(OFF)
    const market: Market = {
      contract: binaryMarket({ YES: 1000, NO: 1000 }, 100),
      rows: [par('house', 1000), par('bob', 100)],
    }
    const byDefault = getLiquidityWithdrawalPlan(
      { contract: market.contract, liquidities: market.rows, userId: 'house' },
      { amount: 50 }
    )
    expect(byDefault).toEqual(planFor(market, { amount: 50 }, OFF))
    expect(accepted(byDefault).snapshot.mode).toBe('legacy')
  })

  it('decide, with the rows, how a linked market is withdrawn from', () => {
    const pools = created([0.5, 0.5], 2000)
    const legacyRows = [par('house', 2000), par('bob', 500)]
    const market: Market = {
      contract: linkedMarket(pools, 500, { a0: 40 }),
      rows: legacyRows,
    }
    // No row carries LP shares and the switch is off: as before them. The
    // market's own pending by what each put in, and nothing from the pools
    // or the answers' buckets, whatever the pool switch says.
    for (const linkedPoolWithdrawalEnabled of [false, true]) {
      const switches = { lpUnitsEnabled: false, linkedPoolWithdrawalEnabled }
      const plan = accepted(planFor(market, { amount: 500 }, switches))
      expect(plan.snapshot.mode).toBe('legacy')
      expect(creditsOf(plan)).toEqual({ house: 400, bob: 100 })
      expect(plan.providers.map((p) => p.row)).toEqual([
        { amount: -100 },
        { amount: -400 },
      ])
      expect(plan.after.answerSubsidyPools).toEqual({ a0: 40, a1: 0 })
      const more = refused(planFor(market, { amount: 501 }, switches))
      expect(more.code).toBe('linked-pools')
      expect(more.mostWithdrawable).toBe(500)
    }
    // The switch on: it counts in LP shares, and pulls from every bucket.
    // The pools give nothing back while their switch is off.
    const unitsOnly = {
      lpUnitsEnabled: true,
      linkedPoolWithdrawalEnabled: false,
    }
    const pending = accepted(planFor(market, { amount: 540 }, unitsOnly))
    expect(pending.snapshot.mode).toBe('units')
    expect(pending.pendingTaken).toBeCloseTo(540, 9)
    expect(pending.after).toMatchObject({
      subsidyPool: 0,
      answerSubsidyPools: { a0: 0, a1: 0 },
    })
    const blocked = refused(planFor(market, { amount: 541 }, unitsOnly))
    expect(blocked.code).toBe('linked-pools')
    expect(blocked.mostWithdrawable).toBe(540)
    // Both on: the pools give too.
    const both = accepted(planFor(market, { amount: 1540 }, ON))
    expect(both.poolAmount).toBeCloseTo(1000, 9)
    expectSound(market, both)
    // A row that carries LP shares makes it count in them with the switch
    // off again, so it can go off at any time.
    const withShares: Market = {
      contract: market.contract,
      rows: [...legacyRows, { ...par('carol', 0, 'grant'), shares: 0 }],
    }
    const off = accepted(
      planFor(
        withShares,
        { amount: 540 },
        {
          lpUnitsEnabled: false,
          linkedPoolWithdrawalEnabled: true,
        }
      )
    )
    expect(off.snapshot.mode).toBe('units')
    expect(off.after.answerSubsidyPools).toEqual({ a0: 0, a1: 0 })
  })
})

describe('a withdrawal on a market that keeps LP shares', () => {
  it("gives a pending add back to its provider whole, and leaves everyone else's value alone (Tod's example)", () => {
    // A has 100 LP shares in a pool worth 100; B adds 10, none of it in yet.
    const market: Market = {
      contract: binaryMarket({ YES: 100, NO: 100 }, 10, 0.5, {
        creatorId: 'a',
      }),
      rows: [par('a', 100), add('b', 10)],
    }
    const plan = accepted(planFor(market, { amount: 10 }, ON, 'a'))
    expect(creditsOf(plan)).toEqual({ b: 10 })
    expect(plan.providers[0]).toMatchObject({
      ownPending: 10,
      byShares: 0,
      sharesBurned: 0,
      row: { amount: -10, shares: 0 },
    })
    expect(plan.pendingRows).toEqual([
      { id: 'b', userId: 'b', before: 10, after: 0, taken: 10, returned: 10 },
    ])
    expect(plan.poolAmount).toBe(0)
    const after = expectSound(market, plan)
    expect(getLiquiditySharesByUser(after.rows)).toEqual({ a: 100, b: 0 })
    expect(valueOf(after)).toBeCloseTo(100, 9)
    // B is whole: what they put in less what came back is nothing.
    expect(netOf(after.rows, 'b')).toBe(0)
  })

  it('takes pending first, the same fraction of every bucket and row, then the pools', () => {
    const pools = created([0.5, 0.3, 0.2], 3000)
    let market: Market = {
      contract: linkedMarket(pools, 60),
      rows: [par('house', 3000), par('old', 60)],
    }
    market = withAdd(market, 'bob', 100, 'b1')
    market = withAdd(market, 'carol', 40, 'c1', 'a1')
    market = withAdd(market, 'bob', 20, 'b2', 'a2')
    // 220 pending: 60 joint in the market's bucket, 160 in rows.
    const half = accepted(planFor(market, { amount: 110 }))
    expect(half.poolAmount).toBe(0)
    expect(
      half.pendingRows.map((r) => [r.id, r.before, r.after, r.returned])
    ).toEqual([
      ['b1', 100, 50, 50],
      ['c1', 40, 20, 20],
      ['b2', 20, 10, 10],
    ])
    expect(
      half.buckets.map((b) => [b.answerId, b.ownTaken, b.jointTaken, b.after])
    ).toEqual([
      [undefined, 50, 30, 80],
      ['a0', 0, 0, 0],
      ['a1', 20, 0, 20],
      ['a2', 10, 0, 10],
    ])
    // The joint 30 goes out by LP shares: 3000 to 60.
    const credits = creditsOf(half)
    expect(credits.bob).toBeCloseTo(60, 9)
    expect(credits.carol).toBeCloseTo(20, 9)
    expect(credits.house).toBeCloseTo((30 * 3000) / 3060, 9)
    expect(credits.old).toBeCloseTo((30 * 60) / 3060, 9)
    expectSound(market, half)

    // More than all pending: every bucket is emptied outright, every row's
    // pending is 0, and the rest comes out of the pools by LP shares.
    const more = accepted(planFor(market, { amount: 1220 }))
    expect(more.pendingTaken).toBeCloseTo(220, 9)
    expect(more.poolAmount).toBeCloseTo(1000, 9)
    expect(more.after.subsidyPool).toBe(0)
    expect(more.after.answerSubsidyPools).toEqual({ a0: 0, a1: 0, a2: 0 })
    expect(more.pendingRows.map((r) => r.after)).toEqual([0, 0, 0])
    expect(more.after.answers).toHaveLength(3)
    const paid = creditsOf(more)
    expect(paid.bob).toBeCloseTo(120, 9)
    expect(paid.carol).toBeCloseTo(40, 9)
    expect(paid.house).toBeCloseTo((1060 * 3000) / 3060, 6)
    expect(more.providers.find((p) => p.userId === 'bob')!.sharesBurned).toBe(0)
    expect(more.burnFraction).toBeCloseTo(1060 / 3060, 9)
    expectSound(market, more)
  })

  it('splits the pools by LP shares, which are what each part bought when it went in', () => {
    // The house's 2,000 at par. A trader lost 20% of the pools' value to...
    // no: the pools lost 20% of their value to traders. Bob's 1,000 then
    // went in over four runs at that price, so it bought 1,250 shares.
    let market: Market = {
      contract: binaryMarket({ YES: 1600, NO: 1600 }),
      rows: [par('house', 2000)],
    }
    market = drizzle(withAdd(market, 'bob', 1000, 'b1'), 4)
    expect(getLiquiditySharesByUser(market.rows).bob).toBeCloseTo(1250, 9)
    expect(valueOf(market)).toBeCloseTo(2600, 9)
    const plan = accepted(planFor(market, { amount: 1300 }))
    // Half of everyone's value: 800 of the house's 1,600, 500 of Bob's
    // 1,000.
    expect(creditsOf(plan).house).toBeCloseTo(800, 9)
    expect(creditsOf(plan).bob).toBeCloseTo(500, 9)
    expect(plan.providers.map((p) => p.sharesBurned)).toEqual([625, 1000])
    expect(plan.burnFraction).toBeCloseTo(0.5, 12)
    expect(plan.binds).toEqual([])
    const after = expectSound(market, plan)
    expect(getCpmmLiquidityPoolWeights(after.rows).bob).toBeCloseTo(
      1250 / 3250,
      12
    )
  })

  it('needs the withdrawer to hold LP shares or pending liquidity of their own', () => {
    const market: Market = {
      contract: binaryMarket({ YES: 1000, NO: 1000 }, 50),
      rows: [par('alice', 1000), add('bob', 50)],
    }
    // The creator holds neither.
    const none = refused(planFor(market, { amount: 10 }))
    expect(none).toMatchObject({ code: 'no-liquidity', status: 403 })
    // Pending of their own is enough.
    const withPending: Market = {
      contract: binaryMarket({ YES: 1000, NO: 1000 }, 60),
      rows: [...market.rows, add('house', 10, 'h1')],
    }
    const plan = accepted(planFor(withPending, { amount: 60 }))
    expect(creditsOf(plan)).toEqual({ bob: 50, house: 10 })
  })
})

describe("no provider is paid back more than they have put in: each one's own cap", () => {
  // The house's 1,000 at par is worth 2,000: traders lost 1,000 to the
  // pool. Bob's 1,000 went in at that price and bought 500 shares.
  const profitable = (creatorId = 'bob'): Market =>
    drizzle(
      withAdd(
        {
          contract: binaryMarket({ YES: 2000, NO: 2000 }, 0, 0.5, {
            creatorId,
          }),
          rows: [par('house', 1000)],
        },
        'bob',
        1000,
        'b1'
      ),
      4
    )

  it("caps a provider's part by shares at their net, burns only the shares that is worth, and pays everyone else in full", () => {
    const market = profitable()
    expect(getLiquiditySharesByUser(market.rows)).toMatchObject({
      house: 1000,
      bob: 500,
    })
    expect(shareValue(market)).toBeCloseTo(2, 12)
    // Two thirds of a withdrawal of 2,400 would be the house's: 1,600,
    // more than the 1,000 it put in.
    const plan = accepted(planFor(market, { amount: 2400 }, ON, 'bob'))
    const house = plan.providers.find((p) => p.userId === 'house')!
    const bob = plan.providers.find((p) => p.userId === 'bob')!
    expect(house).toMatchObject({ capped: true, credit: 1000, byShares: 1000 })
    expect(house.entitled).toBeCloseTo(1600, 9)
    // It burns the 500 shares its 1,000 is worth, and keeps the other 500.
    expect(house.sharesBurned).toBeCloseTo(500, 9)
    // Bob, who withdrew, is paid his whole part: the cap is the house's.
    expect(bob).toMatchObject({ capped: false })
    expect(bob.credit).toBeCloseTo(800, 9)
    expect(bob.sharesBurned).toBeCloseTo(400, 9)
    expect(plan.binds).toEqual([{ check: 'net', userId: 'house' }])
    // The pools give up what was paid, so they end deeper than asked.
    expect(plan.amountAsked).toBe(2400)
    expect(plan.amountPlanned).toBeCloseTo(1800, 9)
    expect(plan.poolAmount).toBeCloseTo(1800, 9)
    const after = expectSound(market, plan)
    // A share is still worth 2, and the house holds more of what is left.
    expect(shareValue(after)).toBeCloseTo(2, 9)
    expect(getLiquiditySharesByUser(after.rows).house).toBeCloseTo(500, 9)
    expect(getLiquiditySharesByUser(after.rows).bob).toBeCloseTo(100, 9)
    expect(netOf(after.rows, 'house')).toBe(0)
    // Nothing more can come out for the house, and Bob's part still does.
    const next = accepted(planFor(after, { amount: 300 }, ON, 'bob'))
    expect(creditsOf(next)).toEqual({ bob: expect.closeTo(50, 9) })
    expectSound(after, next)
  })

  it("does not lower the creator's credit when another provider is at their cap", () => {
    const market = profitable('bob')
    // Up to the most the pool gives (3,000 a side, 100 kept): the house is
    // capped from 1,500 on.
    for (const amount of [100, 1500, 2400, 2900]) {
      const plan = accepted(planFor(market, { amount }, ON, 'bob'))
      const bob = plan.providers.find((p) => p.userId === 'bob')!
      // A third of whatever is asked, whether or not the house is capped.
      expect(bob.credit).toBeCloseTo(amount / 3, 9)
      expect(bob.capped).toBe(false)
      expectSound(market, plan)
    }
    // And the creator's own cap works the same way: the house, withdrawing,
    // gets up to its net, and Bob all of his part.
    const own = accepted(planFor(profitable('house'), { amount: 2400 }))
    expect(creditsOf(own).house).toBe(1000)
    expect(creditsOf(own).bob).toBeCloseTo(800, 9)
    expect(own.binds).toEqual([{ check: 'net', userId: 'house' }])
  })

  it("keeps a provider's net at or above all of their own pending, so the rest of it can still come back", () => {
    // Carol's 1,000 is worth 2,000 in the pool, and she has added 400
    // more, of which a quarter is in.
    let market: Market = {
      contract: binaryMarket({ YES: 2000, NO: 2000 }, 0, 0.5, {
        creatorId: 'carol',
      }),
      rows: [par('carol', 1000, 'c0')],
    }
    market = drizzle(withAdd(market, 'carol', 400, 'c1'), 1)
    expect(saidPendingOf(market.rows, 'carol')).toBe(300)
    expect(netOf(market.rows, 'carol')).toBe(1400)
    // All pending, and as much of the pools as allowed: her part by shares
    // is capped at her net less ALL of her pending, 1,100, though only her
    // pending and that leave together here.
    const first = accepted(planFor(market, { amount: 150 + 1500 }, ON, 'carol'))
    // 150 of the 300 pending is not what was asked: all 300 goes first.
    expect(first.pendingTaken).toBe(300)
    const carol = first.providers[0]
    expect(carol.ownPending).toBe(300)
    expect(carol.byShares).toBeCloseTo(1100, 9)
    expect(carol.capped).toBe(true)
    const after = expectSound(market, first)
    expect(netOf(after.rows, 'carol')).toBeCloseTo(0, 9)

    // Taking half of the pending first leaves the same room by shares:
    // 1,100, not 1,250, so the other 150 can still come back afterwards.
    const half = accepted(planFor(market, { amount: 150 }, ON, 'carol'))
    expect(creditsOf(half)).toEqual({ carol: 150 })
    const afterHalf = expectSound(market, half)
    expect(saidPendingOf(afterHalf.rows, 'carol')).toBe(150)
    const second = accepted(
      planFor(afterHalf, { amount: 150 + 1700 }, ON, 'carol')
    )
    expect(second.providers[0].ownPending).toBe(150)
    expect(second.providers[0].byShares).toBeCloseTo(1100, 9)
    const done = expectSound(afterHalf, second)
    expect(saidPendingOf(done.rows, 'carol')).toBe(0)
    expect(netOf(done.rows, 'carol')).toBeGreaterThanOrEqual(0)

    // With part of her pending left in, her net stays at or above it, and
    // a later withdrawal returns it.
    const poolsOnly: Market = {
      contract: market.contract,
      rows: market.rows,
    }
    const some = accepted(planFor(poolsOnly, { amount: 100 }, ON, 'carol'))
    const afterSome = expectSound(poolsOnly, some)
    const big = accepted(
      planFor(afterSome, { amount: 200 + 1800 }, ON, 'carol')
    )
    const afterBig = expectSound(afterSome, big)
    expect(netOf(afterBig.rows, 'carol')).toBeGreaterThanOrEqual(
      saidPendingOf(afterBig.rows, 'carol')
    )
  })

  it('lists a provider with no room left, who is paid nothing and keeps all of their LP shares', () => {
    // The house has had back all it put in and still holds 500 shares.
    const market: Market = {
      contract: binaryMarket({ YES: 3000, NO: 3000 }, 0, 0.5, {
        creatorId: 'bob',
      }),
      rows: [
        par('house', 1000, 'h1'),
        { ...par('house', -1000, 'h2'), shares: -500 },
        par('bob', 1000),
      ],
    }
    expect(getLiquiditySharesByUser(market.rows)).toEqual({
      house: 500,
      bob: 1000,
    })
    const plan = accepted(planFor(market, { amount: 600 }, ON, 'bob'))
    expect(creditsOf(plan)).toEqual({ bob: expect.closeTo(400, 9) })
    expect(plan.capped).toEqual([
      { userId: 'house', entitled: expect.closeTo(200, 9), byShares: 0 },
    ])
    expect(plan.binds).toEqual([{ check: 'net', userId: 'house' }])
    expect(plan.poolAmount).toBeCloseTo(400, 9)
    const after = expectSound(market, plan)
    expect(getLiquiditySharesByUser(after.rows).house).toBe(500)
    expect(shareValue(after)).toBeCloseTo(2, 9)
  })

  it("holds a capped provider's part of joint pending back in its bucket when the pools are not asked for it", () => {
    // 300 pending from before rows carried `pending`; the house's shares
    // would take 200 of it, but it has only 50 of net left.
    const market: Market = {
      contract: binaryMarket({ YES: 3000, NO: 3000 }, 300),
      rows: [
        par('house', 1000, 'h1'),
        par('house', -950, 'h2'),
        { ...par('house', 0, 'h3'), shares: 950 },
        par('bob', 500),
      ],
    }
    expect(getLiquiditySharesByUser(market.rows)).toEqual({
      house: 1000,
      bob: 500,
    })
    const plan = accepted(planFor(market, { amount: 300 }))
    expect(creditsOf(plan).house).toBe(50)
    expect(creditsOf(plan).bob).toBeCloseTo(100, 9)
    expect(plan.poolAmount).toBe(0)
    // The 150 the house was not paid stays pending, for the shares it kept.
    expect(plan.after.subsidyPool).toBeCloseTo(150, 9)
    expectSound(market, plan)
  })

  it('returns pending to a provider who had taken out more than they put in before adding, and pays them nothing by shares', () => {
    // From before withdrawals went to everyone: the creator took out 500
    // more than they put in. Their new 200 is theirs while it is pending.
    // The one exception to every net staying at least its own pending (the
    // header of liquidity-withdrawal.ts): their net, -300 with 200 pending,
    // ends at -500 with none, as far below as it was.
    const market: Market = {
      contract: binaryMarket({ YES: 3000, NO: 3000 }, 200),
      rows: [
        par('house', 1000, 'h1'),
        par('house', -1500, 'h2'),
        par('bob', 2000),
        add('house', 200, 'h3'),
      ],
    }
    const plan = accepted(planFor(market, { amount: 700 }))
    expect(plan.providers.find((p) => p.userId === 'house')).toMatchObject({
      credit: 200,
      ownPending: 200,
      byShares: 0,
    })
    expect(creditsOf(plan).bob).toBeCloseTo(500, 9)
    const after = written(market, plan)
    // No further below what they have put in than before their add.
    expect(netOf(after.rows, 'house')).toBe(-500)
  })
})

describe('asking for all pending and the pools down to a worst-case payout', () => {
  // A sports game market: the house's Ṁ2,000 ante on two answers at 50%.
  const game = (extraRows: LiquidityProvision[] = []): Market => ({
    contract: linkedMarket(created([0.5, 0.5], 2000)),
    rows: [par('house', 2000), ...extraRows],
  })
  const kickoff = { allPendingThenPoolsDownTo: 1000 }

  it('takes the house alone down to the target', () => {
    const plan = accepted(planFor(game(), kickoff))
    expect(plan.snapshot.worstCasePayout).toBeCloseTo(2000, 9)
    expect(plan.amountAsked).toBeCloseTo(1000, 9)
    expect(creditsOf(plan)).toEqual({ house: expect.closeTo(1000, 9) })
    expect(plan.worstCasePayout.after).toBeCloseTo(1000, 6)
    expect(plan.binds).toEqual([])
    expectSound(game(), plan)
  })

  it('with a third party in the pools, takes the whole market down and pays each by their shares', () => {
    // A third party doubled the pool: 2,000 added, all four parts in.
    const doubled = drizzle(withAdd(game(), 'bot', 2000, 'b1'), 4)
    const plan = accepted(planFor(doubled, kickoff))
    expect(plan.snapshot.worstCasePayout).toBeCloseTo(4000, 6)
    expect(plan.amountAsked).toBeCloseTo(3000, 6)
    expect(creditsOf(plan).house).toBeCloseTo(1500, 6)
    expect(creditsOf(plan).bot).toBeCloseTo(1500, 6)
    expect(plan.worstCasePayout.after).toBeCloseTo(1000, 6)
    expectSound(doubled, plan)
  })

  it("returns a third party's pending add whole, and takes the pools down as if it were not there", () => {
    // 10,000 added minutes before, none of it in.
    const pending = withAdd(game(), 'whale', 10000, 'w1')
    const none = accepted(planFor(pending, kickoff))
    expect(none.amountAsked).toBeCloseTo(11000, 6)
    expect(creditsOf(none).whale).toBe(10000)
    expect(creditsOf(none).house).toBeCloseTo(1000, 6)
    expect(none.pendingRows).toEqual([
      {
        id: 'w1',
        userId: 'whale',
        before: 10000,
        after: 0,
        taken: 10000,
        returned: 10000,
      },
    ])
    expectSound(pending, none)
    // One part in (2,500), 7,500 pending: 7,500 back whole, and the pools'
    // 3,500 by shares.
    const onePart = drizzle(pending, 1)
    const one = accepted(planFor(onePart, kickoff))
    expect(one.amountAsked).toBeCloseTo(11000, 6)
    expect(creditsOf(one).house).toBeCloseTo((3500 * 2000) / 4500, 6)
    expect(creditsOf(one).whale).toBeCloseTo(7500 + (3500 * 2500) / 4500, 6)
    expectSound(onePart, one)
    // Joint pending of 500 from a third party's add made before rows
    // carried `pending`: by shares, with the pools' part.
    const joint: Market = {
      contract: linkedMarket(created([0.5, 0.5], 2000), 500),
      rows: [par('house', 2000), par('old', 500)],
    }
    const both = accepted(planFor(joint, kickoff))
    expect(both.amountAsked).toBeCloseTo(1500, 6)
    expect(creditsOf(both).house).toBeCloseTo(1200, 6)
    expect(creditsOf(both).old).toBeCloseTo(300, 6)
    expectSound(joint, both)
  })

  it('leaves no residue of pending, whatever the amounts add up to in floating point', () => {
    let market = game()
    const amounts = [0.1, 0.2, 0.7, 1 / 3, 17.17, 1e-7, 123.456789]
    amounts.forEach((amount, i) => {
      market = withAdd(
        market,
        'u' + (i % 3),
        amount,
        'x' + i,
        i % 2 ? 'a1' : undefined
      )
    })
    market = drizzle(market, 1)
    const plan = accepted(planFor(market, kickoff))
    expect(plan.after.subsidyPool).toBe(0)
    expect(plan.after.answerSubsidyPools).toEqual({ a0: 0, a1: 0 })
    const after = expectSound(market, plan)
    for (const l of after.rows) expect(l.pending ?? 0).toBe(0)
    // Every row still pending comes back (a part too small to leave a
    // remainder went in whole on the drizzle's run).
    expect(plan.pendingRows).toHaveLength(
      market.rows.filter((l) => (l.pending ?? 0) > 0).length
    )
    expect(plan.pendingRows.length).toBeGreaterThan(amounts.length - 2)
  })

  it('takes all pending and nothing from the pools where they are already under the target', () => {
    // A 40-point move took the worst case under 1,000.
    const moved = traded(game(), [0.9, 0.1])
    const p = accepted(planFor(withAdd(moved, 'bot', 800, 'b1'), kickoff))
    expect(p.snapshot.worstCasePayout).toBeLessThan(1000)
    expect(p.poolAmount).toBe(0)
    expect(creditsOf(p)).toEqual({ bot: 800 })
    // With nothing pending either, there is nothing to do: a refusal, with
    // the market as found.
    const nothing = refused(planFor(moved, kickoff))
    expect(nothing.code).toBe('nothing-to-withdraw')
    expect(nothing.snapshot!.worstCasePayout).toBeLessThan(1000)
    expect(nothing.snapshot!.totalPending).toBe(0)
  })

  it('takes the most the pools give where the floor holds them above the target, and says what binds', () => {
    // A lopsided three-way game: the long shot's side is near the floor.
    const lopsided: Market = {
      contract: linkedMarket(created([0.82, 0.06, 0.12], 2000)),
      rows: [par('house', 2000)],
    }
    const plan = accepted(planFor(lopsided, kickoff))
    expect(plan.amountAsked).toBeCloseTo(1000, 6)
    expect(plan.amountPlanned).toBeLessThan(1000)
    expect(plan.amountPlanned).toBeGreaterThan(700)
    expect(plan.binds).toEqual([{ check: 'floor' }])
    expect(plan.mostWithdrawable).toBeCloseTo(plan.amountPlanned, 1)
    expectSound(lopsided, plan)
    // An amount over that is refused, naming the most that passes (to the
    // cent: the intent's own amount, a fraction of a cent more, goes
    // through), which then goes through.
    const over = refused(planFor(lopsided, { amount: 1000 }))
    expect(over.code).toBe('floor')
    expect(over.message).toContain('at most')
    expect(over.mostWithdrawable).toBe(
      Math.floor(plan.mostWithdrawable * 100) / 100
    )
    const most = accepted(planFor(lopsided, { amount: over.mostWithdrawable! }))
    expect(most.amountPlanned).toBe(over.mostWithdrawable)
    // With the pool switch off: the pending alone, and what holds the rest.
    const withPending = withAdd(lopsided, 'bot', 50, 'b1')
    const off = accepted(
      planFor(withPending, kickoff, {
        lpUnitsEnabled: true,
        linkedPoolWithdrawalEnabled: false,
      })
    )
    expect(creditsOf(off)).toEqual({ bot: 50 })
    expect(off.binds).toEqual([{ check: 'linked-pools' }])
  })

  it('caps a provider at their net and still takes everyone else down', () => {
    // The house's 2,000 and a 2,000 provider at par. A third party's 100
    // went in while the first answer sat at 90%, and the price is back at
    // 50% by kickoff: their shares are worth more than they paid.
    let market: Market = {
      contract: linkedMarket(created([0.5, 0.5], 4000)),
      rows: [par('house', 2000), par('big', 2000)],
    }
    market = traded(market, [0.9, 0.1])
    market = drizzle(withAdd(market, 'late', 100, 'l1'), 4)
    market = traded(market, [0.5, 0.5])
    const late0 = getLiquiditySharesByUser(market.rows).late
    expect(
      (late0 * valueOf(market)) / getLiquiditySharesTotal(market.rows)
    ).toBeGreaterThan(130)
    const plan = accepted(planFor(market, kickoff))
    const late = plan.providers.find((p) => p.userId === 'late')!
    expect(late.capped).toBe(true)
    expect(late.credit).toBeCloseTo(100, 9)
    expect(late.entitled).toBeGreaterThan(100)
    expect(plan.binds).toEqual([{ check: 'net', userId: 'late' }])
    // The house and the other provider are paid their whole parts of what
    // was asked, and the pools end deeper than the target by what the late
    // provider was not paid.
    for (const id of ['house', 'big']) {
      const p = plan.providers.find((x) => x.userId === id)!
      expect(p.capped).toBe(false)
      expect(p.credit).toBe(p.entitled)
    }
    expect(plan.worstCasePayout.after).toBeCloseTo(
      1000 + (late.entitled - late.byShares),
      6
    )
    expectSound(market, plan)
  })
})

describe('refusals, as data', () => {
  const market: Market = {
    contract: binaryMarket({ YES: 1000, NO: 600 }, 30),
    rows: [par('house', 1000), add('bob', 30)],
  }

  it('say what is wrong with the market or the request', () => {
    const cases: [
      object,
      LiquidityWithdrawalRequest,
      string,
      string,
      number
    ][] = [
      [{ isResolved: true }, { amount: 5 }, 'house', 'resolved', 403],
      [{ deleted: true }, { amount: 5 }, 'house', 'deleted', 403],
      [{}, { amount: 5 }, 'someone', 'not-permitted', 403],
      [{ token: 'CASH' }, { amount: 5 }, 'house', 'not-permitted', 403],
      [{}, { amount: 0 }, 'house', 'invalid-request', 400],
      [{}, { amount: NaN }, 'house', 'invalid-request', 400],
      [{}, { amount: -3 }, 'house', 'invalid-request', 400],
      [{}, { allPendingThenPoolsDownTo: -1 }, 'house', 'invalid-request', 400],
      [{ subsidyPool: NaN }, { amount: 5 }, 'house', 'invalid-pending', 500],
      [{ subsidyPool: -1 }, { amount: 5 }, 'house', 'invalid-pending', 500],
      [
        { mechanism: 'cpmm-multi-1' },
        { amount: 5 },
        'house',
        'unsupported-market',
        403,
      ],
    ]
    for (const [extra, request, userId, code, status] of cases) {
      const result = refused(
        planFor(
          { ...market, contract: { ...market.contract, ...extra } as Contract },
          request,
          ON,
          userId
        )
      )
      expect(result).toMatchObject({ ok: false, code, status })
      expect(result.message.length).toBeGreaterThan(0)
    }
    // On a sweepcash market, the house account alone.
    const cash = {
      ...market,
      contract: { ...market.contract, token: 'CASH' } as Contract,
      rows: [par(HOUSE_LIQUIDITY_PROVIDER_ID, 1000), add('bob', 30)],
    }
    expect(
      planFor(cash, { amount: 5 }, ON, HOUSE_LIQUIDITY_PROVIDER_ID).ok
    ).toBe(true)
    // A linked market with a resolved answer.
    const resolvedAnswer: Market = {
      contract: linkedMarket(created([0.5, 0.5], 2000), 10),
      rows: [par('house', 2000)],
    }
    ;(
      resolvedAnswer.contract as unknown as { answers: Answer[] }
    ).answers[0].resolution = 'YES'
    expect(refused(planFor(resolvedAnswer, { amount: 5 })).code).toBe(
      'resolved-answer'
    )
    // An independent market keeps no LP shares and gives nothing back.
    const independent = {
      ...resolvedAnswer.contract,
      shouldAnswersSumToOne: false,
    } as unknown as Contract
    expect(
      refused(
        planFor({ ...resolvedAnswer, contract: independent }, { amount: 5 })
      ).code
    ).toBe('unsupported-market')
  })

  it('name the most that passes where a limit of the pools stops the amount, and that amount passes', () => {
    // 30 pending, and the pool down to 100 on its smaller side: 530.
    const over = refused(planFor(market, { amount: 531 }))
    expect(over).toMatchObject({ code: 'floor', status: 403 })
    expect(over.mostWithdrawable).toBe(530)
    expect(over.message).toBe(
      'Remaining liquidity too low: at most Ṁ530.00 can be withdrawn from this market now'
    )
    expect(over.snapshot).toMatchObject({ mode: 'units', totalPending: 30 })
    const most = accepted(planFor(market, { amount: 530 }))
    expect(most.mostWithdrawable).toBe(530)
    expect(most.after.pool).toEqual({ YES: 500, NO: 100 })
    expectSound(market, most)
  })

  it('refuse markets whose payouts are too large to settle to within the bound', () => {
    // Pools that large are past the magnitude limit first.
    const huge: Market = {
      contract: binaryMarket({ YES: 3e10, NO: 3e10 }, 100),
      rows: [par('house', 3e10)],
    }
    expect(refused(planFor(huge, { amount: 50 })).code).toBe('too-large')
    // A provider's own position counts toward it.
    const big = getLiquidityWithdrawalPlan(
      {
        contract: market.contract,
        liquidities: market.rows,
        userId: 'house',
        largestPosition: 1e13,
      },
      { amount: 5 },
      ON
    )
    expect(refused(big).code).toBe('settlement')
  })

  it('refuse an amount so close to everything that rounding would move a share', () => {
    const rows = [par('house', 2560.4), par('bob', 3640.6)]
    const close: Market = {
      contract: binaryMarket({ YES: 100, NO: 100 }, 6101),
      rows,
    }
    // All but a hair of everything pending and in the pools... the pool
    // keeps its floor, so the hair is of the joint pending.
    const result = planFor(close, { amount: 6100.999999999998 })
    if (!result.ok) expect(result.code).toBe('share-shift')
    else expectSound(close, result)
    expectSound(close, accepted(planFor(close, { amount: 6000 })))
  })
})

describe('a market that keeps no LP shares yet is withdrawn from as before them', () => {
  type Captured = (typeof BRANCH_A_WITHDRAWALS)[number]
  const marketOf = (c: Captured): Market => ({
    contract: c.linked
      ? linkedMarket(
          created([0.5, 0.3, 0.2], 3000),
          c.subsidyPool,
          {},
          {
            creatorId: c.uid,
          }
        )
      : binaryMarket(
          c.pool as { YES: number; NO: number },
          c.subsidyPool,
          c.p,
          {
            creatorId: c.uid,
          }
        ),
    rows: c.rows.map(([userId, amount], i) => ({
      id: 'l' + i,
      userId: userId as string,
      amount: amount as number,
      contractId: 'm',
      createdTime: i,
    })),
  })

  it.each(BRANCH_A_WITHDRAWALS.map((c) => [c.name, c] as const))(
    'does what branch A did: %s',
    (_, c) => {
      const expected = c.expected as {
        error?: string
        takeFromPending?: number
        takeFromPool?: number
        emptiesPending?: boolean
        pool?: { YES: number; NO: number }
        p?: number
        rows?: { userId: string; amount: number }[]
      }
      // Both switches off, and the pool switch on: the same either way.
      for (const linkedPoolWithdrawalEnabled of [false, true]) {
        const result = planFor(
          marketOf(c),
          { amount: c.amount },
          { lpUnitsEnabled: false, linkedPoolWithdrawalEnabled },
          c.uid
        )
        if (expected.error) {
          const refusal = refused(result)
          expect(refusal.code).toBe(
            expected.error.startsWith('You')
              ? 'no-liquidity'
              : expected.error.startsWith('Remaining')
              ? 'floor'
              : expected.error
          )
          if (
            expected.error.startsWith('You') ||
            expected.error.startsWith('Remaining')
          )
            expect(refusal.message).toBe(expected.error)
          continue
        }
        const plan = accepted(result)
        expect(plan.snapshot.mode).toBe('legacy')
        // The rows it writes: each provider's share off their net, and no
        // other field.
        expect(
          plan.providers.map((p) => ({ userId: p.userId, ...p.row }))
        ).toEqual(expected.rows)
        expect(plan.providers.map((p) => p.credit)).toEqual(
          expected.rows!.map((r) => -r.amount)
        )
        expect(plan.pendingTaken).toBe(expected.takeFromPending)
        expect(plan.poolAmount).toBe(expected.takeFromPool)
        expect(plan.after.subsidyPool === 0).toBe(
          expected.emptiesPending || c.subsidyPool === c.amount
        )
        expect(plan.after.pool).toEqual(expected.pool)
        expect(plan.after.p).toEqual(expected.p)
        expect(plan.pendingRows).toEqual([])
        expect(plan.amountPlanned).toBe(c.amount)
      }
    }
  )

  it('stays strictly under what the providers have put in, and names the most that passes', () => {
    const market: Market = {
      contract: binaryMarket({ YES: 5000, NO: 5000 }),
      rows: [par('house', 1000), par('bob', 500)],
    }
    const all = refused(planFor(market, { amount: 1500 }, OFF))
    expect(all.code).toBe('net-total')
    expect(all.message).toBe(
      'Liquidity providers have put Ṁ1500.00 into this market, so less than that can be withdrawn'
    )
    expect(all.mostWithdrawable).toBe(1499.99)
    const most = accepted(planFor(market, { amount: 1499.99 }, OFF))
    expect(most.providers.every((p) => p.row.shares === undefined)).toBe(true)
    // What each ends with, resolution after it included, is what they had.
    const after = written(market, most)
    const was = payoutsByOutcome(market)
    const then = payoutsByOutcome(after)
    was.forEach((payouts, i) => {
      for (const id of Object.keys(payouts))
        expect((then[i][id] ?? 0) + creditsOf(most)[id]).toBeCloseTo(
          payouts[id],
          6
        )
    })
    // An intent there: the market's own pending, then the pool down to the
    // target.
    const withPending: Market = {
      contract: binaryMarket({ YES: 5000, NO: 5000 }, 200),
      rows: [par('house', 6000), par('bob', 500)],
    }
    const intent = accepted(
      planFor(withPending, { allPendingThenPoolsDownTo: 4000 }, OFF)
    )
    expect(intent.pendingTaken).toBe(200)
    expect(intent.poolAmount).toBe(1000)
    expect(intent.after.subsidyPool).toBe(0)
  })
})

describe('random markets, adds, runs of the drizzle and withdrawals', () => {
  it('keep every invariant of a plan, and of the state it leaves', () => {
    const random = rng(20261129)
    let checked = 0
    let cappedPlans = 0
    for (let trial = 0; trial < 150; trial++) {
      const isBinary = random() < 0.4
      const ante = 500 + random() * 5000
      // In some markets traders have lost to the pools: the house's
      // liquidity is worth more than it put in, and a withdrawal of most of
      // the pools caps it at its net.
      const grown = random() < 0.3 ? 1.2 + random() : 1
      let market: Market
      // The prices the market opened at, which trading goes back to at times.
      let opening: number[]
      if (isBinary) {
        opening = [0.5]
        market = {
          contract: binaryMarket({ YES: ante * grown, NO: ante * grown }),
          rows: [par('house', ante)],
        }
      } else {
        const n = 2 + Math.floor(random() * 4)
        const weights = Array.from({ length: n }, () => 0.2 + random())
        const total = sum(weights)
        opening = weights.map((w) => w / total)
        market = {
          contract: linkedMarket(created(opening, ante * grown)),
          rows: [par('house', ante)],
        }
      }
      const answerIds = isBinary
        ? []
        : (market.contract as unknown as { answers: Answer[] }).answers.map(
            (a) => a.id
          )
      const users = ['house', 'bob', 'carol', 'dan']
      for (let step = 0; step < 12; step++) {
        const roll = random()
        if (roll < 0.3) {
          const answerId =
            answerIds.length > 0 && random() < 0.3
              ? answerIds[Math.floor(random() * answerIds.length)]
              : undefined
          market = withAdd(
            market,
            users[Math.floor(random() * users.length)],
            Math.round((1 + random() * 3000) * 100) / 100,
            `add-${trial}-${step}`,
            answerId
          )
        } else if (roll < 0.55) {
          market = drizzle(market, 1, random())
        } else if (roll < 0.75) {
          // Trading moves the prices, and with them what the pools are
          // worth: far at times, and back to where the market opened at
          // others, so that liquidity that went in at a far price is worth
          // more than it cost once the price is back, and a withdrawal caps
          // its provider.
          if (random() < 0.4) market = traded(market, opening)
          else if (isBinary) market = traded(market, [0.03 + random() * 0.94])
          else {
            const weights = answerIds.map(() => 0.05 + random() ** 3)
            const total = sum(weights)
            market = traded(
              market,
              weights.map((w) => w / total)
            )
          }
        } else {
          const request: LiquidityWithdrawalRequest =
            random() < 0.5
              ? { allPendingThenPoolsDownTo: ante * random() * 0.5 }
              : { amount: Math.round(ante * 2 * random() * 100) / 100 + 0.01 }
          const result = planFor(market, request)
          if (!result.ok) {
            // A refused amount names one that passes.
            if (
              'amount' in request &&
              result.mostWithdrawable !== undefined &&
              result.mostWithdrawable > 0
            )
              expectSound(
                market,
                accepted(planFor(market, { amount: result.mostWithdrawable }))
              )
            continue
          }
          if (result.capped.length > 0) cappedPlans++
          market = expectSound(market, result)
          checked++
          // The rows still add up for a cancellation: nobody below what is
          // still pending of theirs.
          const { liquidityPayouts } = getMarketCancelPayouts([], market.rows)
          const pendingByUser = mapValues(
            groupBy(market.rows.filter(hasOwnPending), 'userId'),
            (rows) => exactDecimalSum(rows.map((l) => l.pending ?? 0))
          )
          for (const { userId, payout } of liquidityPayouts)
            expect(payout).toBeGreaterThanOrEqual(pendingByUser[userId] ?? 0)
        }
      }
    }
    expect(checked).toBeGreaterThan(150)
    expect(cappedPlans).toBeGreaterThan(5)
  })
})
