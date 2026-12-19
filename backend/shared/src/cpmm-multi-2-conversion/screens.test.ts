// The screens a market passes before it converts to cpmm-multi-2, and the
// check that converting changed nothing. No database.
import { Answer } from 'common/answer'
import * as cpmm from 'common/calculate-cpmm'
import {
  getCpmmProbability,
  getInitialAnswerPools,
} from 'common/calculate-cpmm'
import * as payoutsFixed from 'common/payouts-fixed'
import { getMultiFixedPayouts } from 'common/payouts-fixed'
import { exactDecimalSum } from 'common/util/math'
import { range, sum } from 'lodash'
import {
  checkConservation,
  CONVERSION_MAX_ANSWERS,
  CONVERSION_MAX_POOL_SIDE,
  CONVERSION_MIN_ANSWER_PROB,
  CONVERSION_PROBE_AMOUNT,
  CONVERSION_SMALL_PROBE_AMOUNT,
  CONVERSION_REFUSALS,
  ConversionMarketState,
  ConversionRefusalCode,
  isAlreadyCpmmMulti2,
  liquidityProbeAmounts,
  maxProviderShortfall,
  nonFiniteAmounts,
  screenMarket,
  probeCpmmMulti2LiquidityAdd,
  resolutionPayoutIfWins,
  screenMarketForConversion,
  takeConversionSnapshot,
} from './screens'

const NOW = Date.parse('2026-11-29T00:00:00Z')
const DAY = 24 * 60 * 60 * 1000

// Answers as cpmm-multi-1 seeds them at these probabilities: every p at 0.5.
const answersAt = (probs: number[], ante = 1000): Answer[] =>
  getInitialAnswerPools(probs, ante, true).map((pool, index) => ({
    id: `answer${index}`,
    index,
    contractId: 'market',
    userId: 'creator',
    text: `Answer ${index}`,
    createdTime: NOW - 30 * DAY,
    poolYes: pool.YES,
    poolNo: pool.NO,
    p: 0.5,
    prob: getCpmmProbability(pool, 0.5),
    totalLiquidity: ante / probs.length,
    subsidyPool: 0,
    volume: 0,
    probChanges: { day: 0, week: 0, month: 0 },
  }))

// An open cpmm-multi-1 market that converts.
const market = (
  overrides: Partial<ConversionMarketState> = {}
): ConversionMarketState => ({
  id: 'market',
  slug: 'a-market',
  question: 'A market?',
  creatorUsername: 'creator',
  visibility: 'public',
  mechanism: 'cpmm-multi-1',
  dataMechanism: 'cpmm-multi-1',
  outcomeType: 'MULTIPLE_CHOICE',
  token: 'MANA',
  siblingContractId: undefined,
  deleted: false,
  resolved: false,
  closeTime: NOW + 30 * DAY,
  shouldAnswersSumToOne: true,
  addAnswersMode: 'DISABLED',
  subsidyPool: 0,
  hasSubsidyPool: true,
  totalLiquidity: 1000,
  uniqueBettorCount: 12,
  lastBetTime: NOW - DAY,
  answers: answersAt([0.5, 0.3, 0.2]),
  answersWithNullBalances: [],
  // The cached copy of the answers exists, and names none that isn't live.
  cachedAnswerIds: [],
  cachedAnswersMalformed: false,
  liquidities: [
    {
      id: 'ante',
      userId: 'creator',
      contractId: 'market',
      createdTime: NOW - 30 * DAY,
      amount: 1000,
      isAnte: true,
    },
  ],
  restingOrders: 0,
  expiredRestingOrders: 0,
  readAt: NOW,
  ...overrides,
})

const withAnswer = (index: number, change: Partial<Answer>) => {
  const state = market()
  state.answers[index] = { ...state.answers[index], ...change }
  return state
}

const codes = (state: ConversionMarketState, now = NOW) =>
  screenMarketForConversion(state, now).map((r) => r.code)

