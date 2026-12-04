// Converting an open cpmm-multi-1 multiple choice market to cpmm-multi-2: what
// a market must look like before it converts, and the check that converting it
// changed no price and no payout. No database here (see ./convert.ts).
//
// A cpmm-multi-1 answer is priced at p = 0.5 whatever its row says, and a
// cpmm-multi-2 answer at its own p (answers.p, 0.5 unless something set it).
// So a market whose answers all hold p = 0.5 has the same prices and payouts
// under both, and converting it is the mechanism changing on the market's row
// and nothing else. Everything below is there to make sure that is all that
// happens. What the market does next differs: see
// dev-docs/cpmm-multi-2-conversion.md.
import { Answer, answerP } from 'common/answer'
import {
  addCpmmMultiLiquidityAnswersSumToOneV2,
  canDeployCpmmMulti2Liquidity,
  getCpmmLiquidityPoolWeights,
  getCpmmProbability,
  isDrainedPool,
} from 'common/calculate-cpmm'
import {
  CPMM_MULTI_2_CONVERSION_UPDATE,
  isCpmmMulti1MultipleChoice,
} from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import { getMultiLiquidityPoolPayouts } from 'common/payouts-fixed'
import { exactDecimalSum, sumExactlyIfPossible } from 'common/util/math'
import { sortBy, sum, sumBy, uniq } from 'lodash'

// Wave 1 limits.
export const CONVERSION_MAX_ANSWERS = 50
// No answer priced below this or above one minus this: an answer that close to
// 0% or 100% is priced by a sliver of one side of its pool.
export const CONVERSION_MIN_ANSWER_PROB = 1e-4
// How far the probabilities may be from summing to one. A cpmm-multi-2 trade
// is refused when it leaves a market further than this from one
// (cpmmMultiTradeMissesSumToOne), so a market already past it isn't taken.
export const CONVERSION_SUM_TO_ONE_TOLERANCE = 1e-6
// How far an answer's stored probability may be from what its pool prices it
// at. Every write keeps them equal to rounding; further apart, the row is not
// in a state this tool understands.
export const CONVERSION_STORED_PROB_TOLERANCE = 1e-6
// What the liquidity check adds besides what the market has pending: a round
// amount, as a later liquidity add might, and a single mana, at the scale of
// one drizzle of a small pending amount.
export const CONVERSION_PROBE_AMOUNT = 1000
export const CONVERSION_SMALL_PROBE_AMOUNT = 1
// The deepest a pool side may be. Below 2^24 (16,777,216) a double's spacing
// is at most 2^(23 - 52) = 2^-29, about 1.9e-9, so adding Ṁ0.01 (or the share
// of it one side of one answer takes, down to about 1e-4 of it) changes the
// side by that amount to within 1e-9 of a mana, a millionth of the Ṁ0.01 or
// less. A side of 2^51 has a spacing of 0.5, and a drizzle of Ṁ0.24 leaves it
// as it was. 1e7 keeps well inside that.
export const CONVERSION_MAX_POOL_SIDE = 1e7
// Pending liquidity below this, on the market, is dust: the drizzle moves
// none of it at or below 1e-7, and moves amounts so small that the pools may
// not show them. Answers' own pending liquidity is refused outright (a
// cpmm-multi-1 market whose answers sum to one takes none).
export const CONVERSION_MIN_PENDING = 0.01
// How much less than the pools pay the providers may be paid in all, in any
// resolution.
export const CONVERSION_PAYOUT_SHORTFALL_TOLERANCE = 0.01

// The most resolution can leave the providers unpaid, over every resolution,
// single winners and splits alike, from what each single winner owes them in
// all (`owedIfWins`) and what resolution's own payout function pays them in
// all (`paidIfWins`, in the same order). Resolution pays every provider its
// share, however small (getMultiLiquidityPoolPayouts, since #4415; before, it
// paid none under Ṁ0.001), so each provider's payout is linear in the
// resolution's weights, to rounding: a split pays the weighted average of
// what its single winners pay, and leaves unpaid the weighted average of what
// they leave. So no resolution leaves more than the worst single winner.
// NaN where any amount is.
export const maxProviderShortfall = (
  owedIfWins: number[],
  paidIfWins: number[]
) =>
  Math.max(
    0,
    ...owedIfWins.map((owed, i) =>
      paidIfWins[i] === undefined ? NaN : owed - paidIfWins[i]
    )
  )

