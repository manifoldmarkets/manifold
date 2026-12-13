import { sumBy } from 'lodash'
import { Answer } from './answer'
import {
  addAnswerToCpmmMulti2Pools,
  addCpmmLiquidity,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  cpmmMulti2SumToOneCreationPools,
  cpmmMulti2SumToOnePools,
  getCpmmLiquidity,
  getCpmmProbability,
  isDrainedPool,
  NEW_ANSWER_PROB,
  newAnswerOpeningProb,
  pForProbability,
} from './calculate-cpmm'
import { calculateCpmmMultiArbitrageBet } from './calculate-cpmm-arbitrage'
import { CPMMMulti, MAX_CPMM_PROB, MIN_CPMM_PROB } from './contract'
import { noFees } from './fees'
import { getNewContract } from './new-contract'
import { getAnswerCostFromLiquidity } from './tier'

type Pools = {
  [answerId: string]: { pool: { YES: number; NO: number }; p: number }
}

// An addable market opened at `answerProbs`, or with `listed` answers at an
// even split when they're left out.
const openAddable = (
  answerProbs: number[] | undefined,
  ante = 1000,
  listed = 0
) => {
  const contract = getNewContract({
    id: 'c',
    slug: 'c',
    creator: { id: 'creator', name: 'C', username: 'c', avatarUrl: '' },
    question: 'Q?',
    outcomeType: 'MULTIPLE_CHOICE',
    description: '',
    initialProb: 50,
    ante,
    closeTime: 0,
    visibility: 'public',
    min: 0,
    max: 0,
    isLogScale: false,
    answers: (answerProbs ?? Array(listed).fill(0)).map((_, i) => `A${i}`),
    addAnswersMode: 'ANYONE',
    shouldAnswersSumToOne: true,
    answerProbs,
    cpmmMulti2Enabled: true,
    token: 'MANA',
    unit: '',
  } as any) as CPMMMulti
  expect(contract.mechanism).toBe('cpmm-multi-2')
  return contract.answers.map((a, i) => ({
    ...a,
    id: a.isOther ? 'other' : `a${i}`,
  }))
}

const toPools = (answers: Answer[]): Pools =>
  Object.fromEntries(
    answers.map((a) => [
      a.id,
      { pool: { YES: a.poolYes, NO: a.poolNo }, p: a.p },
    ])
  )

const trade = (
  answers: Answer[],
  i: number,
  outcome: 'YES' | 'NO',
  amount: number
) => {
  const { newBetResult, otherBetResults } = calculateCpmmMultiArbitrageBet(
    answers,
    answers[i],
    outcome,
    amount,
    undefined,
    [],
    {},
    noFees,
    'cpmm-multi-2'
  )
  const poolById = new Map(
    [newBetResult, ...otherBetResults].map((r) => [
      r.answer.id,
      r.cpmmState.pool,
    ])
  )
  return answers.map((a) => {
    const pool = poolById.get(a.id)
    return pool
      ? {
          ...a,
          poolYes: pool.YES,
          poolNo: pool.NO,
          prob: getCpmmProbability(pool, a.p),
        }
      : a
  })
}

const prob = ({ pool, p }: Pools[string]) => getCpmmProbability(pool, p)

// What the pools pay their providers if `winner` resolves YES: its YES shares
// and every other answer's NO.
const poolPayout = (pools: Pools, winner: string) =>
  sumBy(Object.entries(pools), ([id, { pool }]) =>
    id === winner ? pool.YES : pool.NO
  )

// A double as the whole number of 2^-1074 it is, so sums of balances are
// exact: a Ṁ25 slip beside balances of 1e18 shows.
const exactly = (x: number) => {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, x)
  const bits = view.getBigUint64(0)
  const exponent = Number((bits >> BigInt(52)) & BigInt(0x7ff))
  const fraction = bits & ((BigInt(1) << BigInt(52)) - BigInt(1))
  const mantissa =
    exponent === 0 ? fraction : fraction | (BigInt(1) << BigInt(52))
  const units = mantissa << BigInt(Math.max(exponent, 1) - 1)
  return bits >> BigInt(63) ? -units : units
}

// Whether `winner` winning pays exactly what it did before the split (Other
// winning, for the new answer), plus the fee, but for rounding: of its own
// YES, and of each NO balance it pays from that moved, a few ulps of each.
const paysTheFee = (
  before: Pools,
  after: Pools,
  winner: string,
  fee: number,
  newId: string
) => {
  const was = winner === newId ? 'other' : winner
  const sides = (pools: Pools, w: string) =>
    Object.entries(pools).map(([id, { pool }]) =>
      id === w ? pool.YES : pool.NO
    )
  let slip = -exactly(fee)
  for (const side of sides(after, winner)) slip += exactly(side)
  for (const side of sides(before, was)) slip -= exactly(side)
  const moved = sumBy(Object.entries(after), ([id, { pool }]) =>
    id === winner || before[id]?.pool.NO === pool.NO ? 0 : pool.NO
  )
  const rounding =
    1e-9 * (1 + fee) +
    8 * Number.EPSILON * (after[winner].pool.YES + before[was].pool.YES + moved)
  return (slip < BigInt(0) ? -slip : slip) <= exactly(rounding)
}

// The pools pay what they did whichever answer wins, plus the fee, to within
// rounding of the balances that moved.
const expectSplitKeepsPayouts = (
  before: Pools,
  after: Pools,
  fee: number,
  newId = 'new'
) => {
  // Whichever part of Other wins, the pools pay what Other winning did.
  for (const winner of Object.keys(after))
    expect([winner, paysTheFee(before, after, winner, fee, newId)]).toEqual([
      winner,
      true,
    ])
}