describe('a market that converts', () => {
  it('passes every screen', () => {
    expect(screenMarketForConversion(market(), NOW)).toEqual([])
  })

  it('passes with no close time', () => {
    expect(codes(market({ closeTime: undefined }))).toEqual([])
  })

  it(`passes with ${CONVERSION_MAX_ANSWERS} answers, and with an answer exactly at the lowest probability taken`, () => {
    const n = CONVERSION_MAX_ANSWERS
    expect(
      codes(market({ answers: answersAt(range(n).map(() => 1 / n)) }))
    ).toEqual([])
    const low = CONVERSION_MIN_ANSWER_PROB
    const state = market({ answers: answersAt([0.6, 0.4 - low, low]) })
    // Its pool prices it a rounding error either side of the bound.
    expect(
      Math.abs(
        getCpmmProbability(
          { YES: state.answers[2].poolYes, NO: state.answers[2].poolNo },
          0.5
        ) - low
      )
    ).toBeLessThan(1e-15)
    expect(
      codes(market({ answers: answersAt([0.6, 0.4 - 2 * low, 2 * low]) }))
    ).toEqual([])
  })

  it('passes with an answer priced at exactly the lowest probability taken', () => {
    const answers = answersAt([0.5, 0.4999, 0.0001])
    answers[2] = { ...answers[2], poolYes: 9999, poolNo: 1, prob: 0.0001 }
    expect(
      getCpmmProbability(
        { YES: answers[2].poolYes, NO: answers[2].poolNo },
        0.5
      )
    ).toBe(CONVERSION_MIN_ANSWER_PROB)
    expect(codes(market({ answers }))).toEqual([])
    // A hair below it is refused.
    answers[2] = { ...answers[2], poolYes: 9999.000001 }
    expect(codes(market({ answers }))).toContain('answer_prob_out_of_range')
  })

  it('passes a market whose answers can be added and which has one Other', () => {
    const answers = answersAt([0.5, 0.3, 0.2])
    answers[2] = { ...answers[2], isOther: true }
    expect(
      codes(
        market({
          addAnswersMode: 'ANYONE',
          answers,
          cachedAnswerIds: ['answer0', 'answer1', 'answer2'],
        })
      )
    ).toEqual([])
  })

  it('passes with liquidity pending, and with an answer outside 1%-99% while another is inside', () => {
    expect(codes(market({ subsidyPool: 250.5 }))).toEqual([])
    expect(codes(market({ answers: answersAt([0.5, 0.495, 0.005]) }))).toEqual(
      []
    )
  })

  it('is not taken for one already converted', () => {
    expect(isAlreadyCpmmMulti2(market())).toBe(false)
    expect(
      isAlreadyCpmmMulti2(
        market({ mechanism: 'cpmm-multi-2', dataMechanism: 'cpmm-multi-2' })
      )
    ).toBe(true)
    // The column and the data disagree: not converted, and refused.
    const torn = market({ dataMechanism: 'cpmm-multi-2' })
    expect(isAlreadyCpmmMulti2(torn)).toBe(false)
    expect(codes(torn)).toEqual(['mechanism_mismatch'])
  })
})