// Outcome types that are cpmm-multi-1 and never convert: they take bets across
// several answers at once, which cpmm-multi-2 refuses.
const NEVER_CONVERTED_OUTCOME_TYPES = ['NUMBER', 'DATE', 'MULTI_NUMERIC']

// A market as the conversion reads it: its row and its answers' rows, under a
// lock when it is about to be converted.
export type ConversionMarketState = {
  id: string
  slug: string
  question: string
  creatorUsername: string
  visibility: string
  // contracts.mechanism, and the copy in the row's data that a trigger fills
  // it from.
  mechanism: string
  dataMechanism: string
  outcomeType: string
  token: string
  // The market's sweepstakes twin (siblingContractId), if the field is set at
  // all (an empty string counts).
  siblingContractId: string | undefined
  deleted: boolean
  resolved: boolean
  closeTime: number | undefined
  shouldAnswersSumToOne: boolean
  addAnswersMode: string | undefined
  // Liquidity the drizzle has yet to move into the pools, and whether the
  // market's data holds the field at all (0 above where it doesn't).
  subsidyPool: number
  hasSubsidyPool: boolean
  totalLiquidity: number
  uniqueBettorCount: number
  lastBetTime: number | undefined
  // From the answers table, in index order.
  answers: Answer[]
  // Answers whose subsidy_pool or total_liquidity column is null. An increment
  // of a null column stays null (add-liquidity's per-answer add), so liquidity
  // added to such an answer once the market converts would be lost.
  answersWithNullBalances: string[]
  // The ids in the market's cached copy of its answers (data.answers), or
  // undefined where the data has no such array. getContract only puts the
  // live answers on a market whose data has the array, and bets read them
  // from there.
  cachedAnswerIds: string[] | undefined
  // Whether any cached answer has an id that isn't a JSON string (a number
  // matches a text id in SQL, and the handlers would keep both).
  cachedAnswersMalformed: boolean
  // Its liquidity provisions (contract_liquidity), which resolution pays the
  // pools out to.
  liquidities: LiquidityProvision[]
  // Limit orders neither filled nor cancelled, and how many of them have
  // expired without being cancelled yet.
  restingOrders: number
  expiredRestingOrders: number
  // When these were read, by the database's clock (ms).
  readAt: number
}

export const CONVERSION_REFUSALS = {
  mechanism_mismatch:
    "The mechanism in the market's data differs from its mechanism column",
  numeric_or_date: 'Numeric, date and multi-numeric markets never convert',
  not_multiple_choice: 'Not a multiple choice market',
  not_cpmm_multi_1: 'Not a cpmm-multi-1 market',
  deleted: 'The market is deleted',
  resolved: 'The market is resolved',
  closed: 'The market is closed',
  not_mana: 'Not a mana market',
  has_sweepstakes_twin:
    'The market has a sweepstakes twin, which would stay cpmm-multi-1',
  not_sum_to_one:
    "The market's answers are independent (they don't sum to one)",
  too_few_answers: 'Fewer than two answers',
  too_many_answers: `More than ${CONVERSION_MAX_ANSWERS} answers`,
  answer_resolved: 'An answer is resolved',
  answers_cache_missing:
    "The market's data has no answers array, so the handlers would not see its answers",
  answers_cache_malformed:
    "The market's cached answers include one whose id isn't a string",
  answers_cache_stale:
    "The market's cached answers name an answer it doesn't have",
  other_answer_required:
    'Answers can be added, which takes exactly one Other answer',
  pool_too_deep: `A pool side is above ${CONVERSION_MAX_POOL_SIDE}, where small liquidity adds wouldn't change it`,
  pending_liquidity_too_large: `The market has more than ${CONVERSION_MAX_POOL_SIDE} pending, more than the pools can take without rounding`,
  pending_liquidity_dust: `The market has pending liquidity below ${CONVERSION_MIN_PENDING}, which the drizzle can't add soundly`,
  answer_pending_liquidity:
    'An answer has pending liquidity of its own, which wave 1 does not take',
  providers_underpaid: `Some resolution could pay the providers more than ${CONVERSION_PAYOUT_SHORTFALL_TOLERANCE} less than the pools pay`,
  pool_not_positive:
    "An answer's pool has a side that is not a positive number",
  answer_p_not_half:
    'An answer holds a p other than 0.5, so its price would change',
  answer_prob_out_of_range: `An answer is below ${CONVERSION_MIN_ANSWER_PROB} or above 1 - ${CONVERSION_MIN_ANSWER_PROB}`,
  probabilities_do_not_sum_to_one: `The probabilities are more than ${CONVERSION_SUM_TO_ONE_TOLERANCE} from summing to one`,
  stored_prob_mismatch:
    "An answer's stored probability differs from what its pool prices it at",
  subsidy_not_finite: 'Pending or total liquidity is not a finite number',
  subsidy_pool_missing:
    "The market's data has no subsidyPool. Before #4414, resolving a market like this paid its liquidity providers nothing; the waves leave these out",
  answer_balance_missing:
    "An answer's subsidy_pool or total_liquidity is null, so liquidity added to it would be lost",
  no_liquidity_providers:
    'The market has no liquidity provisions, so resolution would pay its pools to nobody',
  liquidity_weights_unsound:
    "The liquidity providers' shares of the pools are not finite or don't add up to the whole",
  payout_not_finite:
    'What the pools and pending liquidity pay in some outcome is not a finite number',
  resting_orders:
    'The market has limit orders neither filled nor cancelled (wave 2 takes these: --allow-resting-orders)',
  no_answer_takes_liquidity:
    'No answer is within 1%-99%, so cpmm-multi-2 could not deploy liquidity',
  liquidity_add_unsound:
    'Adding liquidity the cpmm-multi-2 way would move a price or lose mana',
  price_would_change: 'An answer would be priced differently after converting',
} as const
export type ConversionRefusalCode = keyof typeof CONVERSION_REFUSALS
export type ConversionRefusal = {
  code: ConversionRefusalCode
  reason: string
  detail?: string
}

