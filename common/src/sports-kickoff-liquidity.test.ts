import { Answer } from './answer'
import { API } from './api/schema'
import { HOUSE_LIQUIDITY_PROVIDER_ID } from './antes'
import {
  cpmmMulti2SumToOneCreationPools,
  getCpmmProbability,
  getLiquiditySharesByUser,
  getLiquiditySharesTotal,
  MultiPools,
} from './calculate-cpmm'
import { Contract } from './contract'
import { LiquidityProvision } from './liquidity-provision'
import { buildOddsMarketParams, fairLine } from './odds-markets'
import {
  getLiquidityDeployPlan,
  getLiquidityPoolsAndBuckets,
  getLiquidityPoolsValue,
  getJointPending,
  getPendingBucketSplit,
} from './liquidity-units'
import {
  getLiquidityWithdrawalPlan,
  LiquidityWithdrawalPlan,
  LiquidityWithdrawalSwitches,
} from './liquidity-withdrawal'
import {
  ANTE_BACKOFF_MS,
  ANTE_RESERVE,
  assertKickoffMovesMana,
  DEFAULT_KICKOFF_ADD_ANTE,
  DEFAULT_KICKOFF_WITHDRAW_TO,
  kickoffCompetitionSave,
  kickoffCompetitionEditorSave,
  getKickoffOpeningAnte,
  getKickoffPolicy,
  getKickoffWithdrawalTerms,
  kickoffProviderOf,
  applyKickoffPlanToCarried,
  buildKickoffCarriedMarket,
  buildKickoffWithdrawalResult,
  carriedPools,
  checkKickoffCircuitBreakers,
  chooseKickoffAnte,
  compareKickoffWritten,
  evaluateKickoffWithdrawal,
  formatKickoffHeartbeat,
  getAnteBackoffMs,
  getKickoffCarriedOutstanding,
  getKickoffCarriedState,
  getKickoffGameMode,
  getKickoffMaxMode,
  getKickoffSwitchesOff,
  initialKickoffSchedule,
  isGoodLine,
  isKickoffActionDue,
  isProviderCheckDue,
  isKickoffFunded,
  kickoffActionKey,
  kickoffAnteKeepsReserve,
  kickoffAnteMayStart,
  kickoffWorkCounts,
  kickoffWorkLimit,
  getEarliestKnownKickoff,
  KickoffCarriedMarket,
  kickoffDryRunWithdrawalAllowed,
  kickoffFundingAllowed,
  kickoffHypotheticalAnteAccepted,
  kickoffHypotheticalAnteAllowed,
  kickoffLiveWithdrawalHeldBy,
  KickoffModeRow,
  KickoffWithdrawalDecision,
  MAX_DRY_RUN_ANTES_PER_RUN,
  MIN_WITHDRAWAL,
  moveKickoffCarriedMarket,
  orderKickoffWork,
  RUN_BUDGET_MS,
  scheduleFor,
  TARGET_WORST_CASE,
  WITHDRAW_LEAD_MS,
  withKickoffPoolFloor,
} from './sports-kickoff-liquidity'

const ON: LiquidityWithdrawalSwitches = {
  lpUnitsEnabled: true,
  linkedPoolWithdrawalEnabled: true,
}
const HOUSE = 'house'
const MIN = 60 * 1000

// ─── Markets ─────────────────────────────────────────────────────────────────

type Market = { contract: Contract; rows: LiquidityProvision[] }
let nextTime = 1

const answersFrom = (
  pools: MultiPools,
  subsidy: { [id: string]: number } = {}
) =>
  Object.entries(pools).map(([id, { pool, p }], index) => ({
    id,
    index,
    contractId: 'm',
    poolYes: pool.YES,
    poolNo: pool.NO,
    p,
    prob: getCpmmProbability(pool, p),
    subsidyPool: subsidy[id] ?? 0,
    totalLiquidity: 0,
  }))

const marketWith = (
  pools: MultiPools,
  rows: LiquidityProvision[],
  subsidyPool = 0
): Market => ({
  contract: {
    id: 'm',
    slug: 'm',
    question: 'A at B',
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    creatorId: HOUSE,
    token: 'MANA',
    isResolved: false,
    subsidyPool,
    totalLiquidity: 0,
    answers: answersFrom(pools),
  } as unknown as Contract,
  rows,
})

// A game market as creation opens it: the house's ante, a par row, in pools
// at the opening line.
const game = (probs: number[], ante = 2000): Market =>
  marketWith(
    Object.fromEntries(
      cpmmMulti2SumToOneCreationPools(probs, ante).map((x, i) => [
        'a' + i,
        { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
      ])
    ),
    [
      {
        id: 'ante',
        userId: HOUSE,
        contractId: 'm',
        createdTime: nextTime++,
        amount: ante,
        isAnte: true,
      },
    ]
  )

const poolsOf = (m: Market): MultiPools => {
  const found = getLiquidityPoolsAndBuckets(m.contract)
  if (!found || found.pools.kind !== 'linked') throw new Error('not linked')
  return found.pools.answers
}
const withPools = (m: Market, pools: MultiPools): Market => ({
  ...m,
  contract: {
    ...m.contract,
    answers: (m.contract as unknown as { answers: Answer[] }).answers.map(
      (a) => ({
        ...a,
        poolYes: pools[a.id].pool.YES,
        poolNo: pools[a.id].pool.NO,
        p: pools[a.id].p,
        prob: getCpmmProbability(pools[a.id].pool, pools[a.id].p),
      })
    ),
  } as unknown as Contract,
})

// Trading through the trading code: a limit order on each answer named.
const trade = (m: Market, targets: { [answerId: string]: number }) => {
  const carried: KickoffCarriedMarket = {
    openingProbs: {},
    answers: Object.entries(poolsOf(m)).map(([id, { pool, p }]) => ({
      id,
      poolYes: pool.YES,
      poolNo: pool.NO,
      p,
    })),
    provisions: [],
    cash: 0,
    traded: 0,
  }
  return withPools(m, carriedPools(moveKickoffCarriedMarket(carried, targets)))
}
// The first answer moved to this price, the others following, as one bet
// on it moves them.
const at = (m: Market, prob: number) => trade(m, { a0: prob })

// An add, its provider's own pending: to the market or to one answer.
const withAdd = (
  m: Market,
  userId: string,
  amount: number,
  answerId?: string
): Market => {
  const c = m.contract as unknown as { subsidyPool: number; answers: Answer[] }
  return {
    contract: {
      ...m.contract,
      ...(answerId
        ? {
            answers: c.answers.map((a) =>
              a.id === answerId
                ? { ...a, subsidyPool: (a.subsidyPool ?? 0) + amount }
                : a
            ),
          }
        : { subsidyPool: c.subsidyPool + amount }),
    } as unknown as Contract,
    rows: [
      ...m.rows,
      {
        id: `${userId}-${nextTime}`,
        userId,
        contractId: 'm',
        createdTime: nextTime++,
        amount,
        shares: 0,
        pending: amount,
        ...(answerId ? { answerId } : {}),
      },
    ],
  }
}

// Runs of the drizzle that pass its check, through the drizzle's own plan.
const drizzle = (m: Market, runs: number): Market => {
  let current = m
  for (let i = 0; i < runs; i++) {
    const found = getLiquidityPoolsAndBuckets(current.contract)
    if (!found) throw new Error('not a units market')
    const plan = getLiquidityDeployPlan({
      pools: found.pools,
      buckets: found.buckets,
      liquidities: current.rows,
      jointPace: { market: 1, answer: 1 },
      now: 5000 + nextTime++,
    })
    const updated = Object.fromEntries(plan.rows.map((r) => [r.id, r]))
    const after = Object.fromEntries(
      plan.pools.flatMap((x) => (x.answerId ? [[x.answerId, x.after]] : []))
    )
    const buckets = Object.fromEntries(
      plan.buckets.map((b) => [b.answerId ?? '', b.after])
    )
    const c = current.contract as unknown as { answers: Answer[] }
    current = {
      contract: {
        ...current.contract,
        subsidyPool: buckets[''],
        answers: c.answers.map((a) => ({
          ...a,
          ...(after[a.id]
            ? {
                poolYes: after[a.id].pool.YES,
                poolNo: after[a.id].pool.NO,
                p: after[a.id].p,
                prob: getCpmmProbability(after[a.id].pool, after[a.id].p),
              }
            : {}),
          subsidyPool: buckets[a.id] ?? 0,
        })),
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
          id: `adj-${nextTime}-${j}`,
          userId: a.userId,
          contractId: 'm',
          createdTime: nextTime++,
          amount: 0,
          shares: a.shares,
        })),
      ],
    }
  }
  return current
}

const decide = (m: Market, switches = ON): KickoffWithdrawalDecision =>
  evaluateKickoffWithdrawal({
    state: { contract: m.contract, liquidities: m.rows, userId: HOUSE },
    switches,
    buildSwitches: switches,
  })