// Each screen, with a market that fails it and (where one failure doesn't
// imply another) only it.
const REFUSED: [
  ConversionRefusalCode,
  string,
  ConversionMarketState,
  ConversionRefusalCode[]
][] = [
  [
    'mechanism_mismatch',
    'the data says another mechanism than the column',
    market({ dataMechanism: 'cpmm-1' }),
    ['mechanism_mismatch'],
  ],
  [
    'numeric_or_date',
    'a numeric market',
    market({ outcomeType: 'NUMBER' }),
    ['numeric_or_date'],
  ],
  [
    'numeric_or_date',
    'a date market',
    market({ outcomeType: 'DATE' }),
    ['numeric_or_date'],
  ],
  [
    'numeric_or_date',
    'a multi-numeric market',
    market({ outcomeType: 'MULTI_NUMERIC' }),
    ['numeric_or_date'],
  ],
  [
    'not_multiple_choice',
    'a binary market',
    market({
      outcomeType: 'BINARY',
      mechanism: 'cpmm-1',
      dataMechanism: 'cpmm-1',
      answers: [],
    }),
    ['not_multiple_choice', 'not_cpmm_multi_1'],
  ],
  [
    'not_cpmm_multi_1',
    'a multiple choice market of another mechanism',
    market({ mechanism: 'dpm-2', dataMechanism: 'dpm-2' }),
    ['not_cpmm_multi_1'],
  ],
  ['deleted', 'a deleted market', market({ deleted: true }), ['deleted']],
  ['resolved', 'a resolved market', market({ resolved: true }), ['resolved']],
  [
    'closed',
    'a market closed a moment ago',
    market({ closeTime: NOW - 1 }),
    ['closed'],
  ],
  [
    'closed',
    'a market closing this millisecond',
    market({ closeTime: NOW }),
    ['closed'],
  ],
  ['not_mana', 'a sweepstakes market', market({ token: 'CASH' }), ['not_mana']],
  [
    'has_sweepstakes_twin',
    'a mana market with a sweepstakes twin',
    market({ siblingContractId: 'cash-twin' }),
    ['has_sweepstakes_twin'],
  ],
  [
    'not_sum_to_one',
    'independent answers',
    market({ shouldAnswersSumToOne: false }),
    ['not_sum_to_one'],
  ],
  [
    'too_few_answers',
    'one answer',
    market({ answers: answersAt([0.5]) }),
    // One answer at 50% doesn't sum to one either.
    ['too_few_answers', 'probabilities_do_not_sum_to_one'],
  ],
  [
    'too_many_answers',
    `${CONVERSION_MAX_ANSWERS + 1} answers`,
    market({
      answers: answersAt(
        range(CONVERSION_MAX_ANSWERS + 1).map(
          () => 1 / (CONVERSION_MAX_ANSWERS + 1)
        )
      ),
    }),
    ['too_many_answers'],
  ],
  [
    'answer_resolved',
    'an answer resolved NO',
    withAnswer(2, { resolution: 'NO', resolutionTime: NOW - DAY }),
    ['answer_resolved'],
  ],
  [
    'answer_resolved',
    'an answer with a resolution time and no resolution',
    withAnswer(2, { resolutionTime: NOW - DAY }),
    ['answer_resolved'],
  ],
  [
    'pool_not_positive',
    'an empty pool side',
    withAnswer(1, { poolNo: 0 }),
    ['pool_not_positive'],
  ],
  [
    'pool_not_positive',
    'a negative pool side',
    withAnswer(1, { poolYes: -5 }),
    ['pool_not_positive'],
  ],
  [
    'pool_not_positive',
    'a pool side that is not a number',
    withAnswer(1, { poolYes: NaN }),
    ['pool_not_positive'],
  ],
  [
    'pool_not_positive',
    'an infinite pool side',
    withAnswer(1, { poolNo: Infinity }),
    ['pool_not_positive'],
  ],
  [
    'pool_not_positive',
    'a pool side missing from the row',
    withAnswer(1, { poolNo: null as unknown as number }),
    ['pool_not_positive'],
  ],
  [
    'answer_p_not_half',
    'an answer whose row holds p = 0.6',
    withAnswer(0, { p: 0.6 }),
    // cpmm-multi-2 would price it at its p.
    ['answer_p_not_half', 'price_would_change'],
  ],
  [
    'price_would_change',
    'an answer whose row holds p = 0.5000001',
    withAnswer(0, { p: 0.5000001 }),
    ['answer_p_not_half', 'price_would_change'],
  ],
  [
    'answer_prob_out_of_range',
    'an answer at half the lowest probability taken',
    market({
      answers: answersAt([
        0.6,
        0.4 - CONVERSION_MIN_ANSWER_PROB / 2,
        CONVERSION_MIN_ANSWER_PROB / 2,
      ]),
    }),
    ['answer_prob_out_of_range'],
  ],
  [
    'answer_prob_out_of_range',
    'an answer above one minus the lowest probability taken',
    market({
      answers: answersAt([
        1 - CONVERSION_MIN_ANSWER_PROB / 2,
        CONVERSION_MIN_ANSWER_PROB / 2,
      ]),
    }),
    ['answer_prob_out_of_range'],
  ],
  [
    'probabilities_do_not_sum_to_one',
    'probabilities summing to 1.00001',
    (() => {
      const state = market()
      const [a] = answersAt([0.50001, 0.29999, 0.2])
      state.answers[0] = { ...state.answers[0], ...a }
      return state
    })(),
    ['probabilities_do_not_sum_to_one'],
  ],
  [
    'stored_prob_mismatch',
    'an answer whose stored probability is not its pool price',
    withAnswer(1, { prob: 0.31 }),
    ['stored_prob_mismatch'],
  ],
  [
    'subsidy_pool_missing',
    'no pending liquidity recorded at all',
    market({ hasSubsidyPool: false }),
    ['subsidy_pool_missing'],
  ],
  [
    'subsidy_not_finite',
    'pending liquidity that is not a number',
    market({ subsidyPool: NaN }),
    ['subsidy_not_finite', 'payout_not_finite'],
  ],
  [
    'subsidy_not_finite',
    'negative pending liquidity',
    market({ subsidyPool: -1 }),
    ['subsidy_not_finite'],
  ],
  [
    'subsidy_not_finite',
    "an answer's pending liquidity that is not a number",
    withAnswer(0, { subsidyPool: NaN }),
    ['subsidy_not_finite', 'payout_not_finite'],
  ],
  [
    'resting_orders',
    'one resting limit order',
    market({ restingOrders: 1 }),
    ['resting_orders'],
  ],
  [
    'resting_orders',
    'a limit order that has expired and not been cancelled yet',
    market({ restingOrders: 1, expiredRestingOrders: 1 }),
    ['resting_orders'],
  ],
  [
    'no_answer_takes_liquidity',
    'both answers outside 1%-99%',
    market({ answers: answersAt([0.995, 0.005]) }),
    ['no_answer_takes_liquidity'],
  ],
  [
    'answer_balance_missing',
    'an answer whose subsidy_pool or total_liquidity is null',
    market({ answersWithNullBalances: ['1 (answer1)'] }),
    ['answer_balance_missing'],
  ],
  [
    'answers_cache_missing',
    'a market whose data has no answers array',
    market({ cachedAnswerIds: undefined }),
    ['answers_cache_missing'],
  ],
  [
    'answers_cache_stale',
    'a cached answer that is not among the live ones',
    market({ cachedAnswerIds: ['answer0', 'gone'] }),
    ['answers_cache_stale'],
  ],
  [
    'other_answer_required',
    'answers can be added and there is no Other',
    market({ addAnswersMode: 'ANYONE' }),
    ['other_answer_required'],
  ],
  [
    'other_answer_required',
    'only the creator can add answers and there are two Others',
    market({
      addAnswersMode: 'ONLY_CREATOR',
      answers: answersAt([0.5, 0.3, 0.2]).map((a, i) => ({
        ...a,
        isOther: i > 0,
      })),
    }),
    ['other_answer_required'],
  ],
  [
    'no_liquidity_providers',
    'no liquidity provisions on record',
    market({ liquidities: [] }),
    ['no_liquidity_providers'],
  ],
  [
    'liquidity_weights_unsound',
    'a provision whose amount is not a number',
    market({
      liquidities: [
        {
          id: 'ante',
          userId: 'creator',
          contractId: 'market',
          createdTime: 0,
          amount: NaN,
        },
      ],
    }),
    ['liquidity_weights_unsound'],
  ],
  [
    'payout_not_finite',
    'two answers pending amounts that are finite but sum to infinity',
    (() => {
      const state = market()
      state.answers[0] = { ...state.answers[0], subsidyPool: 1e308 }
      state.answers[1] = { ...state.answers[1], subsidyPool: 1e308 }
      return state
    })(),
    ['payout_not_finite', 'answer_pending_liquidity'],
  ],
  [
    'pool_too_deep',
    '2^51 a side',
    market({
      answers: answersAt([0.5, 0.5]).map((a) => ({
        ...a,
        poolYes: 2 ** 51,
        poolNo: 2 ** 51,
        prob: 0.5,
      })),
      subsidyPool: 2,
    }),
    ['pool_too_deep'],
  ],
  [
    'pending_liquidity_dust',
    'Ṁ1.1e-7 pending on the market',
    market({ subsidyPool: 1.1e-7 }),
    ['pending_liquidity_dust'],
  ],
  [
    'answer_pending_liquidity',
    'Ṁ1.1e-7 pending on one answer',
    withAnswer(1, { subsidyPool: 1.1e-7 }),
    ['answer_pending_liquidity'],
  ],
  [
    'answers_cache_malformed',
    'a cached answer whose id is not a string',
    market({ cachedAnswersMalformed: true }),
    ['answers_cache_malformed'],
  ],
  [
    'pending_liquidity_too_large',
    '2^52 pending beside pools of Ṁ100 a side',
    market({
      answers: answersAt([0.5, 0.5]).map((a) => ({
        ...a,
        poolYes: 100,
        poolNo: 100,
        prob: 0.5,
      })),
      subsidyPool: 2 ** 52,
    }),
    ['pending_liquidity_too_large'],
  ],
]

