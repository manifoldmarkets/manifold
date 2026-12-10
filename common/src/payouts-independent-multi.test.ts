import { sum } from 'lodash'
import { Answer } from './answer'
import { CPMMMultiContract } from './contract'
import { LiquidityProvision } from './liquidity-provision'
import { getPayouts, groupPayoutsByUser } from './payouts'

const T0 = 1_700_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const answer = (id: string, index: number, createdTime: number): Answer => ({
  id,
  index,
  contractId: 'M',
  userId: 'creator',
  text: id,
  createdTime,
  poolYes: 100,
  poolNo: 100,
  p: 0.5,
  prob: 0.5,
  totalLiquidity: 100,
  subsidyPool: 0,
  volume: 0,
  probChanges: { day: 0, week: 0, month: 0 },
})

const market = (answers: Answer[]) =>
  ({
    id: 'M',
    mechanism: 'cpmm-multi-1',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne: false,
    subsidyPool: 0,
    answers,
  } as unknown as CPMMMultiContract)

const provision = (
  id: string,
  userId: string,
  amount: number,
  createdTime: number,
  fields: Partial<LiquidityProvision> = {}
): LiquidityProvision => ({
  id,
  userId,
  contractId: 'M',
  amount,
  createdTime,
  ...fields,
})

// An answer's own funding when it was listed.
const ante = (answerId: string, userId: string, createdTime: number) =>
  provision(`ante-${answerId}`, userId, 50, createdTime, {
    answerId,
    isAnte: true,
  })

// An answer whose pool holds this much. A cancellation refunds whole-market
// liquidity only out of what the answer holds beyond its own provisions
// (getIndependentMultiCancelPayouts).
const holding = (answer: Answer, amount: number): Answer => ({
  ...answer,
  poolYes: amount,
  poolNo: amount,
})

// What each liquidity provider gets for one answer's resolution.
const providerPayouts = (
  outcome: string,
  answers: Answer[],
  liquidities: LiquidityProvision[],
  answerId: string
) =>
  groupPayoutsByUser(
    getPayouts(
      outcome,
      market(answers),
      [],
      liquidities,
      undefined,
      undefined,
      answerId
    ).liquidityPayouts
  )