const refusal = (
  code: ConversionRefusalCode,
  detail?: string
): ConversionRefusal => ({
  code,
  reason: CONVERSION_REFUSALS[code],
  ...(detail === undefined ? {} : { detail }),
})

const isFiniteNumber = (x: unknown): x is number =>
  typeof x === 'number' && Number.isFinite(x)

const poolOf = (a: Answer) => ({ YES: a.poolYes, NO: a.poolNo })
const label = (a: Answer) => `${a.index} (${a.id})`

// Whether the market is cpmm-multi-2 already: converted earlier, or created
// that way. Reported as such, and not as a refusal.
export const isAlreadyCpmmMulti2 = (state: ConversionMarketState) =>
  state.mechanism === CPMM_MULTI_2_CONVERSION_UPDATE.mechanism &&
  state.dataMechanism === CPMM_MULTI_2_CONVERSION_UPDATE.mechanism

// What cpmm-multi-1 prices an answer at: p = 0.5, whatever its row holds.
const probAsCpmmMulti1 = (a: Answer) => getCpmmProbability(poolOf(a), 0.5)
// What cpmm-multi-2 prices it at: its own p.
const probAsCpmmMulti2 = (a: Answer) =>
  getCpmmProbability(poolOf(a), answerP(a))

// One provider standing for them all, where no provisions are given.
const ALL_PROVIDERS: LiquidityProvision[] = [
  { id: 'all', userId: 'all', contractId: '', createdTime: 0, amount: 1 },
]

// What the market's liquidity providers are owed in all if this answer wins:
// its YES side, every other answer's NO side, and the pending liquidity (the
// market's and each answer's), which resolution pays out too. Added up here
// from the rows, exactly, as getMultiLiquidityPoolPayouts adds up the same
// terms, but not by that function: what it pays (providersPaidIfWins) is
// checked against this, so a payout that left a term out shows as a
// shortfall rather than on both sides. NaN where it comes to nothing.
export const resolutionPayoutIfWins = (
  answers: Answer[],
  answerId: string,
  marketSubsidyPool: number
) => {
  const total = sumExactlyIfPossible([
    ...answers.map((a) => (a.id === answerId ? a.poolYes : a.poolNo)),
    marketSubsidyPool,
    ...answers.map((a) => a.subsidyPool ?? 0),
  ])
  return total > 0 ? total : NaN
}

const withoutSubsidy = (answers: Answer[]) =>
  answers.map((a) => ({ ...a, subsidyPool: 0 }))

// The pools and prices of a market, and what they pay out.
export type ConversionSnapshot = {
  answers: {
    id: string
    index: number
    text: string
    poolYes: number
    poolNo: number
    p: number
    // What the mechanism prices the answer at, from its pool.
    prob: number
    // answers.prob, the copy every write keeps.
    storedProb: number
    subsidyPool: number
  }[]
  probSum: number
  // What the pools pay their liquidity providers if this answer wins: its YES
  // side, and every other answer's NO side.
  poolPayoutIfWins: { [answerId: string]: number }
  // The same with the pending liquidity, which resolution pays out too: what
  // the providers are owed in all.
  payoutIfWins: { [answerId: string]: number }
  // What resolution's payout function pays the market's own providers in all,
  // added up as the decimals they are credited as.
  providersPaidIfWins: { [answerId: string]: number }
  pendingSubsidy: { market: number; answers: number; total: number }
}