// The reviewer's case: when 0.25 / 0.75 wins the pools pay 6 / 2; at 50/50,
// 4. Twenty providers of 0.02% each have Ṁ0.0012 due if the first wins,
// Ṁ0.0004 if the second does and Ṁ0.0008 at 50/50. Before #4415,
// resolution paid no share under Ṁ0.001, which left Ṁ0.016 unpaid at 50/50
// though no single winner left more than Ṁ0.008, and the screen refused it.
// Resolution now pays every share, and the screen passes it.
const twentySmallProviders = () =>
  market({
    answers: answersAt([0.25, 0.75]).map((a, i) => ({
      ...a,
      poolYes: [3, 1][i],
      poolNo: [1, 3][i],
      prob: [0.25, 0.75][i],
    })),
    liquidities: [
      {
        id: 'big',
        userId: 'big',
        contractId: 'market',
        createdTime: 0,
        amount: 996,
      },
      ...range(20).map((n) => ({
        id: `small${n}`,
        userId: `small${n}`,
        contractId: 'market',
        createdTime: n + 1,
        amount: 0.2,
      })),
    ],
  })

// What resolution pays a market's providers in all, by its own payout
// function, for these resolution weights.
const paidInAll = (
  state: ConversionMarketState,
  resolutions: { [id: string]: number }
) =>
  sum(
    getMultiFixedPayouts(
      state.answers,
      resolutions,
      [],
      state.liquidities,
      state.subsidyPool
    ).liquidityPayouts.map((p) => p.payout)
  )

// What the screen bounds the shortfall by, from the market's snapshot.
const shortfallOf = (state: ConversionMarketState) => {
  const snapshot = takeConversionSnapshot(
    state.answers,
    state.subsidyPool,
    'before-converting',
    state.liquidities
  )
  return maxProviderShortfall(
    state.answers.map((a) => snapshot.payoutIfWins[a.id]),
    state.answers.map((a) => snapshot.providersPaidIfWins[a.id])
  )
}

// 2,000 providers of Ṁ1 each, beside pools of Ṁ0.5 a side: each is due
// Ṁ0.0005 whichever answer wins.
const twoThousandTinyProviders = () =>
  market({
    answers: answersAt([0.5, 0.5]).map((a) => ({
      ...a,
      poolYes: 0.5,
      poolNo: 0.5,
      prob: 0.5,
    })),
    liquidities: range(2000).map((n) => ({
      id: `lp${n}`,
      userId: `lp${n}`,
      contractId: 'market',
      createdTime: n,
      amount: 1,
    })),
  })

describe('wave 2: a market with resting limit orders', () => {
  it.each([
    ['one resting limit order', market({ restingOrders: 1 })],
    [
      'a limit order that has expired and not been cancelled yet',
      market({ restingOrders: 1, expiredRestingOrders: 1 }),
    ],
    ['200 resting limit orders', market({ restingOrders: 200 })],
  ])('passes with --allow-resting-orders: %s', (_what, state) => {
    expect(codes(state)).toEqual(['resting_orders'])
    expect(
      screenMarketForConversion(state, NOW, { allowRestingOrders: true })
    ).toEqual([])
    // It reaches the liquidity check as wave 1 does.
    expect(
      screenMarket(state, NOW, { allowRestingOrders: true }).liquidityProbes
    ).toEqual(screenMarket(market(), NOW).liquidityProbes)
  })

  it.each(
    REFUSED.filter(([code]) => code !== 'resting_orders').map(
      ([code, what, state, expected]) =>
        [
          code,
          what,
          state,
          expected.filter((c) => c !== 'resting_orders'),
        ] as const
    )
  )(
    'is refused with --allow-resting-orders for everything else (%s: %s)',
    (_code, _what, state, expected) => {
      expect(
        screenMarketForConversion(state, NOW, { allowRestingOrders: true })
          .map((r) => r.code)
          .sort()
      ).toEqual([...expected].sort())
    }
  )
})

