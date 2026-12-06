import { Answer } from './answer'
import {
  cpmmMulti2SumToOneCreationPools,
  getCpmmMulti2SumToOneWorstPayout,
  getCpmmProbability,
  MINIMUM_LIQUIDITY,
  MultiPools,
} from './calculate-cpmm'
import { calculateCpmmMultiArbitrageBet } from './calculate-cpmm-arbitrage'
import { Contract } from './contract'
import { noFees } from './fees'
import { LiquidityProvision } from './liquidity-provision'
import {
  getLiquidityWithdrawalPlan,
  getPoolFloor,
  LiquidityWithdrawalPlan,
  LiquidityWithdrawalSwitches,
} from './liquidity-withdrawal'
import {
  evaluateKickoffWithdrawal,
  KICKOFF_POOL_FLOOR,
  KickoffWithdrawalDecision,
  withKickoffPoolFloor,
} from './sports-kickoff-liquidity'

// The kickoff withdrawal's own pool floor. At MINIMUM_LIQUIDITY (100 shares
// a side) a long shot's thin side held back most or all of the withdrawal:
// every UFC fight (its 1% "Draw or no contest" has about 12 NO shares) kept
// the house's whole Ṁ2,500 in play, a three-way soccer game kept about
// three quarters of what it should have taken out, and a two-answer game
// kept about Ṁ200 against a Ṁ100 target.

const ON: LiquidityWithdrawalSwitches = {
  lpUnitsEnabled: true,
  linkedPoolWithdrawalEnabled: true,
}
const HOUSE = 'house'

type Market = { contract: Contract; rows: LiquidityProvision[] }

const answersOf = (pools: MultiPools): Answer[] =>
  Object.entries(pools).map(([id, { pool, p }], index) => ({
    id,
    index,
    contractId: 'm',
    userId: HOUSE,
    text: id,
    createdTime: 0,
    poolYes: pool.YES,
    poolNo: pool.NO,
    p,
    prob: getCpmmProbability(pool, p),
    totalLiquidity: 0,
    subsidyPool: 0,
    volume: 0,
    probChanges: { day: 0, week: 0, month: 0 },
  }))

// A game market whose only liquidity is the house's ante, in these pools.
const market = (pools: MultiPools, ante: number): Market => ({
  contract: {
    id: 'm',
    slug: 'm',
    question: 'A vs B',
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    creatorId: HOUSE,
    token: 'MANA',
    isResolved: false,
    subsidyPool: 0,
    totalLiquidity: ante,
    answers: answersOf(pools),
  } as unknown as Contract,
  rows: [
    {
      id: 'ante',
      userId: HOUSE,
      contractId: 'm',
      createdTime: 1,
      amount: ante,
      isAnte: true,
    },
  ],
})