// How far a billionth of a mana on either side moves an answer. An answer
// priced by a sliver of one side moves a long way on it.
const hairTrigger = ({ pool, p }: Pools[string]) => {
  const lnOdds =
    Math.log(p) + Math.log(pool.NO) - Math.log1p(-p) - Math.log(pool.YES)
  const probAt = (x: number) => 1 / (1 + Math.exp(-x))
  const nudge = 1e-9
  return Math.max(
    probAt(lnOdds + Math.log1p(nudge / pool.NO) / p) - probAt(lnOdds),
    probAt(lnOdds) - probAt(lnOdds - Math.log1p(nudge / pool.YES) / (1 - p))
  )
}

const expectSane = (pools: Pools) => {
  expect(sumBy(Object.values(pools), prob)).toBeCloseTo(1, 10)
  for (const answer of Object.values(pools)) {
    expect(isDrainedPool(answer.pool)).toBe(false)
    expect(answer.p).toBeGreaterThanOrEqual(0.01 - 1e-12)
    expect(answer.p).toBeLessThanOrEqual(0.99 + 1e-12)
    expect(hairTrigger(answer)).toBeLessThan(1e-3)
  }
}

// An answer at probability q priced at p, with `yes` YES in its pool.
const poolAt = (q: number, p: number, yes: number) => {
  const pool = { YES: yes, NO: (yes * (q / (1 - q))) / (p / (1 - p)) }
  return { pool, p: pForProbability(pool, q) }
}

// The pools after adding an answer, `new` unless named.
const split = (before: Pools, fee: number, newId = 'new') => {
  const { pools, refusal } = addAnswerToCpmmMulti2Pools(
    before,
    'other',
    newId,
    fee
  )
  if (!pools) throw new Error('Refused: ' + JSON.stringify(refusal))
  return pools
}

// The answers after a split, in the order the backend reads them: the listed
// answers, then the new one, then Other.
const withSplit = (answers: Answer[], pools: Pools, newId = 'new') => {
  const withPool = (a: Answer): Answer => {
    const { pool, p } = pools[a.id]
    return {
      ...a,
      poolYes: pool.YES,
      poolNo: pool.NO,
      p,
      prob: getCpmmProbability(pool, p),
    }
  }
  const other = answers.find((a) => a.isOther)!
  return [
    ...answers.filter((a) => !a.isOther).map(withPool),
    withPool({ ...other, id: newId, isOther: false }),
    withPool(other),
  ]
}

// The new answer opens at half of Other's price, or 2% if that's more, out of
// Other, and the listed answers keep their prices.
const expectOpensFromOther = (before: Pools, after: Pools) => {
  for (const id of Object.keys(before)) {
    if (id === 'other') continue
    expect(prob(after[id]) / prob(before[id])).toBeCloseTo(1, 10)
  }
  const openAt = newAnswerOpeningProb(prob(before.other))
  expect(prob(after.new)).toBeCloseTo(openAt, 12)
  expect(prob(after.other)).toBeCloseTo(prob(before.other) - openAt, 12)
  expect(sumBy(Object.values(after), prob)).toBeCloseTo(1, 12)
}

// The new answer opens at its opening price, Other gives what it can down to
// 1%, and the listed answers give the rest, each the same share of its price.
const expectListedGiveTheRest = (before: Pools, after: Pools) => {
  const was = prob(before.other)
  const openAt = newAnswerOpeningProb(was)
  const other = was < 0.01 ? was : Math.max(0.01, was - openAt)
  expect(prob(after.new)).toBeCloseTo(openAt, 12)
  expect(prob(after.other)).toBeCloseTo(other, 12)
  const share = (1 - openAt - other) / (1 - was)
  for (const id of Object.keys(before)) {
    if (id === 'other') continue
    expect(prob(after[id]) / prob(before[id])).toBeCloseTo(share, 9)
  }
  expect(sumBy(Object.values(after), prob)).toBeCloseTo(1, 12)
}

// Mana a YES buy needs to take answer `id` to `target`.
const costTo = (answers: Answer[], id: string, target: number) => {
  const i = answers.findIndex((a) => a.id === id)
  const probAfter = (amount: number) => {
    const { newBetResult } = calculateCpmmMultiArbitrageBet(
      answers,
      answers[i],
      'YES',
      amount,
      undefined,
      [],
      {},
      noFees,
      'cpmm-multi-2'
    )
    return getCpmmProbability(newBetResult.cpmmState.pool, answers[i].p)
  }
  let [lo, hi] = [0, 1]
  while (probAfter(hi) < target) hi *= 2
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2
    if (probAfter(mid) < target) lo = mid
    else hi = mid
  }
  return hi
}