describe('cancelling an answer of an independent multiple choice market', () => {
  it('refunds whole-market liquidity only to the answers it was split among', () => {
    // A and B were open when the whale's 90 went in. C came later.
    const answers = [
      answer('A', 0, T0),
      answer('B', 1, T0),
      answer('C', 2, T0 + 2 * HOUR),
    ]
    const liquidities = [
      ante('A', 'creator', T0),
      ante('B', 'creator', T0),
      provision('w', 'whale', 90, T0 + HOUR, { answerIds: ['A', 'B'] }),
      ante('C', 'adder', T0 + 2 * HOUR),
    ]
    expect(providerPayouts('CANCEL', answers, liquidities, 'A')).toEqual({
      creator: 50,
      whale: 45,
    })
    expect(providerPayouts('CANCEL', answers, liquidities, 'C')).toEqual({
      adder: 50,
    })
  })

  it('refunds recorded whole-market liquidity once across its answers', () => {
    const answers = [answer('A', 0, T0), answer('B', 1, T0), answer('C', 2, T0)]
    // C had resolved by the time the whale added 90.
    const liquidities = [
      provision('w', 'whale', 90, T0 + HOUR, { answerIds: ['A', 'B'] }),
    ]
    const refunds = ['A', 'B', 'C'].map(
      (id) => providerPayouts('CANCEL', answers, liquidities, id).whale ?? 0
    )
    expect(refunds).toEqual([45, 45, 0])
    expect(sum(refunds)).toBe(90)
  })

  it('refunds no earlier whole-market liquidity to answers added later', () => {
    // A provision from before provisions recorded their answers, which had
    // drizzled into A and B long before the later answers were listed.
    const answers = [answer('A', 0, T0), answer('B', 1, T0)]
    const liquidities = [
      ante('A', 'creator', T0),
      ante('B', 'creator', T0),
      provision('w', 'creator', 120, T0 + HOUR),
    ]
    const laterRefunds: number[] = []
    for (let i = 0; i < 5; i++) {
      const id = `L${i}`
      const listed = T0 + DAY + i * HOUR
      // It holds its own funding and none of the provision.
      answers.push(holding(answer(id, answers.length, listed), 50))
      liquidities.push(ante(id, 'creator', listed))
      // Each later answer refunds its own funding and nothing more.
      const refund = providerPayouts('CANCEL', answers, liquidities, id)
      laterRefunds.push(refund.creator)
    }
    expect(laterRefunds).toEqual([50, 50, 50, 50, 50])
  })

  it('refunds what an answer added later does hold of it', () => {
    // Listed while 30 of the whale's 120 was still pending: the drizzle put
    // 10 of it into each of the three answers open by then.
    const answers = [
      holding(answer('A', 0, T0), 50 + 45 + 10),
      holding(answer('B', 1, T0), 50 + 45 + 10),
      holding(answer('L', 2, T0 + DAY), 50 + 10),
    ]
    const liquidities = [
      ante('A', 'creator', T0),
      ante('B', 'creator', T0),
      provision('w', 'whale', 120, T0 + HOUR),
      ante('L', 'adder', T0 + DAY),
    ]
    expect(providerPayouts('CANCEL', answers, liquidities, 'L')).toEqual({
      adder: 50,
      whale: 10,
    })
    // A was open when it was made: half of it, as far as A holds it.
    expect(providerPayouts('CANCEL', answers, liquidities, 'A')).toEqual({
      creator: 50,
      whale: 55,
    })
    // 10 + 55 + 55: all 120, once.
    expect(providerPayouts('CANCEL', answers, liquidities, 'B').whale).toBe(55)
  })

  it('refunds unrecorded liquidity in full to the answers open when it was made', () => {
    const answers = [
      holding(answer('A', 0, T0), 40),
      holding(answer('B', 1, T0), 40),
      // Written with the provision, as a market's first answers can be.
      holding(answer('C', 2, T0 + HOUR + 2 * SECOND), 40),
      // Listed later, with its own funding and none of the provision.
      holding(answer('D', 3, T0 + HOUR + 2 * MINUTE), 50),
    ]
    const liquidities = [
      provision('w', 'whale', 120, T0 + HOUR),
      ante('D', 'adder', T0 + HOUR + 2 * MINUTE),
    ]
    const whaleRefunds = ['A', 'B', 'C', 'D'].map(
      (id) => providerPayouts('CANCEL', answers, liquidities, id).whale ?? 0
    )
    expect(whaleRefunds).toEqual([40, 40, 40, 0])
  })

  it('leaves out answers that had resolved before unrecorded liquidity came', () => {
    const answers = [
      {
        ...answer('A', 0, T0),
        resolution: 'YES' as const,
        resolutionTime: T0 + MINUTE,
      },
      holding(answer('B', 1, T0), 60),
      holding(answer('C', 2, T0), 60),
    ]
    const liquidities = [provision('w', 'whale', 120, T0 + HOUR)]
    expect(providerPayouts('CANCEL', answers, liquidities, 'B')).toEqual({
      whale: 60,
    })
  })

  it('refunds a recorded share in full beside an older provision', () => {
    // The first 9,000 drizzled into A and B. C was listed later, and the
    // second 9,000 went to all three, 3,000 each.
    const answers = [
      holding(answer('A', 0, T0), 50 + 4500 + 3000),
      holding(answer('B', 1, T0), 50 + 4500 + 3000),
      holding(answer('C', 2, T0 + DAY), 50 + 3000),
    ]
    const liquidities = [
      ante('A', 'creator', T0),
      ante('B', 'creator', T0),
      provision('old', 'first', 9000, T0 + HOUR),
      ante('C', 'creator', T0 + DAY),
      provision('new', 'second', 9000, T0 + 2 * DAY, {
        answerIds: ['A', 'B', 'C'],
      }),
    ]
    // Were 1,500 each in C, where the first provider has nothing.
    expect(providerPayouts('CANCEL', answers, liquidities, 'C')).toEqual({
      creator: 50,
      second: 3000,
    })
    expect(providerPayouts('CANCEL', answers, liquidities, 'A')).toEqual({
      creator: 50,
      first: 4500,
      second: 3000,
    })
  })

  it('refunds a recorded share in full where the pool counts short', () => {
    // A cpmm-multi-1 answer that has thrown away shares of both sides counts
    // less than it holds. What it is known to have been given is not held to
    // that count, like its own ante.
    const answers = [holding(answer('A', 0, T0), 50 + 480), answer('B', 1, T0)]
    const liquidities = [
      ante('A', 'creator', T0),
      provision('new', 'second', 1000, T0 + HOUR, { answerIds: ['A', 'B'] }),
    ]
    expect(providerPayouts('CANCEL', answers, liquidities, 'A')).toEqual({
      creator: 50,
      second: 500,
    })
  })

  it('refunds an older subsidy what a later answer holds of it, not an older ante', () => {
    // A and B were funded by one unrecorded ante. A resolved, 600 came for
    // the whole market, C was listed, and B resolved YES, taking half of what
    // was pending. C holds its ante and the other 300.
    const answers = [
      { ...answer('A', 0, T0), resolution: 'YES', resolutionTime: T0 + MINUTE },
      {
        ...answer('B', 1, T0),
        resolution: 'YES',
        resolutionTime: T0 + 3 * HOUR,
      },
      holding(answer('C', 2, T0 + 2 * HOUR), 50 + 300),
    ] as Answer[]
    const liquidities = [
      provision('x', 'creator', 200, T0, { isAnte: true }),
      provision('w', 'whale', 600, T0 + HOUR),
      ante('C', 'adder', T0 + 2 * HOUR),
    ]
    // Was 50 + 600 / 3: 100 of what C holds refunded to nobody.
    expect(providerPayouts('CANCEL', answers, liquidities, 'C')).toEqual({
      adder: 50,
      whale: 300,
    })
  })

  it("splits an older market's unrecorded antes among the answers without one of their own", () => {
    // Before antes recorded their answer, they were dated at the market's
    // creation. An answer listed since then has an ante of its own.
    const answers = [
      holding(answer('A', 0, T0), 50),
      holding(answer('B', 1, T0), 50),
      holding(answer('E', 2, T0 + DAY), 50),
      holding(answer('F', 3, T0 + 3 * DAY), 50),
    ]
    const liquidities = [
      provision('x1', 'creator', 50, T0, { isAnte: true }),
      provision('x2', 'early', 50, T0, { isAnte: true }),
      provision('x3', 'early', 50, T0, { isAnte: true }),
      ante('F', 'adder', T0 + 3 * DAY),
    ]
    // Were 12.5 and 25, of the 50 it holds: a quarter each, F counted in.
    const e = providerPayouts('CANCEL', answers, liquidities, 'E')
    expect(e.creator).toBeCloseTo(50 / 3, 9)
    expect(e.early).toBeCloseTo(100 / 3, 9)
    expect(providerPayouts('CANCEL', answers, liquidities, 'F')).toEqual({
      adder: 50,
    })
  })

  // What every provider gets back when each answer is cancelled.
  const refundedInAll = (
    answers: Answer[],
    liquidities: LiquidityProvision[]
  ) => {
    const refunded: { [userId: string]: number } = {}
    for (const a of answers)
      for (const [userId, payout] of Object.entries(
        providerPayouts('CANCEL', answers, liquidities, a.id)
      ))
        refunded[userId] = (refunded[userId] ?? 0) + payout
    return refunded
  }

  it("returns all of an older market's ante when every answer is cancelled", () => {
    // One unrecorded ante of 200 funded A and B. C was listed since, with its
    // own.
    const answers = [
      holding(answer('A', 0, T0), 100),
      holding(answer('B', 1, T0), 100),
      holding(answer('C', 2, T0 + DAY), 50),
    ]
    const liquidities = [
      provision('x', 'creator', 200, T0, { isAnte: true }),
      ante('C', 'adder', T0 + DAY),
    ]
    // Was 200 / 3 from each of A and B: 133.33 of the 200.
    const refunded = refundedInAll(answers, liquidities)
    expect(refunded.creator).toBeCloseTo(200, 9)
    expect(refunded.adder).toBeCloseTo(50, 9)
  })

  it('returns an older ante and an older subsidy each to its own provider', () => {
    // The same market, with 900 that drizzled into A and B before C was
    // listed.
    const answers = [
      holding(answer('A', 0, T0), 100 + 450),
      holding(answer('B', 1, T0), 100 + 450),
      holding(answer('C', 2, T0 + DAY), 50),
    ]
    const liquidities = [
      provision('x', 'creator', 200, T0, { isAnte: true }),
      provision('w', 'whale', 900, T0 + HOUR),
      ante('C', 'adder', T0 + DAY),
    ]
    const refunded = refundedInAll(answers, liquidities)
    expect(refunded.creator).toBeCloseTo(200, 9)
    expect(refunded.whale).toBeCloseTo(900, 9)
    expect(refunded.adder).toBeCloseTo(50, 9)
  })

  it('returns an older subsidy that reached an answer listed after it, beside older antes', () => {
    // A and B were funded 25 each by one unrecorded ante. 150 came for the
    // whole market, and before it drizzled C was listed for 25, its ante
    // recorded against the whole market too. The 150 went to all three.
    const answers = [
      holding(answer('A', 0, T0), 25 + 50),
      holding(answer('B', 1, T0), 25 + 50),
      holding(answer('C', 2, T0 + 2 * HOUR), 25 + 50),
    ]
    const liquidities = [
      provision('x', 'creator', 50, T0, { isAnte: true }),
      provision('w', 'whale', 150, T0 + HOUR),
      provision('c', 'adder', 25, T0, { isAnte: true }),
    ]
    // With the antes first in line for what C holds beyond its shares, they
    // took the 50 of the subsidy there: 75 and 37.5 back for 50 and 25.
    const refunded = refundedInAll(answers, liquidities)
    expect(refunded.creator).toBeCloseTo(50, 9)
    expect(refunded.adder).toBeCloseTo(25, 9)
    expect(refunded.whale).toBeCloseTo(150, 9)
  })

  it('returns older antes of unequal answers and an older subsidy that reached a later one', () => {
    // 200 funded A and B with 100 each, C was listed for 25 (its ante
    // recorded against the whole market too), and 225 then went to all three.
    const answers = [
      holding(answer('A', 0, T0), 100 + 75),
      holding(answer('B', 1, T0), 100 + 75),
      holding(answer('C', 2, T0 + HOUR), 25 + 75),
    ]
    const liquidities = [
      provision('x', 'creator', 200, T0, { isAnte: true }),
      provision('c', 'adder', 25, T0, { isAnte: true }),
      provision('w', 'whale', 225, T0 + DAY),
    ]
    // With the antes first in line: 222.22 and 27.78 back, and 200 of 225.
    const refunded = refundedInAll(answers, liquidities)
    expect(refunded.creator).toBeCloseTo(200, 9)
    expect(refunded.adder).toBeCloseTo(25, 9)
    expect(refunded.whale).toBeCloseTo(225, 9)
  })

  it('returns older antes of unequal answers and an older subsidy beside them', () => {
    // The antes funded A with 150 and B with 50, and a subsidy of 200 went to
    // both equally.
    const answers = [
      holding(answer('A', 0, T0), 150 + 100),
      holding(answer('B', 1, T0), 50 + 100),
    ]
    const liquidities = [
      provision('x', 'creator', 200, T0, { isAnte: true }),
      provision('w', 'whale', 200, T0 + HOUR),
    ]
    const refunded = refundedInAll(answers, liquidities)
    expect(refunded.creator).toBeCloseTo(200, 9)
    expect(refunded.whale).toBeCloseTo(200, 9)
  })

  it('returns older antes of unequal answers to their providers', () => {
    // The creator's 200 funded A and B, and C was listed for 40 when its ante
    // too was recorded against the whole market.
    const answers = [
      holding(answer('A', 0, T0), 100),
      holding(answer('B', 1, T0), 100),
      holding(answer('C', 2, T0 + DAY), 40),
    ]
    const liquidities = [
      provision('x', 'creator', 200, T0, { isAnte: true }),
      provision('c', 'adder', 40, T0, { isAnte: true }),
    ]
    // Each answer hands back all it holds, split as the antes are.
    for (const a of answers)
      expect(
        sum(
          Object.values(providerPayouts('CANCEL', answers, liquidities, a.id))
        )
      ).toBeCloseTo(a.poolYes, 9)
    const refunded = refundedInAll(answers, liquidities)
    expect(refunded.creator).toBeCloseTo(200, 9)
    expect(refunded.adder).toBeCloseTo(40, 9)
  })

  it("pays out no more of an older market's antes than went in", () => {
    // The market's creation funded A and B with 50 each. C's 25 was recorded
    // the old way, dated at the market's creation. D and E have their own.
    const funded = (id: string, index: number, at: number, pool: number) => ({
      ...answer(id, index, at),
      poolYes: pool,
      poolNo: pool,
    })
    const answers = [
      funded('A', 0, T0, 50),
      funded('B', 1, T0, 50),
      funded('C', 2, T0 + DAY, 25),
      funded('D', 3, T0 + 2 * DAY, 25),
      funded('E', 4, T0 + 2 * DAY, 25),
    ]
    const liquidities = [
      provision('x', 'creator', 100, T0, { isAnte: true }),
      provision('c', 'adder', 25, T0, { isAnte: true }),
      provision('d', 'creator', 25, T0 + 2 * DAY, {
        answerId: 'D',
        isAnte: true,
      }),
      provision('e', 'creator', 25, T0 + 2 * DAY, {
        answerId: 'E',
        isAnte: true,
      }),
    ]
    const paid = (outcome: string, id: string) =>
      sum(Object.values(providerPayouts(outcome, answers, liquidities, id)))
    const total =
      paid('YES', 'A') +
      paid('YES', 'B') +
      paid('CANCEL', 'C') +
      paid('CANCEL', 'D') +
      paid('CANCEL', 'E')
    expect(total).toBeLessThanOrEqual(175 + 1e-9)
  })
})