const opened = (probs: number[], ante: number) =>
  market(
    Object.fromEntries(
      cpmmMulti2SumToOneCreationPools(probs, ante).map((x, i) => [
        'a' + i,
        { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
      ])
    ),
    ante
  )

const pools = (
  rows: [string, number, number, number][] // id, YES, NO, p
): MultiPools =>
  Object.fromEntries(
    rows.map(([id, YES, NO, p]) => [id, { pool: { YES, NO }, p }])
  )

// Prod markets as their kickoff withdrawal read them (5 Dec 2026).
// Kopylov vs Adesanya (UFC): nothing came out.
const kopylov = market(
  pools([
    ['kopylov', 1362.2237442620808, 958.2669739507393, 0.486573784344929],
    ['adesanya', 1598.389152188481, 1011.6369471767777, 0.6938955135705211],
    ['draw', 772.5540837796175, 11.852392446916486, 0.4140603579548936],
  ]),
  2500
)
// AS Monaco vs Angers: Ṁ59 came out of the Ṁ853 it asked for.
const monaco = market(
  pools([
    ['angers', 512.3878665884569, 189.91991801729415, 0.30991222419840286],
    ['draw', 542.6569173760357, 106.56982133250423, 0.2686832861780009],
    ['monaco', 656.8737095523325, 496.3664464435183, 0.8327303549041751],
  ]),
  1000
)

const state = (m: Market) => ({
  contract: m.contract,
  liquidities: m.rows,
  userId: HOUSE,
})

const decide = (m: Market, target: number, budget: number) =>
  evaluateKickoffWithdrawal({
    state: state(m),
    switches: ON,
    buildSwitches: ON,
    target,
    budget,
  })

const withdrawn = (d: KickoffWithdrawalDecision) => {
  if (d.kind !== 'withdraw')
    throw new Error(`${d.kind}: ${JSON.stringify(d).slice(0, 400)}`)
  return d.plan
}

const poolsAfter = (m: Market, plan: LiquidityWithdrawalPlan): MultiPools => {
  const before = Object.fromEntries(
    (m.contract as unknown as { answers: Answer[] }).answers.map((a) => [
      a.id,
      { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
    ])
  )
  for (const a of plan.after.answers ?? [])
    before[a.id] = { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p }
  return before
}

const probsOf = (p: MultiPools) =>
  Object.fromEntries(
    Object.entries(p).map(([id, { pool, p }]) => [
      id,
      getCpmmProbability(pool, p),
    ])
  )

describe('getPoolFloor', () => {
  it('is MINIMUM_LIQUIDITY unless the switches give a positive floor no larger', () => {
    expect(getPoolFloor(ON)).toBe(MINIMUM_LIQUIDITY)
    expect(getPoolFloor({ ...ON, poolFloor: 0.01 })).toBe(0.01)
    expect(getPoolFloor({ ...ON, poolFloor: MINIMUM_LIQUIDITY })).toBe(
      MINIMUM_LIQUIDITY
    )
    for (const bad of [0, -1, NaN, Infinity, MINIMUM_LIQUIDITY + 1])
      expect(getPoolFloor({ ...ON, poolFloor: bad })).toBe(MINIMUM_LIQUIDITY)
  })

  it('is the kickoff floor for a kickoff withdrawal, whatever the build', () => {
    expect(getPoolFloor(withKickoffPoolFloor(ON))).toBe(KICKOFF_POOL_FLOOR)
    expect(
      withKickoffPoolFloor({
        lpUnitsEnabled: false,
        linkedPoolWithdrawalEnabled: true,
      })
    ).toEqual({
      lpUnitsEnabled: false,
      linkedPoolWithdrawalEnabled: true,
      poolFloor: KICKOFF_POOL_FLOOR,
    })
  })
})

describe('the kickoff pool floor', () => {
  it('a UFC fight opens with its draw under the 100-share floor', () => {
    const fight = opened([0.39, 0.59, 0.02], 2500)
    const draw = (fight.contract as unknown as { answers: Answer[] }).answers[2]
    expect(draw.poolNo).toBeLessThan(MINIMUM_LIQUIDITY)
    // A user's withdrawal keeps the 100-share floor: nothing comes out.
    const plan = getLiquidityWithdrawalPlan(
      state(fight),
      { allPendingThenPoolsDownTo: 250 },
      ON
    )
    expect(plan.ok ? plan.amountPlanned : 0).toBe(0)
    // The kickoff withdrawal takes it down to the target.
    const kickoff = withdrawn(decide(fight, 250, 2500))
    expect(
      getCpmmMulti2SumToOneWorstPayout(poolsAfter(fight, kickoff))
    ).toBeCloseTo(250, 6)
  })

  it.each([
    ['Kopylov vs Adesanya', kopylov, 250, 2500],
    ['AS Monaco vs Angers', monaco, 100, 1000],
    ['a two-answer game', opened([0.62, 0.38], 1000), 100, 1000],
    ['a three-way game', opened([0.72, 0.18, 0.1], 1000), 100, 1000],
  ])(
    '%s comes down to its target, at the same prices',
    (_, m, target, budget) => {
      const before = poolsAfter(m, { after: {} } as LiquidityWithdrawalPlan)
      const worstBefore = getCpmmMulti2SumToOneWorstPayout(before)
      const plan = withdrawn(decide(m, target, budget))
      expect(plan.binds.filter((b) => b.check === 'floor')).toEqual([])
      expect(plan.amountPlanned).toBeCloseTo(worstBefore - target, 2)
      const after = poolsAfter(m, plan)
      expect(getCpmmMulti2SumToOneWorstPayout(after)).toBeCloseTo(target, 2)
      const was = probsOf(before)
      const now = probsOf(after)
      for (const id of Object.keys(was))
        expect(Math.abs(now[id] - was[id])).toBeLessThanOrEqual(1e-9)
      for (const { pool } of Object.values(after)) {
        expect(pool.YES).toBeGreaterThanOrEqual(KICKOFF_POOL_FLOOR)
        expect(pool.NO).toBeGreaterThanOrEqual(KICKOFF_POOL_FLOOR)
      }
    }
  )

  it('a user withdrawal from the same market still stops at 100 shares a side', () => {
    const plan = getLiquidityWithdrawalPlan(
      state(monaco),
      { allPendingThenPoolsDownTo: 100 },
      ON
    )
    if (!plan.ok) throw new Error(plan.code)
    for (const a of plan.after.answers ?? []) {
      expect(a.poolYes).toBeGreaterThanOrEqual(MINIMUM_LIQUIDITY - 1e-9)
      expect(a.poolNo).toBeGreaterThanOrEqual(MINIMUM_LIQUIDITY - 1e-9)
    }
    expect(plan.amountPlanned).toBeLessThan(100)
  })

  // Trading goes on in the thinned pools: every bet, either way, on every
  // answer, fills and leaves valid pools whose prices sum to one.
  it.each([
    ['Kopylov vs Adesanya', kopylov, 250, 2500],
    ['AS Monaco vs Angers', monaco, 100, 1000],
    ['a two-answer game', opened([0.62, 0.38], 1000), 100, 1000],
    ['a three-way game left Ṁ0', opened([0.72, 0.18, 0.1], 1000), 0, 1000],
  ])('%s still trades once thinned', (_, m, target, budget) => {
    const after = poolsAfter(m, withdrawn(decide(m, target, budget)))
    const answers = answersOf(after)
    for (const answer of answers)
      for (const outcome of ['YES', 'NO'] as const)
        for (const amount of [1, 10, 100, 1000, 10000]) {
          const { newBetResult, otherBetResults } =
            calculateCpmmMultiArbitrageBet(
              answers,
              answer,
              outcome,
              amount,
              undefined,
              [],
              {},
              noFees
            )
          const moved = Object.fromEntries(
            answers.map((a) => [
              a.id,
              { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
            ])
          )
          for (const r of [newBetResult, ...otherBetResults])
            moved[r.answer.id] = {
              pool: {
                YES: r.cpmmState.pool.YES,
                NO: r.cpmmState.pool.NO,
              },
              p: r.answer.p,
            }
          let sum = 0
          for (const { pool, p } of Object.values(moved)) {
            expect(Number.isFinite(pool.YES) && pool.YES > 0).toBe(true)
            expect(Number.isFinite(pool.NO) && pool.NO > 0).toBe(true)
            const prob = getCpmmProbability(pool, p)
            expect(prob).toBeGreaterThan(0)
            expect(prob).toBeLessThan(1)
            sum += prob
          }
          expect(Math.abs(sum - 1)).toBeLessThan(1e-6)
        }
  })
})
