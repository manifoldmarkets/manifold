import { Answer } from './answer'
import { LimitBet, maker } from './bet'
import {
  calculateCpmmMultiSumsToOneSale,
  cpmmMulti2SumToOneCreationPools,
  getCpmmMulti2SumToOneWorstPayout,
  getCpmmProbability,
  isDrainedPool,
  MINIMUM_LIQUIDITY,
  MultiPools,
} from './calculate-cpmm'
import {
  calculateCpmmMultiArbitrageBet,
  cpmmMultiTradeMissesSumToOne,
} from './calculate-cpmm-arbitrage'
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
// every UFC fight (its "Draw or no contest" opens with about 7-30 NO shares)
// kept the house's whole Ṁ2,500 in play, a three-way soccer game kept most
// of what it should have taken out, and a two-answer game kept about Ṁ200
// against a Ṁ100 target.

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

// Montague vs Cavalcanti (UFC 335) as funded, its draw the card's thinnest
// side (6 Dec 2026).
const montague = market(
  pools([
    ['montague', 1458.4048247226788, 1077.844554198608, 0.6231759850530105],
    ['cavalcanti', 1535.3106615226832, 920.35578171097, 0.5605207799565533],
    ['draw', 579.4602175681148, 13.651749329922282, 0.41909307940307833],
  ]),
  2500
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
    ['Montague vs Cavalcanti (UFC 335)', montague, 250, 2500],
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

  it('a fight whose draw is down to 1% keeps more than its target: the floor holds a share a side', () => {
    const fight = opened([0.495, 0.495, 0.01], 2500)
    const plan = withdrawn(decide(fight, 250, 2500))
    expect(plan.binds.map((b) => b.check)).toContain('floor')
    const after = poolsAfter(fight, plan)
    const worst = getCpmmMulti2SumToOneWorstPayout(after)
    expect(worst).toBeGreaterThan(250)
    expect(worst).toBeLessThan(600)
    const thinnest = Math.min(
      ...Object.values(after).flatMap(({ pool }) => [pool.YES, pool.NO])
    )
    expect(thinnest).toBeCloseTo(KICKOFF_POOL_FLOOR, 6)
  })
})

// ─── Trading in the thinned pools ───────────────────────────────────────────

type Leg = {
  answer: Answer
  outcome: 'YES' | 'NO'
  takers: { matchedBetId: string | null; amount: number; shares: number }[]
  makers?: maker[]
  cpmmState: { pool: { [outcome: string]: number } }
  // The trade's own bet; the rest are the redemption legs, which place-bet
  // and sell-shares record at no mana and no shares (new-bet.ts, sell-bet.ts).
  main: boolean
  // The trade's own bet is a sale.
  sale: boolean
}
// A trade's legs, each with the answer and outcome it trades.
const legsOf = (
  res: { newBetResult: unknown; otherBetResults: unknown[] },
  answer: Answer,
  outcome: 'YES' | 'NO',
  sale = false
): Leg[] => [
  {
    answer,
    ...(res.newBetResult as Omit<
      Leg,
      'outcome' | 'answer' | 'main' | 'sale'
    > & {
      answer?: Answer
    }),
    outcome,
    main: true,
    sale,
  },
  ...(res.otherBetResults as Leg[]).map((leg) => ({
    ...leg,
    outcome: leg.outcome ?? (outcome === 'YES' ? 'NO' : 'YES'),
    main: false,
    sale: false,
  })),
]