const withdraws = (d: KickoffWithdrawalDecision) => {
  if (d.kind !== 'withdraw')
    throw new Error(
      `${d.kind}: ${JSON.stringify(
        'refusal' in d ? d.refusal.message : 'breaches' in d ? d.breaches : d
      )}`
    )
  return d
}
const resultOf = (m: Market) => {
  const d = withdraws(decide(m))
  return {
    plan: d.plan,
    result: buildKickoffWithdrawalResult({
      plan: d.plan,
      evaluation: d.evaluation,
      poolsBefore: poolsOf(m),
      liquidities: m.rows,
      houseId: HOUSE,
      written: d.plan.providers.map((p, i) => ({
        userId: p.userId,
        provisionId: `p${i}`,
        txnId: `t${i}`,
      })),
      kickoffTime: 10 * MIN,
      finishedTime: 8 * MIN,
    }),
  }
}
const credit = (plan: LiquidityWithdrawalPlan, userId: string) =>
  plan.providers.find((p) => p.userId === userId)?.credit ?? 0

// The market once a plan is written, as the core writes it.
const written = (m: Market, plan: LiquidityWithdrawalPlan): Market => {
  const lowered = Object.fromEntries(plan.pendingRows.map((r) => [r.id, r]))
  const pools = plan.after.answers
    ? Object.fromEntries(
        plan.after.answers.map((a) => [
          a.id,
          { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
        ])
      )
    : poolsOf(m)
  const moved = withPools(m, pools)
  return {
    contract: {
      ...moved.contract,
      subsidyPool: plan.after.subsidyPool,
      answers: (moved.contract as unknown as { answers: Answer[] }).answers.map(
        (a) => ({
          ...a,
          subsidyPool: plan.after.answerSubsidyPools[a.id] ?? 0,
        })
      ),
    } as unknown as Contract,
    rows: [
      ...m.rows.map((l) =>
        lowered[l.id] ? { ...l, pending: lowered[l.id].after } : l
      ),
      ...plan.providers.map((p) => ({
        id: `w-${p.userId}-${nextTime}`,
        userId: p.userId,
        contractId: 'm',
        createdTime: nextTime++,
        ...p.row,
      })),
    ],
  }
}
const unitValue = (m: Market) => {
  const found = getLiquidityPoolsAndBuckets(m.contract)!
  const joint = getJointPending(getPendingBucketSplit(found.buckets, m.rows))
  return (
    getLiquidityPoolsValue(found.pools, joint) / getLiquiditySharesTotal(m.rows)
  )
}

// ─── The amount, the house alone ────────────────────────────────────────────

describe('the amount, the house alone', () => {
  it('takes an untraded Ṁ2,000 market down to Ṁ1,000', () => {
    const { plan, result } = resultOf(game([0.5, 0.5]))
    expect(plan.amountPlanned).toBeCloseTo(1000, 6)
    expect(result.houseCredit).toBeCloseTo(1000, 6)
    expect(result.worstCase.after).toBeCloseTo(1000, 6)
    expect(result.capped).toBe(false)
    expect(result.houseNetLeft).toBeCloseTo(1000, 6)
  })

  it('takes less after a pregame move: Ṁ809.07 after 5 points', () => {
    const m = at(game([0.5, 0.5]), 0.55)
    const { plan, result } = resultOf(m)
    expect(plan.snapshot.worstCasePayout).toBeCloseTo(1809.07, 2)
    expect(plan.amountPlanned).toBeCloseTo(809.07, 2)
    // The plan names the most exactly (#4415 no longer rounds it down to the
    // cent). At the kickoff floor that is all but about Ṁ7 of what the pools
    // pay, Ṁ1,802.38, where the 45% answer's p reaches 99%; at 100 shares a
    // side, as a user's withdrawal keeps, it was Ṁ1,609.07.
    expect(plan.mostWithdrawable).toBeCloseTo(1802.38, 2)
    expect(result.worstCase.after).toBeCloseTo(1000, 6)
    expect(result.capped).toBe(false)
    const state = { contract: m.contract, liquidities: m.rows, userId: HOUSE }
    const over = getLiquidityWithdrawalPlan(
      state,
      { amount: plan.mostWithdrawable + 0.02 },
      withKickoffPoolFloor(ON)
    )
    expect(over.ok ? undefined : over.code).toBe('band')
    const user = getLiquidityWithdrawalPlan(
      state,
      { allPendingThenPoolsDownTo: 0 },
      ON
    )
    expect(user.ok && user.mostWithdrawable).toBeCloseTo(1609.07, 2)
  })

  it('retains a market whose worst case is already under the target (40 points)', () => {
    const d = decide(at(game([0.5, 0.5]), 0.9))
    expect(d.kind).toBe('retained')
    if (d.kind !== 'retained') return
    expect(d.result.reason).toBe('at target')
    expect(d.result.worstCase).toBeCloseTo(666.67, 2)
    expect(d.result.wanted).toBe(0)
    expect(d.result.minWithdrawal).toBe(MIN_WITHDRAWAL)
  })

  it('retains a 99/1 opening that drifted a point', () => {
    const d = decide(at(game([0.99, 0.01]), 0.98))
    expect(d.kind).toBe('retained')
    if (d.kind !== 'retained') return
    expect(d.result.worstCase).toBeLessThan(TARGET_WORST_CASE)
    expect(d.result.reason).toBe('at target')
  })

  it('takes a lopsided three-way game all the way down: Ṁ1,000 at 82/6/12', () => {
    const m = game([0.82, 0.06, 0.12])
    const { plan, result } = resultOf(m)
    expect(plan.amountPlanned).toBeCloseTo(1000, 6)
    expect(result.capped).toBe(false)
    expect(result.worstCase.after).toBeCloseTo(1000, 6)
    // At 100 shares a side, as a user's withdrawal keeps, the 6% answer's
    // side stopped it at Ṁ797.34.
    const user = getLiquidityWithdrawalPlan(
      { contract: m.contract, liquidities: m.rows, userId: HOUSE },
      { allPendingThenPoolsDownTo: TARGET_WORST_CASE },
      ON
    )
    if (!user.ok) throw new Error(user.message)
    expect(user.amountPlanned).toBeCloseTo(797.34, 2)
    expect(user.binds.map((b) => b.check)).toContain('floor')
  })

  it('is capped by the floor on uneven two-way pools: Ṁ8,000 of the Ṁ9,000 wanted', () => {
    // Sides of 9,999.95 and 0.05, both answers at 50%: the house's Ṁ2,000
    // ante and a provider's Ṁ8,000 at par. The thin side gives up four
    // fifths before it reaches the kickoff floor of 0.01.
    const pools: MultiPools = {
      a0: { pool: { YES: 9999.95, NO: 9999.95 }, p: 0.5 },
      a1: { pool: { YES: 0.05, NO: 0.05 }, p: 0.5 },
    }
    const m = marketWith(pools, [
      ...game([0.5, 0.5]).rows,
      {
        id: 'bot',
        userId: 'bot',
        contractId: 'm',
        createdTime: 0,
        amount: 8000,
        shares: 8000,
      },
    ])
    const { plan, result } = resultOf(m)
    expect(plan.amountAsked).toBeCloseTo(9000, 6)
    expect(plan.amountPlanned).toBeCloseTo(8000, 0)
    expect(result.capped).toBe(true)
    expect(result.reason).toContain('floor')
    expect(result.houseCredit).toBeCloseTo(1600, 0)
    expect(result.houseShortfall).toBeCloseTo(200, 0)
    expect(result.attention).toBe(false)
  })

  it('never credits the house more than the budget: the same pools with the house alone are a breach', () => {
    // The design's uneven case has nobody but the house in pools paying
    // Ṁ10,000: the plan would credit it Ṁ8,000, more than any funded
    // market can owe it, so the job withdraws nothing and asks a person.
    const m = marketWith(
      {
        a0: { pool: { YES: 9999.95, NO: 9999.95 }, p: 0.5 },
        a1: { pool: { YES: 0.05, NO: 0.05 }, p: 0.5 },
      },
      [
        {
          id: 'ante',
          userId: HOUSE,
          contractId: 'm',
          createdTime: 0,
          amount: 10000,
          isAnte: true,
        },
      ]
    )
    const d = decide(m)
    expect(d.kind).toBe('breach')
    if (d.kind !== 'breach') return
    expect(d.plan.amountPlanned).toBeCloseTo(8000, 0)
    expect(d.breaches).toEqual([
      expect.stringContaining('over the budget of 2000'),
    ])
  })

  it('takes a 97/2/1 opening down to the target, its thin sides no longer in the way', () => {
    const { plan, result } = resultOf(game([0.97, 0.02, 0.01]))
    expect(plan.amountPlanned).toBeCloseTo(1000, 6)
    expect(result.capped).toBe(false)
    expect(result.worstCase.after).toBeCloseTo(1000, 6)
  })

  it('retains a market whose floor leaves nothing removable (a side just over the kickoff floor)', () => {
    // A side of 0.0102 shares can give up under 2% before it reaches 0.01:
    // under Ṁ40 of the Ṁ1,000 wanted, less than the least worth moving.
    const d = decide(
      marketWith(
        {
          a0: { pool: { YES: 1999.9898, NO: 1999.9898 }, p: 0.5 },
          a1: { pool: { YES: 0.0102, NO: 0.0102 }, p: 0.5 },
        },
        game([0.5, 0.5]).rows
      )
    )
    expect(d.kind).toBe('retained')
    if (d.kind !== 'retained') return
    expect(d.result.reason).toBe('nothing removable')
    expect(d.result.wanted).toBeCloseTo(1000, 6)
    expect(d.result.mostWithdrawable).toBeGreaterThan(0)
    expect(d.result.mostWithdrawable).toBeLessThan(MIN_WITHDRAWAL)
  })

  it.each([
    [0.93, 0.91],
    [0.93, 0.89],
    [0.95, 0.94],
    [0.95, 0.93],
    [0.96, 0.94],
    [0.97, 0.965],
    [0.98, 0.97],
  ])('is not capped by the band: opened at %s, drifted to %s', (open, now) => {
    const { plan, result } = resultOf(at(game([open, 1 - open]), now))
    expect(result.capped).toBe(false)
    expect(plan.amountPlanned).toBeCloseTo(plan.amountAsked, 6)
    expect(plan.amountPlanned).toBeGreaterThan(MIN_WITHDRAWAL)
  })
})

// ─── Someone else's liquidity ────────────────────────────────────────────────

describe("someone else's liquidity: the withdrawal pulls everything", () => {
  const doubled = () => drizzle(withAdd(game([0.5, 0.5]), 'bot', 2000), 4)

  it('takes a doubled pool down to Ṁ1,000: Ṁ1,500 each, 75% of every unit', () => {
    const m = doubled()
    expect(getLiquiditySharesByUser(m.rows)).toEqual({
      house: 2000,
      bot: expect.closeTo(2000, 6),
    })
    const { plan, result } = resultOf(m)
    expect(plan.amountPlanned).toBeCloseTo(3000, 6)
    expect(credit(plan, HOUSE)).toBeCloseTo(1500, 6)
    expect(credit(plan, 'bot')).toBeCloseTo(1500, 6)
    expect(result.burnFraction.house).toBeCloseTo(0.75, 9)
    expect(result.burnFraction.bot).toBeCloseTo(0.75, 9)
    expect(result.worstCase.after).toBeCloseTo(1000, 6)
    expect(result.houseNetLeft).toBeCloseTo(500, 6)
    expect(result.cappedBy).toEqual([])
  })

  it('after a 10-point move: Ṁ2,266, Ṁ1,133 each', () => {
    const { plan } = resultOf(at(doubled(), 0.6))
    expect(plan.amountPlanned).toBeCloseTo(2266, 0)
    expect(credit(plan, HOUSE)).toBeCloseTo(1133, 0)
    expect(credit(plan, 'bot')).toBeCloseTo(1133, 0)
  })

  it("returns a third party's pending add whole: Ṁ10,000 back, Ṁ1,000 to the house", () => {
    const m = withAdd(game([0.5, 0.5]), 'bot', 10000)
    const { plan, result } = resultOf(m)
    expect(plan.amountPlanned).toBeCloseTo(11000, 6)
    expect(credit(plan, 'bot')).toBe(10000)
    expect(result.ownPending.bot).toBe(10000)
    expect(result.burns.bot).toBe(0)
    expect(credit(plan, HOUSE)).toBeCloseTo(1000, 6)
    expect(plan.pendingRows.every((r) => r.after === 0)).toBe(true)
    expect(result.pendingLeft).toBe(0)
  })

  it('with one part of it in: Ṁ1,555.56 to the house, Ṁ9,444.44 to the provider', () => {
    const m = drizzle(withAdd(game([0.5, 0.5]), 'bot', 10000), 1)
    const { plan, result } = resultOf(m)
    expect(credit(plan, HOUSE)).toBeCloseTo(1555.56, 2)
    expect(credit(plan, 'bot')).toBeCloseTo(9444.44, 2)
    expect(result.ownPending.bot).toBe(7500)
    expect(credit(plan, 'bot') - result.ownPending.bot).toBeCloseTo(1944.44, 2)
  })

  it('returns all pending and takes nothing from pools already under the target', () => {
    const m = withAdd(at(game([0.5, 0.5]), 0.9), 'bot', 10000)
    const { plan, result } = resultOf(m)
    expect(plan.amountPlanned).toBe(10000)
    expect(plan.poolAmount).toBe(0)
    expect(result.houseCredit).toBe(0)
    expect(result.credits).toEqual({ bot: 10000 })
  })

  it('has no limit on the total: a Ṁ1,000,000 provider, Ṁ1,001,000 withdrawn, Ṁ1,998 to the house', () => {
    const m = drizzle(withAdd(game([0.5, 0.5]), 'whale', 1_000_000), 4)
    const d = decide(m)
    const { plan } = withdraws(d)
    expect(plan.amountPlanned).toBeCloseTo(1_001_000, 2)
    expect(credit(plan, HOUSE)).toBeCloseTo(1998, 0)
  })

  it('takes Ṁ3,000 with a third party in at 82/6/12, Ṁ1,500 each', () => {
    const m = drizzle(withAdd(game([0.82, 0.06, 0.12]), 'bot', 2000), 4)
    const { plan, result } = resultOf(m)
    expect(plan.amountPlanned).toBeCloseTo(3000, 6)
    expect(result.capped).toBe(false)
    expect(credit(plan, HOUSE)).toBeCloseTo(1500, 6)
    expect(credit(plan, 'bot')).toBeCloseTo(1500, 6)
    expect(result.attention).toBe(false)
  })

  it('splits joint pending by units: Ṁ500 from a par row before the switch', () => {
    const m = game([0.5, 0.5])
    const withJoint: Market = {
      contract: { ...m.contract, subsidyPool: 500 } as unknown as Contract,
      rows: [
        ...m.rows,
        {
          id: 'old',
          userId: 'bot',
          contractId: 'm',
          createdTime: 0,
          amount: 500,
        },
      ],
    }
    const { plan, result } = resultOf(withJoint)
    expect(plan.amountPlanned).toBeCloseTo(1500, 6)
    expect(credit(plan, HOUSE)).toBeCloseTo(1200, 6)
    expect(credit(plan, 'bot')).toBeCloseTo(300, 6)
    expect(result.pendingLeft).toBe(0)
  })

  it("returns a boost's house subsidy to the house liquidity account, pending and deployed", () => {
    const pending = withAdd(game([0.5, 0.5]), HOUSE_LIQUIDITY_PROVIDER_ID, 5000)
    const p1 = resultOf(pending).plan
    expect(p1.amountPlanned).toBeCloseTo(6000, 6)
    expect(credit(p1, HOUSE_LIQUIDITY_PROVIDER_ID)).toBe(5000)
    expect(credit(p1, HOUSE)).toBeCloseTo(1000, 6)

    const deployed = drizzle(pending, 4)
    const p2 = resultOf(deployed).plan
    expect(p2.amountPlanned).toBeCloseTo(6000, 6)
    expect(credit(p2, HOUSE)).toBeCloseTo(1714.29, 2)
    expect(credit(p2, HOUSE_LIQUIDITY_PROVIDER_ID)).toBeCloseTo(4285.71, 2)
  })
})

// ─── The net rule ────────────────────────────────────────────────────────────

describe('the net rule caps another provider, never the withdrawal', () => {
  // A Ṁ20,000 provider in at par; the price swings to 80%, a Ṁ100 add goes
  // in there, and the price is back at 50% by kickoff.
  const swing = () => {
    let m = drizzle(withAdd(game([0.5, 0.5]), 'whale', 20000), 4)
    m = at(m, 0.8)
    m = drizzle(withAdd(m, 'bot', 100), 4)
    return at(m, 0.5)
  }

  it('pays the capped provider its net, everyone else in full, and keeps a unit’s value', () => {
    const m = swing()
    const { plan, result } = resultOf(m)
    expect(plan.amountAsked).toBeCloseTo(20998.25, 2)
    expect(result.planned).toBeCloseTo(20998.25, 2)
    expect(result.cappedBy).toHaveLength(1)
    const bot = result.cappedBy[0]
    expect(bot.userId).toBe('bot')
    expect(bot.paid).toBeCloseTo(100, 6)
    expect(bot.due).toBeCloseTo(118.63, 2)
    expect(bot.excess).toBeCloseTo(18.63, 2)
    expect(result.amount).toBeCloseTo(20979.62, 2)
    expect(result.planned - bot.excess).toBeCloseTo(result.amount, 6)
    expect(result.worstCase.after).toBeCloseTo(1018.63, 2)
    expect(result.houseCredit).toBeCloseTo(1898.15, 2)
    expect(result.credits.whale).toBeCloseTo(18981.47, 2)
    expect(result.burns.house).toBeCloseTo(1902.61, 2)
    expect(result.burnFraction.house).toBeCloseTo(0.9513, 4)
    expect(bot.unitsKept).toBeCloseTo(18.68, 2)
    expect(result.capped).toBe(false)
    expect(result.attention).toBe(false)
    // A unit is worth the same before and after.
    const after = written(m, plan)
    expect(Math.abs(unitValue(after) - unitValue(m))).toBeLessThan(1e-9)
    // All three circuit breakers pass a plan with a provider capped.
    expect(
      checkKickoffCircuitBreakers(plan, {
        contract: m.contract,
        liquidities: m.rows,
        houseId: HOUSE,
      })
    ).toEqual([])
  })
})

// ─── Circuit breakers and attention ──────────────────────────────────────────

describe('the circuit breakers', () => {
  const planned = () => {
    const m = drizzle(withAdd(game([0.5, 0.5]), 'bot', 2000), 4)
    return { m, plan: withdraws(decide(m)).plan }
  }

  it('pass a sound plan', () => {
    const { m, plan } = planned()
    expect(
      checkKickoffCircuitBreakers(plan, {
        contract: m.contract,
        liquidities: m.rows,
        houseId: HOUSE,
      })
    ).toEqual([])
  })

  it('stop a house credit over the house’s net', () => {
    const { m, plan } = planned()
    // The house took Ṁ1,000 out by hand before the job ran.
    const rows = [
      ...m.rows,
      {
        id: 'by-hand',
        userId: HOUSE,
        contractId: 'm',
        createdTime: 0,
        amount: -1000,
      },
    ]
    const breaches = checkKickoffCircuitBreakers(plan, {
      contract: m.contract,
      liquidities: rows,
      houseId: HOUSE,
    })
    expect(breaches.some((b) => b.includes('over its net'))).toBe(true)
  })

  it('stop a house credit over the budget', () => {
    const { m, plan } = planned()
    const bigger = {
      ...plan,
      providers: plan.providers.map((p) =>
        p.userId === HOUSE ? { ...p, credit: 2100 } : p
      ),
    }
    const rows = [
      ...m.rows,
      { id: 'x', userId: HOUSE, contractId: 'm', createdTime: 0, amount: 5000 },
    ]
    const breaches = checkKickoffCircuitBreakers(bigger, {
      contract: m.contract,
      liquidities: rows,
      houseId: HOUSE,
    })
    expect(breaches.some((b) => b.includes('over the budget'))).toBe(true)
  })

  it('stop pools the plan would leave under the target, whatever its summary of them says', () => {
    const { m, plan } = planned()
    // One share a side, with the plan's own worst case left as it was.
    const drained = {
      ...plan,
      after: {
        ...plan.after,
        answers: plan.after.answers!.map((a) => ({
          ...a,
          poolYes: 1,
          poolNo: 1,
        })),
      },
    }
    const breaches = checkKickoffCircuitBreakers(drained, {
      contract: m.contract,
      liquidities: m.rows,
      houseId: HOUSE,
    })
    expect(breaches.some((b) => b.includes('in the worst case'))).toBe(true)
    expect(breaches.some((b) => b.startsWith('credits of'))).toBe(true)
  })

  it('stop credits that do not add up to what left the market', () => {
    const { m, plan } = planned()
    // A credit a Ṁ1 more than what the pools and buckets give up.
    const off = {
      ...plan,
      providers: plan.providers.map((p, i) =>
        i === 0 ? { ...p, credit: p.credit + 1 } : p
      ),
    }
    const breaches = checkKickoffCircuitBreakers(off, {
      contract: m.contract,
      liquidities: m.rows,
      houseId: HOUSE,
    })
    expect(breaches.some((b) => b.startsWith('credits of'))).toBe(true)
  })

  it('check what the writer debits from the buckets, not the plan’s summary of them (P2-10)', () => {
    // A bot's Ṁ300 of the market's own pending, all of it returned.
    const m = withAdd(game([0.5, 0.5]), 'bot', 300)
    const { plan } = withdraws(decide(m))
    const bucket = plan.buckets.find((b) => b.answerId === undefined)!
    expect(bucket.ownTaken + bucket.jointTaken).toBeCloseTo(300, 9)
    expect(
      checkKickoffCircuitBreakers(plan, {
        contract: m.contract,
        liquidities: m.rows,
        houseId: HOUSE,
      })
    ).toEqual([])
    // The buckets the writer debits say nothing leaves the market's bucket,
    // while the plan's summary still says it is emptied: the writer would
    // pay the Ṁ300 and leave it in the bucket.
    const disagreeing = {
      ...plan,
      buckets: plan.buckets.map((b) =>
        b.answerId === undefined
          ? { ...b, ownTaken: 0, jointTaken: 0, after: b.before }
          : b
      ),
    }
    expect(disagreeing.after.subsidyPool).toBe(0)
    const breaches = checkKickoffCircuitBreakers(disagreeing, {
      contract: m.contract,
      liquidities: m.rows,
      houseId: HOUSE,
    })
    expect(breaches.some((b) => b.startsWith('credits of'))).toBe(true)
    // A bucket that says it held other than the market does.
    const misread = {
      ...plan,
      buckets: plan.buckets.map((b) =>
        b.answerId === undefined ? { ...b, before: b.before + 1 } : b
      ),
    }
    expect(
      checkKickoffCircuitBreakers(misread, {
        contract: m.contract,
        liquidities: m.rows,
        houseId: HOUSE,
      }).some((b) => b.includes('bucket'))
    ).toBe(true)
  })

  it('leave to the plan a house that took mana out by hand: its own net caps it, recorded as a cap', () => {
    // The house added Ṁ1,000 by hand, then took Ṁ2,000 out: its net is under
    // what its units are worth.
    const m = game([0.5, 0.5])
    const tampered: Market = {
      ...m,
      rows: [
        ...m.rows,
        {
          id: 'by-hand',
          userId: HOUSE,
          contractId: 'm',
          createdTime: 0,
          amount: -1500,
          shares: 0,
        },
      ],
    }
    const d = decide(tampered)
    // The plan's own net rule caps the house; its credit stays within its
    // net, so the circuit breakers have nothing to find. The withdrawal is
    // recorded as capped by the house's own net.
    expect(d.kind).toBe('withdraw')
    if (d.kind !== 'withdraw') return
    expect(d.plan.binds).toEqual([{ check: 'net', userId: HOUSE }])
  })
})

describe('attention', () => {
  it('is raised by the house’s shortfall and net left on a capped withdrawal', () => {
    // The house alone in uneven pools paying Ṁ2,000: the kickoff floor of
    // 0.01 lets about a sixth of them go.
    const { result } = resultOf(
      marketWith(
        {
          a0: { pool: { YES: 1999.988, NO: 1999.988 }, p: 0.5 },
          a1: { pool: { YES: 0.012, NO: 0.012 }, p: 0.5 },
        },
        game([0.5, 0.5]).rows
      )
    )
    expect(result.capped).toBe(true)
    expect(result.houseShortfall).toBeGreaterThan(500)
    expect(result.houseNetLeft).toBeGreaterThan(1500)
    expect(result.attention).toBe(true)
  })

  it('is not raised on a withdrawal that was not capped, however much the house keeps', () => {
    const { result } = resultOf(at(game([0.5, 0.5]), 0.6))
    expect(result.capped).toBe(false)
    expect(result.houseNetLeft).toBeGreaterThan(1300)
    expect(result.attention).toBe(false)
  })

  it('is not raised by another provider’s liquidity left in the market, or by their cap', () => {
    // A whale leaves the house with a small net; the bot is capped.
    let m = drizzle(withAdd(game([0.5, 0.5]), 'whale', 20000), 4)
    m = at(m, 0.8)
    m = drizzle(withAdd(m, 'bot', 100), 4)
    const { result } = resultOf(at(m, 0.5))
    expect(result.cappedBy.length).toBe(1)
    expect(result.attention).toBe(false)
  })
})

// ─── Modes and switches ──────────────────────────────────────────────────────

describe('modes', () => {
  const K = Date.UTC(2026, 11, 1, 20)
  const rows = (...r: KickoffModeRow[]) => r

  it('is the lowest of the cap and the rows; a missing global or competition row is off', () => {
    const mode = (r: KickoffModeRow[], cap = 'live' as const, comp = 'nba') =>
      getKickoffGameMode({
        cap,
        rows: r,
        competitionId: comp,
        contractId: 'c1',
        kickoffTime: K,
      })
    expect(mode([])).toBe('off')
    expect(mode(rows({ target: 'global', mode: 'live' }))).toBe('off')
    expect(
      mode(
        rows(
          { target: 'global', mode: 'live' },
          { target: 'competition:nba', mode: 'live' }
        )
      )
    ).toBe('live')
    expect(
      mode(
        rows(
          { target: 'global', mode: 'drain' },
          { target: 'competition:nba', mode: 'live' }
        )
      )
    ).toBe('drain')
    expect(
      mode(
        rows(
          { target: 'global', mode: 'live' },
          { target: 'competition:nba', mode: 'live' }
        ),
        'dry-run' as never
      )
    ).toBe('dry-run')
    // A game row only lowers.
    expect(
      mode(
        rows(
          { target: 'global', mode: 'dry-run' },
          { target: 'competition:nba', mode: 'dry-run' },
          { target: 'game:c1', mode: 'live' }
        )
      )
    ).toBe('dry-run')
    expect(
      mode(
        rows(
          { target: 'global', mode: 'live' },
          { target: 'competition:nba', mode: 'live' },
          { target: 'game:c1', mode: 'off' }
        )
      )
    ).toBe('off')
    // No competition: off.
    expect(
      getKickoffGameMode({
        cap: 'live',
        rows: rows({ target: 'global', mode: 'live' }),
        competitionId: undefined,
        kickoffTime: K,
      })
    ).toBe('off')
  })

  it('reads live as dry-run outside its window', () => {
    const r = rows(
      { target: 'global', mode: 'live' },
      {
        target: 'competition:nba',
        mode: 'live',
        liveFrom: K,
        liveUntil: K + 60 * MIN,
      }
    )
    const at = (t: number) =>
      getKickoffGameMode({
        cap: 'live',
        rows: r,
        competitionId: 'nba',
        kickoffTime: t,
      })
    expect(at(K - 1)).toBe('dry-run')
    expect(at(K)).toBe('live')
    expect(at(K + 60 * MIN - 1)).toBe('live')
    expect(at(K + 60 * MIN)).toBe('dry-run')
  })

  it('caps prod at live, where both code switches still hold everything that moves mana', () => {
    expect(getKickoffMaxMode('PROD', false)).toBe('live')
    expect(getKickoffMaxMode('DEV', false)).toBe('live')
    expect(getKickoffMaxMode('PROD', true)).toBe('live')
    const off = { lpUnitsEnabled: false, linkedPoolWithdrawalEnabled: false }
    expect(kickoffLiveWithdrawalHeldBy('live', off)).toContain(
      'off in this build'
    )
    expect(kickoffFundingAllowed('live', off)).toBe(false)
  })
})

describe('the code switches', () => {
  const both = ON
  const unitsOff = { ...ON, lpUnitsEnabled: false }
  const poolsOff = { ...ON, linkedPoolWithdrawalEnabled: false }
  const off = { lpUnitsEnabled: false, linkedPoolWithdrawalEnabled: false }

  it.each([
    ['LP_UNITS_ENABLED off', unitsOff],
    ['LINKED_MULTI_POOL_WITHDRAWAL_ENABLED off', poolsOff],
    ['both off', off],
  ])(
    'with %s: nothing is funded in live, live withdrawals are held, the dry run runs',
    (_, switches) => {
      expect(
        chooseKickoffAnte({
          mode: 'live',
          autoAdd: true,
          bookCount: 8,
          switches,
        }).fund
      ).toBe(false)
      expect(kickoffFundingAllowed('live', switches)).toBe(false)
      expect(kickoffLiveWithdrawalHeldBy('live', switches)).toContain(
        'off in this build'
      )
      expect(kickoffDryRunWithdrawalAllowed('dry-run')).toBe(true)
      expect(getKickoffSwitchesOff(switches).length).toBeGreaterThan(0)
      // The dry run evaluates with both on, and records what was off.
      const d = evaluateKickoffWithdrawal({
        state: {
          contract: at(game([0.5, 0.5]), 0.55).contract,
          liquidities: game([0.5, 0.5]).rows,
          userId: HOUSE,
        },
        switches: ON,
        buildSwitches: switches,
      })
      const { plan, evaluation } = withdraws(d)
      expect(plan.amountPlanned).toBeCloseTo(809.07, 2)
      expect(evaluation.switchesOff).toEqual(getKickoffSwitchesOff(switches))
    }
  )

  it('let mana move only in live or drain with both switches on, never in a dry run', () => {
    expect(() => assertKickoffMovesMana('live', ON)).not.toThrow()
    expect(() => assertKickoffMovesMana('drain', ON)).not.toThrow()
    expect(() => assertKickoffMovesMana('dry-run', ON)).toThrow(/dry-run/)
    expect(() => assertKickoffMovesMana('off', ON)).toThrow()
    expect(() =>
      assertKickoffMovesMana('live', { ...ON, lpUnitsEnabled: false })
    ).toThrow(/LP_UNITS_ENABLED/)
  })

  it('with both on: live funds a good line; only live or drain moves mana', () => {
    expect(
      chooseKickoffAnte({
        mode: 'live',
        autoAdd: true,
        bookCount: 3,
        switches: both,
      }).fund
    ).toBe(true)
    expect(kickoffLiveWithdrawalHeldBy('live', both)).toBeUndefined()
    expect(kickoffLiveWithdrawalHeldBy('drain', both)).toBeUndefined()
    // A dry-run cap never moves mana, whatever the switches.
    expect(kickoffLiveWithdrawalHeldBy('dry-run', both)).toBe(
      'the mode is dry-run: only live or drain moves mana'
    )
    expect(kickoffLiveWithdrawalHeldBy('off', both)).toBe(
      'the admin switch is off'
    )
  })
})

// ─── The ante at creation ────────────────────────────────────────────────────

describe('the ante at creation', () => {
  it('is Ṁ2,000 only in live, on a good line, with both switches on', () => {
    const choose = (
      mode: 'off' | 'dry-run' | 'drain' | 'live',
      bookCount?: number
    ) =>
      chooseKickoffAnte({ mode, autoAdd: true, bookCount, switches: ON }).fund
    expect(choose('live', 3)).toBe(true)
    expect(choose('live', 2)).toBe(false)
    expect(choose('live', undefined)).toBe(false)
    expect(choose('dry-run', 10)).toBe(false)
    expect(choose('drain', 10)).toBe(false)
    expect(choose('off', 10)).toBe(false)
    expect(isGoodLine(3)).toBe(true)
    expect(isGoodLine(NaN)).toBe(false)
  })

  it('keeps the funding account above the reserve', () => {
    expect(kickoffAnteKeepsReserve(ANTE_RESERVE + 2000)).toBe(true)
    expect(kickoffAnteKeepsReserve(ANTE_RESERVE + 1999.99)).toBe(false)
    expect(kickoffAnteKeepsReserve(NaN)).toBe(false)
  })

  it('counts a market as funded only from an ante at the budget', () => {
    expect(isKickoffFunded(game([0.5, 0.5]).rows, HOUSE)).toBe(true)
    expect(isKickoffFunded(game([0.5, 0.5], 1000).rows, HOUSE)).toBe(false)
    // Whatever anyone else adds.
    const thin = withAdd(game([0.5, 0.5], 1000), HOUSE, 5000)
    expect(isKickoffFunded(thin.rows, HOUSE)).toBe(false)
  })
})

// ─── Schedules ───────────────────────────────────────────────────────────────

describe('scheduleFor', () => {
  const K = 1_000 * MIN
  const close = K + 180 * MIN
  const market = { kickoffTime: K, closeTime: close }
  const first = initialKickoffSchedule('withdraw', market, 0)

  it('starts a withdrawal two minutes before kickoff, given up at close', () => {
    expect(first).toEqual({ dueTime: K - WITHDRAW_LEAD_MS, giveUpTime: close })
    expect(initialKickoffSchedule('ante', market, 5)).toEqual({
      dueTime: 5,
      giveUpTime: K - WITHDRAW_LEAD_MS,
    })
  })

  it('keeps the seeded time when the game is postponed', () => {
    const later = {
      kickoffTime: K + 24 * 60 * MIN,
      closeTime: close + 24 * 60 * MIN,
    }
    expect(scheduleFor('withdraw', first, later)).toEqual(first)
  })

  it('moves the withdrawal earlier with the kickoff, and a hypothetical ante’s give-up with it', () => {
    const earlier = { kickoffTime: K - 60 * MIN, closeTime: close - 60 * MIN }
    const s = scheduleFor('withdraw', first, earlier)
    expect(s).toEqual({
      dueTime: K - 60 * MIN - WITHDRAW_LEAD_MS,
      giveUpTime: close - 60 * MIN,
    })
    const ante = initialKickoffSchedule('ante', market, 0)
    expect(scheduleFor('ante', ante, earlier, s.dueTime).giveUpTime).toBe(
      s.dueTime
    )
  })

  it('makes a withdrawal due at once on an emergency trigger, whatever kickoff the market stores', () => {
    const observed = K - 20 * MIN
    const s = scheduleFor(
      'withdraw',
      { ...first, emergencyObservedTime: observed },
      market
    )
    expect(s.dueTime).toBe(observed)
    expect(isKickoffActionDue(s, observed)).toBe(true)
    expect(isKickoffActionDue(first, observed)).toBe(false)
  })

  it('reschedules a failed withdrawal whose game moved earlier, so it runs now', () => {
    const now = K - 30 * MIN
    const failed = { ...first, nextAttemptTime: undefined }
    const moved = scheduleFor('withdraw', failed, {
      kickoffTime: now,
      closeTime: close,
    })
    expect(moved.dueTime).toBe(now - WITHDRAW_LEAD_MS)
    expect(isKickoffActionDue(moved, now)).toBe(true)
  })

  it('gives a follow-up its own key, with the next seq', () => {
    expect(kickoffActionKey('live', 'c1', 'withdraw', 1, 1)).toBe(
      'kickoff:c1:withdraw:1:1'
    )
    expect(kickoffActionKey('live', 'c1', 'withdraw', 1, 2)).toBe(
      'kickoff:c1:withdraw:1:2'
    )
    expect(kickoffActionKey('dry-run', 'c1', 'ante', 1, 1)).toBe(
      'dry-run:c1:ante:1:1'
    )
  })

  it('is not due past give-up, nor before a backoff', () => {
    expect(isKickoffActionDue(first, close)).toBe(false)
    expect(
      isKickoffActionDue({ ...first, nextAttemptTime: K }, K - 1 * MIN)
    ).toBe(false)
    expect(getAnteBackoffMs(1)).toBe(ANTE_BACKOFF_MS[0])
    expect(getAnteBackoffMs(5)).toBe(15 * MIN)
    expect(getAnteBackoffMs(50)).toBe(15 * MIN)
  })
})

// ─── Starvation ──────────────────────────────────────────────────────────────

describe('which work a run does first', () => {
  it('finishes the funded withdrawals before 40 failing hypothetical antes', () => {
    const due = [
      ...Array.from({ length: 40 }, (_, i) => ({
        kind: 'dry-run' as const,
        id: i + 1,
        action: 'ante' as const,
        dueTime: 0,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        kind: 'live' as const,
        id: 100 + i,
        action: 'withdraw' as const,
        dueTime: 10 + i,
      })),
    ]
    const order = orderKickoffWork(due)
    expect(order.slice(0, 5).map((w) => w.id)).toEqual([
      100, 101, 102, 103, 104,
    ])
    // Nothing is cut from the order: the places go to rows that finish.
    expect(order.filter((w) => w.action === 'ante')).toHaveLength(40)
    expect(kickoffWorkLimit({ kind: 'dry-run', action: 'ante' })).toBe(
      MAX_DRY_RUN_ANTES_PER_RUN
    )
    for (const state of ['held', 'waiting', 'not-runnable', 'failed'])
      expect(kickoffWorkCounts(state)).toBe(false)
    for (const state of ['done', 'retained', 'skipped', 'needs_attention'])
      expect(kickoffWorkCounts(state)).toBe(true)
    expect(kickoffAnteMayStart(0, RUN_BUDGET_MS - 15_000)).toBe(true)
    expect(kickoffAnteMayStart(0, RUN_BUDGET_MS - 14_999)).toBe(false)
  })
})

// ─── The dry run ─────────────────────────────────────────────────────────────

describe('the dry run', () => {
  const carriedFor = (probs: number[]) =>
    buildKickoffCarriedMarket({
      answerIds: probs.map((_, i) => 'a' + i),
      openingProbs: probs,
      houseId: HOUSE,
      realAnte: 1000,
      now: 0,
    })

  it('carries a good-line market at Ṁ2,000 as par rows, and withdraws Ṁ809.07 at 55/45', () => {
    const real = game([0.5, 0.5], 1000)
    let carried = carriedFor([0.5, 0.5])
    expect(carried.provisions.map((p) => p.amount)).toEqual([1000, 1000])
    expect(carried.cash).toBe(-1000)
    // The real market drifted to 55/45; the carried one follows.
    carried = moveKickoffCarriedMarket(carried, { a0: 0.55, a1: 0.45 })
    const pools = carriedPools(carried)
    expect(getCpmmProbability(pools.a0.pool, pools.a0.p)).toBeCloseTo(0.55, 6)
    expect(carried.traded).toBeCloseTo(211, 0)
    const state = getKickoffCarriedState(real.contract, carried, HOUSE)
    const d = withdraws(
      evaluateKickoffWithdrawal({
        state,
        switches: ON,
        buildSwitches: {
          lpUnitsEnabled: false,
          linkedPoolWithdrawalEnabled: false,
        },
      })
    )
    expect(d.plan.amountPlanned).toBeCloseTo(809.07, 2)
    const house = d.plan.providers.find((p) => p.userId === HOUSE)!
    expect(house.sharesBurned).toBeCloseTo(813.14, 2)
    expect(d.evaluation.switchesOff).toHaveLength(2)
    const after = applyKickoffPlanToCarried(carried, d.plan, HOUSE, 1)
    expect(after.cash).toBeCloseTo(-190.93, 2)
    expect(getKickoffCarriedOutstanding(after, HOUSE)).toBeCloseTo(190.93, 2)
  })

  it('is the same market as the real ante plus a Ṁ1,000 add at the opening line', () => {
    for (const probs of [
      [0.5, 0.5],
      [0.45, 0.3, 0.25],
      [0.82, 0.06, 0.12],
    ]) {
      const viaAdd = drizzle(withAdd(game(probs, 1000), HOUSE, 1000), 4)
      const carried = carriedPools(carriedFor(probs))
      for (const [id, { pool }] of Object.entries(carried)) {
        const a = poolsOf(viaAdd)[id]
        expect(Math.abs(a.pool.YES - pool.YES)).toBeLessThan(1e-6)
        expect(Math.abs(a.pool.NO - pool.NO)).toBeLessThan(1e-6)
      }
    }
  })

  it('refuses a hypothetical ante under the reserve on the dry-run ledger', () => {
    expect(
      kickoffHypotheticalAnteAccepted({
        realBalance: ANTE_RESERVE + 1500,
        hypotheticalCash: 0,
        amount: 1000,
      })
    ).toBe(true)
    expect(
      kickoffHypotheticalAnteAccepted({
        realBalance: ANTE_RESERVE + 1500,
        hypotheticalCash: -1000,
        amount: 1000,
      })
    ).toBe(false)
    expect(kickoffHypotheticalAnteAllowed('dry-run')).toBe(true)
    expect(kickoffHypotheticalAnteAllowed('drain')).toBe(false)
    expect(kickoffHypotheticalAnteAllowed('live')).toBe(false)
  })

  it('evaluates the real market as it is, third party pending and all', () => {
    // A real Ṁ1,000 market with a bot's Ṁ500 still pending: a live
    // withdrawal would send the bot its Ṁ500 back and take nothing from
    // the pools.
    const real = withAdd(game([0.5, 0.5], 1000), 'bot', 500)
    const d = withdraws(decide(real))
    expect(d.plan.amountPlanned).toBeCloseTo(500, 6)
    expect(credit(d.plan, 'bot')).toBe(500)
    expect(credit(d.plan, HOUSE)).toBe(0)
  })
})

describe('what the core wrote, against the plan', () => {
  it('finds nothing when they agree, and every difference when they do not', () => {
    const m = withAdd(game([0.5, 0.5]), 'bot', 300)
    const plan = withdraws(decide(m)).plan
    const same = {
      providers: plan.providers.map((p) => ({
        userId: p.userId,
        credit: p.credit,
        sharesBurned: p.sharesBurned,
      })),
      pendingRows: plan.pendingRows,
    }
    expect(compareKickoffWritten(plan, same)).toEqual([])
    expect(
      compareKickoffWritten(plan, {
        ...same,
        providers: same.providers.map((p) => ({
          ...p,
          credit: p.credit + 0.01,
        })),
      })
    ).toHaveLength(2)
    expect(
      compareKickoffWritten(plan, { ...same, pendingRows: [] })
    ).toHaveLength(1)
  })
})

describe('the heartbeat', () => {
  it('says the mode, both code switches and every count', () => {
    const line = formatKickoffHeartbeat({
      globalMode: 'dry-run',
      switches: { lpUnitsEnabled: false, linkedPoolWithdrawalEnabled: true },
      counts: {
        planned: 3,
        due: 2,
        done: 1,
        retained: 0,
        dryRun: 1,
        skipped: 0,
        failed: 0,
        attention: 0,
        held: 1,
        incidents: 0,
      },
      outstanding: 190.931,
    })
    expect(line).toBe(
      '[sports-kickoff-liquidity] run finished: mode=dry-run units=off pools=on planned=3 due=2 done=1 retained=0 dry_run=1 skipped=0 failed=0 attention=0 held=1 incidents=0 outstanding=Ṁ190.93'
    )
  })
})

// The plan function is the one place amounts come from: the job's decision
// carries the plan for exactly its request.
it('asks the plan function for all pending and the pools down to the target', () => {
  const m = at(game([0.5, 0.5]), 0.55)
  const d = withdraws(decide(m))
  expect(d.request).toEqual({ allPendingThenPoolsDownTo: TARGET_WORST_CASE })
  const direct = getLiquidityWithdrawalPlan(
    { contract: m.contract, liquidities: m.rows, userId: HOUSE },
    d.request,
    withKickoffPoolFloor(ON)
  )
  expect(direct).toEqual(d.plan)
})

describe("the opening line's book count", () => {
  const book = (key: string, home: number, away: number) => ({
    key,
    title: key,
    last_update: '',
    markets: [
      {
        key: 'h2h' as const,
        last_update: '',
        outcomes: [
          { name: 'Home', price: home },
          { name: 'Away', price: away },
        ],
      },
    ],
  })
  const event = (books: ReturnType<typeof book>[]) => ({
    id: 'e1',
    sport_key: 'basketball_nba',
    sport_title: 'NBA',
    commence_time: '2026-12-01T00:00:00Z',
    home_team: 'Home',
    away_team: 'Away',
    bookmakers: books,
  })

  it('counts the books the line is averaged over, broken quotes left out', () => {
    const entry = {
      sport: 'nba' as const,
      competition: 'NBA',
      tiesAllowed: false,
    }
    const three = buildOddsMarketParams(
      event([book('a', -150, 130), book('b', -140, 120), book('c', -160, 140)]),
      entry
    )
    expect(three.openingBookCount).toBe(3)
    expect(isGoodLine(three.openingBookCount)).toBe(true)
    const thin = buildOddsMarketParams(
      event([book('a', -150, 130), book('b', 0, 120)]),
      entry
    )
    expect(thin.openingBookCount).toBe(1)
    expect(isGoodLine(thin.openingBookCount)).toBe(false)
    expect(fairLine(event([]), ['Away', 'Home'])).toBeNull()
    expect(
      buildOddsMarketParams(event([]), entry).openingBookCount
    ).toBeUndefined()
  })
})

describe('the provider checks', () => {
  it('come every fifth run of a once-a-minute job, whatever each run’s own timing', () => {
    const MIN = 60_000
    const first = 15_300 // a run's check, a few hundred ms after :15
    expect(isProviderCheckDue(undefined, first)).toBe(true)
    expect(isProviderCheckDue(first, first + 4 * MIN + 100)).toBe(false)
    // Five runs on, this run's check started a little earlier in its minute.
    expect(isProviderCheckDue(first, first + 5 * MIN - 200)).toBe(true)
  })
})

describe('what is paid, and when', () => {
  it('moves nothing when what the caps leave payable is under the minimum', () => {
    // The house took Ṁ1,980 out by hand: Ṁ20 of net is all it can be paid.
    const m = game([0.5, 0.5])
    const d = decide({
      ...m,
      rows: [
        ...m.rows,
        {
          id: 'h',
          userId: HOUSE,
          contractId: 'm',
          createdTime: 0,
          amount: -1980,
          shares: 0,
        },
      ],
    })
    expect(d.kind).toBe('retained')
    if (d.kind !== 'retained') return
    expect(d.result.reason).toBe('nothing removable')
    expect(d.result.wanted).toBeCloseTo(1000, 6)
    expect(d.result.payable).toBeCloseTo(20, 6)
  })

  it('records any payment after the earliest known start as an incident', () => {
    const m = game([0.5, 0.5])
    const d = withdraws(decide(m))
    const at = (kickoffTime: number, finishedTime: number) =>
      buildKickoffWithdrawalResult({
        plan: d.plan,
        evaluation: d.evaluation,
        poolsBefore: poolsOf(m),
        liquidities: m.rows,
        houseId: HOUSE,
        written: [],
        kickoffTime,
        finishedTime,
      })
    const K = 100 * MIN
    expect(at(K, K - 2 * MIN).incident).toBeUndefined()
    expect(at(K, K + 2 * MIN)).toMatchObject({
      incident: true,
      secondsLate: 120,
    })
    // A start the provider reported, earlier than the seeded kickoff.
    const earliest = getEarliestKnownKickoff({
      seededKickoff: K,
      storedKickoff: K + 60 * MIN,
      emergencyReason: 'started',
      emergencyObservedTime: K - 10 * MIN,
    })
    expect(earliest).toBe(K - 10 * MIN)
    expect(at(earliest, K - 5 * MIN).incident).toBe(true)
    expect(
      getEarliestKnownKickoff({
        seededKickoff: K,
        providerListedStart: K - 3 * MIN,
      })
    ).toBe(K - 3 * MIN)
  })

  it('finds a provider or a row written more than once', () => {
    const m = withAdd(game([0.5, 0.5]), 'bot', 300)
    const plan = withdraws(decide(m)).plan
    const p = plan.providers.map((x) => ({
      userId: x.userId,
      credit: x.credit,
      sharesBurned: x.sharesBurned,
    }))
    expect(
      compareKickoffWritten(plan, {
        providers: [...p, p[0]],
        pendingRows: plan.pendingRows,
      })
    ).toContain('a provider written more than once')
    expect(
      compareKickoffWritten(plan, {
        providers: p,
        pendingRows: [...plan.pendingRows, plan.pendingRows[0]],
      })
    ).toContain('a pending row written more than once')
  })
})

describe('the book count', () => {
  const quote = (key: string, n = 1) => ({
    key,
    title: key,
    last_update: '',
    markets: Array.from({ length: n }, () => ({
      key: 'h2h' as const,
      last_update: '',
      outcomes: [
        { name: 'Home', price: -150 },
        { name: 'Away', price: 130 },
      ],
    })),
  })
  const ev = (books: ReturnType<typeof quote>[]) => ({
    id: 'e',
    sport_key: 'basketball_nba',
    sport_title: 'NBA',
    commence_time: '2026-12-01T00:00:00Z',
    home_team: 'Home',
    away_team: 'Away',
    bookmakers: books,
  })
  it('counts distinct bookmakers, one quote each', () => {
    expect(
      fairLine(ev([quote('a'), quote('a'), quote('a')]), ['Away', 'Home'])
        ?.books
    ).toBe(1)
    expect(fairLine(ev([quote('a', 3)]), ['Away', 'Home'])?.books).toBe(1)
    expect(
      fairLine(ev([quote('a'), quote('b'), quote('c')]), ['Away', 'Home'])
        ?.books
    ).toBe(3)
  })
})

describe('refusals of the withdrawal', () => {
  it('need a person for a market too large to withdraw from exactly (too-large)', () => {
    const d = decide(game([0.5, 0.5], 4e16))
    expect(d.kind).toBe('attention')
    if (d.kind === 'attention') expect(d.refusal.code).toBe('too-large')
  })

  it('accept a named amount of the most the core names, and refuse one over it, retryably (over-most)', () => {
    const m = withAdd(at(game([0.5, 0.5]), 0.8), 'bot', 300)
    const state = { contract: m.contract, liquidities: m.rows, userId: HOUSE }
    const most = withdraws(decide(m)).plan.mostWithdrawable
    // What a retry names is never over the most: the core passes it, at the
    // kickoff floor the executor writes with.
    const kickoff = withKickoffPoolFloor(ON)
    expect(
      getLiquidityWithdrawalPlan(state, { amount: most }, kickoff).ok
    ).toBe(true)
    // Two cents over it is refused, naming the most again, and the job
    // keeps that refusal retryable.
    const over = getLiquidityWithdrawalPlan(
      state,
      { amount: most + 0.02 },
      kickoff
    )
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.mostWithdrawable).toBe(most)
    expect(
      evaluateKickoffWithdrawal({
        state,
        switches: ON,
        buildSwitches: ON,
        request: { amount: most + 0.02 },
      }).kind
    ).toBe('error')
  })

  it('count the house’s ante as its holding, with nothing else of its own in the market', () => {
    // The house holds only its ante's units; a bot's pending sits beside it.
    const m = withAdd(game([0.5, 0.5]), 'bot', 500)
    const { plan } = withdraws(decide(m))
    expect(credit(plan, HOUSE)).toBeGreaterThan(MIN_WITHDRAWAL)
    expect(credit(plan, 'bot')).toBeCloseTo(500, 9)
  })
})