describe('addAnswerToCpmmMulti2Pools', () => {
  it('opens the new answer at half of Other, keeping the listed prices', () => {
    let answers = openAddable([50, 30])
    answers = trade(answers, 0, 'YES', 200)
    answers = trade(answers, 2, 'YES', 40)
    const before = toPools(answers)
    const after = split(before, 0)
    expectSplitKeepsPayouts(before, after, 0)
    expectOpensFromOther(before, after)
    expectSane(after)
    // With Other not a heavy favourite, only Other's pool is split.
    for (const id of ['a0', 'a1']) expect(after[id]).toEqual(before[id])
  })

  it("puts the fee into the new answer's pool, which every outcome pays back", () => {
    let answers = openAddable([40, 25, 20])
    answers = trade(answers, 1, 'NO', 150)
    const before = toPools(answers)
    const after = split(before, 75)
    expectSplitKeepsPayouts(before, after, 75)
    expectOpensFromOther(before, after)
    expectSane(after)
    expect(after.new.pool.NO).toBe(75)
  })

  it('gives the new answer about the depth of one listed at its price from the start', () => {
    const listed = [30, 20, 10, 5]
    const answers = openAddable(listed)
    const fee = getAnswerCostFromLiquidity(1000, answers.length)
    const added = withSplit(answers, split(toPools(answers), fee))
    // Other at 35%, so the new answer opens at 17.5%.
    const openAt = newAnswerOpeningProb(prob(toPools(answers).other))
    expect(openAt).toBeCloseTo(0.175, 12)
    const opened = openAddable([...listed, openAt * 100], 1000 + fee)
    expect(prob(toPools(opened).a4)).toBeCloseTo(openAt, 9)
    for (const target of [0.3, 0.5]) {
      const ratio = costTo(added, 'new', target) / costTo(opened, 'a4', target)
      expect(ratio).toBeGreaterThan(0.5)
      expect(ratio).toBeLessThan(2)
    }
  })

  it('moves the NO a heavy-favourite Other cannot split into the listed pools', () => {
    let answers = openAddable([10, 5])
    answers = trade(answers, 2, 'YES', 3000)
    const before = toPools(answers)
    expect(prob(before.other)).toBeGreaterThan(0.9)
    expect(before.other.pool.NO).toBeGreaterThan(before.other.pool.YES)
    const after = split(before, 20)
    for (const id of ['a0', 'a1'])
      expect(after[id].pool.YES).toBeGreaterThan(before[id].pool.YES)
    expectSplitKeepsPayouts(before, after, 20)
    expectOpensFromOther(before, after)
    expectSane(after)
  })

  it('opens answers added to a market opened at an even split at half of Other', () => {
    const before = toPools(openAddable(undefined, 1000, 3))
    for (const { p } of Object.values(before)) expect(p).toBe(0.5)
    const after = split(before, 100)
    expectSplitKeepsPayouts(before, after, 100)
    expectOpensFromOther(before, after)
    expectSane(after)
  })

  it('opens the first answer of a market that listed none at half of Other', () => {
    // Other opens alone at 99%, and the answers sum to one from the first one
    // added: the whole market is Other's, so they open at 50% each. Markets
    // opened before that held Other alone at 50%, as cpmm-multi-1 does, and
    // split the same way.
    const opened = toPools(openAddable(undefined))
    expect(Object.keys(opened)).toEqual(['other'])
    expect(prob(opened.other)).toBeCloseTo(MAX_CPMM_PROB, 12)
    const atHalf = { other: { ...opened.other, p: 0.5 } }
    expect(prob(atHalf.other)).toBe(0.5)
    for (const before of [opened, atHalf]) {
      const after = split(before, 100)
      expectSplitKeepsPayouts(before, after, 100)
      expect(prob(after.new)).toBeCloseTo(0.5, 12)
      expect(prob(after.other)).toBeCloseTo(0.5, 12)
      expectSane(after)
    }
  })

  it('bounds what the first buyer of an added answer can take from the pools', () => {
    // A fixed 2% opening priced Other as a near-certain NO: on a market opened
    // with Other alone, a Ṁ100 YES buy of the first answer added took 1,184
    // shares and left the pools paying Ṁ15 if it won, against Ṁ1,100 before
    // the buy. Opening at half of Other, as cpmm-multi-1's split does, the
    // same buy takes about 192 shares, and the pools keep over 90% of what
    // they paid. The second case is the design doc's 30/20/10/5 market with
    // Other at 35%, where a Ṁ50 buy took 572 shares at 2%, against 219 at
    // half and 205 on cpmm-multi-1's split.
    const cases: [number[] | undefined, number, number, number][] = [
      [undefined, 100, 100, 0.5],
      [[30, 20, 10, 5], 100, 50, 0.175],
    ]
    for (const [odds, fee, amount, openAt] of cases) {
      const opened = openAddable(odds)
      const before = toPools(opened)
      const after = split(before, fee)
      expect(prob(after.new)).toBeCloseTo(openAt, 9)
      const answers = withSplit(opened, after)
      const i = answers.findIndex((a) => a.id === 'new')
      const traded = toPools(trade(answers, i, 'YES', amount))
      const bought =
        poolPayout(after, 'new') + amount - poolPayout(traded, 'new')
      // About what cpmm-multi-1's split gives the same buy: 192 and 205 shares.
      expect(bought).toBeLessThan(odds ? 230 : 200)
      expect(poolPayout(traded, 'new')).toBeGreaterThan(
        0.8 * poolPayout(after, 'new')
      )
    }
  })

  it('takes Other down to 1%, and the rest from the listed answers in proportion', () => {
    // Other opens at 2%: it gives 1 point and the listed answers 1 between them.
    const before = toPools(openAddable([60, 38]))
    expect(prob(before.other)).toBeCloseTo(0.02, 9)
    const after = split(before, 25)
    expectSplitKeepsPayouts(before, after, 25)
    expectListedGiveTheRest(before, after)
    expectSane(after)
    expect(prob(after.other)).toBeCloseTo(0.01, 12)
  })

  it('leaves an Other below 1% where it is, the listed answers giving the 2%', () => {
    let answers = openAddable([60, 39])
    answers = trade(answers, 0, 'YES', 300)
    const before = toPools(answers)
    expect(prob(before.other)).toBeLessThan(0.01)
    const after = split(before, 25)
    expectSplitKeepsPayouts(before, after, 25)
    expectListedGiveTheRest(before, after)
    expectSane(after)
  })

  it('splits an Other near 0% into tradeable answers', () => {
    let answers = openAddable([60, 39])
    for (let k = 0; k < 6; k++) answers = trade(answers, 0, 'YES', 5000)
    const before = toPools(answers)
    expect(prob(before.other)).toBeLessThan(1e-4)
    const after = split(before, 10)
    expectSplitKeepsPayouts(before, after, 10)
    expectListedGiveTheRest(before, after)
    expectSane(after)

    const answersAfter = withSplit(answers, after)
    for (const i of [2, 3])
      for (const amount of [1, 100, 10_000]) {
        const traded = trade(answersAfter, i, 'YES', amount)
        for (const a of traded)
          expect(isDrainedPool({ YES: a.poolYes, NO: a.poolNo })).toBe(false)
        expect(traded[i].prob).toBeGreaterThan(answersAfter[i].prob)
      }
  })

  it('keeps a clear favourite able to give its share, add after add', () => {
    // The right answer gets added, bought up to 98%, and more answers keep
    // coming, each bought back down and the favourite back up. Each add takes
    // its 2% from the favourite, lowering its p, until YES in every pool makes
    // it room.
    let answers = openAddable([50, 30])
    answers = withSplit(answers, split(toPools(answers), 100, 'right'), 'right')
    answers = trade(answers, 2, 'YES', 5000)
    expect(answers[2].prob).toBeGreaterThan(0.97)
    for (let k = 0; k < 40; k++) {
      const before = toPools(answers)
      const after = split(before, 100, `n${k}`)
      expectSplitKeepsPayouts(before, after, 100, `n${k}`)
      expectSane(after)
      expect(prob(after[`n${k}`])).toBeCloseTo(
        newAnswerOpeningProb(prob(before.other)),
        12
      )
      for (const id of Object.keys(before))
        if (id !== 'other')
          expect(prob(after[id])).toBeLessThanOrEqual(prob(before[id]))
      answers = withSplit(answers, after, `n${k}`)
      answers = trade(answers, answers.length - 2, 'NO', 50)
      answers = trade(answers, 2, 'YES', 500)
    }
  })

  it('keeps the payouts through many answers added in a row', () => {
    let pools = toPools(openAddable([35, 35, 20]))
    const start = toPools(openAddable([35, 35, 20]))
    let fees = 0
    for (let k = 0; k < 10; k++) {
      const next = split(pools, 10, `n${k}`)
      fees += 10
      for (const id of ['a0', 'a1', 'a2'])
        expect(poolPayout(next, id)).toBeCloseTo(
          poolPayout(start, id) + fees,
          6
        )
      // Every answer split out of Other pays what Other winning originally did.
      for (const id of [
        ...Array.from({ length: k + 1 }, (_, j) => `n${j}`),
        'other',
      ])
        expect(poolPayout(next, id)).toBeCloseTo(
          poolPayout(start, 'other') + fees,
          6
        )
      expect(sumBy(Object.values(next), prob)).toBeCloseTo(1, 12)
      pools = next
    }
  })

  it('opens every answer at half of Other, or 2%, with a pool of its own, 60 adds from a 60% Other', () => {
    let answers = openAddable([25, 15])
    for (let k = 0; k < 60; k++) {
      const fee = getAnswerCostFromLiquidity(1000 + 25 * k, answers.length)
      const before = toPools(answers)
      const after = split(before, fee, `n${k}`)
      expectSane(after)
      expect(prob(after[`n${k}`])).toBeCloseTo(
        newAnswerOpeningProb(prob(before.other)),
        12
      )
      expect(after[`n${k}`].pool.NO).toBeGreaterThan(fee / 4)
      answers = withSplit(answers, after, `n${k}`)
      // The first four adds halve Other, from 60% to 3.75%; the fifth opens at
      // 2% and takes Other to 1.75%; the sixth takes it to 1%, where it stays.
      if (k < 4)
        expect(answers[answers.length - 1].prob).toBeCloseTo(
          0.6 / 2 ** (k + 1),
          9
        )
    }
    expect(answers[answers.length - 1].prob).toBeCloseTo(0.01, 12)
  })

  it('keeps the new answer and the new Other in band when Other sits near its p at 1.5%', () => {
    const before: Pools = {
      a0: poolAt(0.985, 0.985, 100),
      other: poolAt(0.015, 0.0166, 100),
    }
    const after = split(before, 25)
    expectSplitKeepsPayouts(before, after, 25)
    expectListedGiveTheRest(before, after)
    expectSane(after)
  })

  it("holds a listed answer's price at p = 0.99 when adding YES alone would pass it", () => {
    // A former favourite, now at 30%, priced at p = 0.99 with a thin NO side,
    // next to an Other at 70% holding far more NO than YES.
    const before: Pools = {
      a0: poolAt(0.3, 0.99, 231),
      other: poolAt(0.7, 0.0446, 20),
    }
    const after = split(before, 25)
    expectSplitKeepsPayouts(before, after, 25)
    expectOpensFromOther(before, after)
    expectSane(after)
  })

  it('lets a listed price give a little when the fee is too small to hold it', () => {
    const before: Pools = {
      a0: poolAt(0.3, 0.99, 231),
      other: poolAt(0.7, 0.0446, 20),
    }
    const after = split(before, 1)
    expectSplitKeepsPayouts(before, after, 1)
    expectSane(after)
    expect(prob(after.a0)).toBeLessThan(prob(before.a0))
    expect(prob(after.a0)).toBeGreaterThan(prob(before.a0) * 0.99)
    expect(prob(after.new)).toBeCloseTo(
      newAnswerOpeningProb(prob(before.other)),
      12
    )
  })

  it('keeps a listed answer above 99% in band, giving its share', () => {
    for (const yes of [100, 5]) {
      const before: Pools = {
        a0: poolAt(0.995, 0.99, yes),
        other: poolAt(0.005, 0.011, 100),
      }
      const after = split(before, 25)
      expectSplitKeepsPayouts(before, after, 25)
      expectListedGiveTheRest(before, after)
      expectSane(after)
    }
  })

  it("refuses an answer it can't make room for, and says what's in the way", () => {
    // A favourite at 1 - 1e-8, priced by a sea of NO no fee could move: no
    // trade can take an answer past 99%.
    const before: Pools = {
      a0: poolAt(1 - 1e-8, 0.44, 1.2),
      other: poolAt(1e-8, 0.5, 40),
    }
    const { pools, refusal } = addAnswerToCpmmMulti2Pools(
      before,
      'other',
      'new',
      300
    )
    expect(pools).toBe(undefined)
    expect(refusal).toMatchObject({ cause: 'no-room', answerId: 'a0' })
  })

  it('tolerates rounding when a listed answer already sits at its lower p bound', () => {
    const before: Pools = {
      a: { pool: { YES: 1, NO: 4 }, p: 0.01 },
      other: { pool: { YES: 4_000_000, NO: 1_000_000 }, p: 0.99 },
    }
    const fee = 10_000
    const after = split(before, fee)
    expectSplitKeepsPayouts(before, after, fee)
    expectSane(after)
    expect(sumBy(Object.values(after), prob)).toBeCloseTo(1, 9)
    expect(after.a).toEqual(before.a)
  })

  it('opens at 2% when the listed lower bound differs from the price left by one ulp', () => {
    const before: Pools = {
      a0: {
        pool: { YES: 0.009733061358648928, NO: 1366.1110638140321 },
        p: 0.023014311599191217,
      },
      other: {
        pool: { YES: 82091989.6959784, NO: 24828.726675981437 },
        p: 0.5,
      },
    }
    const fee = 100
    const after = split(before, fee)
    expectSplitKeepsPayouts(before, after, fee)
    expectSane(after)
    expect(sumBy(Object.values(after), prob)).toBeCloseTo(1, 9)
    expect(prob(after.new)).toBeCloseTo(0.02, 9)
    expect(after.a0.p).toBe(0.01)
  })

  it('does not refuse lower-bound listed prices solely because of rounding across fee tiers', () => {
    let seed = 4124
    const rand = () => {
      seed = (seed * 16807) % 2147483647
      return seed / 2147483647
    }
    const logUniform = (lo: number, hi: number) =>
      Math.exp(Math.log(lo) + rand() * (Math.log(hi) - Math.log(lo)))
    const feeTiers = [25, 100, 1000, 10_000]
    const comparisons = feeTiers.map(() => 0)
    for (let trial = 0; trial < 600; trial++) {
      const n = 1 + Math.floor(rand() * 6)
      const room = 0.03 + 0.94 * rand()
      const weights = Array.from({ length: n }, () => 0.1 + rand())
      const total = sumBy(weights)
      const before: Pools = {}
      weights.forEach((weight, i) => {
        const q = ((1 - room) * weight) / total
        const { pool } = poolAt(q, 0.01, logUniform(1, 1e7))
        // Keep the exact boundary float, not pForProbability's round trip.
        before[`a${i}`] = { pool, p: 0.01 }
      })
      // YES >= NO leaves the listed pools and their lower-bound p unchanged.
      const otherP = trial % 2 === 0 ? 0.99 : room + (0.99 - room) * rand()
      before.other = poolAt(room, otherP, logUniform(1, 1e9))
      expect(prob(before.other)).toBeGreaterThanOrEqual(0.03)
      expect(
        1 -
          sumBy(Object.entries(before), ([id, a]) =>
            id === 'other' ? 0 : prob(a)
          )
      ).toBeGreaterThanOrEqual(0.03)
      const perturbed: Pools = Object.fromEntries(
        Object.entries(before).map(([id, a]) => [
          id,
          id === 'other' ? a : { ...a, p: 0.01 * (1 + 1e-9) },
        ])
      )
      feeTiers.forEach((fee, tier) => {
        const after = addAnswerToCpmmMulti2Pools(
          before,
          'other',
          'new',
          fee
        ).pools
        const offBoundary = addAnswerToCpmmMulti2Pools(
          perturbed,
          'other',
          'new',
          fee
        ).pools
        if (offBoundary) {
          comparisons[tier]++
          expect(after).toBeDefined()
          expectSplitKeepsPayouts(perturbed, offBoundary, fee)
          expectSane(offBoundary)
        }
        if (after) {
          expectSplitKeepsPayouts(before, after, fee)
          expectSane(after)
        }
      })
    }
    // Each fee tier must exercise the implication on at least 500 states.
    for (const checked of comparisons)
      expect(checked).toBeGreaterThanOrEqual(500)
  })

  it('keeps payouts, prices and p in band over arbitrary markets', () => {
    let seed = 7
    const rand = () => {
      seed = (seed * 16807) % 2147483647
      return seed / 2147483647
    }
    const logUniform = (lo: number, hi: number) =>
      Math.exp(Math.log(lo) + rand() * (Math.log(hi) - Math.log(lo)))
    let checked = 0
    let openedOnExtraNo = 0
    let openedShort = 0
    let openedBelowOnePercentOnAFee = 0
    let refused = 0
    for (let trial = 0; trial < 4000; trial++) {
      const n = 1 + Math.floor(rand() * 6)
      // Probabilities from a spread of shapes, down to 1e-9.
      const weights = Array.from({ length: n + 1 }, () =>
        rand() < 0.3 ? logUniform(1e-9, 1e-2) : rand()
      )
      const total = sumBy(weights)
      // Only states trades can reach: none past 99%, none a hair trigger.
      if (weights.some((w) => w / total > 0.99)) continue
      // One Other in four holds a position far bigger than any fee: YES from
      // 10,000 up to 100 million, against which the fee's worth of NO prices
      // the new answer well below its opening price, and below 1%.
      const heavyOther = rand() < 0.25
      const before: Pools = {}
      weights.forEach((w, i) => {
        const p = 0.01 + 0.98 * rand()
        before[i === n ? 'other' : `a${i}`] = poolAt(
          w / total,
          p,
          i === n && heavyOther ? logUniform(1e4, 1e8) : logUniform(0.1, 10_000)
        )
      })
      if (Object.values(before).some((a) => !(hairTrigger(a) < 1e-4))) continue
      // The fee as the market's liquidity sets it, or none.
      const liquidity = sumBy(Object.values(before), ({ pool, p }) =>
        getCpmmLiquidity(pool, p)
      )
      const fee =
        rand() < 0.2 ? 0 : getAnswerCostFromLiquidity(liquidity, n + 1)
      const { pools: after, refusal } = addAnswerToCpmmMulti2Pools(
        before,
        'other',
        'new',
        fee
      )
      if (!after) {
        // Only an Other below 2% beside listed answers that can't give.
        expect(refusal.cause).toBe('no-room')
        expect(prob(before.other)).toBeLessThan(0.02)
        refused++
        continue
      }
      expectSplitKeepsPayouts(before, after, fee)
      expectSane(after)
      // No listed price rises.
      for (const id of Object.keys(before))
        if (id !== 'other')
          expect(prob(after[id])).toBeLessThanOrEqual(
            prob(before[id]) * (1 + 1e-12)
          )
      const atTop = (p: number) => p >= MAX_CPMM_PROB * (1 - 1e-9)
      const listedIds = Object.keys(before).filter((id) => id !== 'other')
      // What Other has before the split sets the opening price.
      const openAt = newAnswerOpeningProb(
        1 - sumBy(listedIds, (id) => prob(before[id]))
      )
      // The new answer opens at half of Other, or 2%, where the pools can back
      // that, and never higher. Where it opens lower, something held it there,
      // and nothing promises it 1%:
      // - its own pool, priced as high as a p in band puts it, at 0.99, on all
      //   the NO the new Other could spare: the new Other's p is at 0.99 too,
      //   on just the NO that holds its own price, or it's down to the hair it
      //   keeps where its pool has as many YES as NO;
      // - or the listed answers, each of which gave all it could, down to its
      //   p floor.
      expect(prob(after.new)).toBeLessThanOrEqual(openAt * (1 + 1e-9))
      if (prob(after.new) < openAt * (1 - 1e-9)) {
        openedShort++
        const { YES, NO } = before.other.pool
        const mana = fee + Math.min(YES, NO)
        const feeWorth = fee > 0 ? Math.min(fee, mana / 2) : mana / 2
        const toShare = after.other.pool.NO + after.new.pool.NO - feeWorth
        const sliver = after.other.pool.NO <= toShare * 1e-11
        const heldByItsPool =
          atTop(after.new.p) && (atTop(after.other.p) || sliver)
        const heldByTheListed = listedIds.every(
          (id) => after[id].p <= MIN_CPMM_PROB * (1 + 1e-9)
        )
        expect(heldByItsPool || heldByTheListed).toBe(true)
        if (prob(after.new) < MIN_CPMM_PROB && fee > 0)
          openedBelowOnePercentOnAFee++
      } else if (atTop(after.new.p)) openedOnExtraNo++
      // With room in Other and nothing to fold into the listed answers, only
      // Other's pool is split.
      if (
        prob(before.other) >= 0.03 + 1e-9 &&
        before.other.pool.YES >= before.other.pool.NO &&
        after.other.p > MIN_CPMM_PROB &&
        after.other.p < MAX_CPMM_PROB
      )
        for (const id of Object.keys(before))
          if (id !== 'other') expect(after[id]).toEqual(before[id])
      checked++
    }
    expect(checked).toBeGreaterThan(2000)
    expect(openedOnExtraNo).toBeGreaterThan(0)
    // An Other near 0% that holds a heavy position comes up short, fee or no
    // fee, and often of 1% too.
    expect(openedShort).toBeGreaterThan(20)
    expect(openedShort).toBeLessThan(checked / 5)
    expect(openedBelowOnePercentOnAFee).toBeGreaterThan(10)
    expect(refused).toBeLessThan(checked / 100)
  })

  it("opens below 1% where the fee and Other's NO can't price the new answer any higher", () => {
    // Other at 0.000001% holds Ṁ10,000,000 of YES against Ṁ9.9 of NO. At a p
    // of 0.99 a pool is priced by a sliver of its NO: 2% takes Ṁ206 of NO for
    // every Ṁ1,000,000 of YES, Ṁ2,062 here, and the Ṁ25 fee and Other's NO are
    // Ṁ34.9 together. The new Other keeps the Ṁ0.001 that holds its own price
    // and the new answer opens on the rest: 0.0345%, the highest price these
    // pools can back. Nothing is lost: every outcome pays what it did plus
    // the fee, and the answer trades up from there like any other.
    const other = { pool: { YES: 10_000_000, NO: 9.900000099 }, p: 0.01 }
    expect(prob(other)).toBeCloseTo(1e-8, 15)
    const fixture: Pools = {
      a0: poolAt(0.6, 0.5, 3000),
      a1: poolAt(0.4 - prob(other), 0.5, 2000),
      other,
    }
    const answers = openAddable([60, 39]).map((a) => ({
      ...a,
      poolYes: fixture[a.id].pool.YES,
      poolNo: fixture[a.id].pool.NO,
      p: fixture[a.id].p,
      prob: prob(fixture[a.id]),
    }))
    const before = toPools(answers)
    const fee = 25
    const after = split(before, fee)
    expect(prob(after.new)).toBeCloseTo(0.0003453798089, 12)
    expect(prob(after.new)).toBeLessThan(MIN_CPMM_PROB)
    // Its pool holds the fee and all of Other's NO but that sliver, at the
    // highest p in band.
    expect(after.new.p).toBe(MAX_CPMM_PROB)
    expect(after.new.pool.NO + after.other.pool.NO).toBeCloseTo(
      fee + other.pool.NO,
      9
    )
    expect(after.other.pool.NO).toBeLessThan(0.002)
    // Conserved in every outcome, summing to one, every p in [0.01, 0.99].
    expectSplitKeepsPayouts(before, after, fee)
    expect(sumBy(Object.values(after), prob)).toBeCloseTo(1, 12)
    for (const { p } of Object.values(after)) {
      expect(p).toBeGreaterThanOrEqual(MIN_CPMM_PROB)
      expect(p).toBeLessThanOrEqual(MAX_CPMM_PROB)
    }
    expectSane(after)
    // Other keeps its price, and the listed answers give the 0.0345% between
    // them, each the same share of its price.
    expect(prob(after.other)).toBeCloseTo(prob(other), 15)
    for (const id of ['a0', 'a1'])
      expect(prob(after[id]) / prob(before[id])).toBeCloseTo(
        (1 - prob(after.new) - prob(other)) / (1 - prob(other)),
        12
      )

    // It still trades: a buy moves it up, and no pool drains.
    const added = withSplit(answers, after)
    const i = added.findIndex((a) => a.id === 'new')
    for (const amount of [1, 100, 10_000]) {
      const traded = trade(added, i, 'YES', amount)
      for (const a of traded)
        expect(isDrainedPool({ YES: a.poolYes, NO: a.poolNo })).toBe(false)
      expect(traded[i].prob).toBeGreaterThan(added[i].prob)
    }
  })

  it('never opens above the price Other had before the split, one trade after creation', () => {
    // A Ṁ1,000 market opened at 99% and 1% Other. Ṁ10 of NO on the listed
    // answer takes Other to 2.66%, with more NO than YES in its pool, which
    // the split folds into the listed answer as YES. Its p can't hold its
    // price on that, so it gives some. Opening the new answer at half of the
    // room that left, as the split once did, opened it at 2.13%; its opening
    // price is 2%, from Other before the split, and the new Other takes the
    // rest.
    const answers = trade(openAddable([99]), 0, 'NO', 10)
    const before = toPools(answers)
    const otherWas = prob(before.other)
    expect(otherWas).toBeCloseTo(0.02659474736, 9)
    expect(before.other.pool.NO).toBeGreaterThan(before.other.pool.YES)
    const after = split(before, 100)
    expectSplitKeepsPayouts(before, after, 100)
    expectSane(after)
    expect(prob(after.new)).toBeLessThanOrEqual(
      newAnswerOpeningProb(otherWas) * (1 + 1e-12)
    )
    expect(prob(after.new)).toBeCloseTo(0.02, 12)
    expect(prob(after.a0)).toBeLessThanOrEqual(prob(before.a0))
  })

  it('opens at 2% on NO from the new Other where the fee alone would not price it', () => {
    // Other at 0.02% holds 5,000 times the YES of its NO. A p of 0.99 prices
    // the new answer at 2% on about Ṁ103 of NO, four times the Ṁ25 fee, which
    // the new Other spares: holding 0.02% at p 0.99 takes it about Ṁ1.
    const before: Pools = {
      a0: poolAt(0.6, 0.5, 3000),
      a1: poolAt(0.3998, 0.5, 2000),
      other: { pool: { YES: 500_000, NO: 100 }, p: 0.5 },
    }
    const after = split(before, 25)
    expectSplitKeepsPayouts(before, after, 25)
    expectSane(after)
    expect(prob(after.new)).toBeCloseTo(NEW_ANSWER_PROB, 12)
    expect(after.new.p).toBeLessThanOrEqual(MAX_CPMM_PROB)
    expect(after.new.pool.NO).toBeGreaterThan(100)
    expect(after.other.pool.NO).toBeGreaterThan(1)
    // The new Other keeps what the listed answers left it, and they give the 2%.
    const room = 1 - prob(before.a0) - prob(before.a1)
    expect(prob(after.other)).toBeCloseTo(room, 12)
    for (const id of ['a0', 'a1'])
      expect(prob(after[id]) / prob(before[id])).toBeCloseTo(
        (1 - NEW_ANSWER_PROB - room) / (1 - room),
        9
      )
  })

  it('opens as near 2% as the mana allows where the fee and Other cannot price it', () => {
    // Other at 0.01% holds 10,000 times the YES of its NO: 2% takes about
    // Ṁ206 of NO at p 0.99, and the fee and Other's NO are Ṁ200 together.
    // The new Other keeps the Ṁ1 that holds its price and the new answer
    // opens on the rest, just under 2%. For no fee it has Ṁ100, and opens
    // below 1%. The opening is as high as the pools can back, whatever that
    // comes to: the next test's opens at 0.03% on a Ṁ25 fee.
    const listed: Pools = {
      a0: poolAt(0.6, 0.5, 3000),
      a1: poolAt(0.3999, 0.5, 2000),
    }
    const other = { pool: { YES: 1_000_000, NO: 100 }, p: 0.5 }
    for (const [fee, atLeast] of [
      [100, 0.019],
      [0, 0.0095],
    ]) {
      const before: Pools = { ...listed, other }
      const after = split(before, fee)
      expectSplitKeepsPayouts(before, after, fee)
      expectSane(after)
      expect(prob(after.new)).toBeGreaterThan(atLeast)
      expect(prob(after.new)).toBeLessThan(NEW_ANSWER_PROB)
      expect(after.new.p).toBe(MAX_CPMM_PROB)
      expect(after.other.p).toBeCloseTo(MAX_CPMM_PROB, 9)
      expect(prob(after.other)).toBeCloseTo(
        1 - prob(before.a0) - prob(before.a1),
        12
      )
    }
  })

  it('takes the NO the opening needs above 2% too', () => {
    // The extra-NO path fires wherever Other's YES beyond its NO is above
    // 99(1 - q)/q - 1 times the new answer's NO share for an opening at q:
    // 4,850 times at 2%, but 98 times at a 50% opening. Other at
    // 50% on p 0.99 holds 98 times the YES of its NO; split beside a 50%
    // answer for Ṁ25, the new answer opens at 25%, half of Other, on NO moved
    // from the new Other's share, where the fee alone priced it at 2.5%.
    const before: Pools = {
      a0: poolAt(0.5, 0.5, 3000),
      other: { pool: { YES: 99_000, NO: 1000 }, p: 0.99 },
    }
    const after = split(before, 25)
    expectSplitKeepsPayouts(before, after, 25)
    expectSane(after)
    expect(prob(after.new)).toBeCloseTo(newAnswerOpeningProb(0.5), 12)
    expect(after.new.p).toBeLessThanOrEqual(MAX_CPMM_PROB)
    expect(after.new.pool.NO).toBeGreaterThan(25)
    expect(after.other.p).toBeLessThan(MAX_CPMM_PROB)
    expect(prob(after.other)).toBeCloseTo(0.25, 12)
    expect(prob(after.a0)).toBeCloseTo(0.5, 12)
  })
})