// Every share a trade hands out is backed, counting shares and mana as the
// trade is recorded: the trader's from its own bet only (the redemption legs
// are recorded at nothing, so each has to net to no mana and no shares), and
// each maker's from its own fill (its bet's outcome, its debit). Minting (a
// pool fill, or a taker and a maker each taking a side) moves an answer's
// YES and NO shares alike, pools' and holders' together; redeeming a set
// moves every answer's YES less NO alike. So a sound trade moves that
// difference the same in every answer, and what each outcome pays by the
// mana that came in. An unbacked share breaks one or the other.
const tradeCheck = (answers: Answer[], legs: Leg[]) => {
  const after: { [id: string]: { [outcome: string]: number } } = {}
  for (const leg of legs) after[leg.answer.id] = leg.cpmmState.pool
  const net: { [id: string]: number } = {}
  let noShares = 0
  let manaIn = 0
  let scale = 1
  let unrecorded = 0
  const add = (answerId: string, outcome: string, shares: number) => {
    net[answerId] += outcome === 'YES' ? shares : -shares
    if (outcome === 'NO') noShares += shares
  }
  for (const a of answers) {
    const pool = after[a.id] ?? { YES: a.poolYes, NO: a.poolNo }
    net[a.id] = pool.YES - a.poolYes - (pool.NO - a.poolNo)
    noShares += pool.NO - a.poolNo
  }
  for (const leg of legs) {
    const shares = leg.takers.reduce((t, x) => t + x.shares, 0)
    const amount = leg.takers.reduce((t, x) => t + x.amount, 0)
    for (const x of leg.takers) scale += Math.abs(x.amount) + Math.abs(x.shares)
    if (leg.main) {
      add(leg.answer.id, leg.outcome, shares)
      manaIn += amount
    } else unrecorded = Math.max(unrecorded, Math.abs(shares), Math.abs(amount))
    const matched = leg.takers
      .filter((x) => x.matchedBetId)
      .reduce((t, x) => t + x.shares, 0)
    const made = (leg.makers ?? []).reduce((t, m) => t + m.shares, 0)
    // The makers take as many shares as the trader's matched fills: fills
    // that are positive, except on a sale's own bet, where the seller hands
    // its shares over.
    const expected = leg.main && leg.sale ? -made : made
    unrecorded = Math.max(unrecorded, Math.abs(matched - expected))
    for (const m of leg.makers ?? []) {
      add(m.bet.answerId ?? leg.answer.id, m.bet.outcome, m.shares)
      manaIn += m.amount
      scale += Math.abs(m.amount) + Math.abs(m.shares)
    }
  }
  const nets = Object.values(net)
  const spread = Math.max(...nets) - Math.min(...nets)
  const payoutGap = Math.abs(noShares + nets[0] - manaIn)
  const gap = Math.max(spread, payoutGap, unrecorded)
  return {
    after,
    // Relative to the trade's size, for float error on big trades...
    unbacked: gap / scale,
    // ...and in shares and mana, so a big trade can't hide a real shortfall.
    gap,
    refused:
      Object.values(after).some((pool) => isDrainedPool(pool)) ||
      cpmmMultiTradeMissesSumToOne(answers, after),
  }
}
const moved = (
  answers: Answer[],
  after: { [id: string]: { [outcome: string]: number } }
) =>
  answers.map((a) =>
    after[a.id]
      ? {
          ...a,
          poolYes: after[a.id].YES,
          poolNo: after[a.id].NO,
          prob: getCpmmProbability(after[a.id], a.p),
        }
      : a
  )
const sumOfProbs = (answers: Answer[]) =>
  answers.reduce(
    (t, a) => t + getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p),
    0
  )
const thinnedAnswers = (m: Market, target: number, budget: number) =>
  answersOf(poolsAfter(m, withdrawn(decide(m, target, budget))))

// A maker's order with Ṁ100 in it.
const resting = (answer: Answer, outcome: 'YES' | 'NO', limitProb: number) =>
  ({
    id: 'order',
    userId: 'maker',
    contractId: 'm',
    answerId: answer.id,
    createdTime: 0,
    amount: 0,
    shares: 0,
    outcome,
    orderAmount: 100,
    limitProb,
    isFilled: false,
    isCancelled: false,
    fills: [],
    probBefore: answer.prob,
    probAfter: answer.prob,
    fees: noFees,
    isRedemption: false,
  } as LimitBet)
// A NO order just above an answer's price: a NO bet on another answer buys
// YES in this one and reaches it.
const restingNo = (answer: Answer) =>
  resting(answer, 'NO', Math.round((answer.prob + 0.01) * 100) / 100)