describe('the admin switch’s bounds', () => {
  const props = API['admin-sports-set-kickoff-liquidity-mode'].props
  it('refuses a window bound PostgreSQL cannot store as written', () => {
    const at = (liveFrom: number) =>
      props.safeParse({ target: 'global', mode: 'live', liveFrom }).success
    expect(at(Date.UTC(9999, 11, 31, 23, 59))).toBe(true)
    expect(at(Date.UTC(10000, 0, 1))).toBe(false)
  })
})

// ─── The controls (Tod, 29–30 Nov) ───────────────────────────────────────────

describe('a market’s controls', () => {
  const K = Date.UTC(2026, 11, 1, 20)
  const live = (target: string) => ({ target, mode: 'live' as const })

  it('take a legacy Odds market’s amount left at kickoff and auto-add from its competition, off unless set', () => {
    const policy = (rows: KickoffModeRow[]) =>
      getKickoffPolicy({
        provider: 'odds',
        cap: 'live',
        rows,
        competitionId: 'nba',
        contractId: 'c1',
        kickoffTime: K,
      })
    // A competition live with nothing else set takes no part.
    expect(policy([live('global'), live('competition:nba')])).toEqual({
      provider: 'odds',
      mode: 'live',
      withdrawTo: undefined,
      autoAdd: false,
      addAnte: DEFAULT_KICKOFF_ADD_ANTE,
    })
    expect(
      policy([
        live('global'),
        {
          ...live('competition:nba'),
          autoAdd: true,
          addAnte: 3000,
          autoWithdraw: true,
          withdrawTo: 1500,
        },
      ])
    ).toMatchObject({ withdrawTo: 1500, autoAdd: true, addAnte: 3000 })
    // Auto-withdraw at its default amount; off whatever amount is set.
    expect(
      policy([
        live('global'),
        { ...live('competition:nba'), autoWithdraw: true },
      ]).withdrawTo
    ).toBe(DEFAULT_KICKOFF_WITHDRAW_TO)
    expect(
      policy([
        live('global'),
        { ...live('competition:nba'), autoWithdraw: false, withdrawTo: 800 },
      ]).withdrawTo
    ).toBeUndefined()
    // 0: as much as the pools allow.
    expect(
      policy([
        live('global'),
        { ...live('competition:nba'), autoWithdraw: true, withdrawTo: 0 },
      ]).withdrawTo
    ).toBe(0)
    // Without a global row a legacy Odds market stays off.
    expect(
      policy([{ ...live('competition:nba'), autoWithdraw: true }]).mode
    ).toBe('off')
  })

  it('take a BALLDONTLIE market’s amount from its league, live while it is set; a missing global row doesn’t stop it, and no competition row applies', () => {
    const policy = (
      rows: KickoffModeRow[],
      keep: number | null,
      cap = 'live'
    ) =>
      getKickoffPolicy({
        provider: 'bdl',
        cap: cap as 'live',
        rows,
        competitionId: 'nba-regular-2026',
        contractId: 'c1',
        kickoffTime: K,
        leagueKeepAmount: keep,
      })
    expect(policy([], 500)).toEqual({
      provider: 'bdl',
      mode: 'live',
      withdrawTo: 500,
      autoAdd: false,
      addAnte: 0,
    })
    // 0 takes part: as much as the pools allow.
    expect(policy([], 0)).toMatchObject({ mode: 'live', withdrawTo: 0 })
    expect(policy([], null)).toMatchObject({
      mode: 'off',
      withdrawTo: undefined,
    })
    // Not a whole amount from 0: off.
    expect(policy([], -1)).toMatchObject({ mode: 'off', withdrawTo: undefined })
    expect(policy([], 12.5)).toMatchObject({
      mode: 'off',
      withdrawTo: undefined,
    })
    expect(policy([], 500, 'dry-run').mode).toBe('dry-run')
    expect(policy([{ target: 'global', mode: 'dry-run' }], 500).mode).toBe(
      'dry-run'
    )
    expect(policy([{ target: 'game:c1', mode: 'off' }], 500).mode).toBe('off')
    expect(
      policy([{ target: 'competition:nba-regular-2026', mode: 'off' }], 500)
        .mode
    ).toBe('live')
    // The live window of a global row holds for the kickoffs followed.
    const windowed: KickoffModeRow = {
      target: 'global',
      mode: 'live',
      liveFrom: K - MIN,
      liveUntil: K + MIN,
    }
    expect(
      getKickoffPolicy({
        provider: 'bdl',
        cap: 'live',
        rows: [windowed],
        competitionId: undefined,
        kickoffTime: [K, K - 30 * MIN],
        leagueKeepAmount: 500,
      }).mode
    ).toBe('dry-run')
  })

  it('tell the two providers apart by event id', () => {
    expect(kickoffProviderOf('odds:basketball_nba:x')).toBe('odds')
    expect(kickoffProviderOf('bdl:nba:101')).toBe('bdl')
    expect(kickoffProviderOf('bdl-f1:race')).toBeUndefined()
    expect(kickoffProviderOf(undefined)).toBeUndefined()
  })

  it('leave the amount set, used as it is, and credit the house no more than its opening ante, read from the ante rows', () => {
    const m = withAdd(game([0.5, 0.5], 1000), HOUSE, 5000)
    expect(getKickoffOpeningAnte(m.rows, HOUSE)).toBe(1000)
    expect(
      getKickoffWithdrawalTerms({ withdrawTo: 700 }, m.rows, HOUSE)
    ).toEqual({ ok: true, openingAnte: 1000, target: 700 })
    // An amount over the opening ante is the target all the same.
    expect(
      getKickoffWithdrawalTerms({ withdrawTo: 2500 }, m.rows, HOUSE)
    ).toEqual({ ok: true, openingAnte: 1000, target: 2500 })
    expect(
      getKickoffWithdrawalTerms({ withdrawTo: undefined }, m.rows, HOUSE)
    ).toEqual({ ok: false, reason: 'withdraw at kickoff is off' })
    expect(getKickoffWithdrawalTerms({ withdrawTo: 500 }, [], HOUSE)).toEqual({
      ok: false,
      reason: 'no opening ante',
    })
  })

  it('fund an auto-add ante only with auto-add on', () => {
    expect(
      chooseKickoffAnte({
        mode: 'live',
        autoAdd: false,
        bookCount: 9,
        switches: ON,
      })
    ).toEqual({ fund: false, reason: 'auto-add is off' })
  })

  it('save only what changed in a competition’s editor: a controls save leaves the mode alone, and carries the version it was read at', () => {
    const loaded = {
      target: 'competition:nba',
      mode: 'live' as const,
      autoAdd: true,
      addAnte: 2000,
      autoWithdraw: true,
      withdrawTo: 1000,
      updatedTime: 1234,
    }
    const draft = {
      mode: 'live' as const,
      autoAdd: true,
      addAnte: 2000,
      autoWithdraw: true,
      withdrawTo: 600,
    }
    expect(kickoffCompetitionSave(loaded, draft)).toEqual({
      withdrawTo: 600,
      expectedUpdatedTime: 1234,
    })
    expect(
      kickoffCompetitionSave(loaded, {
        ...draft,
        mode: 'off',
        withdrawTo: 1000,
      })
    ).toEqual({ mode: 'off', expectedUpdatedTime: 1234 })
    expect(
      kickoffCompetitionSave(loaded, { ...draft, withdrawTo: 1000 })
    ).toEqual({ expectedUpdatedTime: 1234 })
    // No row yet: against a new row's defaults, expecting none.
    expect(
      kickoffCompetitionSave(undefined, {
        mode: 'off',
        autoAdd: false,
        addAnte: 2000,
        autoWithdraw: true,
        withdrawTo: 1000,
      })
    ).toEqual({ autoWithdraw: true, expectedUpdatedTime: 0 })
  })
})

