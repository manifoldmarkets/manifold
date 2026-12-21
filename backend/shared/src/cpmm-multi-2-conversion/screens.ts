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
//
// Two kinds of market convert, in separate runs: linked ones, whose answers
// sum to one, and (wave 3, --independent) independent ones, where each answer
// is its own yes/no market and resolves on its own.
import { Answer, answerP } from 'common/answer'
import {
  addCpmmLiquidity,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  addCpmmMultiLiquidityToAnswersIndependentlyV2,
  canDeployCpmmMulti2Liquidity,
  getCpmmLiquidityPoolWeights,
  getCpmmProbability,
  isDeepenableProb,
  isDrainedPool,
} from 'common/calculate-cpmm'
import {
  CPMMMultiContract,
  CPMM_MULTI_2_CONVERSION_UPDATE,
  isCpmmMulti1MultipleChoice,
} from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import { LIQUIDITY_MAGNITUDE_LIMIT } from 'common/liquidity-units'
import { getIndependentMultiFixedPayouts } from 'common/payouts'
import { getMultiLiquidityPoolPayouts } from 'common/payouts-fixed'
import {
  exactDecimalSum,
  exactPartials,
  exactSum,
  sumExactlyIfPossible,
} from 'common/util/math'
import { sortBy, sum, sumBy, uniq } from 'lodash'

// No answer of a linked market priced below this or above one minus this.
// Once converted, a market whose answers all hold p = 0.5 is traded with
// cpmm-multi-1's arithmetic, but a single-answer trade is still held to
// summing to one within CONVERSION_SUM_TO_ONE_TOLERANCE, as on every
// cpmm-multi-2 market (cpmmMultiTradeMissesSumToOne). On 98 sampled prod
// markets, up to 900 answers, that refused a big buy of a long shot only where
// an answer was below about 2.4e-7, so 1e-6 leaves a margin of 4. It stays at
// 1e-6: the fix that would have re-solved such a trade by the mechanism, and
// let a long shot of any size trade as before (#4450), is shelved.
export const CONVERSION_MIN_ANSWER_PROB = 1e-6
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
// The shallowest an independent market's pool side may be. Far below anything
// a trade leaves, and above the range where a double loses precision
// (subnormals, under about 2.2e-308): there, half a side rounds to nothing and
// the price this tool reads from a pool isn't the one the database computes.
export const CONVERSION_MIN_POOL_SIDE = 1e-300
// The drizzle moves no pending liquidity below this, the market's or an
// answer's (drizzle-liquidity.ts, which selects pending above 1e-7), so the
// liquidity check doesn't add such an amount: it stays pending, and
// resolution pays it out. It does add this amount itself: the drizzle's query
// compares exact decimals, and selects some that a double reads as 1e-7.
export const CONVERSION_DRIZZLE_MIN_PENDING = 1e-7
// Pending liquidity below this, on a linked market, is dust: the drizzle
// moves none of it at or below 1e-7, and moves amounts so small that the
// pools may not show them. Answers' own pending liquidity is refused outright
// there (a cpmm-multi-1 market whose answers sum to one takes none).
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
// NaN where any amount is. (An independent market's answers still drop
// payouts under Ṁ0.001 until #4448, so there it is a bound of its own:
// independentShortfallBound.)
export const maxProviderShortfall = (
  owedIfWins: number[],
  paidIfWins: number[]
) =>
  owedIfWins.reduce(
    (most, owed, i) =>
      Math.max(most, paidIfWins[i] === undefined ? NaN : owed - paidIfWins[i]),
    0
  )

// The most a resolution of one independent answer can leave its providers
// unpaid, to YES, to NO, or to any probability between, while its payout drops
// each provider whose share comes to under Ṁ0.001
// (getIndependentMultiLiquidityPoolPayouts, until #4448). What the providers
// are owed at a probability q is q of what YES pays them plus 1 - q of what NO
// does (the pool weighted by q, and the pending liquidity), so it runs between
// the two: `low` and `high`, owed and paid at each. A provider dropped at some
// owed amount is dropped at every lower one, so at any resolution the
// providers dropped hold no more of the pool than those dropped at `low` do,
// which is what `low` leaves unpaid as a share of what it owes; and nothing is
// owed more than `high`. So this, a bound and not the exact worst, is never
// less than what any resolution leaves unpaid. With nothing dropped at `low`
// (every provider paid, to a billionth of what it owes), it is what YES or NO
// leaves. NaN where any amount is.
export const independentShortfallBound = (
  ifYes: { owed: number; paid: number },
  ifNo: { owed: number; paid: number }
) => {
  const [low, high] = ifYes.owed <= ifNo.owed ? [ifYes, ifNo] : [ifNo, ifYes]
  const atEnds = Math.max(ifYes.owed - ifYes.paid, ifNo.owed - ifNo.paid)
  const unpaidAtLow = low.owed - low.paid
  if (!(unpaidAtLow > 1e-9 * low.owed)) return atEnds
  return Math.max(atEnds, (high.owed * unpaidAtLow) / low.owed)
}

// Outcome types that are cpmm-multi-1 and never convert: they take bets across
// several answers at once, which cpmm-multi-2 refuses.
const NEVER_CONVERTED_OUTCOME_TYPES = ['NUMBER', 'DATE', 'MULTI_NUMERIC']