const THINNED: [string, Market, number, number][] = [
  ['Kopylov vs Adesanya', kopylov, 250, 2500],
  ['Montague vs Cavalcanti', montague, 250, 2500],
  ['AS Monaco vs Angers', monaco, 100, 1000],
  ['a two-answer game', opened([0.62, 0.38], 1000), 100, 1000],
  ['an even two-answer game left Ṁ0', opened([0.5, 0.5], 1000), 0, 1000],
]

describe('trading in the thinned pools', () => {
  it('the check finds a share handed out unpaid for', () => {
    const answers = thinnedAnswers(monaco, 100, 1000)
    const legs = legsOf(
      calculateCpmmMultiArbitrageBet(
        answers,
        answers[0],
        'YES',
        10,
        undefined,
        [],
        {},
        noFees
      ),
      answers[0],
      'YES'
    )
    expect(legs.length).toBeGreaterThan(1)
    expect(tradeCheck(answers, legs).unbacked).toBeLessThan(1e-9)
    expect(tradeCheck(answers, legs).gap).toBeLessThan(1e-6)
    const fill = { matchedBetId: null, amount: 0 }
    // A hundredth of a share more on the trader's bet.
    const extra = legs.map((leg, i) =>
      i === 0
        ? { ...leg, takers: [...leg.takers, { ...fill, shares: 0.01 }] }
        : leg
    )
    expect(tradeCheck(answers, extra).unbacked).toBeGreaterThan(1e-6)
    // A share more on the trader's bet, taken off a redemption leg, which is
    // recorded at nothing.
    const moved = legs.map((leg, i) =>
      i === 0
        ? { ...leg, takers: [...leg.takers, { ...fill, shares: 1 }] }
        : i === 1
        ? { ...leg, takers: [...leg.takers, { ...fill, shares: -1 }] }
        : leg
    )
    expect(tradeCheck(answers, moved).unbacked).toBeGreaterThan(1e-6)
  })

  it('the check finds a big bet charged Ṁ0.0001 short', () => {
    const answers = thinnedAnswers(monaco, 100, 1000)
    const answer = answers[answers.length - 1]
    const legs = legsOf(
      calculateCpmmMultiArbitrageBet(
        answers,
        answer,
        'YES',
        5000,
        undefined,
        [],
        {},
        noFees
      ),
      answer,
      'YES'
    )
    expect(tradeCheck(answers, legs).gap).toBeLessThan(1e-6)
    const short = legs.map((leg, i) =>
      i === 0
        ? {
            ...leg,
            takers: leg.takers.map((x, j) =>
              j === 0 ? { ...x, amount: x.amount - 0.0001 } : x
            ),
          }
        : leg
    )
    expect(tradeCheck(answers, short).gap).toBeGreaterThan(1e-6)
  })

  it('the check finds a matched fill of the wrong sign', () => {
    // A sale into a resting order: its own bet's matched fills are negative.
    const answers = thinnedAnswers(opened([0.5, 0.5], 1000), 100, 1000)
    const [held] = answers
    const legs = legsOf(
      calculateCpmmMultiSumsToOneSale(
        answers,
        held,
        10,
        'YES',
        undefined,
        [resting(held, 'YES', 0.5)],
        { maker: 1000 },
        noFees
      ),
      held,
      'YES',
      true
    )
    expect(tradeCheck(answers, legs).gap).toBeLessThan(1e-6)
    // Recorded as a buy, the same fills hand the maker shares the trader
    // never gave.
    const asBuy = legs.map((leg) => ({ ...leg, sale: false }))
    expect(tradeCheck(answers, asBuy).gap).toBeGreaterThan(1e-6)
    // And a buy's matched fill turned negative.
    const monacoAnswers = thinnedAnswers(monaco, 100, 1000)
    const [taken, other] = monacoAnswers
    const buy = legsOf(
      calculateCpmmMultiArbitrageBet(
        monacoAnswers,
        taken,
        'NO',
        100,
        undefined,
        [restingNo(other)],
        { maker: 1000 },
        noFees
      ),
      taken,
      'NO'
    )
    const flipped = buy.map((leg) => ({
      ...leg,
      takers: leg.takers.map((x) =>
        x.matchedBetId ? { ...x, shares: -x.shares } : x
      ),
    }))
    expect(tradeCheck(monacoAnswers, buy).gap).toBeLessThan(1e-6)
    expect(tradeCheck(monacoAnswers, flipped).gap).toBeGreaterThan(1e-6)
  })

  it('the check finds a maker debited less than its fill', () => {
    const answers = thinnedAnswers(monaco, 100, 1000)
    const [taken, other] = answers
    const res = calculateCpmmMultiArbitrageBet(
      answers,
      taken,
      'NO',
      100,
      undefined,
      [restingNo(other)],
      { maker: 1000 },
      noFees
    )
    const legs = legsOf(res, taken, 'NO')
    const makers = legs.flatMap((l) => l.makers ?? [])
    expect(makers.length).toBeGreaterThan(0)
    expect(tradeCheck(answers, legs).unbacked).toBeLessThan(1e-9)
    expect(tradeCheck(answers, legs).gap).toBeLessThan(1e-6)
    let cut = false
    const short = legs.map((leg) => ({
      ...leg,
      makers: (leg.makers ?? []).map((m) => {
        if (cut) return m
        cut = true
        return { ...m, amount: m.amount - 1 }
      }),
    }))
    expect(tradeCheck(answers, short).unbacked).toBeGreaterThan(1e-6)
  })

  // Every bet, either way, on every answer, fills, and selling what it
  // bought gives mana back; each leaves valid pools whose prices sum to one,
  // and hands out no share it isn't paid for.
  it.each(THINNED)(
    '%s: buys and sells fill, every share backed',
    (_, m, target, budget) => {
      const answers = thinnedAnswers(m, target, budget)
      for (const answer of answers)
        for (const outcome of ['YES', 'NO'] as const)
          for (const amount of [1, 10, 100, 1000, 10000]) {
            const buy = legsOf(
              calculateCpmmMultiArbitrageBet(
                answers,
                answer,
                outcome,
                amount,
                undefined,
                [],
                {},
                noFees
              ),
              answer,
              outcome
            )
            const bought = tradeCheck(answers, buy)
            expect(bought.refused).toBe(false)
            expect(bought.unbacked).toBeLessThan(1e-9)
            expect(bought.gap).toBeLessThan(1e-6)
            const spent = buy.reduce(
              (t, l) => t + l.takers.reduce((u, x) => u + x.amount, 0),
              0
            )
            // A large bet stops at the 1%-99% bounds, spending less.
            expect(spent).toBeGreaterThan(0)
            expect(spent).toBeLessThanOrEqual(amount + 1e-9)
            const shares = buy
              .filter((l) => l.answer.id === answer.id && l.outcome === outcome)
              .reduce(
                (t, l) => t + l.takers.reduce((u, x) => u + x.shares, 0),
                0
              )
            expect(shares).toBeGreaterThan(0)
            const after = moved(answers, bought.after)
            expect(Math.abs(sumOfProbs(after) - 1)).toBeLessThan(1e-6)

            const held = after.find((a) => a.id === answer.id)!
            const sale = legsOf(
              calculateCpmmMultiSumsToOneSale(
                after,
                held,
                shares,
                outcome,
                undefined,
                [],
                {},
                noFees
              ),
              held,
              outcome,
              true
            )
            const sold = tradeCheck(after, sale)
            expect(sold.refused).toBe(false)
            expect(sold.unbacked).toBeLessThan(1e-9)
            expect(sold.gap).toBeLessThan(1e-6)
            const back = -sale.reduce(
              (t, l) => t + l.takers.reduce((u, x) => u + x.amount, 0),
              0
            )
            expect(back).toBeGreaterThan(0)
            expect(back).toBeLessThanOrEqual(amount + 1e-6)
            for (const { pool } of Object.values(sold.after).map((pool) => ({
              pool,
            })))
              expect(pool.YES > 0 && pool.NO > 0).toBe(true)
          }
    }
  )

  it.each(THINNED)(
    '%s: a bet fills a resting order, every share backed',
    (_, m, target, budget) => {
      const answers = thinnedAnswers(m, target, budget)
      const [taken, other] = answers
      for (const amount of [1, 10, 100, 1000]) {
        const res = calculateCpmmMultiArbitrageBet(
          answers,
          taken,
          'NO',
          amount,
          undefined,
          [restingNo(other)],
          { maker: 1000 },
          noFees
        )
        const legs = legsOf(res, taken, 'NO')
        const check = tradeCheck(answers, legs)
        expect(check.refused).toBe(false)
        expect(check.unbacked).toBeLessThan(1e-9)
        expect(check.gap).toBeLessThan(1e-6)
        if (amount >= 100)
          expect(
            legs.some((l) => l.takers.some((x) => x.matchedBetId === 'order'))
          ).toBe(true)
      }
    }
  )

  // The seller's matched fills are negative and the maker's shares positive.
  it('a sale fills a resting order, every share backed', () => {
    const answers = thinnedAnswers(opened([0.5, 0.5], 1000), 100, 1000)
    const [held] = answers
    const legs = legsOf(
      calculateCpmmMultiSumsToOneSale(
        answers,
        held,
        10,
        'YES',
        undefined,
        [resting(held, 'YES', 0.5)],
        { maker: 1000 },
        noFees
      ),
      held,
      'YES',
      true
    )
    expect(
      legs.some((l) => l.takers.some((x) => x.matchedBetId === 'order'))
    ).toBe(true)
    const check = tradeCheck(answers, legs)
    expect(check.refused).toBe(false)
    expect(check.unbacked).toBeLessThan(1e-9)
    expect(check.gap).toBeLessThan(1e-6)
  })

  // A run of buys and sales, in amounts from Ṁ0.10 to Ṁ5,000, each placed on
  // the pools the last left.
  it.each(THINNED)(
    '%s: 600 trades in a row, every share backed',
    (_, m, target, budget) => {
      let answers = thinnedAnswers(m, target, budget)
      const held: { [id: string]: { YES: number; NO: number } } = {}
      for (const a of answers) held[a.id] = { YES: 0, NO: 0 }
      let seed = 20261206
      const random = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return seed / 2 ** 32
      }
      for (let i = 0; i < 600; i++) {
        const answer = answers[Math.floor(random() * answers.length)]
        const mine = held[answer.id]
        const sell = random() < 0.4 && (mine.YES > 1e-9 || mine.NO > 1e-9)
        let legs: Leg[]
        if (sell) {
          const outcome =
            mine.YES > 1e-9 && (mine.NO <= 1e-9 || random() < 0.5)
              ? 'YES'
              : 'NO'
          const shares =
            mine[outcome] * (random() < 0.3 ? 1 : 0.05 + 0.95 * random())
          legs = legsOf(
            calculateCpmmMultiSumsToOneSale(
              answers,
              answer,
              shares,
              outcome,
              undefined,
              [],
              {},
              noFees
            ),
            answer,
            outcome,
            true
          )
        } else {
          const outcome = random() < 0.5 ? 'YES' : 'NO'
          const amount = 0.1 * Math.exp(random() * Math.log(50000))
          legs = legsOf(
            calculateCpmmMultiArbitrageBet(
              answers,
              answer,
              outcome,
              amount,
              undefined,
              [],
              {},
              noFees
            ),
            answer,
            outcome
          )
        }
        const check = tradeCheck(answers, legs)
        expect(check.refused).toBe(false)
        expect(check.unbacked).toBeLessThan(1e-7)
        expect(check.gap).toBeLessThan(1e-6)
        answers = moved(answers, check.after)
        for (const leg of legs)
          held[leg.answer.id][leg.outcome] = Math.max(
            0,
            held[leg.answer.id][leg.outcome] +
              leg.takers.reduce((t, x) => t + x.shares, 0)
          )
      }
      expect(Math.abs(sumOfProbs(answers) - 1)).toBeLessThan(1e-6)
    }
  )
})
