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
  getCpmmProbability,
  isDrainedPool,
} from 'common/calculate-cpmm'
import {
  CPMM_MULTI_2_CONVERSION_UPDATE,
  isCpmmMulti1MultipleChoice,
} from 'common/contract'
import { sumBy } from 'lodash'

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
// What the liquidity check below adds when the market has nothing pending.
export const CONVERSION_PROBE_AMOUNT = 1000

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
  // The market's sweepstakes twin (siblingContractId), if it has one.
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
    "The market's data has no subsidyPool; resolving a market like this pays its liquidity providers nothing (getMultiFixedPayouts adds it as it is)",
  resting_orders: 'The market has limit orders neither filled nor cancelled',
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

// The pools and prices of a market, and what its pools pay out.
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
  pendingSubsidy: { market: number; answers: number; total: number }
}

const poolPayouts = (pools: { id: string; YES: number; NO: number }[]) => {
  const totalNo = sumBy(pools, (pool) => pool.NO)
  return Object.fromEntries(
    pools.map((pool) => [pool.id, pool.YES + (totalNo - pool.NO)])
  )
}

export const takeConversionSnapshot = (
  answers: Answer[],
  marketSubsidyPool: number,
  // As the market prices its answers before converting (every answer at p =
  // 0.5), or as it does once converted (each at its own p).
  priced: 'before-converting' | 'once-converted'
): ConversionSnapshot => {
  const rows = answers.map((a) => ({
    id: a.id,
    index: a.index,
    text: a.text,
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
    poolPayoutIfWins: poolPayouts(
      answers.map((a) => ({ id: a.id, ...poolOf(a) }))
    ),
    pendingSubsidy: {
      market: marketSubsidyPool,
      answers: answerSubsidy,
      total: marketSubsidyPool + answerSubsidy,
    },
  }
}

export type ConservationCheck = {
  conserved: boolean
  differences: string[]
  maxProbDifference: number
  maxPoolPayoutDifference: number
  pendingSubsidyDifference: number
}

// Whether two snapshots of a market hold the same prices, pools, payouts and
// pending liquidity. Converting writes none of them, so they are compared
// exactly, not within a tolerance.
export const checkConservation = (
  before: ConversionSnapshot,
  after: ConversionSnapshot
): ConservationCheck => {
  const differences: string[] = []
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
    const payoutBefore = before.poolPayoutIfWins[b.id]
    const payoutAfter = after.poolPayoutIfWins[b.id]
    if (!Object.is(payoutBefore, payoutAfter))
      differences.push(
        `pools pay ${payoutBefore} -> ${payoutAfter} if answer ${b.id} wins`
      )
    const payoutDifference = Math.abs(payoutAfter - payoutBefore)
    maxPoolPayoutDifference = Math.max(
      maxPoolPayoutDifference,
      Number.isFinite(payoutDifference) ? payoutDifference : Infinity
    )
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

  const before = poolPayouts(answers.map((a) => ({ id: a.id, ...poolOf(a) })))
  const after = poolPayouts(
    answers.map((a) => ({ id: a.id, ...added[a.id].pool }))
  )
  const increases = answers.map((a) => after[a.id] - before[a.id])
  const minPayoutIncrease = Math.min(...increases)
  const maxPayoutIncrease = Math.max(...increases)
  // To the rounding of the payouts themselves, but never more than a
  // millionth of the amount: pools so deep that their payouts can't resolve
  // the amount fail.
  const largestPayout = Math.max(...answers.map((a) => Math.abs(after[a.id])))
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

// The amount the liquidity check adds: what the market has pending, which the
// drizzle will add once it converts, or a round amount if it has none.
export const liquidityProbeAmount = (state: ConversionMarketState) =>
  isFiniteNumber(state.subsidyPool) && state.subsidyPool > 1
    ? state.subsidyPool
    : CONVERSION_PROBE_AMOUNT

// Every reason this market can't be converted now (none means it can), and
// the liquidity check where the market got as far as it.
//
// A market that is cpmm-multi-2 already is not refused here: ask
// isAlreadyCpmmMulti2 first.
export const screenMarket = (
  state: ConversionMarketState,
  now: number
): { refusals: ConversionRefusal[]; liquidityProbe?: LiquidityProbe } => {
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
  // market, which this never converts.
  if (state.siblingContractId)
    refuse('has_sweepstakes_twin', state.siblingContractId)

  // The rest reads the answers as a cpmm-multi-1 multiple choice market's.
  if (!isCpmmMulti1MultipleChoice(state)) return { refusals }

  if (!state.shouldAnswersSumToOne) refuse('not_sum_to_one')
  if (!state.hasSubsidyPool) refuse('subsidy_pool_missing')
  if (!isFiniteNumber(state.subsidyPool) || state.subsidyPool < 0)
    refuse('subsidy_not_finite', `pending ${state.subsidyPool}`)
  if (!isFiniteNumber(state.totalLiquidity))
    refuse('subsidy_not_finite', `total ${state.totalLiquidity}`)
  if (state.restingOrders > 0)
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
  const liquidityProbe = probeCpmmMulti2LiquidityAdd(
    answers,
    liquidityProbeAmount(state)
  )
  if (!liquidityProbe.sound)
    refuse('liquidity_add_unsound', liquidityProbe.problems.join('; '))

  return { refusals, liquidityProbe }
}

export const screenMarketForConversion = (
  state: ConversionMarketState,
  now: number
) => screenMarket(state, now).refusals