describe('addCpmmMultiLiquidityAnswersSumToOneV2', () => {
  // What the add did before it checked the band ahead of creation's solve:
  // the merge of creation's shape where every answer is in band and the merge
  // leaves each sane with its p in band, else the per-answer adds, in the
  // same operations in the same order, so the results are the same floats.
  const reference = (before: Pools, amount: number) => {
    const ids = Object.keys(before)
    const probs = ids.map((id) => prob(before[id]))
    const delta = cpmmMulti2SumToOneCreationPools(probs, amount)
    const merged = Object.fromEntries(
      ids.map((id, i) => {
        const { pool } = before[id]
        const newPool = {
          YES: pool.YES + delta[i].poolYes,
          NO: pool.NO + delta[i].poolNo,
        }
        const newP = pForProbability(newPool, probs[i])
        const liquidity =
          getCpmmLiquidity(newPool, newP) - getCpmmLiquidity(pool, newP)
        return [id, { pool: newPool, p: newP, liquidity }]
      })
    )
    const inBand = (id: string) =>
      isDeepenable(probs[ids.indexOf(id)]) &&
      ((merged[id].p >= MIN_CPMM_PROB && merged[id].p <= MAX_CPMM_PROB) ||
        Math.abs(merged[id].p - 0.5) <= Math.abs(before[id].p - 0.5))
    const sane = (id: string) =>
      merged[id].pool.YES > 0 &&
      merged[id].pool.NO > 0 &&
      merged[id].p > 1e-9 &&
      merged[id].p < 1 - 1e-9
    if (ids.every((id) => sane(id) && inBand(id))) return merged
    const deepenable = ids.filter((id) => isDeepenable(prob(before[id])))
    const depth = (id: string) => {
      const q = probs[ids.indexOf(id)]
      return Math.sqrt(q * (1 - q))
    }
    const totalDepth = sumBy(deepenable, depth)
    return Object.fromEntries(
      ids.map((id) => {
        const { pool, p } = before[id]
        if (!deepenable.includes(id)) return [id, { pool, p, liquidity: 0 }]
        const share = (amount * depth(id)) / totalDepth
        const { newPool, newP } = addCpmmLiquidity(pool, p, share)
        const liquidity =
          getCpmmLiquidity(newPool, newP) - getCpmmLiquidity(pool, newP)
        return [id, { pool: newPool, p: newP, liquidity }]
      })
    )
  }
  const isDeepenable = (q: number) => q >= MIN_CPMM_PROB && q <= MAX_CPMM_PROB
  const fromCreation = (q: number[], ante: number): Pools =>
    Object.fromEntries(
      cpmmMulti2SumToOnePools(q, ante).map((x, i) => [
        `a${i}`,
        { pool: { YES: x.poolYes, NO: x.poolNo }, p: x.p },
      ])
    )

  it('gives the same floats as before it checked the band ahead of the solve', () => {
    const states: Pools[] = [
      // An answer ground down to 1e-7, and one bought past 99%.
      {
        a0: poolAt(0.6, 0.6, 500),
        a1: poolAt(0.4 - 1e-7, 0.4, 500),
        a2: poolAt(1e-7, 0.98, 800),
      },
      {
        a0: poolAt(0.995, 0.9, 1200),
        a1: poolAt(0.003, 0.2, 300),
        a2: poolAt(0.002, 0.3, 250),
      },
      // Every answer in band: the grid's skewed and extreme sets, as opened
      // and after a trade, and a market whose Other was split.
      fromCreation([0.55, 0.3, 0.15], 500),
      fromCreation([0.4, 0.25, 0.18, 0.1, 0.07], 1000),
      fromCreation([0.8, 0.1, 0.05, 0.03, 0.02], 1000),
      toPools(trade(openAddable([30, 20, 10, 5]), 0, 'YES', 200)),
      split(toPools(openAddable([30, 20, 10, 5])), 100),
    ]
    for (const before of states)
      for (const amount of [10, 100, 2500])
        expect(addCpmmMultiLiquidityAnswersSumToOneV2(before, amount)).toEqual(
          reference(before, amount)
        )
  })

  it("runs creation's solve only where every answer is in band", () => {
    // The solve takes some 75ms at 50 answers. With an answer outside the
    // band the per-answer adds replace whatever it returns, so it isn't run.
    let solves = 0
    const counted = (q: number[], ante: number) => {
      solves++
      return cpmmMulti2SumToOneCreationPools(q, ante)
    }
    const outside: Pools = {
      a0: poolAt(0.6, 0.6, 500),
      a1: poolAt(0.4 - 1e-7, 0.4, 500),
      a2: poolAt(1e-7, 0.98, 800),
    }
    const inBand = fromCreation([0.55, 0.3, 0.15], 500)
    expect(
      addCpmmMultiLiquidityAnswersSumToOneV2(outside, 100, counted)
    ).toEqual(reference(outside, 100))
    expect(solves).toBe(0)
    expect(
      addCpmmMultiLiquidityAnswersSumToOneV2(inBand, 100, counted)
    ).toEqual(reference(inBand, 100))
    expect(solves).toBe(1)
  })

  it('leaves an answer outside 1%-99% as it is', () => {
    const before: Pools = {
      a0: poolAt(0.6, 0.6, 500),
      a1: poolAt(0.4 - 1e-7, 0.4, 500),
      // Opened a favourite, since ground down to 1e-7.
      a2: poolAt(1e-7, 0.98, 800),
    }
    const after = addCpmmMultiLiquidityAnswersSumToOneV2(before, 100)
    expect(after.a2.pool).toEqual(before.a2.pool)
    expect(after.a2.p).toBe(before.a2.p)
    for (const id of ['a0', 'a1'])
      expect(prob(after[id]) / prob(before[id])).toBeCloseTo(1, 12)
    for (const id of Object.keys(before))
      expect(poolPayout(after, id)).toBeCloseTo(poolPayout(before, id) + 100, 6)
    expectSane(after)
  })
})