export const takeConversionSnapshot = (
  answers: Answer[],
  marketSubsidyPool: number,
  // As the market prices its answers before converting (every answer at p =
  // 0.5), or as it does once converted (each at its own p).
  priced: 'before-converting' | 'once-converted',
  // The market's liquidity provisions. One standing for them all if not
  // given.
  liquidities: LiquidityProvision[] = ALL_PROVIDERS
): ConversionSnapshot => {
  const rows = answers.map((a) => ({
    id: a.id,
    index: a.index,
    text: a.text ?? '',
    poolYes: a.poolYes,
    poolNo: a.poolNo,
    p: answerP(a),
    prob:
      priced === 'once-converted' ? probAsCpmmMulti2(a) : probAsCpmmMulti1(a),
    storedProb: a.prob,
    subsidyPool: a.subsidyPool ?? 0,
  }))
  const answerSubsidy = sumBy(rows, (r) => r.subsidyPool)
  return {
    answers: rows,
    probSum: sumBy(rows, (r) => r.prob),
    poolPayoutIfWins: Object.fromEntries(
      answers.map((a) => [
        a.id,
        resolutionPayoutIfWins(withoutSubsidy(answers), a.id, 0),
      ])
    ),
    payoutIfWins: Object.fromEntries(
      answers.map((a) => [
        a.id,
        resolutionPayoutIfWins(answers, a.id, marketSubsidyPool),
      ])
    ),
    providersPaidIfWins: Object.fromEntries(
      answers.map((a) => [
        a.id,
        exactDecimalSum(
          getMultiLiquidityPoolPayouts(
            answers,
            { [a.id]: 1 },
            liquidities,
            marketSubsidyPool
          ).map((p) => p.payout)
        ),
      ])
    ),
    pendingSubsidy: {
      market: marketSubsidyPool,
      answers: answerSubsidy,
      total: marketSubsidyPool + answerSubsidy,
    },
  }
}

// Every amount in a snapshot that is money, and isn't a finite number.
export const nonFiniteAmounts = (snapshot: ConversionSnapshot) => [
  ...Object.entries(snapshot.pendingSubsidy)
    .filter(([, x]) => !isFiniteNumber(x))
    .map(([key, x]) => `pending subsidy (${key}) ${x}`),
  ...Object.entries(snapshot.poolPayoutIfWins)
    .filter(([, x]) => !isFiniteNumber(x))
    .map(([id, x]) => `pools pay ${x} if ${id} wins`),
  ...Object.entries(snapshot.payoutIfWins)
    .filter(([, x]) => !isFiniteNumber(x))
    .map(([id, x]) => `providers are owed ${x} if ${id} wins`),
  ...Object.entries(snapshot.providersPaidIfWins)
    .filter(([, x]) => !isFiniteNumber(x))
    .map(([id, x]) => `providers are paid ${x} if ${id} wins`),
]

export type ConservationCheck = {
  conserved: boolean
  differences: string[]
  maxProbDifference: number
  maxPoolPayoutDifference: number
  pendingSubsidyDifference: number
}

