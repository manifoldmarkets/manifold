import { sumBy } from 'lodash'
import { Answer } from './answer'
import { LimitBet } from './bet'
import {
  calculateCpmmMultiArbitrageBet,
  cpmmMultiTradeMissesSumToOne,
  MultiCpmmMechanism,
} from './calculate-cpmm-arbitrage'
import {
  calculateCpmmMultiSumsToOneSale,
  cpmmMulti2SumToOneCreationPools,
  getCpmmProbability,
} from './calculate-cpmm'
import { CPMMMultiContract } from './contract'
import { noFees } from './fees'
import { getNewMultiCpmmBetInfo } from './new-bet'
import { getCpmmMultiSellBetInfo } from './sell-bet'

// A cpmm-multi-2 market keeps every answer at p = 0.5 until liquidity floats
// one: a new market, and one converted from cpmm-multi-1. There its trades
// take cpmm-multi-1's solve, which placeBet holds to summing to one within
// 1e-6. These tests pin what keying the second solve on the mechanism does:
// every trade placeBet takes today is unchanged, and the ones it refuses (big
// trades in long shots) are solved again until they sum to one.

const mulberry32 = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// An answer at `prob` and p = 0.5 whose pool's sides multiply to `k`.
const getAnswer = (index: number, prob: number, k: number): Answer => {
  const poolYes = Math.sqrt((k * (1 - prob)) / prob)
  return {
    id: `a${index}`,
    contractId: 'c',
    userId: 'u',
    text: `a${index}`,
    createdTime: 0,
    index,
    prob,
    poolYes,
    poolNo: k / poolYes,
    p: 0.5,
    totalLiquidity: 0,
    subsidyPool: 0,
    probChanges: { day: 0, week: 0, month: 0 },
    volume: 0,
  } as Answer
}

const getOrder = (
  id: string,
  userId: string,
  answer: Answer,
  outcome: 'YES' | 'NO',
  orderAmount: number,
  limitProb: number
): LimitBet => ({
  id,
  userId,
  contractId: answer.contractId,
  answerId: answer.id,
  createdTime: 0,
  amount: 0,
  loanAmount: 0,
  outcome,
  shares: 0,
  probBefore: answer.prob,
  probAfter: answer.prob,
  fees: noFees,
  isRedemption: false,
  orderAmount,
  limitProb,
  isFilled: false,
  isCancelled: false,
  fills: [],
})

const getContract = (mechanism: MultiCpmmMechanism, answers: Answer[]) =>
  ({
    id: 'c',
    mechanism,
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: true,
    answers,
    collectedFees: noFees,
    visibility: 'public',
  } as unknown as CPMMMultiContract)

type Pool = { [outcome: string]: number }
type TradeResult = {
  newBetResult: { cpmmState: { pool: Pool } }
  otherBetResults: { answer: Answer; cpmmState: { pool: Pool } }[]
}

// The pools a trade in `answerId` leaves, by answer id, as placeBet reads them.
// (A sale's own result carries no answer.)
const poolsAfter = (result: TradeResult, answerId: string) => ({
  ...Object.fromEntries(
    result.otherBetResults.map((r) => [r.answer.id, r.cpmmState.pool])
  ),
  [answerId]: result.newBetResult.cpmmState.pool,
})

const sumToOneError = (answers: Answer[], pools: { [id: string]: Pool }) =>
  Math.abs(
    sumBy(answers, (a) =>
      getCpmmProbability(pools[a.id] ?? { YES: a.poolYes, NO: a.poolNo }, 0.5)
    ) - 1
  )

type Trade = {
  answers: Answer[]
  answer: Answer
  outcome: 'YES' | 'NO'
  isSale: boolean
  amount: number
  limitProb: number | undefined
  book: LimitBet[]
  balances: { [userId: string]: number }
}