describe('resolving an answer of an independent multiple choice market', () => {
  const answers = [
    answer('A', 0, T0),
    answer('B', 1, T0),
    answer('C', 2, T0 + 2 * HOUR),
  ]

  it('weights recorded whole-market liquidity only in its answers', () => {
    const liquidities = [
      provision('a', 'creator', 50, T0, { answerId: 'A', isAnte: true }),
      provision('w', 'whale', 50, T0 + HOUR, { answerIds: ['A', 'B'] }),
      provision('c', 'adder', 50, T0 + 2 * HOUR, {
        answerId: 'C',
        isAnte: true,
      }),
    ]
    // Each pays out its pool of 100 YES shares.
    const a = providerPayouts('YES', answers, liquidities, 'A')
    expect(Object.keys(a).sort()).toEqual(['creator', 'whale'])
    expect(a.creator).toBeCloseTo((100 * 50) / 75)
    expect(a.whale).toBeCloseTo((100 * 25) / 75)
    expect(providerPayouts('YES', answers, liquidities, 'C')).toEqual({
      adder: 100,
    })
  })

  it('keeps unrecorded whole-market liquidity weighted in every answer', () => {
    const liquidities = [
      provision('w', 'whale', 60, T0 + HOUR),
      provision('c', 'adder', 20, T0 + 2 * HOUR, {
        answerId: 'C',
        isAnte: true,
      }),
    ]
    expect(providerPayouts('NO', answers, liquidities, 'C')).toEqual({
      whale: 50,
      adder: 50,
    })
  })
})