// Whether two snapshots of a market hold the same prices, pools, payouts and
// pending liquidity. Converting writes none of them, so they are compared
// exactly, not within a tolerance, and a snapshot holding money that isn't a
// finite number is never conserved.
export const checkConservation = (
  before: ConversionSnapshot,
  after: ConversionSnapshot
): ConservationCheck => {
  const differences: string[] = [
    ...nonFiniteAmounts(before).map((x) => `before: ${x}`),
    ...nonFiniteAmounts(after).map((x) => `after: ${x}`),
  ]
  let maxProbDifference = 0
  let maxPoolPayoutDifference = 0
  const afterById = new Map(after.answers.map((a) => [a.id, a]))
  if (before.answers.length !== after.answers.length)
    differences.push(
      `${before.answers.length} answers before, ${after.answers.length} after`
    )
  for (const b of before.answers) {
    const a = afterById.get(b.id)
    if (!a) {
      differences.push(`answer ${b.id} is gone`)
      continue
    }
    for (const key of [
      'poolYes',
      'poolNo',
      'prob',
      'storedProb',
      'subsidyPool',
    ] as const) {
      if (!Object.is(b[key], a[key]))
        differences.push(`answer ${b.id} ${key}: ${b[key]} -> ${a[key]}`)
    }
    const probDifference = Math.abs(a.prob - b.prob)
    // NaN compares false: count it as a difference of the largest size.
    maxProbDifference = Math.max(
      maxProbDifference,
      Number.isFinite(probDifference) ? probDifference : Infinity
    )
    for (const [what, payouts] of [
      ['pools pay', 'poolPayoutIfWins'],
      ['providers are owed', 'payoutIfWins'],
      ['providers are paid', 'providersPaidIfWins'],
    ] as const) {
      const payoutBefore = before[payouts][b.id]
      const payoutAfter = after[payouts][b.id]
      if (!Object.is(payoutBefore, payoutAfter))
        differences.push(
          `${what} ${payoutBefore} -> ${payoutAfter} if answer ${b.id} wins`
        )
      const payoutDifference = Math.abs(payoutAfter - payoutBefore)
      maxPoolPayoutDifference = Math.max(
        maxPoolPayoutDifference,
        Number.isFinite(payoutDifference) ? payoutDifference : Infinity
      )
    }
  }
  for (const key of ['market', 'answers', 'total'] as const) {
    if (!Object.is(before.pendingSubsidy[key], after.pendingSubsidy[key]))
      differences.push(
        `pending subsidy (${key}): ${before.pendingSubsidy[key]} -> ${after.pendingSubsidy[key]}`
      )
  }
  const pendingSubsidyDifference = Math.abs(
    after.pendingSubsidy.total - before.pendingSubsidy.total
  )
  return {
    conserved: differences.length === 0,
    differences,
    maxProbDifference,
    maxPoolPayoutDifference,
    pendingSubsidyDifference: Number.isFinite(pendingSubsidyDifference)
      ? pendingSubsidyDifference
      : Infinity,
  }
}

export type LiquidityProbe = {
  amount: number
  sound: boolean
  problems: string[]
  // The most any answer's probability moved.
  maxProbDrift: number
  // The least and the most the pools' payout rose by, over the outcomes. Both
  // are the amount added when nothing is lost.
  minPayoutIncrease: number
  maxPayoutIncrease: number
}

// What the drizzle would do to this market once it is cpmm-multi-2: add
// `amount` with the real add (addCpmmMultiLiquidityAnswersSumToOneV2), on a
// copy. The add must leave every pool sound, hold every probability, and raise
// what the pools pay in every outcome by exactly the amount, which is what
// makes it lossless. A market it can't do that for is not converted.
export const probeCpmmMulti2LiquidityAdd = (
  answers: Answer[],
  amount: number
): LiquidityProbe => {
  const problems: string[] = []
  const unsound = (problem: string): LiquidityProbe => ({
    amount,
    sound: false,
    problems: [...problems, problem],
    maxProbDrift: NaN,
    minPayoutIncrease: NaN,
    maxPayoutIncrease: NaN,
  })
  const poolsByAnswer = Object.fromEntries(
    answers.map((a) => [a.id, { pool: poolOf(a), p: answerP(a) }])
  )
  let added: ReturnType<typeof addCpmmMultiLiquidityAnswersSumToOneV2>
  try {
    added = addCpmmMultiLiquidityAnswersSumToOneV2(poolsByAnswer, amount)
  } catch (e) {
    return unsound(
      `the add threw: ${e instanceof Error ? e.message : String(e)}`
    )
  }
  let maxProbDrift = 0
  for (const a of answers) {
    const result = added[a.id]
    if (!result) return unsound(`no result for answer ${label(a)}`)
    const { pool, p } = result
    if (isDrainedPool(pool) || !(p > 0 && p < 1))
      problems.push(
        `answer ${label(a)} would hold YES ${pool.YES}, NO ${pool.NO}, p ${p}`
      )
    const drift = Math.abs(
      getCpmmProbability(pool, p) - getCpmmProbability(poolOf(a), answerP(a))
    )
    maxProbDrift = Math.max(maxProbDrift, Number.isFinite(drift) ? drift : 1)
  }
  if (maxProbDrift > 1e-9)
    problems.push(`a probability would move by ${maxProbDrift}`)

  const before = withoutSubsidy(answers)
  const after = before.map((a) => ({
    ...a,
    poolYes: added[a.id].pool.YES,
    poolNo: added[a.id].pool.NO,
    p: added[a.id].p,
  }))
  const payoutsBefore = answers.map((a) =>
    resolutionPayoutIfWins(before, a.id, 0)
  )
  const payoutsAfter = answers.map((a) =>
    resolutionPayoutIfWins(after, a.id, 0)
  )
  const increases = payoutsAfter.map((x, i) => x - payoutsBefore[i])
  const minPayoutIncrease = Math.min(...increases)
  const maxPayoutIncrease = Math.max(...increases)
  // To the rounding of the payouts themselves, but never more than a
  // millionth of the amount: pools so deep that their payouts can't resolve
  // the amount fail.
  const largestPayout = Math.max(...payoutsAfter.map((x) => Math.abs(x)))
  const tolerance = Math.min(1e-6 * amount, 1e-9 * Math.max(1, largestPayout))
  if (
    !(Math.abs(minPayoutIncrease - amount) <= tolerance) ||
    !(Math.abs(maxPayoutIncrease - amount) <= tolerance)
  )
    problems.push(
      `the pools' payout would rise by ${minPayoutIncrease} to ${maxPayoutIncrease}, not ${amount}`
    )
  return {
    amount,
    sound: problems.length === 0,
    problems,
    maxProbDrift,
    minPayoutIncrease,
    maxPayoutIncrease,
  }
}