// Which markets a run converts: linked ones (answers sum to one), or
// independent ones (--independent).
export type ConversionKind = 'linked' | 'independent'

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
  // Whether the data holds shouldAnswersSumToOne as something other than a
  // JSON boolean or null: a string "false" reads as false in SQL and as true
  // to the app, so the market would be screened as one kind and traded as the
  // other.
  sumsToOneNotBoolean: boolean
  addAnswersMode: string | undefined
  // Whether the market's data sets specialLiquidityPerAnswer: an independent
  // market made with its whole ante in every answer's pool, and only one
  // answer to resolve YES.
  hasSpecialLiquidity: boolean
  // Whether the market, once cpmm-multi-2, is one the sports kickoff
  // withdrawal job selects to take liquidity out of at kickoff
  // (inKickoffWithdrawalScope, as findKickoffMarketsInScope selects them).
  kickoffCandidateOnceConverted: boolean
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
    "The market's answers are independent (they don't sum to one); a run with --independent takes these",
  sums_to_one:
    "The market's answers sum to one; a run without --independent takes these",
  sums_to_one_not_boolean:
    "The market's shouldAnswersSumToOne is neither true, false nor unset, so SQL and the app would read it differently",
  answer_resolution_inconsistent:
    'An answer has a resolution without a resolution time, a resolution time without a resolution, or an empty resolution: payouts and the settlement of pending liquidity would count its open answers differently',
  too_few_answers: 'Fewer than two answers',
  answer_resolved: 'An answer is resolved',
  no_open_answer: 'Every answer is resolved',
  answers_cache_missing:
    "The market's data has no answers array, so the handlers would not see its answers",
  answers_cache_malformed:
    "The market's cached answers include one whose id isn't a string",
  answers_cache_stale:
    "The market's cached answers name an answer it doesn't have",
  other_answer_required:
    'Answers can be added, which takes exactly one Other answer',
  other_answer_present:
    'An independent market with an Other answer, which only linked markets have',
  special_liquidity:
    'The market was made in the special liquidity mode (specialLiquidityPerAnswer)',
  pool_too_deep: `A pool side is above ${CONVERSION_MAX_POOL_SIDE}, where small liquidity adds wouldn't change it (a resolved answer's on an independent market: above ${LIQUIDITY_MAGNITUDE_LIMIT}, where the drizzle holds the market's pending liquidity)`,
  pending_liquidity_too_large: `More than ${CONVERSION_MAX_POOL_SIDE} pending, on the market or an open answer, more than the pools can take without rounding`,
  pending_liquidity_dust: `The market has pending liquidity below ${CONVERSION_MIN_PENDING}, which the drizzle can't add soundly`,
  answer_pending_liquidity:
    'An answer has pending liquidity of its own, which linked conversions do not take',
  providers_underpaid: `Some resolution could pay the providers more than ${CONVERSION_PAYOUT_SHORTFALL_TOLERANCE} less than the pools pay`,
  pool_not_positive: `An answer's pool has a side that is not a positive number (on an independent market, below ${CONVERSION_MIN_POOL_SIDE})`,
  answer_p_not_half:
    'An answer holds a p other than 0.5, so its price would change',
  answer_prob_out_of_range: `An answer is below ${CONVERSION_MIN_ANSWER_PROB} or above 1 - ${CONVERSION_MIN_ANSWER_PROB}`,
  probabilities_do_not_sum_to_one: `The probabilities are more than ${CONVERSION_SUM_TO_ONE_TOLERANCE} from summing to one`,
  stored_prob_mismatch:
    "An answer's stored probability differs from what its pool prices it at",
  stored_prob_out_of_range:
    "An open answer's stored probability is below 0 or above 1 (resolution to MKT pays at it)",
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