// Liquidity payouts under Ṁ0.001 used to be left out on independent markets
// (getIndependentMultiLiquidityPoolPayouts) and paid to nobody. They are
// paid now, as on every other market, on both mechanisms.
describe.each(['cpmm-multi-1', 'cpmm-multi-2'])(
  'tiny liquidity payouts on an independent %s market',
  (mechanism) => {
    // Answer A's pools hold 0.08 YES and 0.12 NO shares, Ṁ0.03 of its own
    // is pending, and so is Ṁ0.04 of the market's: its share of Ṁ0.08 with
    // two answers open. It pays out 0.08 + 0.07 = Ṁ0.15 on YES,
    // 0.12 + 0.07 = Ṁ0.19 on NO, and 0.3 × 0.08 + 0.7 × 0.12 + 0.07 = Ṁ0.178
    // on MKT at 30%. A provider with 1 of the 200 put into it holds 0.5%:
    // Ṁ0.00075, Ṁ0.00095 and Ṁ0.00089.
    const tinyAnswer = {
      ...answer('A', 0, T0),
      poolYes: 0.08,
      poolNo: 0.12,
      subsidyPool: 0.03,
    }
    const answers = [tinyAnswer, answer('B', 1, T0)]
    const liquidities = [
      provision('big', 'big', 199, T0, { answerId: 'A', isAnte: true }),
      provision('tiny', 'tiny', 1, T0 + HOUR, { answerId: 'A' }),
    ]
    const contract = {
      ...market(answers),
      mechanism,
      subsidyPool: 0.08,
    } as unknown as CPMMMultiContract
    const payoutsOf = (
      outcome: string,
      rows: LiquidityProvision[],
      resolutionProbability?: number
    ) =>
      groupPayoutsByUser(
        getPayouts(
          outcome,
          contract,
          [],
          rows,
          undefined,
          resolutionProbability,
          'A'
        ).liquidityPayouts
      )

    it.each([
      ['YES', undefined, 0.15],
      ['NO', undefined, 0.19],
      ['MKT', 0.3, 0.178],
    ] as const)(
      'pays a 0.5%% provider their share under Ṁ0.001 on %s, and everything owed in all',
      (outcome, prob, owed) => {
        const paid = payoutsOf(outcome, liquidities, prob)
        expect(paid.tiny).toBeLessThan(0.001)
        expect(paid.tiny).toBeCloseTo(owed * 0.005, 15)
        expect(paid.big).toBeCloseTo(owed * 0.995, 15)
        expect(paid.tiny + paid.big).toBeCloseTo(owed, 15)
      }
    )

    it('refunds a provision under Ṁ0.001 on CANCEL', () => {
      const rows = [
        provision('big', 'big', 50, T0, { answerId: 'A', isAnte: true }),
        provision('tiny', 'tiny', 0.00075, T0 + HOUR, { answerId: 'A' }),
      ]
      expect(payoutsOf('CANCEL', rows)).toEqual({ big: 50, tiny: 0.00075 })
    })

    it('pays payouts of Ṁ0.001 and up as before', () => {
      // 2 of 200 is 1%: Ṁ0.0015 of the Ṁ0.15.
      const rows = [
        provision('big', 'big', 198, T0, { answerId: 'A', isAnte: true }),
        provision('small', 'small', 2, T0 + HOUR, { answerId: 'A' }),
      ]
      const paid = payoutsOf('YES', rows)
      expect(paid.small).toBeCloseTo(0.0015, 15)
      expect(paid.big).toBeCloseTo(0.1485, 15)
    })

    it('pays nobody whose share is nothing', () => {
      const rows = [
        ...liquidities,
        provision('out', 'out', 5, T0, { answerId: 'A' }),
        provision('out-2', 'out', -5, T0 + DAY, { answerId: 'A' }),
      ]
      expect(Object.keys(payoutsOf('YES', rows)).sort()).toEqual([
        'big',
        'tiny',
      ])
    })
  }
)