// The amounts the liquidity check adds: what the market has pending, which
// the drizzle adds once it converts (all of it when it is 1 or less, a part
// otherwise), a single mana, and a round amount.
export const liquidityProbeAmounts = (state: ConversionMarketState) =>
  sortBy(
    uniq([
      ...(isFiniteNumber(state.subsidyPool) && state.subsidyPool > 0
        ? [state.subsidyPool]
        : []),
      CONVERSION_SMALL_PROBE_AMOUNT,
      CONVERSION_PROBE_AMOUNT,
    ])
  )

export type ScreenResult = {
  refusals: ConversionRefusal[]
  // One a probe amount, where the market got as far as the liquidity check.
  liquidityProbes?: LiquidityProbe[]
}

export type ScreenOptions = {
  // Wave 2: take a market with limit orders neither filled nor cancelled.
  // Converting leaves every answer at p = 0.5 and every pool as it was, and
  // at p = 0.5 everywhere cpmm-multi-2 matches and fills limit orders with the
  // very code cpmm-multi-1 does (calculateCpmmMultiArbitrageBet and
  // computeFills tell the two apart by p, never by mechanism), so an order
  // placed before the conversion fills after it exactly as it would have
  // before. Nothing about an order is the mechanism's: its price, amount,
  // fills, expiry and maker are read the same way by both. See
  // dev-docs/cpmm-multi-2-conversion.md.
  allowRestingOrders?: boolean
}