describe('what resolution could leave the providers unpaid', () => {
  it('is nothing, over splits too, now that every share is paid however small', () => {
    const state = twentySmallProviders()
    // Resolution's own payouts. Before #4415 it paid no provider a share
    // under Ṁ0.001, so these single winners left up to 0.008 unpaid and a
    // 50/50 split 0.016.
    expect(Math.abs(6 - paidInAll(state, { answer0: 1 }))).toBeLessThan(1e-9)
    expect(Math.abs(2 - paidInAll(state, { answer1: 1 }))).toBeLessThan(1e-9)
    expect(
      Math.abs(4 - paidInAll(state, { answer0: 0.5, answer1: 0.5 }))
    ).toBeLessThan(1e-9)
    expect(shortfallOf(state)).toBeLessThan(1e-9)
    expect(codes(state)).toEqual([])
  })

  it('passes 2,000 providers each due less than Ṁ0.001, which the old cutoff left unpaid', () => {
    const state = twoThousandTinyProviders()
    expect(Math.abs(1 - paidInAll(state, { answer0: 1 }))).toBeLessThan(1e-9)
    expect(shortfallOf(state)).toBeLessThan(1e-9)
    expect(codes(state)).toEqual([])
  })

  it('passes a market whose providers are paid in every resolution', () => {
    const state = market({
      liquidities: range(5).map((n) => ({
        id: `lp${n}`,
        userId: `lp${n}`,
        contractId: 'market',
        createdTime: n,
        amount: 200,
      })),
    })
    expect(codes(state)).toEqual([])
    expect(shortfallOf(state)).toBeLessThan(1e-9)
  })

  it("bounds a split by its worst single winner, as each provider's payout is linear in the weights", () => {
    const state = twentySmallProviders()
    const owed = (r: { [id: string]: number }) =>
      sum(
        state.answers.map(
          (a) => (r[a.id] ?? 0) * a.poolYes + (1 - (r[a.id] ?? 0)) * a.poolNo
        )
      )
    for (const weight of [0, 0.1, 0.25, 0.5, 0.9, 1]) {
      const r = { answer0: weight, answer1: 1 - weight }
      expect(owed(r) - paidInAll(state, r)).toBeLessThanOrEqual(
        shortfallOf(state) + 1e-9
      )
    }
  })

  it('is the worst single winner, measured with what resolution actually pays', () => {
    expect(maxProviderShortfall([6, 2], [6, 2])).toBe(0)
    expect(maxProviderShortfall([6, 2], [5.99, 2])).toBeCloseTo(0.01, 12)
    expect(maxProviderShortfall([6, 2], [6, 1.5])).toBe(0.5)
    // Paid more than owed is no shortfall.
    expect(maxProviderShortfall([6, 2], [7, 3])).toBe(0)
    expect(maxProviderShortfall([6, NaN], [6, 2])).toBeNaN()
    expect(maxProviderShortfall([6, 2], [6])).toBeNaN()
  })

  it('refuses a market that resolution would pay its providers less than the pools hold', () => {
    const real = payoutsFixed.getMultiLiquidityPoolPayouts
    const pay = jest.spyOn(payoutsFixed, 'getMultiLiquidityPoolPayouts')
    try {
      // Resolution leaving one of the market's own providers out.
      pay.mockImplementation((...args) => {
        const payouts = real(...args)
        return payouts.length > 1 ? payouts.slice(1) : payouts
      })
      const state = market({
        liquidities: range(2).map((n) => ({
          id: `lp${n}`,
          userId: `lp${n}`,
          contractId: 'market',
          createdTime: n,
          amount: 500,
        })),
      })
      expect(codes(state)).toEqual(['providers_underpaid'])
    } finally {
      pay.mockRestore()
    }
  })

  it("refuses a market whose payout would leave out its pending liquidity, as what's owed isn't worked out by that payout", () => {
    const real = payoutsFixed.getMultiLiquidityPoolPayouts
    const pay = jest.spyOn(payoutsFixed, 'getMultiLiquidityPoolPayouts')
    try {
      const state = market({ subsidyPool: 250.5 })
      expect(codes(state)).toEqual([])
      // Resolution paying the pools but not the market's pending liquidity.
      // Were what's owed worked out by the same function, it would leave it
      // out too, and the two would agree.
      pay.mockImplementation((answers, resolutions, liquidities) =>
        real(answers, resolutions, liquidities, 0)
      )
      expect(codes(state)).toEqual(['providers_underpaid'])
      expect(shortfallOf(state)).toBeCloseTo(250.5, 9)
    } finally {
      pay.mockRestore()
    }
  })

  it('owes the pools and all the pending liquidity, added up exactly', () => {
    const answers = answersAt([0.5, 0.3, 0.2]).map((a, i) => ({
      ...a,
      subsidyPool: [0.1, 0.2, 0][i],
    }))
    const [a0, a1, a2] = answers
    expect(resolutionPayoutIfWins(answers, a0.id, 0.3)).toBe(
      exactDecimalSum([a0.poolYes, a1.poolNo, a2.poolNo, 0.3, 0.1, 0.2])
    )
    expect(resolutionPayoutIfWins(answers, a2.id, 0)).toBe(
      exactDecimalSum([a0.poolNo, a1.poolNo, a2.poolYes, 0.1, 0.2])
    )
    // Nothing owed reads as NaN, as no payout did before.
    const empty = answers.map((a) => ({
      ...a,
      poolYes: 0,
      poolNo: 0,
      subsidyPool: 0,
    }))
    expect(resolutionPayoutIfWins(empty, a0.id, 0)).toBeNaN()
  })
})