// What a run reports about a market it converts, or would, without refusing
// it: things that are so before converting and stay so after, and one thing
// converting starts.
export const CONVERSION_NOTES = {
  resting_orders:
    'The market has limit orders neither filled nor cancelled; each answer is its own yes/no market at p = 0.5, so they fill as they would have',
  no_liquidity_providers:
    'The market has no liquidity provisions: resolution pays its pools to nobody, as it would have',
  providers_underpaid: `Some resolution of an answer (YES, NO or a probability) could pay the providers more than ${CONVERSION_PAYOUT_SHORTFALL_TOLERANCE} less than the pools hold, as it would have (payouts under Ṁ0.001 are dropped until #4448); the detail is a bound`,
  no_answer_takes_liquidity:
    "No open answer is within 1%-99%: the market's pending liquidity waits until one is, and resolution pays it out",
  kickoff_candidate:
    "Once cpmm-multi-2, in the sports kickoff withdrawal's scope (findKickoffMarketsInScope): the job can take liquidity out of it at kickoff, as it can't out of a cpmm-multi-1 market",
} as const
export type ConversionNoteCode = keyof typeof CONVERSION_NOTES
export type ConversionNote = {
  code: ConversionNoteCode
  note: string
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

const conversionNote = (
  code: ConversionNoteCode,
  detail?: string
): ConversionNote => ({
  code,
  note: CONVERSION_NOTES[code],
  ...(detail === undefined ? {} : { detail }),
})

const isFiniteNumber = (x: unknown): x is number =>
  typeof x === 'number' && Number.isFinite(x)

const poolOf = (a: Answer) => ({ YES: a.poolYes, NO: a.poolNo })
const label = (a: Answer) => `${a.index} (${a.id})`
// An answer of an independent market that hasn't resolved, as resolution, the
// drizzle and the payouts tell them apart.
const isOpenAnswer = (a: Answer) => !a.resolution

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

// An independent market's answer is paid out on its own: what its providers
// are owed in all if it resolves YES (or NO) is the side of its pool that
// pays, its own pending liquidity, and its share of the market's, which
// resolution splits evenly among the answers still open
// (getIndependentMultiFixedPayouts). Added up here from the rows, as above.
// NaN where it comes to nothing.
export const independentPayoutIfResolves = (
  answer: Answer,
  outcome: 'YES' | 'NO',
  marketSubsidyPoolShare: number
) => {
  const total = sumExactlyIfPossible([
    outcome === 'YES' ? answer.poolYes : answer.poolNo,
    answer.subsidyPool ?? 0,
    marketSubsidyPoolShare,
  ])
  return total > 0 ? total : NaN
}

// The share of an independent market's pending liquidity each open answer
// pays out, as resolution splits it.
const marketSubsidyPoolShare = (answers: Answer[], marketSubsidyPool: number) =>
  marketSubsidyPool / (answers.filter(isOpenAnswer).length || 1)

// The keys of an independent snapshot's payouts: an open answer and how it
// resolves. Not N/A: a cancelled answer refunds its traders first, out of the
// same pool, so what its providers get back depends on every trader's
// position, which the snapshot doesn't read (and converting changes no
// position, no provision and nothing the refund reads of the pools).
export const INDEPENDENT_OUTCOMES = ['YES', 'NO', 'MKT'] as const
export type IndependentOutcome = (typeof INDEPENDENT_OUTCOMES)[number]
export const independentPayoutKey = (
  answerId: string,
  outcome: IndependentOutcome
) => `${answerId}:${outcome}`

// resolutionPayoutIfWins for every answer, in order, in time proportional to
// the number of answers rather than its square (a market of 900 answers
// otherwise takes seconds, under the lock). The terms every winner shares
// (each answer's NO side, the pending liquidity) are summed exactly once,
// into partials that add up to them with no rounding at all; each winner's
// total is then those, less its NO side, plus its YES side, summed exactly
// again: the double nearest the same exact sum, so the same number. Where
// the terms aren't all finite, or are large enough that the exact sum could
// overflow, each is added up on its own, as resolutionPayoutIfWins does.
export const resolutionPayoutsIfWins = (
  answers: Answer[],
  marketSubsidyPool: number
) => {
  const shared = [
    ...answers.map((a) => a.poolNo),
    marketSubsidyPool,
    ...answers.map((a) => a.subsidyPool ?? 0),
  ]
  const terms = [...shared, ...answers.map((a) => a.poolYes)]
  // Folded, not spread into Math.max: a spread of tens of thousands of terms
  // overflows the call stack.
  const largest = terms.reduce((most, x) => Math.max(most, Math.abs(x)), 0)
  if (!terms.every(Number.isFinite) || !(largest < 2 ** 900))
    return answers.map((a) =>
      resolutionPayoutIfWins(answers, a.id, marketSubsidyPool)
    )
  const partials = exactPartials(shared)
  return answers.map((a) => {
    const total = exactSum([...partials, -a.poolNo, a.poolYes])
    return total > 0 ? total : NaN
  })
}

const withoutSubsidy = (answers: Answer[]) =>
  answers.map((a) => ({ ...a, subsidyPool: 0 }))

// The pools and prices of a market, and what they pay out.
export type ConversionSnapshot = {
  // Linked: the payouts below are keyed by the answer that wins.
  // Independent: by an open answer and how it resolves
  // (independentPayoutKey): YES and NO, and in providersPaidIfWins MKT (at
  // the answer's stored probability) as well.
  kind: ConversionKind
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
  // What the pools pay their liquidity providers in each outcome. Linked: if
  // this answer wins, its YES side and every other answer's NO side.
  // Independent: the side of the answer's pool that pays.
  poolPayoutIfWins: { [key: string]: number }
  // The same with the pending liquidity, which resolution pays out too: what
  // the providers are owed in all.
  payoutIfWins: { [key: string]: number }
  // What resolution's payout function pays the market's own providers in all,
  // added up as the decimals they are credited as.
  providersPaidIfWins: { [key: string]: number }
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
  liquidities: LiquidityProvision[] = ALL_PROVIDERS,
  kind: ConversionKind = 'linked'
): ConversionSnapshot => {
  const priceOf = (a: Answer) =>
    priced === 'once-converted' ? probAsCpmmMulti2(a) : probAsCpmmMulti1(a)
  const rows = answers.map((a) => ({
    id: a.id,
    index: a.index,
    text: a.text ?? '',
    poolYes: a.poolYes,
    poolNo: a.poolNo,
    p: answerP(a),
    prob: priceOf(a),
    storedProb: a.prob,
    subsidyPool: a.subsidyPool ?? 0,
  }))
  const answerSubsidy = sumBy(rows, (r) => r.subsidyPool)
  const pendingSubsidy = {
    market: marketSubsidyPool,
    answers: answerSubsidy,
    total: marketSubsidyPool + answerSubsidy,
  }
  if (kind === 'independent') {
    const open = answers.filter(isOpenAnswer)
    const share = marketSubsidyPoolShare(answers, marketSubsidyPool)
    // What resolution's payout function reads of the market.
    const contract = {
      answers,
      subsidyPool: marketSubsidyPool,
    } as unknown as CPMMMultiContract
    const yesNo = (f: (a: Answer, outcome: 'YES' | 'NO') => number) =>
      Object.fromEntries(
        open.flatMap((a) =>
          (['YES', 'NO'] as const).map((outcome) => [
            independentPayoutKey(a.id, outcome),
            f(a, outcome),
          ])
        )
      )
    return {
      kind,
      answers: rows,
      probSum: sumBy(open, priceOf),
      poolPayoutIfWins: yesNo((a, outcome) =>
        independentPayoutIfResolves({ ...a, subsidyPool: 0 }, outcome, 0)
      ),
      payoutIfWins: yesNo((a, outcome) =>
        independentPayoutIfResolves(a, outcome, share)
      ),
      providersPaidIfWins: Object.fromEntries(
        open.flatMap((a) =>
          INDEPENDENT_OUTCOMES.map((outcome) => [
            independentPayoutKey(a.id, outcome),
            exactDecimalSum(
              getIndependentMultiFixedPayouts(
                a,
                outcome,
                contract,
                // No positions: YES, NO and MKT pay the providers the pool by
                // their shares whatever the traders hold.
                [],
                liquidities,
                // A resolution to a probability, at the one it defaults to:
                // the answer's stored probability (getPayouts), which
                // converting leaves as it is.
                a.prob
              ).liquidityPayouts.map((p) => p.payout)
            ),
          ])
        )
      ),
      pendingSubsidy,
    }
  }
  const poolPayouts = resolutionPayoutsIfWins(withoutSubsidy(answers), 0)
  const payouts = resolutionPayoutsIfWins(answers, marketSubsidyPool)
  return {
    kind,
    answers: rows,
    probSum: sumBy(rows, (r) => r.prob),
    poolPayoutIfWins: Object.fromEntries(
      answers.map((a, i) => [a.id, poolPayouts[i]])
    ),
    payoutIfWins: Object.fromEntries(answers.map((a, i) => [a.id, payouts[i]])),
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
    pendingSubsidy,
  }
}

// How a payout's key reads: the answer that wins (linked), or the answer and
// how it resolves (independent).
const outcomeLabel = (kind: ConversionKind, key: string) => {
  if (kind === 'linked') return `if answer ${key} wins`
  const at = key.lastIndexOf(':')
  return `if answer ${key.slice(0, at)} resolves ${key.slice(at + 1)}`
}

// Every amount in a snapshot that is money, and isn't a finite number.
export const nonFiniteAmounts = (snapshot: ConversionSnapshot) => [
  ...Object.entries(snapshot.pendingSubsidy)
    .filter(([, x]) => !isFiniteNumber(x))
    .map(([key, x]) => `pending subsidy (${key}) ${x}`),
  ...(
    [
      ['pools pay', snapshot.poolPayoutIfWins],
      ['providers are owed', snapshot.payoutIfWins],
      ['providers are paid', snapshot.providersPaidIfWins],
    ] as const
  ).flatMap(([what, payouts]) =>
    Object.entries(payouts)
      .filter(([, x]) => !isFiniteNumber(x))
      .map(([key, x]) => `${what} ${x} ${outcomeLabel(snapshot.kind, key)}`)
  ),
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
  if (before.kind !== after.kind)
    differences.push(`a ${before.kind} snapshot against a ${after.kind} one`)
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
    // An answer priced at no number on both sides (a resolved one's empty
    // pool) differs by nothing.
    maxProbDifference = Math.max(
      maxProbDifference,
      Object.is(a.prob, b.prob)
        ? 0
        : Number.isFinite(probDifference)
        ? probDifference
        : Infinity
    )
  }
  // Every outcome either snapshot pays out in.
  for (const [what, payouts] of [
    ['pools pay', 'poolPayoutIfWins'],
    ['providers are owed', 'payoutIfWins'],
    ['providers are paid', 'providersPaidIfWins'],
  ] as const) {
    for (const key of uniq([
      ...Object.keys(before[payouts]),
      ...Object.keys(after[payouts]),
    ])) {
      const payoutBefore = before[payouts][key]
      const payoutAfter = after[payouts][key]
      if (!Object.is(payoutBefore, payoutAfter))
        differences.push(
          `${what} ${payoutBefore} -> ${payoutAfter} ${outcomeLabel(
            before.kind,
            key
          )}`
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
  // Independent markets only: an add to the whole market (the drizzle's
  // market path), or to each answer on its own (drizzleAnswer).
  scope?: 'whole market' | 'each answer'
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
  const payoutsBefore = resolutionPayoutsIfWins(before, 0)
  const payoutsAfter = resolutionPayoutsIfWins(after, 0)
  const increases = payoutsAfter.map((x, i) => x - payoutsBefore[i])
  // Folded rather than spread, which overflows the stack on a market of tens
  // of thousands of answers. Math.min and Math.max carry a NaN through.
  const minPayoutIncrease = increases.reduce((a, x) => Math.min(a, x), Infinity)
  const maxPayoutIncrease = increases.reduce(
    (a, x) => Math.max(a, x),
    -Infinity
  )
  // To the rounding of the payouts themselves, but never more than a
  // millionth of the amount: pools so deep that their payouts can't resolve
  // the amount fail.
  const largestPayout = payoutsAfter.reduce(
    (a, x) => Math.max(a, Math.abs(x)),
    -Infinity
  )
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

// How far an add to one side of an independent answer's pool may land from
// the amount: a millionth of the amount, or the rounding of the side it lands
// on (a few units in its last place) where that is more, up to 1e-8 of a
// mana. A side within CONVERSION_MAX_POOL_SIDE rounds by less than that; a
// deeper one can round a small add away, and fails.
const sideTolerance = (amount: number, side: number) =>
  Math.max(
    1e-6 * amount,
    Math.min(4 * Number.EPSILON * Math.max(1, Math.abs(side)), 1e-8)
  )

// The same check for an independent market once it is cpmm-multi-2, on its
// open answers, by either of the drizzle's two paths, on a copy:
//
// - 'whole market': the market's pending liquidity, by the drizzle's market
//   path (addCpmmMultiLiquidityToAnswersIndependentlyV2). Each open answer
//   takes an equal share: into both sides of its pool, its p floating to
//   hold its probability, where it is within 1%-99%, and otherwise as its
//   own pending liquidity, its pool and p untouched.
// - 'each answer': an answer's own pending liquidity, by drizzleAnswer
//   (addCpmmLiquidity), on the answers within 1%-99% (it leaves the others'
//   pending).
//
// Each answer that takes an add must keep a sound pool and its probability,
// and each side of its pool must rise by the amount: that answer then pays
// out exactly the amount more whichever way it resolves. The increases over
// the outcomes are the sum, over the answers, of what each side gains, with
// the share left pending counted on both sides (resolution pays it out
// either way): the amount, when nothing is lost.
export const probeIndependentLiquidityAdd = (
  openAnswers: Answer[],
  add:
    | { scope: 'whole market'; amount: number }
    | { scope: 'each answer'; amounts: { [answerId: string]: number } }
): LiquidityProbe => {
  const amount =
    add.scope === 'whole market' ? add.amount : sum(Object.values(add.amounts))
  const problems: string[] = []
  const unsound = (problem: string): LiquidityProbe => ({
    amount,
    scope: add.scope,
    sound: false,
    problems: [...problems, problem],
    maxProbDrift: NaN,
    minPayoutIncrease: NaN,
    maxPayoutIncrease: NaN,
  })
  const poolsByAnswer = Object.fromEntries(
    openAnswers.map((a) => [a.id, { pool: poolOf(a), p: answerP(a) }])
  )
  // Each answer's result, and what it was given.
  const results: {
    answer: Answer
    given: number
    pool: { YES: number; NO: number }
    p: number
    pendingSubsidy: number
  }[] = []
  try {
    if (add.scope === 'whole market') {
      const added = addCpmmMultiLiquidityToAnswersIndependentlyV2(
        poolsByAnswer,
        add.amount
      )
      const given = add.amount / Math.max(1, openAnswers.length)
      for (const a of openAnswers) {
        const result = added[a.id]
        if (!result) return unsound(`no result for answer ${label(a)}`)
        results.push({
          answer: a,
          given,
          pool: { YES: result.pool.YES, NO: result.pool.NO },
          p: result.p,
          pendingSubsidy: result.pendingSubsidy,
        })
      }
    } else {
      const byId = new Map(openAnswers.map((a) => [a.id, a]))
      for (const [answerId, given] of Object.entries(add.amounts)) {
        const a = byId.get(answerId)
        if (!a) return unsound(`no open answer ${answerId}`)
        const { newPool, newP } = addCpmmLiquidity(poolOf(a), answerP(a), given)
        results.push({
          answer: a,
          given,
          pool: { YES: newPool.YES, NO: newPool.NO },
          p: newP,
          pendingSubsidy: 0,
        })
      }
    }
  } catch (e) {
    return unsound(
      `the add threw: ${e instanceof Error ? e.message : String(e)}`
    )
  }

  let maxProbDrift = 0
  const increases = { YES: [] as number[], NO: [] as number[] }
  let tolerance = 0
  for (const { answer: a, given, pool, p, pendingSubsidy } of results) {
    // What the add must do with the answer, decided here from its price
    // before the add and not from what the add returned: within 1%-99% it
    // takes its share into its pool, outside it holds the share pending, its
    // pool and p as they were. The add answer by answer only ever goes to
    // answers within the band (drizzleAnswer).
    if (!isDeepenableProb(probAsCpmmMulti2(a))) {
      if (add.scope === 'each answer') {
        problems.push(
          `answer ${label(
            a
          )} is outside 1%-99%, where the drizzle adds none of its own pending`
        )
        continue
      }
      if (
        !Object.is(pool.YES, a.poolYes) ||
        !Object.is(pool.NO, a.poolNo) ||
        !Object.is(p, answerP(a)) ||
        !Object.is(pendingSubsidy, given)
      )
        problems.push(
          `answer ${label(a)}, outside 1%-99%, would hold YES ${pool.YES}, NO ${
            pool.NO
          }, p ${p} and ${pendingSubsidy} pending, from ${given}`
        )
      increases.YES.push(pool.YES - a.poolYes + pendingSubsidy)
      increases.NO.push(pool.NO - a.poolNo + pendingSubsidy)
      continue
    }
    if (pendingSubsidy !== 0)
      problems.push(
        `answer ${label(
          a
        )}, within 1%-99%, would leave ${pendingSubsidy} of ${given} pending`
      )
    if (isDrainedPool(pool) || !(p > 0 && p < 1))
      problems.push(
        `answer ${label(a)} would hold YES ${pool.YES}, NO ${pool.NO}, p ${p}`
      )
    const drift = Math.abs(
      getCpmmProbability(pool, p) - getCpmmProbability(poolOf(a), answerP(a))
    )
    maxProbDrift = Math.max(maxProbDrift, Number.isFinite(drift) ? drift : 1)
    for (const side of ['YES', 'NO'] as const) {
      const increase = pool[side] - poolOf(a)[side]
      const sideTol = sideTolerance(given, pool[side])
      tolerance += sideTol
      if (!(Math.abs(increase - given) <= sideTol))
        problems.push(
          `answer ${label(
            a
          )}'s ${side} side would rise by ${increase}, not ${given}`
        )
      // A share smaller than the side's own rounding: within the tolerance
      // above, and yet half of it or more never reaches the pool, while the
      // drizzle takes all of it off pending.
      else if (!(Math.abs(increase - given) < given / 2))
        problems.push(
          `answer ${label(
            a
          )}'s ${side} side would round ${given} to ${increase}`
        )
      increases[side].push(increase + pendingSubsidy)
    }
  }
  if (maxProbDrift > 1e-9)
    problems.push(`a probability would move by ${maxProbDrift}`)
  const totals = [sum(increases.YES), sum(increases.NO)]
  const minPayoutIncrease = Math.min(...totals)
  const maxPayoutIncrease = Math.max(...totals)
  // Implied by the checks on each answer above (each side within its
  // tolerance of what the answer was given, a pending amount exactly that):
  // kept as the statement of what the add must do, that the amount goes in
  // whole.
  if (
    !(Math.abs(minPayoutIncrease - amount) <= Math.max(tolerance, 1e-9)) ||
    !(Math.abs(maxPayoutIncrease - amount) <= Math.max(tolerance, 1e-9))
  )
    problems.push(
      `the pools and pending liquidity would rise by ${minPayoutIncrease} to ${maxPayoutIncrease}, not ${amount}`
    )
  return {
    amount,
    scope: add.scope,
    sound: problems.length === 0,
    problems,
    maxProbDrift,
    minPayoutIncrease,
    maxPayoutIncrease,
  }
}

// The amounts the liquidity check adds: what the market has pending, which
// the drizzle adds once it converts (all of it when it is 1 or less, a part
// otherwise; none at all below CONVERSION_DRIZZLE_MIN_PENDING), a single
// mana, and a round amount.
export const liquidityProbeAmounts = (state: ConversionMarketState) =>
  sortBy(
    uniq([
      ...(isFiniteNumber(state.subsidyPool) &&
      state.subsidyPool >= CONVERSION_DRIZZLE_MIN_PENDING
        ? [state.subsidyPool]
        : []),
      CONVERSION_SMALL_PROBE_AMOUNT,
      CONVERSION_PROBE_AMOUNT,
    ])
  )

// The adds the liquidity check makes to an independent market's answers one
// by one, on those within 1%-99% (drizzleAnswer adds to no other): a single
// mana to each, a round amount to each, and each one's own pending
// liquidity, where any has some, which the drizzle adds once it converts.
export const independentAnswerProbeAmounts = (openAnswers: Answer[]) => {
  const deepenable = openAnswers.filter((a) =>
    isDeepenableProb(probAsCpmmMulti2(a))
  )
  if (deepenable.length === 0) return []
  const each = (amount: number) =>
    Object.fromEntries(deepenable.map((a) => [a.id, amount]))
  const pending = deepenable.filter(
    (a) =>
      isFiniteNumber(a.subsidyPool) &&
      a.subsidyPool >= CONVERSION_DRIZZLE_MIN_PENDING
  )
  return [
    each(CONVERSION_SMALL_PROBE_AMOUNT),
    each(CONVERSION_PROBE_AMOUNT),
    ...(pending.length > 0
      ? [Object.fromEntries(pending.map((a) => [a.id, a.subsidyPool]))]
      : []),
  ]
}

export type ScreenResult = {
  refusals: ConversionRefusal[]
  // What the run reports without refusing the market.
  notes: ConversionNote[]
  // The market as it prices before converting, where the screens got as far
  // as taking it (takeConversionSnapshot, with its provisions).
  before?: ConversionSnapshot
  // One a probe amount, where the market got as far as the liquidity check.
  liquidityProbes?: LiquidityProbe[]
}

export type ScreenOptions = {
  // Which markets the run converts: linked (the default) or independent.
  kind?: ConversionKind
  // Wave 2: take a linked market with limit orders neither filled nor
  // cancelled. Converting leaves every answer at p = 0.5 and every pool as it
  // was, and at p = 0.5 everywhere cpmm-multi-2 matches and fills limit orders
  // with the very code cpmm-multi-1 does (calculateCpmmMultiArbitrageBet and
  // computeFills tell the two apart by p, never by mechanism), so an order
  // placed before the conversion fills after it exactly as it would have
  // before. Nothing about an order is the mechanism's: its price, amount,
  // fills, expiry and maker are read the same way by both. See
  // dev-docs/cpmm-multi-2-conversion.md. Independent runs take such markets
  // whatever this says: each answer is its own yes/no market, filled by
  // computeFills at its own p.
  allowRestingOrders?: boolean
}

type Refuse = (code: ConversionRefusalCode, detail?: string) => void
type SubScreenResult = {
  before?: ConversionSnapshot
  liquidityProbes?: LiquidityProbe[]
}
type Note = (code: ConversionNoteCode, detail?: string) => void

// The checks on the market's cached answers, which both kinds share.
const checkAnswerCache = (state: ConversionMarketState, refuse: Refuse) => {
  if (state.cachedAnswersMalformed) refuse('answers_cache_malformed')
  if (state.cachedAnswerIds === undefined) refuse('answers_cache_missing')
  else {
    const live = new Set(state.answers.map((a) => a.id))
    const stale = state.cachedAnswerIds.filter((id) => !live.has(id))
    if (stale.length > 0) refuse('answers_cache_stale', stale.join(', '))
  }
}

// Whether the providers' shares of the pools can be paid out at all: some
// provisions, and shares of them that are finite and add up to the whole.
// Unsound shares are refused; no provisions at all are reported by
// `noProviders`.
const checkLiquidityShares = (
  state: ConversionMarketState,
  refuse: Refuse,
  noProviders: () => void
) => {
  if (state.liquidities.length === 0) {
    noProviders()
    return false
  }
  const weights = Object.values(getCpmmLiquidityPoolWeights(state.liquidities))
  if (
    weights.length === 0 ||
    !weights.every((w) => isFiniteNumber(w) && w > 0) ||
    !(Math.abs(sum(weights) - 1) <= 1e-9)
  ) {
    refuse(
      'liquidity_weights_unsound',
      `${weights.length} providers, shares summing to ${sum(weights)}`
    )
    return false
  }
  return true
}

const describePools = (answers: Answer[]) =>
  answers.map((a) => `${label(a)}: YES ${a.poolYes}, NO ${a.poolNo}`).join('; ')

// Every reason this market can't be converted now (none means it can), what
// the run reports about it without refusing it, and the liquidity check where
// the market got as far as it.
//
// A market that is cpmm-multi-2 already is not refused here: ask
// isAlreadyCpmmMulti2 first.
export const screenMarket = (
  state: ConversionMarketState,
  now: number,
  options: ScreenOptions = {}
): ScreenResult => {
  const refusals: ConversionRefusal[] = []
  const notes: ConversionNote[] = []
  const refuse: Refuse = (code, detail) => refusals.push(refusal(code, detail))
  const note: Note = (code, detail) => notes.push(conversionNote(code, detail))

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
  // Which kind the market is decides which run takes it, and how it trades.
  if (state.sumsToOneNotBoolean) refuse('sums_to_one_not_boolean')

  // The rest reads the answers as a cpmm-multi-1 multiple choice market's.
  if (!isCpmmMulti1MultipleChoice(state)) return { refusals, notes }

  const { before, liquidityProbes } =
    options.kind === 'independent'
      ? screenIndependentAnswers(state, refusals, refuse, note)
      : screenLinkedAnswers(state, refusals, refuse, options)
  if (refusals.length === 0 && state.kickoffCandidateOnceConverted)
    note('kickoff_candidate')
  return {
    refusals,
    notes,
    ...(before ? { before } : {}),
    ...(liquidityProbes ? { liquidityProbes } : {}),
  }
}

// A linked market's answers: they sum to one, and none has resolved.
const screenLinkedAnswers = (
  state: ConversionMarketState,
  // Everything refused so far, the checks above included.
  refusals: ConversionRefusal[],
  refuse: Refuse,
  options: ScreenOptions
): SubScreenResult => {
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

  // Any number of answers from two: trades on a converted market at p = 0.5
  // take as long as they did before it converted, up to the 900 answers of
  // the largest open market.
  const { answers } = state
  if (answers.length < 2) refuse('too_few_answers', `${answers.length}`)

  const resolved = answers.filter(
    (a) => a.resolution != null || a.resolutionTime != null
  )
  if (resolved.length > 0)
    refuse('answer_resolved', resolved.map(label).join(', '))

  checkAnswerCache(state, refuse)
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

  const sharesSound = checkLiquidityShares(state, refuse, () =>
    refuse('no_liquidity_providers')
  )

  // Sides under CONVERSION_MIN_POOL_SIDE price differently here and in the
  // eligibility query.
  const badPools = answers.filter(
    (a) =>
      !isFiniteNumber(a.poolYes) ||
      !isFiniteNumber(a.poolNo) ||
      isDrainedPool(poolOf(a)) ||
      !(a.poolYes >= CONVERSION_MIN_POOL_SIDE) ||
      !(a.poolNo >= CONVERSION_MIN_POOL_SIDE)
  )
  if (badPools.length > 0) refuse('pool_not_positive', describePools(badPools))
  const badSubsidy = answers.filter(
    (a) => !isFiniteNumber(a.subsidyPool ?? 0) || (a.subsidyPool ?? 0) < 0
  )
  const deep = answers.filter(
    // Infinite or missing sides are pool_not_positive.
    (a) =>
      (isFiniteNumber(a.poolYes) && a.poolYes > CONVERSION_MAX_POOL_SIDE) ||
      (isFiniteNumber(a.poolNo) && a.poolNo > CONVERSION_MAX_POOL_SIDE)
  )
  if (deep.length > 0) refuse('pool_too_deep', describePools(deep))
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
  if (badPools.length > 0 || answers.length === 0) return {}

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

  checkStoredProbs(answers, refuse)
  checkRepriced(answers, refuse)

  // The liquidity checks run the cpmm-multi-2 add, which takes the market as
  // one whose answers sum to one and price as cpmm-multi-2 would.
  if (refusals.length > 0) return { before: snapshot }

  const poolsByAnswer = Object.fromEntries(
    answers.map((a) => [a.id, { pool: poolOf(a), p: answerP(a) }])
  )
  if (!canDeployCpmmMulti2Liquidity(poolsByAnswer)) {
    refuse('no_answer_takes_liquidity')
    return { before: snapshot }
  }
  const liquidityProbes = liquidityProbeAmounts(state).map((amount) =>
    probeCpmmMulti2LiquidityAdd(answers, amount)
  )
  refuseUnsound(liquidityProbes, refuse)
  return { before: snapshot, liquidityProbes }
}

// An independent market's answers: each its own yes/no market, resolving on
// its own. What converting changes for them is how liquidity goes in
// (losslessly, and only within 1%-99%); trades, fills and payouts at p = 0.5
// run the same code on both mechanisms. So this takes what that code takes
// alike either way (resolved answers, answers' own pending liquidity,
// resting orders, any price), refuses what the new liquidity adds couldn't
// take soundly, and reports what is so before and after alike.
const screenIndependentAnswers = (
  state: ConversionMarketState,
  refusals: ConversionRefusal[],
  refuse: Refuse,
  note: Note
): SubScreenResult => {
  if (state.shouldAnswersSumToOne) refuse('sums_to_one')
  if (state.hasSpecialLiquidity) refuse('special_liquidity')
  if (!state.hasSubsidyPool) refuse('subsidy_pool_missing')
  if (!isFiniteNumber(state.subsidyPool) || state.subsidyPool < 0)
    refuse('subsidy_not_finite', `pending ${state.subsidyPool}`)
  if (!isFiniteNumber(state.totalLiquidity))
    refuse('subsidy_not_finite', `total ${state.totalLiquidity}`)
  if (state.restingOrders > 0)
    note(
      'resting_orders',
      `${state.restingOrders} (${state.expiredRestingOrders} of them expired, not yet cancelled)`
    )

  const { answers } = state
  const open = answers.filter(isOpenAnswer)
  if (answers.length < 2) refuse('too_few_answers', `${answers.length}`)
  if (answers.length > 0 && open.length === 0) refuse('no_open_answer')
  // Payouts count an answer open by its resolution, the settlement of the
  // market's pending liquidity by its resolution time, and the earmarking of
  // a whole-market add and the drizzle by a null resolution in SQL: only rows
  // where all three agree count the same open answers everywhere.
  // Set means not null, here and in the eligibility query. A resolution time
  // of 0, the epoch, is refused as well: settlement reads it as unset. So is
  // one that isn't a finite number: Postgres's 'infinity', or a date past
  // what JavaScript can hold, reads as NaN, which settlement also reads as
  // unset while payouts count the answer resolved.
  const inconsistent = answers.filter(
    (a) =>
      (a.resolution != null && !a.resolution) ||
      (a.resolution != null) !== (a.resolutionTime != null) ||
      (a.resolutionTime != null &&
        (!Number.isFinite(a.resolutionTime) || a.resolutionTime === 0))
  )
  if (inconsistent.length > 0)
    refuse(
      'answer_resolution_inconsistent',
      inconsistent
        .map(
          (a) =>
            `${label(a)}: resolution ${JSON.stringify(
              a.resolution ?? null
            )}, time ${a.resolutionTime ?? null}`
        )
        .join('; ')
    )

  checkAnswerCache(state, refuse)
  const others = answers.filter((a) => a.isOther)
  if (others.length > 0)
    refuse('other_answer_present', others.map(label).join(', '))

  if (state.answersWithNullBalances.length > 0)
    refuse('answer_balance_missing', state.answersWithNullBalances.join(', '))

  const sharesSound = checkLiquidityShares(state, refuse, () =>
    note('no_liquidity_providers')
  )

  // An open answer's pool takes trades and liquidity. A resolved one's is
  // read again if the answer is unresolved, which on cpmm-multi-2 prices it
  // from its pool: a pool of nothing can't be priced, and the unresolve
  // fails. So every side, open or resolved, is a number of at least
  // CONVERSION_MIN_POOL_SIDE.
  const badPools = answers.filter(
    (a) =>
      !isFiniteNumber(a.poolYes) ||
      !isFiniteNumber(a.poolNo) ||
      isDrainedPool(poolOf(a)) ||
      !(a.poolYes >= CONVERSION_MIN_POOL_SIDE) ||
      !(a.poolNo >= CONVERSION_MIN_POOL_SIDE)
  )
  if (badPools.length > 0) refuse('pool_not_positive', describePools(badPools))
  // An open answer deeper than CONVERSION_MAX_POOL_SIDE wouldn't take small
  // adds exactly. A resolved one takes none, but the market drizzle checks
  // every answer's sides against LIQUIDITY_MAGNITUDE_LIMIT and, on either
  // mechanism, holds the market's pending liquidity while one is past it:
  // the liquidity check below would pass an add the drizzle never makes.
  const deep = answers.filter((a) => {
    const limit = isOpenAnswer(a)
      ? CONVERSION_MAX_POOL_SIDE
      : LIQUIDITY_MAGNITUDE_LIMIT
    return (
      (isFiniteNumber(a.poolYes) && a.poolYes > limit) ||
      (isFiniteNumber(a.poolNo) && a.poolNo > limit)
    )
  })
  if (deep.length > 0) refuse('pool_too_deep', describePools(deep))
  const badSubsidy = answers.filter(
    (a) => !isFiniteNumber(a.subsidyPool ?? 0) || (a.subsidyPool ?? 0) < 0
  )
  if (badSubsidy.length > 0)
    refuse(
      'subsidy_not_finite',
      badSubsidy.map((a) => `${label(a)}: pending ${a.subsidyPool}`).join('; ')
    )
  const tooMuchPending = [
    ...(state.subsidyPool > CONVERSION_MAX_POOL_SIDE
      ? [`the market: ${state.subsidyPool}`]
      : []),
    ...open
      .filter((a) => (a.subsidyPool ?? 0) > CONVERSION_MAX_POOL_SIDE)
      .map((a) => `${label(a)}: ${a.subsidyPool}`),
  ]
  if (tooMuchPending.length > 0)
    refuse('pending_liquidity_too_large', tooMuchPending.join('; '))

  const notHalf = answers.filter((a) => answerP(a) !== 0.5)
  if (notHalf.length > 0)
    refuse(
      'answer_p_not_half',
      notHalf.map((a) => `${label(a)}: p ${a.p}`).join('; ')
    )

  if (badPools.length > 0 || open.length === 0) return {}

  const snapshot = takeConversionSnapshot(
    answers,
    state.subsidyPool,
    'before-converting',
    state.liquidities,
    'independent'
  )
  const nonFinite = nonFiniteAmounts(snapshot)
  if (nonFinite.length > 0) refuse('payout_not_finite', nonFinite.join('; '))
  else if (sharesSound) {
    const at = (a: Answer, outcome: 'YES' | 'NO') => {
      const key = independentPayoutKey(a.id, outcome)
      return {
        owed: snapshot.payoutIfWins[key],
        paid: snapshot.providersPaidIfWins[key],
      }
    }
    const shortfall = open.reduce(
      (most, a) =>
        Math.max(most, independentShortfallBound(at(a, 'YES'), at(a, 'NO'))),
      0
    )
    if (!(shortfall <= CONVERSION_PAYOUT_SHORTFALL_TOLERANCE))
      note('providers_underpaid', `up to ${shortfall} unpaid`)
  }

  // A resolved answer's stored probability is its resolution's.
  checkStoredProbs(open, refuse)
  checkRepriced(answers, refuse)

  if (refusals.length > 0) return { before: snapshot }

  const poolsByAnswer = Object.fromEntries(
    open.map((a) => [a.id, { pool: poolOf(a), p: answerP(a) }])
  )
  const liquidityProbes = [
    // The drizzle leaves the market's pending liquidity where it is while no
    // open answer is within 1%-99%.
    ...(canDeployCpmmMulti2Liquidity(poolsByAnswer)
      ? liquidityProbeAmounts(state).map((amount) =>
          probeIndependentLiquidityAdd(open, { scope: 'whole market', amount })
        )
      : []),
    ...independentAnswerProbeAmounts(open).map((amounts) =>
      probeIndependentLiquidityAdd(open, { scope: 'each answer', amounts })
    ),
  ]
  if (!canDeployCpmmMulti2Liquidity(poolsByAnswer))
    note(
      'no_answer_takes_liquidity',
      state.subsidyPool > 0 ? `${state.subsidyPool} pending` : undefined
    )
  refuseUnsound(liquidityProbes, refuse)
  return { before: snapshot, liquidityProbes }
}

const checkStoredProbs = (answers: Answer[], refuse: Refuse) => {
  const outside = answers.filter((a) => !(a.prob >= 0 && a.prob <= 1))
  if (outside.length > 0)
    refuse(
      'stored_prob_out_of_range',
      outside.map((a) => `${label(a)}: ${a.prob}`).join('; ')
    )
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
}

const checkRepriced = (answers: Answer[], refuse: Refuse) => {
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
}

const refuseUnsound = (probes: LiquidityProbe[], refuse: Refuse) => {
  const unsound = probes.filter((probe) => !probe.sound)
  if (unsound.length > 0)
    refuse(
      'liquidity_add_unsound',
      unsound
        .map(
          (probe) =>
            `adding ${probe.amount}${
              probe.scope ? ` (${probe.scope})` : ''
            }: ${probe.problems.join('; ')}`
        )
        .join(' | ')
    )
}

// The refusals alone.
export const screenMarketForConversion = (
  state: ConversionMarketState,
  now: number,
  options: ScreenOptions = {}
) => screenMarket(state, now, options).refusals