// Every reason this market can't be converted now (none means it can), and
// the liquidity check where the market got as far as it.
//
// A market that is cpmm-multi-2 already is not refused here: ask
// isAlreadyCpmmMulti2 first.
export const screenMarket = (
  state: ConversionMarketState,
  now: number,
  options: ScreenOptions = {}
): ScreenResult => {
  const refusals: ConversionRefusal[] = []
  const refuse = (code: ConversionRefusalCode, detail?: string) =>
    refusals.push(refusal(code, detail))

  if (state.mechanism !== state.dataMechanism)
    refuse(
      'mechanism_mismatch',
      `column ${state.mechanism}, data ${state.dataMechanism}`
    )
  if (NEVER_CONVERTED_OUTCOME_TYPES.includes(state.outcomeType))
    refuse('numeric_or_date', state.outcomeType)
  else if (state.outcomeType !== 'MULTIPLE_CHOICE')
    refuse('not_multiple_choice', state.outcomeType)
  // The one test of the mechanism: asked with the outcome type it needs, so
  // that a market of another type is refused for its type above and not here.
  const isCpmmMulti1 = isCpmmMulti1MultipleChoice({
    mechanism: state.mechanism,
    outcomeType: 'MULTIPLE_CHOICE',
  })
  if (!isCpmmMulti1) refuse('not_cpmm_multi_1', state.mechanism)

  if (state.deleted) refuse('deleted')
  if (state.resolved) refuse('resolved')
  if (state.closeTime !== undefined && !(state.closeTime > now))
    refuse('closed', new Date(state.closeTime).toISOString())
  if (state.token !== 'MANA') refuse('not_mana', state.token)
  // Wave 1 leaves a market and its twin trading alike: the twin is a CASH
  // market, which this never converts. Any value counts, an empty one too.
  if (state.siblingContractId !== undefined)
    refuse('has_sweepstakes_twin', JSON.stringify(state.siblingContractId))

  // The rest reads the answers as a cpmm-multi-1 multiple choice market's.
  if (!isCpmmMulti1MultipleChoice(state)) return { refusals }

  if (!state.shouldAnswersSumToOne) refuse('not_sum_to_one')
  if (!state.hasSubsidyPool) refuse('subsidy_pool_missing')
  if (!isFiniteNumber(state.subsidyPool) || state.subsidyPool < 0)
    refuse('subsidy_not_finite', `pending ${state.subsidyPool}`)
  if (!isFiniteNumber(state.totalLiquidity))
    refuse('subsidy_not_finite', `total ${state.totalLiquidity}`)
  if (state.restingOrders > 0 && !options.allowRestingOrders)
    refuse(
      'resting_orders',
      `${state.restingOrders} (${state.expiredRestingOrders} of them expired, not yet cancelled)`
    )

  const { answers } = state
  if (answers.length < 2) refuse('too_few_answers', `${answers.length}`)
  if (answers.length > CONVERSION_MAX_ANSWERS)
    refuse('too_many_answers', `${answers.length}`)

  const resolved = answers.filter(
    (a) => a.resolution != null || a.resolutionTime != null
  )
  if (resolved.length > 0)
    refuse('answer_resolved', resolved.map(label).join(', '))

  if (state.cachedAnswersMalformed) refuse('answers_cache_malformed')
  if (state.cachedAnswerIds === undefined) refuse('answers_cache_missing')
  else {
    const live = new Set(answers.map((a) => a.id))
    const stale = state.cachedAnswerIds.filter((id) => !live.has(id))
    if (stale.length > 0) refuse('answers_cache_stale', stale.join(', '))
  }
  const others = answers.filter((a) => a.isOther)
  if (
    state.addAnswersMode &&
    state.addAnswersMode !== 'DISABLED' &&
    others.length !== 1
  )
    refuse(
      'other_answer_required',
      `${state.addAnswersMode}, ${others.length} Other answers`
    )

  if (state.answersWithNullBalances.length > 0)
    refuse('answer_balance_missing', state.answersWithNullBalances.join(', '))

  // Whether the providers' shares can be paid out at all (checked below).
  let sharesSound = false
  if (state.liquidities.length === 0) refuse('no_liquidity_providers')
  else {
    const weights = Object.values(
      getCpmmLiquidityPoolWeights(state.liquidities)
    )
    if (
      weights.length === 0 ||
      !weights.every((w) => isFiniteNumber(w) && w > 0) ||
      !(Math.abs(sum(weights) - 1) <= 1e-9)
    )
      refuse(
        'liquidity_weights_unsound',
        `${weights.length} providers, shares summing to ${sum(weights)}`
      )
    else sharesSound = true
  }

  const badPools = answers.filter(
    (a) =>
      !isFiniteNumber(a.poolYes) ||
      !isFiniteNumber(a.poolNo) ||
      isDrainedPool(poolOf(a))
  )
  if (badPools.length > 0)
    refuse(
      'pool_not_positive',
      badPools
        .map((a) => `${label(a)}: YES ${a.poolYes}, NO ${a.poolNo}`)
        .join('; ')
    )
  const badSubsidy = answers.filter(
    (a) => !isFiniteNumber(a.subsidyPool ?? 0) || (a.subsidyPool ?? 0) < 0
  )
  const deep = answers.filter(
    // Infinite or missing sides are pool_not_positive.
    (a) =>
      (isFiniteNumber(a.poolYes) && a.poolYes > CONVERSION_MAX_POOL_SIDE) ||
      (isFiniteNumber(a.poolNo) && a.poolNo > CONVERSION_MAX_POOL_SIDE)
  )
  if (deep.length > 0)
    refuse(
      'pool_too_deep',
      deep
        .map((a) => `${label(a)}: YES ${a.poolYes}, NO ${a.poolNo}`)
        .join('; ')
    )
  if (state.subsidyPool > 0 && state.subsidyPool < CONVERSION_MIN_PENDING)
    refuse('pending_liquidity_dust', `${state.subsidyPool}`)
  if (state.subsidyPool > CONVERSION_MAX_POOL_SIDE)
    refuse('pending_liquidity_too_large', `${state.subsidyPool}`)
  const answerPending = answers.filter((a) => (a.subsidyPool ?? 0) > 0)
  if (answerPending.length > 0)
    refuse(
      'answer_pending_liquidity',
      answerPending.map((a) => `${label(a)}: ${a.subsidyPool}`).join('; ')
    )
  if (badSubsidy.length > 0)
    refuse(
      'subsidy_not_finite',
      badSubsidy.map((a) => `${label(a)}: pending ${a.subsidyPool}`).join('; ')
    )

  const notHalf = answers.filter((a) => answerP(a) !== 0.5)
  if (notHalf.length > 0)
    refuse(
      'answer_p_not_half',
      notHalf.map((a) => `${label(a)}: p ${a.p}`).join('; ')
    )

  // Prices mean nothing on a pool that isn't sound.
  if (badPools.length > 0 || answers.length === 0) return { refusals }

  // Each amount on its own can be finite and their sums not.
  const snapshot = takeConversionSnapshot(
    answers,
    state.subsidyPool,
    'before-converting',
    state.liquidities
  )
  const nonFinite = nonFiniteAmounts(snapshot)
  if (nonFinite.length > 0) refuse('payout_not_finite', nonFinite.join('; '))
  else if (sharesSound) {
    const shortfall = maxProviderShortfall(
      answers.map((a) => snapshot.payoutIfWins[a.id]),
      answers.map((a) => snapshot.providersPaidIfWins[a.id])
    )
    if (!(shortfall <= CONVERSION_PAYOUT_SHORTFALL_TOLERANCE))
      refuse('providers_underpaid', `up to ${shortfall} unpaid`)
  }

  const outOfRange = answers.filter((a) => {
    const prob = probAsCpmmMulti1(a)
    return !(
      prob >= CONVERSION_MIN_ANSWER_PROB &&
      prob <= 1 - CONVERSION_MIN_ANSWER_PROB
    )
  })
  if (outOfRange.length > 0)
    refuse(
      'answer_prob_out_of_range',
      outOfRange.map((a) => `${label(a)}: ${probAsCpmmMulti1(a)}`).join('; ')
    )

  const probSum = sumBy(answers, probAsCpmmMulti1)
  if (!(Math.abs(probSum - 1) <= CONVERSION_SUM_TO_ONE_TOLERANCE))
    refuse('probabilities_do_not_sum_to_one', `they sum to ${probSum}`)

  const mismatched = answers.filter(
    (a) =>
      !(
        Math.abs(a.prob - probAsCpmmMulti1(a)) <=
        CONVERSION_STORED_PROB_TOLERANCE
      )
  )
  if (mismatched.length > 0)
    refuse(
      'stored_prob_mismatch',
      mismatched
        .map(
          (a) => `${label(a)}: stored ${a.prob}, pool ${probAsCpmmMulti1(a)}`
        )
        .join('; ')
    )

  const repriced = answers.filter(
    (a) => !Object.is(probAsCpmmMulti1(a), probAsCpmmMulti2(a))
  )
  if (repriced.length > 0)
    refuse(
      'price_would_change',
      repriced
        .map(
          (a) => `${label(a)}: ${probAsCpmmMulti1(a)} -> ${probAsCpmmMulti2(a)}`
        )
        .join('; ')
    )

  // The liquidity checks run the cpmm-multi-2 add, which takes the market as
  // one whose answers sum to one and price as cpmm-multi-2 would.
  if (refusals.length > 0) return { refusals }

  const poolsByAnswer = Object.fromEntries(
    answers.map((a) => [a.id, { pool: poolOf(a), p: answerP(a) }])
  )
  if (!canDeployCpmmMulti2Liquidity(poolsByAnswer)) {
    refuse('no_answer_takes_liquidity')
    return { refusals }
  }
  const liquidityProbes = liquidityProbeAmounts(state).map((amount) =>
    probeCpmmMulti2LiquidityAdd(answers, amount)
  )
  const unsound = liquidityProbes.filter((probe) => !probe.sound)
  if (unsound.length > 0)
    refuse(
      'liquidity_add_unsound',
      unsound
        .map((probe) => `adding ${probe.amount}: ${probe.problems.join('; ')}`)
        .join(' | ')
    )

  return { refusals, liquidityProbes }
}

// The refusals alone.
export const screenMarketForConversion = (
  state: ConversionMarketState,
  now: number,
  options: ScreenOptions = {}
) => screenMarket(state, now, options).refusals