describe('a market that is refused', () => {
  it.each(REFUSED)('%s: %s', (code, _what, state, expected) => {
    const refusals = screenMarketForConversion(state, NOW)
    expect(refusals.map((r) => r.code).sort()).toEqual([...expected].sort())
    const refusal = refusals.find((r) => r.code === code)
    expect(refusal?.reason).toBe(CONVERSION_REFUSALS[code])
  })

  it('is refused when the cpmm-multi-2 liquidity add would lose mana', () => {
    const add = jest.spyOn(cpmm, 'addCpmmMultiLiquidityAnswersSumToOneV2')
    try {
      // An add that puts in a tenth less NO than it should.
      add.mockImplementation((poolsByAnswer, amount) =>
        Object.fromEntries(
          Object.entries(poolsByAnswer).map(([id, { pool, p }]) => [
            id,
            {
              pool: {
                YES: pool.YES + amount / 3,
                NO: pool.NO + (0.9 * amount) / 3,
              },
              p,
              liquidity: 0,
            },
          ])
        )
      )
      const refusals = screenMarketForConversion(market(), NOW)
      expect(refusals.map((r) => r.code)).toEqual(['liquidity_add_unsound'])
      expect(refusals[0].detail).toMatch(/probability would move/)
      expect(refusals[0].detail).toMatch(/payout would rise by/)

      add.mockImplementation(() => {
        throw new Error('no solution')
      })
      expect(screenMarketForConversion(market(), NOW)).toEqual([
        expect.objectContaining({
          code: 'liquidity_add_unsound',
          detail:
            'adding 1: the add threw: no solution | adding 1000: the add threw: no solution',
        }),
      ])
    } finally {
      add.mockRestore()
    }
  })

  it('has a case above for every reason there is', () => {
    const covered = new Set<string>([
      ...REFUSED.flatMap(([code, , , expected]) => [code, ...expected]),
      'liquidity_add_unsound',
      'providers_underpaid',
    ])
    expect([...covered].sort()).toEqual(Object.keys(CONVERSION_REFUSALS).sort())
  })

  it('lists every reason at once', () => {
    const state = market({
      token: 'CASH',
      resolved: true,
      restingOrders: 3,
      closeTime: NOW - DAY,
    })
    state.answers[0] = { ...state.answers[0], resolution: 'YES' }
    expect(codes(state).sort()).toEqual(
      [
        'answer_resolved',
        'closed',
        'not_mana',
        'resolved',
        'resting_orders',
      ].sort()
    )
  })

  it('lists every reason but resting orders with --allow-resting-orders', () => {
    const state = market({
      token: 'CASH',
      resolved: true,
      restingOrders: 3,
      closeTime: NOW - DAY,
    })
    state.answers[0] = { ...state.answers[0], resolution: 'YES' }
    expect(
      screenMarketForConversion(state, NOW, { allowRestingOrders: true })
        .map((r) => r.code)
        .sort()
    ).toEqual(['answer_resolved', 'closed', 'not_mana', 'resolved'].sort())
  })

  it('says which answers, and what they hold', () => {
    const [refused] = screenMarketForConversion(
      withAnswer(1, { poolNo: 0 }),
      NOW
    )
    expect(refused.detail).toMatch(/^1 \(answer1\): YES [\d.]+, NO 0$/)
  })
})

describe('the snapshot of a market', () => {
  const answers = answersAt([0.5, 0.3, 0.2])

  it('prices every answer at p = 0.5 before converting, and at its own p once converted', () => {
    const skewed = answers.map((a, i) => (i === 0 ? { ...a, p: 0.7 } : a))
    const before = takeConversionSnapshot(skewed, 0, 'before-converting')
    const after = takeConversionSnapshot(skewed, 0, 'once-converted')
    expect(before.answers[0].prob).toBe(0.5)
    expect(after.answers[0].prob).toBeCloseTo(0.7, 12)
    expect(before.answers[1].prob).toBe(after.answers[1].prob)
    expect(before.answers.map((a) => a.p)).toEqual([0.7, 0.5, 0.5])
  })

  it("counts what the pools pay if an answer wins: its YES side and every other answer's NO side", () => {
    const pools: Answer[] = [
      { ...answers[0], poolYes: 10, poolNo: 40 },
      { ...answers[1], poolYes: 20, poolNo: 50 },
      { ...answers[2], poolYes: 30, poolNo: 60 },
    ]
    expect(
      takeConversionSnapshot(pools, 0, 'before-converting').poolPayoutIfWins
    ).toEqual({
      answer0: 10 + 50 + 60,
      answer1: 20 + 40 + 60,
      answer2: 30 + 40 + 50,
    })
  })

  it("adds the market's pending liquidity to its answers'", () => {
    const pending = answers.map((a, i) => ({ ...a, subsidyPool: i }))
    const snapshot = takeConversionSnapshot(pending, 7.5, 'before-converting')
    expect(snapshot.pendingSubsidy).toEqual({
      market: 7.5,
      answers: 3,
      total: 10.5,
    })
    expect(snapshot.probSum).toBeCloseTo(1, 12)
  })
})