const trade = (t: Trade, mechanism: MultiCpmmMechanism) =>
  t.isSale
    ? calculateCpmmMultiSumsToOneSale(
        t.answers,
        t.answer,
        t.amount,
        t.outcome,
        undefined,
        t.book,
        t.balances,
        noFees,
        mechanism
      )
    : calculateCpmmMultiArbitrageBet(
        t.answers,
        t.answer,
        t.outcome,
        t.amount,
        t.limitProb,
        t.book,
        t.balances,
        noFees,
        mechanism
      )

const tryTrade = (t: Trade, mechanism: MultiCpmmMechanism) => {
  try {
    return { result: trade(t, mechanism) as TradeResult }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

// A market of 2 to 100 answers at p = 0.5, up to five of them long shots
// down to 1e-12, over pools from 1 to 1e5 deep; half the time with a book of
// resting orders, crossed ones included, from makers flush and short; and a
// buy or sale in it, often of a long shot, of up to Ṁ1,000,000.
const randomTrade = (r: () => number): Trade => {
  const logUniform = (lo: number, hi: number) =>
    Math.exp(Math.log(lo) + r() * (Math.log(hi) - Math.log(lo)))
  const n = 2 + Math.floor(r() * 99)
  const longShots = Array.from(
    { length: Math.floor(r() * Math.min(n - 1, 6)) },
    () => logUniform(1e-12, 1e-3)
  )
  const longSum = longShots.reduce((s, x) => s + x, 0)
  const weights = Array.from({ length: n - longShots.length }, () => r() + 0.05)
  const weightSum = weights.reduce((s, x) => s + x, 0)
  const probs = [
    ...longShots,
    ...weights.map((w) => (w / weightSum) * (1 - longSum)),
  ]
  const depth = logUniform(1, 1e5)
  const answers = probs.map((prob, i) =>
    getAnswer(i, prob, (depth * (0.5 + r() * 1.5)) ** 2)
  )
  const book: LimitBet[] = []
  if (r() < 0.5) {
    const orders = 1 + Math.floor(r() * 10)
    for (let j = 0; j < orders; j++) {
      const answer = answers[Math.floor(r() * n)]
      book.push(
        getOrder(
          `o${j}`,
          `m${j % 3}`,
          answer,
          r() < 0.5 ? 'YES' : 'NO',
          logUniform(1, 1e4),
          Math.round((0.01 + r() * 0.98) * 100) / 100
        )
      )
    }
  }
  const answer =
    longShots.length > 0 && r() < 0.7
      ? answers[Math.floor(r() * longShots.length)]
      : answers[Math.floor(r() * n)]
  const isSale = r() < 0.35
  return {
    answers,
    answer,
    outcome: r() < 0.5 ? 'YES' : 'NO',
    isSale,
    amount: logUniform(1e-3, 1e6),
    limitProb:
      !isSale && r() < 0.3
        ? Math.round((0.01 + r() * 0.98) * 100) / 100
        : undefined,
    book,
    balances: { m0: logUniform(1, 1e5), m1: 1e12, m2: logUniform(1e-3, 10) },
  }
}

// What a buy pays out if `winner` resolves YES, less what it paid out before:
// the pools' own shares plus every taker's and maker's.
const payoutGainIfYes = (
  answers: Answer[],
  result: ReturnType<typeof calculateCpmmMultiArbitrageBet>,
  winner: string
) => {
  const results = [result.newBetResult, ...result.otherBetResults]
  const pays = (outcome: string, answerId: string) =>
    (outcome === 'YES') === (answerId === winner)
  return (
    sumBy(results, (r) =>
      r.answer.id === winner ? r.cpmmState.pool.YES : r.cpmmState.pool.NO
    ) -
    sumBy(answers, (a) => (a.id === winner ? a.poolYes : a.poolNo)) +
    sumBy(results, (r) =>
      pays(r.outcome, r.answer.id) ? sumBy(r.takers, 'shares') : 0
    ) +
    sumBy(results, (r) =>
      sumBy(r.makers, (m) =>
        pays(m.bet.outcome, m.bet.answerId ?? '') ? m.shares : 0
      )
    )
  )
}

// Ten answers, one of them at 1e-12, whose pools' sides multiply to 100.
const longShotMarket = () =>
  [1e-12, ...Array.from({ length: 9 }, () => (1 - 1e-12) / 9)].map((prob, i) =>
    getAnswer(i, prob, 100)
  )

beforeAll(() => {
  // Fills are stamped with Date.now(); pin it so results compare whole.
  jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
})
afterAll(() => {
  jest.restoreAllMocks()
})

describe('cpmm-multi-2 at p = 0.5: a long-shot buy placeBet refuses today', () => {
  const answers = longShotMarket()
  const buyOf = (amount: number): Trade => ({
    answers,
    answer: answers[0],
    outcome: 'YES',
    isSale: false,
    amount,
    limitProb: undefined,
    book: [],
    balances: {},
  })

  it.each([10, 1000, 100_000])('Ṁ%d now prices, summing to one', (amount) => {
    const t = buyOf(amount)
    // Positive control: cpmm-multi-1's solve misses summing to one past what
    // placeBet takes, as it does on cpmm-multi-2 today.
    const v1 = trade(t, 'cpmm-multi-1')
    expect(cpmmMultiTradeMissesSumToOne(answers, poolsAfter(v1, 'a0'))).toBe(
      true
    )

    const v2 = trade(t, 'cpmm-multi-2')
    const pools = poolsAfter(v2, 'a0')
    expect(cpmmMultiTradeMissesSumToOne(answers, pools)).toBe(false)
    expect(sumToOneError(answers, pools)).toBeLessThanOrEqual(1e-9)
  })

  it.each([10, 1000, 100_000])(
    'Ṁ%d conserves mana: every outcome pays out what the bet put in',
    (amount) => {
      const v2 = calculateCpmmMultiArbitrageBet(
        answers,
        answers[0],
        'YES',
        amount,
        undefined,
        [],
        {},
        noFees,
        'cpmm-multi-2'
      )
      const results = [v2.newBetResult, ...v2.otherBetResults]
      // What the taker pays: the legs' fills and redemptions.
      const paidIn = sumBy(results, (r) => sumBy(r.takers, 'amount'))
      expect(paidIn).toBeLessThanOrEqual(amount * (1 + 1e-12))
      // It spends the bet, or as much as takes the answer to 99%.
      const probAfter = getCpmmProbability(v2.newBetResult.cpmmState.pool, 0.5)
      if (paidIn < amount * (1 - 1e-9))
        expect(probAfter).toBeGreaterThanOrEqual(0.99 * (1 - 1e-9))
      for (const { id } of answers)
        expect(payoutGainIfYes(answers, v2, id)).toBeCloseTo(paidIn, 6)
    }
  )

  it('spends the whole bet when it takes more shares than the bet', () => {
    // Thirty answers: the bet buys more than Ṁ1 of shares in each other
    // answer, well short of 99%.
    const answers = [
      1e-12,
      ...Array.from({ length: 29 }, () => (1 - 1e-12) / 29),
    ].map((prob, i) => getAnswer(i, prob, 100))
    for (const amount of [10, 100]) {
      const t = { ...buyOf(amount), answers, answer: answers[0] }
      expect(
        cpmmMultiTradeMissesSumToOne(
          answers,
          poolsAfter(trade(t, 'cpmm-multi-1'), 'a0')
        )
      ).toBe(true)
      const v2 = calculateCpmmMultiArbitrageBet(
        answers,
        answers[0],
        'YES',
        amount,
        undefined,
        [],
        {},
        noFees,
        'cpmm-multi-2'
      )
      expect(sumToOneError(answers, poolsAfter(v2, 'a0'))).toBeLessThanOrEqual(
        1e-9
      )
      const takers = v2.newBetResult.takers
      // The redemption: shares in each other answer.
      expect(takers[takers.length - 1].shares).toBeGreaterThan(amount)
      expect(
        getCpmmProbability(v2.newBetResult.cpmmState.pool, 0.5)
      ).toBeLessThan(0.99)
      const paidIn = sumBy([v2.newBetResult, ...v2.otherBetResults], (r) =>
        sumBy(r.takers, 'amount')
      )
      expect(paidIn).toBeCloseTo(amount, 9)
    }
  })

  it('the server prices the buy with the market mechanism', () => {
    const misses = (mechanism: MultiCpmmMechanism) => {
      const result = getNewMultiCpmmBetInfo(
        getContract(mechanism, answers),
        answers,
        answers[0],
        'YES',
        1000,
        undefined,
        [],
        {}
      )
      if (!('otherBetResults' in result)) throw new Error('not linked')
      // As placeBet checks it: the answer's own pool, then the others'.
      return cpmmMultiTradeMissesSumToOne(answers, {
        a0: result.newPool,
        ...Object.fromEntries(
          result.otherBetResults.map((r) => [r.answer.id, r.cpmmState.pool])
        ),
      })
    }
    expect(misses('cpmm-multi-1')).toBe(true)
    expect(misses('cpmm-multi-2')).toBe(false)
  })

  it('cpmm-multi-1 still trades as it always has', () => {
    // It never solves again: the miss above is its result.
    const t = buyOf(1000)
    expect(trade(t, 'cpmm-multi-1')).not.toEqual(trade(t, 'cpmm-multi-2'))
  })
})

describe('cpmm-multi-2 at p = 0.5: a sale placeBet takes', () => {
  it('prices the same as on cpmm-multi-1, on the server too', () => {
    const answers = [0.5, 0.3, 0.2 - 1e-9, 1e-9].map((prob, i) =>
      getAnswer(i, prob, 10_000)
    )
    for (const [index, outcome, shares] of [
      [0, 'YES', 50],
      [3, 'NO', 1e4],
      [1, 'NO', 7],
    ] as const) {
      const sell = (mechanism: MultiCpmmMechanism) =>
        getCpmmMultiSellBetInfo(
          getContract(mechanism, answers),
          answers,
          answers[index],
          shares,
          outcome,
          undefined,
          [],
          {},
          0
        )
      expect(sell('cpmm-multi-2')).toEqual(sell('cpmm-multi-1'))
    }
  })
})

describe('cpmm-multi-2 at p = 0.5 on a market already off summing to one', () => {
  it('keeps a trade that leaves it no further off, past 1e-6 or not', () => {
    // placeBet takes a trade that leaves the market no further from summing to
    // one than it found it, so neither is it solved again.
    const answers = [1e-10, ...Array.from({ length: 9 }, () => (1 - 1e-10) / 9)]
      .map((prob) => prob * (1 - 2e-6))
      .map((prob, i) => getAnswer(i, prob, 100))
    const t: Trade = {
      answers,
      answer: answers[0],
      outcome: 'NO',
      isSale: false,
      amount: 100,
      limitProb: undefined,
      book: [],
      balances: {},
    }
    const v1 = trade(t, 'cpmm-multi-1')
    const pools = poolsAfter(v1, 'a0')
    // Positive control: it's taken, and off by more than 1e-6.
    expect(cpmmMultiTradeMissesSumToOne(answers, pools)).toBe(false)
    expect(sumToOneError(answers, pools)).toBeGreaterThan(1e-6)
    expect(trade(t, 'cpmm-multi-2')).toEqual(v1)
  })
})

describe('cpmm-multi-2 at p = 0.5: seeded trades against cpmm-multi-1', () => {
  it('keeps every trade placeBet takes today, and prices most it refuses', () => {
    const r = mulberry32(20261204)
    const changed: object[] = []
    const unpriced: object[] = []
    let taken = 0
    let takenOffByMoreThan1e9 = 0
    let refused = 0
    let rescued = 0
    let failed = 0
    for (let i = 0; i < 300; i++) {
      const t = randomTrade(r)
      const v1 = tryTrade(t, 'cpmm-multi-1')
      const v2 = tryTrade(t, 'cpmm-multi-2')
      if (!v1.result) {
        // A trade cpmm-multi-1 can't price, cpmm-multi-2 fails the same way.
        failed++
        expect(v2.error).toBe(v1.error)
        continue
      }
      const pools = poolsAfter(v1.result, t.answer.id)
      if (!cpmmMultiTradeMissesSumToOne(t.answers, pools)) {
        taken++
        if (sumToOneError(t.answers, pools) > 1e-9) takenOffByMoreThan1e9++
        try {
          expect(v2.result).toEqual(v1.result)
        } catch {
          changed.push({ i, amount: t.amount, prob: t.answer.prob })
        }
      } else {
        refused++
        // Priced to sum to one within 1e-9, or left exactly as cpmm-multi-1
        // leaves it, for placeBet to refuse as it does today.
        const after = v2.result && poolsAfter(v2.result, t.answer.id)
        if (
          after &&
          !cpmmMultiTradeMissesSumToOne(t.answers, after) &&
          sumToOneError(t.answers, after) <= 1e-9
        )
          rescued++
        else
          try {
            expect(v2.result).toEqual(v1.result)
          } catch {
            unpriced.push({ i, amount: t.amount, prob: t.answer.prob })
          }
      }
    }
    expect(changed).toEqual([])
    expect(unpriced).toEqual([])
    // The draw covers each kind of trade: ones taken, ones taken while off
    // summing to one by more than 1e-9 (which a second solve past 1e-9 would
    // change), and ones refused.
    expect(taken).toBeGreaterThan(200)
    expect(takenOffByMoreThan1e9).toBeGreaterThan(0)
    expect(refused).toBeGreaterThan(3)
    expect(rescued).toBeGreaterThan(refused / 2)
    expect(failed).toBeLessThan(30)
  })
})

describe('cpmm-multi-2 at a general p', () => {
  it('trades the same whatever mechanism is passed', () => {
    // Once a p has floated, the second solve keys on that, as before:
    // past 1e-9.
    const r = mulberry32(11)
    let generalP = 0
    for (let m = 0; m < 12; m++) {
      const n = 2 + Math.floor(r() * 12)
      const longShots = Array.from(
        { length: Math.floor(r() * 3) },
        () => 10 ** (-4 - r() * 8)
      )
      const weights = Array.from(
        { length: n - longShots.length },
        () => r() + 0.05
      )
      const rest = 1 - longShots.reduce((s, x) => s + x, 0)
      const weightSum = weights.reduce((s, x) => s + x, 0)
      const probs = [
        ...longShots,
        ...weights.map((w) => (w / weightSum) * rest),
      ]
      const answers = cpmmMulti2SumToOneCreationPools(
        probs,
        10 ** (1 + r() * 4)
      ).map(
        ({ poolYes, poolNo, p, prob }, i) =>
          ({ ...getAnswer(i, prob, 1), poolYes, poolNo, p } as Answer)
      )
      if (answers.some((a) => a.p !== 0.5)) generalP++
      for (let i = 0; i < 8; i++) {
        const t: Trade = {
          answers,
          answer:
            longShots.length > 0 && r() < 0.6
              ? answers[0]
              : answers[Math.floor(r() * n)],
          outcome: r() < 0.5 ? 'YES' : 'NO',
          isSale: r() < 0.3,
          amount: 10 ** (r() * 7 - 1),
          limitProb: undefined,
          book: [],
          balances: {},
        }
        expect(tryTrade(t, 'cpmm-multi-2')).toEqual(tryTrade(t, 'cpmm-multi-1'))
      }
    }
    expect(generalP).toBeGreaterThan(8)
  })

  // Trades whose first solve misses summing to one by between 1e-9 and 1e-6,
  // so they're solved again at a general p (and wouldn't be at p = 0.5).
  const marketOf = (probs: number[], ante: number) =>
    cpmmMulti2SumToOneCreationPools(probs, ante).map(
      ({ poolYes, poolNo, p, prob }, i) =>
        ({ ...getAnswer(i, prob, 1), poolYes, poolNo, p } as Answer)
    )
  it.each([
    {
      probs: [
        3.605718927009547e-7, 9.352095571523352e-10, 0.000009433498627911734,
        0.1431277833636646, 0.08774667403361137, 0.1294987262010626,
        0.17258045474458072, 0.1633790695716513, 0.15871508500450057,
        0.0791025575451113, 0.04643867750926116, 0.019401177020826433,
      ],
      ante: 10.407489060061101,
      index: 11,
      outcome: 'NO' as const,
      isSale: false,
      amount: 56514.393129336255,
    },
    {
      probs: [
        2.0648909559044512e-10, 0.0689975544524516, 0.006335658919359276,
        0.0817564188469312, 0.050409354296733204, 0.05441397266180958,
        0.046880823751477035, 0.09502984002588333, 0.012524884122670438,
        0.07834138459563256, 0.09154371295097455, 0.10245602324247118,
        0.06913014342359154, 0.08289862524367352, 0.04075368816641233,
        0.026694814450897972, 0.09183310064254163,
      ],
      ante: 14.356119628614373,
      index: 4,
      outcome: 'NO' as const,
      isSale: false,
      amount: 957566.0940922258,
    },
  ])(
    'solves again past 1e-9 on either mechanism ($outcome $amount)',
    ({ probs, ante, index, outcome, isSale, amount }) => {
      const answers = marketOf(probs, ante)
      const t: Trade = {
        answers,
        answer: answers[index],
        outcome,
        isSale,
        amount,
        limitProb: undefined,
        book: [],
        balances: {},
      }
      const v2 = trade(t, 'cpmm-multi-2')
      expect(trade(t, 'cpmm-multi-1')).toEqual(v2)
      const pools = poolsAfter(v2, t.answer.id)
      const sumAfter = sumBy(answers, (a) =>
        getCpmmProbability(pools[a.id] ?? { YES: a.poolYes, NO: a.poolNo }, a.p)
      )
      expect(Math.abs(sumAfter - 1)).toBeLessThanOrEqual(1e-9)
    }
  )
})

describe('cpmm-multi-2 at p = 0.5 next to a resting order below the pool price', () => {
  // A YES buyer at 50% fills a NO order resting at 40% first, as on
  // cpmm-multi-1: the server's fill and the trade panel's preview, which both
  // price the trade with the market's mechanism, match cpmm-multi-1's.
  const answers = [0.5, 0.3, 0.2].map((prob, i) => getAnswer(i, prob, 10_000))
  const book = [getOrder('o', 'maker', answers[0], 'NO', 90, 0.4)]
  const balances = { maker: 1000 }

  it.each([5, 30, 200])('fills Ṁ%d the same as cpmm-multi-1', (amount) => {
    const preview = (mechanism: MultiCpmmMechanism) =>
      calculateCpmmMultiArbitrageBet(
        answers,
        answers[0],
        'YES',
        amount,
        undefined,
        book,
        balances,
        noFees,
        mechanism
      )
    const server = (mechanism: MultiCpmmMechanism) =>
      getNewMultiCpmmBetInfo(
        getContract(mechanism, answers),
        answers,
        answers[0],
        'YES',
        amount,
        undefined,
        book,
        balances
      )
    // Positive control: the order fills.
    expect(preview('cpmm-multi-2').newBetResult.makers.length).toBe(1)
    expect(preview('cpmm-multi-2')).toEqual(preview('cpmm-multi-1'))
    expect(server('cpmm-multi-2')).toEqual(server('cpmm-multi-1'))
    expect(server('cpmm-multi-2').newBet.fills).toEqual(
      preview('cpmm-multi-2').newBetResult.takers
    )
  })
})

describe('cpmm-multi-2 at p = 0.5: a second solve that is unsound is not taken', () => {
  // Markets whose pools are next to empty on one side. A second solve that
  // would credit shares its legs didn't buy, sell more than was asked, spend a
  // maker's balance twice, drain a pool, or stop short of the bet is dropped
  // for cpmm-multi-1's first solve, which placeBet refuses as it does today.
  // A trade placeBet takes is cpmm-multi-1's whatever the answers' order.
  const market = (probs: number[], ks: number[]) =>
    probs.map((prob, i) => {
      const a = getAnswer(i, prob, ks[i])
      return {
        ...a,
        prob: getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, 0.5),
      }
    })
  const base = {
    isSale: false,
    limitProb: undefined,
    book: [] as LimitBet[],
    balances: {} as { [userId: string]: number },
  }
  const cases: [string, () => Trade, boolean][] = [
    [
      'a sale of more shares than asked',
      () => {
        const answers = market(
          [1e-13, 0.34999999999996495, 0.6499999999999351],
          [10000, 1e-10, 100]
        )
        const answer = answers[0]
        return {
          ...base,
          answers,
          answer,
          outcome: 'NO',
          isSale: true,
          amount: 100_000,
        }
      },
      true,
    ],
    [
      'a buy crediting shares its legs did not buy',
      () => {
        const answers = market([1e-12, 0.6 - 1e-12, 0.4], [100, 1, 1e-6])
        return {
          ...base,
          answers,
          answer: answers[2],
          outcome: 'NO',
          amount: 1,
        }
      },
      true,
    ],
    [
      'a buy placeBet takes, summed in another order',
      () => {
        const answers = market(
          [1e-9, 0.4, 0.599999999],
          [18856518.053438775, 100, 100]
        )
        return {
          ...base,
          answers,
          answer: answers[0],
          outcome: 'YES',
          amount: 100,
        }
      },
      false,
    ],
    [
      'a buy that stops short of a resting order it can afford',
      () => {
        const answers = longShotMarket()
        return {
          ...base,
          answers,
          answer: answers[0],
          outcome: 'YES',
          amount: 100,
          book: [getOrder('o', 'maker', answers[0], 'NO', 1000, 0.3)],
          balances: { maker: 1000 },
        }
      },
      true,
    ],
    [
      "a sale spending a maker's balance on three legs",
      () => {
        const answers = market([0.3, 0.4, 0.3], [1e-14, 100, 100])
        return {
          ...base,
          answers,
          answer: answers[1],
          outcome: 'YES',
          isSale: true,
          amount: 10_000,
          book: [
            getOrder('o1', 'm', answers[0], 'NO', 10_000, 0.31),
            getOrder('o2', 'm', answers[1], 'YES', 10_000, 0.4),
            getOrder('o3', 'm', answers[2], 'NO', 10_000, 0.3),
          ],
          balances: { m: 1 },
        }
      },
      true,
    ],
    [
      'a buy that leaves a pool drained',
      () => {
        const answers = market([0.01, 0.2, 0.79], [1e-20, 1e-12, 1e7])
        return {
          ...base,
          answers,
          answer: answers[0],
          outcome: 'YES',
          amount: 1,
          book: [
            getOrder('o1', 'maker', answers[1], 'YES', 1000, 0.4),
            getOrder('o2', 'maker', answers[0], 'NO', 2000, 0.25),
          ],
          balances: { maker: 1000 },
        }
      },
      true,
    ],
  ]

  it.each(cases)('%s', (_, tradeOf, refused) => {
    const t = tradeOf()
    const v1 = trade(t, 'cpmm-multi-1') as TradeResult
    const v2 = trade(t, 'cpmm-multi-2') as TradeResult
    expect(v2).toEqual(v1)
    expect(
      cpmmMultiTradeMissesSumToOne(t.answers, poolsAfter(v2, t.answer.id))
    ).toBe(refused)
  })
})