describe('the withdrawal down to the amount left at kickoff', () => {
  const at = (m: Market, target: number, budget: number) =>
    evaluateKickoffWithdrawal({
      state: { contract: m.contract, liquidities: m.rows, userId: HOUSE },
      switches: ON,
      buildSwitches: ON,
      target,
      budget,
    })

  it('takes a Ṁ1,000 tier market opened without auto-add down to Ṁ500', () => {
    const m = game([0.5, 0.5], 1000)
    const { plan, evaluation } = withdraws(at(m, 500, 1000))
    expect(plan.amountPlanned).toBeCloseTo(500, 6)
    expect(plan.worstCasePayout.after).toBeCloseTo(500, 6)
    expect(evaluation).toMatchObject({ target: 500, budget: 1000 })
    expect(credit(plan, HOUSE)).toBeCloseTo(500, 6)
  })

  it('retains a market whose worst case is already at or under the amount: nothing is withdrawn', () => {
    const m = game([0.5, 0.5], 1000)
    for (const target of [1000, 1500]) {
      const d = at(m, target, 1000)
      expect(d.kind).toBe('retained')
      if (d.kind === 'retained') expect(d.result.reason).toBe('at target')
    }
  })

  it('takes as much as the pools allow at 0, never more than the house’s opening ante', () => {
    const m = game([0.5, 0.5], 1000)
    const { plan } = withdraws(at(m, 0, 1000))
    expect(plan.amountPlanned).toBeCloseTo(plan.mostWithdrawable, 2)
    // The kickoff floor keeps the rest: 0.01 shares a side, Ṁ0.02 of an even
    // Ṁ1,000 market.
    expect(plan.binds.map((x) => x.check)).toContain('floor')
    expect(plan.amountPlanned).toBeCloseTo(999.98, 2)
    expect(plan.worstCasePayout.after).toBeCloseTo(0.02, 6)
    expect(credit(plan, HOUSE)).toBeLessThanOrEqual(1000)
  })

  it('stops a house credit over the market’s own opening ante', () => {
    const m = game([0.5, 0.5], 1000)
    const { plan } = withdraws(at(m, 500, 1000))
    const bigger = {
      ...plan,
      providers: plan.providers.map((p) =>
        p.userId === HOUSE ? { ...p, credit: 1001 } : p
      ),
    }
    expect(
      checkKickoffCircuitBreakers(bigger, {
        contract: m.contract,
        liquidities: [
          ...m.rows,
          {
            id: 'x',
            userId: HOUSE,
            contractId: 'm',
            createdTime: 0,
            amount: 5000,
          },
        ],
        houseId: HOUSE,
        target: 500,
        budget: 1000,
      }).some((b) => b.includes('over the budget of 1000'))
    ).toBe(true)
  })
})