describe('the check that nothing changed', () => {
  const answers = answersAt([0.5, 0.3, 0.2])
  const before = takeConversionSnapshot(answers, 40, 'before-converting')

  it('passes when the converted market prices from the same pools at p = 0.5', () => {
    const check = checkConservation(
      before,
      takeConversionSnapshot(answers, 40, 'once-converted')
    )
    expect(check).toEqual({
      conserved: true,
      differences: [],
      maxProbDifference: 0,
      maxPoolPayoutDifference: 0,
      pendingSubsidyDifference: 0,
    })
  })

  it.each<[string, (answers: Answer[]) => Answer[], number, RegExp]>([
    [
      'a pool side, by the smallest amount a number can hold',
      (a) => [
        { ...a[0], poolYes: a[0].poolYes * (1 + Number.EPSILON) },
        a[1],
        a[2],
      ],
      40,
      /answer0 poolYes/,
    ],
    ['a p', (a) => [a[0], { ...a[1], p: 0.51 }, a[2]], 40, /answer1 prob/],
    [
      'a stored probability',
      (a) => [a[0], a[1], { ...a[2], prob: 0.21 }],
      40,
      /answer2 storedProb/,
    ],
    [
      "an answer's pending liquidity",
      (a) => [a[0], a[1], { ...a[2], subsidyPool: 1 }],
      40,
      /answer2 subsidyPool/,
    ],
    [
      "the market's pending liquidity",
      (a) => a,
      39,
      /pending subsidy \(market\)/,
    ],
    ['an answer gone', (a) => [a[0], a[1]], 40, /answer answer2 is gone/],
    [
      'a pool side that is not a number',
      (a) => [a[0], a[1], { ...a[2], poolNo: NaN }],
      40,
      /answer2 poolNo/,
    ],
  ])('fails on %s', (_what, change, pending, difference) => {
    const check = checkConservation(
      before,
      takeConversionSnapshot(change(answers), pending, 'once-converted')
    )
    expect(check.conserved).toBe(false)
    expect(check.differences.join('\n')).toMatch(difference)
  })

  it('measures a difference that is not a number as the largest there is', () => {
    const check = checkConservation(
      before,
      takeConversionSnapshot(
        [answers[0], answers[1], { ...answers[2], poolNo: NaN }],
        40,
        'once-converted'
      )
    )
    expect(check.maxProbDifference).toBe(Infinity)
    expect(check.maxPoolPayoutDifference).toBe(Infinity)
  })

  it('never calls money that is not a finite number conserved, even where both sides agree', () => {
    // Each pending amount is finite; their sum is not.
    const huge = answers.map((a, i) => ({
      ...a,
      subsidyPool: i < 2 ? 1e308 : 0,
    }))
    const snapshot = takeConversionSnapshot(huge, 0, 'before-converting')
    expect(snapshot.pendingSubsidy.total).toBe(Infinity)
    expect(nonFiniteAmounts(snapshot)).toEqual(
      expect.arrayContaining(['pending subsidy (answers) Infinity'])
    )
    const check = checkConservation(snapshot, snapshot)
    expect(check.conserved).toBe(false)
    expect(check.differences.join('\n')).toMatch(
      /before: pending subsidy \(answers\) Infinity/
    )
  })

  it("pays out in each outcome exactly what resolution pays the market's providers", () => {
    const pools = answersAt([0.5, 0.3, 0.2]).map((a, i) => ({
      ...a,
      subsidyPool: [1.5, 0, 2.25][i],
    }))
    const providers = [
      {
        id: 'a',
        userId: 'a',
        contractId: 'market',
        createdTime: 0,
        amount: 700,
      },
      {
        id: 'b',
        userId: 'b',
        contractId: 'market',
        createdTime: 1,
        amount: 300,
      },
    ]
    const snapshot = takeConversionSnapshot(pools, 40, 'before-converting')
    for (const winner of pools) {
      const { liquidityPayouts } = getMultiFixedPayouts(
        pools,
        { [winner.id]: 1 },
        [],
        providers,
        40
      )
      expect(snapshot.payoutIfWins[winner.id]).toBeCloseTo(
        sum(liquidityPayouts.map((p) => p.payout)),
        9
      )
      expect(snapshot.payoutIfWins[winner.id]).toBeCloseTo(
        snapshot.poolPayoutIfWins[winner.id] + 40 + 1.5 + 2.25,
        9
      )
    }
  })
})

describe('the cpmm-multi-2 liquidity add on a market about to convert', () => {
  it.each<[string, number[]]>([
    ['three answers', [0.5, 0.3, 0.2]],
    ['two answers', [0.75, 0.25]],
    ['a favourite and long shots', [0.9, 0.04, 0.03, 0.02, 0.01]],
    ['an answer below 1%', [0.5, 0.495, 0.005]],
    // Where creation's closed form has no solution (30 answers, one at 90%).
    ['thirty answers, one at 90%', [0.9, ...range(29).map(() => 0.1 / 29)]],
    ['fifty even answers', range(50).map(() => 1 / 50)],
  ])(
    'holds every price and adds the amount to every outcome: %s',
    (_what, probs) => {
      for (const amount of [1, 1000, 250_000]) {
        const probe = probeCpmmMulti2LiquidityAdd(answersAt(probs), amount)
        expect(probe.problems).toEqual([])
        expect(probe.sound).toBe(true)
        expect(probe.maxProbDrift).toBeLessThan(1e-12)
        expect(probe.minPayoutIncrease).toBeCloseTo(amount, 6)
        expect(probe.maxPayoutIncrease).toBeCloseTo(amount, 6)
      }
    }
  )

  it('fails where the pools are too deep for their payouts to show the amount', () => {
    // 1e19 a side: Ṁ1,000 is below the rounding of what they pay.
    const deep = answersAt([0.5, 0.5]).map((a) => ({
      ...a,
      poolYes: 1e19,
      poolNo: 1e19,
      prob: 0.5,
    }))
    const probe = probeCpmmMulti2LiquidityAdd(deep, 1000)
    expect(probe.sound).toBe(false)
    expect(probe.problems.join('; ')).toMatch(/payout would rise by/)
  })

  it('refuses a market whose pending mana, at the size the drizzle adds it, its pools would lose', () => {
    // 1e16 a side: Ṁ1,000 shows, Ṁ1 rounds away. The drizzle adds a pending
    // Ṁ1 all at once.
    const deep = answersAt([0.5, 0.5]).map((a) => ({
      ...a,
      poolYes: 1e16,
      poolNo: 1e16,
      prob: 0.5,
    }))
    expect(probeCpmmMulti2LiquidityAdd(deep, 1000).sound).toBe(true)
    expect(probeCpmmMulti2LiquidityAdd(deep, 1).sound).toBe(false)
    // Pools that deep are refused before the probe, and the bound keeps a
    // Ṁ0.01 add within 1e-9 of a mana on every side.
    expect(
      screenMarket(market({ answers: deep, subsidyPool: 1 }), NOW).refusals.map(
        (r) => r.code
      )
    ).toEqual(['pool_too_deep'])
    const atBound = answersAt([0.5, 0.5]).map((a) => ({
      ...a,
      poolYes: CONVERSION_MAX_POOL_SIDE,
      poolNo: CONVERSION_MAX_POOL_SIDE,
      prob: 0.5,
    }))
    expect(
      Math.abs(
        CONVERSION_MAX_POOL_SIDE + 0.01 - CONVERSION_MAX_POOL_SIDE - 0.01
      )
    ).toBeLessThan(1e-9)
    const { refusals, liquidityProbes } = screenMarket(
      market({ answers: atBound, subsidyPool: 1 }),
      NOW
    )
    expect(refusals).toEqual([])
    expect(liquidityProbes?.every((p) => p.sound)).toBe(true)
  })

  it('is what cpmm-multi-1 does not do: its add loses part of the amount in some outcome', () => {
    // The same check on the cpmm-multi-1 add, to show it can fail.
    const answers = answersAt([0.9, 0.04, 0.03, 0.02, 0.01])
    const added = cpmm.addCpmmMultiLiquidityAnswersSumToOne(
      Object.fromEntries(
        answers.map((a) => [a.id, { YES: a.poolYes, NO: a.poolNo }])
      ),
      1000
    )
    const payout = (
      pools: { [id: string]: { YES: number; NO: number } },
      id: string
    ) =>
      pools[id].YES +
      sum(
        Object.keys(pools)
          .filter((k) => k !== id)
          .map((k) => pools[k].NO)
      )
    const before = Object.fromEntries(
      answers.map((a) => [a.id, { YES: a.poolYes, NO: a.poolNo }])
    )
    const increases = answers.map(
      (a) => payout(added, a.id) - payout(before, a.id)
    )
    expect(Math.min(...increases)).toBeLessThan(999)
  })

  it('adds what the market has pending, or a round amount when it has none', () => {
    const S = CONVERSION_SMALL_PROBE_AMOUNT
    const L = CONVERSION_PROBE_AMOUNT
    expect(liquidityProbeAmounts(market({ subsidyPool: 3210.5 }))).toEqual([
      S,
      L,
      3210.5,
    ])
    expect(liquidityProbeAmounts(market({ subsidyPool: 0 }))).toEqual([S, L])
    // A small amount pending is what the drizzle adds, all at once.
    expect(liquidityProbeAmounts(market({ subsidyPool: 0.3 }))).toEqual([
      0.3,
      S,
      L,
    ])
  })
})