describe('the competition editor (third review, F1)', () => {
  // NFL opened live with auto-withdraw on at Ṁ1,000 (v1); then switched off
  // (v2), from this admin's Switch section or another admin's.
  const v1 = {
    target: 'competition:nfl',
    mode: 'live' as const,
    autoAdd: false,
    addAnte: 2000,
    autoWithdraw: true,
    withdrawTo: 1000,
    updatedTime: 1,
  }
  const v2 = { ...v1, mode: 'off' as const, updatedTime: 2 }
  const edited = {
    mode: 'live' as const,
    autoAdd: false,
    addAnte: 2000,
    autoWithdraw: true,
    withdrawTo: 800,
  }

  it('sends nothing from an editor opened before the row changed, and never the newer time', () => {
    // What diffing against the reloaded row sent: the mode it never changed,
    // with the newer time, which passed the server's check.
    expect(kickoffCompetitionSave(v2, edited)).toEqual({
      mode: 'live',
      withdrawTo: 800,
      expectedUpdatedTime: 2,
    })
    expect(
      kickoffCompetitionEditorSave({ opened: v1, current: v2, draft: edited })
    ).toEqual({ stale: true })
  })

  it('sends only the field changed, at the time it was opened at, when the row is as it was', () => {
    expect(
      kickoffCompetitionEditorSave({ opened: v1, current: v1, draft: edited })
    ).toEqual({
      stale: false,
      change: { withdrawTo: 800, expectedUpdatedTime: 1 },
    })
    // A row created since an editor opened with none is a change too.
    expect(
      kickoffCompetitionEditorSave({
        opened: undefined,
        current: v1,
        draft: edited,
      })
    ).toEqual({ stale: true })
  })
})
