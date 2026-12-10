import { groupBy, mapValues } from 'lodash'
import {
  DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
  HOUSE_LIQUIDITY_PROVIDER_ID,
} from './antes'
import {
  getCpmmLiquidityPoolWeights,
  getCpmmMulti2SumToOneMaxPayout,
  getCpmmMulti2SumToOneRemovalLimit,
  getCpmmMulti2SumToOneWorstPayout,
  getCpmmProbability,
  getLiquidityProvidersNetTotal,
  getLiquiditySharesByUser,
  getLiquiditySharesTotal,
  getLiquidityWithdrawalShares,
  LIQUIDITY_PAYOUT_ROUNDING_MAX_ERROR,
  LIQUIDITY_SHARE_MOVE_MAX_ERROR,
  liquiditySettlementRoundsExactly,
  maximumRemovableLiquidity,
  MINIMUM_LIQUIDITY,
  removeCpmmLiquidity,
  removeCpmmMulti2SumToOneLiquidity,
} from './calculate-cpmm'
import {
  Contract,
  CPMMMultiContract,
  isMultiCpmm,
  LINKED_MULTI_POOL_WITHDRAWAL_ENABLED,
  LP_UNITS_ENABLED,
  marketUsesLpUnits,
} from './contract'
import type { ErrorCode } from './api/utils'
import { LiquidityProvision } from './liquidity-provision'
import {
  getJointPending,
  getLiquidityPoolsAndBuckets,
  getLiquidityPoolsValue,
  getPendingBucketSplit,
  hasOwnPending,
  isWithinLiquidityMagnitude,
  LIQUIDITY_MAGNITUDE_LIMIT,
  LiquidityPools,
  PendingBucket,
} from './liquidity-units'
import { formatMoneyWithDecimals } from './util/format'
import { exactDecimalSum, exactSum } from './util/math'

// Withdrawing liquidity from a market: the one place the amounts come from,
// for the API (removeContractLiquidityInTx in backend/shared), the site's
// preview, and the sports kickoff job and its dry run.
//
// On a market that keeps LP shares (marketUsesLpUnits), a withdrawal pulls
// from everything, in proportion:
//
// 1. Pending liquidity first, from every bucket (the market's and each
//    answer's) by the same fraction. Each row's own pending goes back to its
//    provider, and the row's `pending` is lowered. The joint part of each
//    bucket is paid out by LP shares.
// 2. The rest from the pools, holding every price and taking the same amount
//    off what every outcome pays (removeCpmmLiquidity,
//    removeCpmmMulti2SumToOneLiquidity), paid out by LP shares.
// 3. Every provider gives up the LP shares their part is worth: with V what
//    the pools and joint pending are worth and S the shares out, a part of
//    A burns A·S / V. So a share is worth V / S before and after, and
//    nobody's value moves.
//
// No provider is paid back more than they have put in, net, because a
// cancellation refunds each one their net. Own pending coming back never
// breaks that: the add is in its provider's net. What a provider is paid by
// their LP shares is capped at their net less ALL of their own pending (not
// only the part coming back now), so the rest of their pending can always be
// returned later. A provider at that cap is paid up to it and burns only
// the shares that payment is worth; the rest of their shares stay in the
// market, as does the mana (the pools give up that much less). Everyone
// else is paid in full: one provider's cap never lowers another's credit.
//
// So after any withdrawal every provider's net is at least their own pending,
// with one exception: a provider who had already taken out more than they
// put in (rows from before withdrawals went to everyone) and then added.
// Their net was below their pending before; they get their pending back
// whole, as it is theirs, and nothing by shares, so their net ends exactly
// as far below their pending as it was, never further.
//
// A market that keeps no LP shares yet (no row carries them, and the switch
// is off) is withdrawn from as before them: the market's own pending
// liquidity, then a binary market's pool, to every provider in proportion to
// what they have put in, net, and strictly less than that total.

export type LiquidityWithdrawalRequest =
  // This much, pending liquidity first.
  | { amount: number }
  // All pending liquidity, from every bucket, then the pools down to this
  // worst-case payout, or as near it as the checks allow. Worked out from
  // exact sums, so no residue of pending is left behind by a rounded amount.
  | { allPendingThenPoolsDownTo: number }

export type LiquidityWithdrawalSwitches = {
  // Whether new adds are recorded as their provider's own pending liquidity.
  // A market that keeps LP shares counts in them once this is on (or once a
  // row carries them).
  lpUnitsEnabled: boolean
  // Whether the answers' pools of a linked market give anything back.
  linkedPoolWithdrawalEnabled: boolean
  // The fewest shares any pool side keeps: MINIMUM_LIQUIDITY unless given.
  // The kickoff withdrawal gives KICKOFF_POOL_FLOOR, so that a long shot's
  // thin side (a fight's 1% draw has about 12 NO shares) doesn't stop the
  // house taking its liquidity out before the game.
  poolFloor?: number
}

// The floor the switches give, if it is a positive number no larger than
// MINIMUM_LIQUIDITY; MINIMUM_LIQUIDITY otherwise.
export const getPoolFloor = (switches: LiquidityWithdrawalSwitches) => {
  const floor = switches.poolFloor
  return floor !== undefined &&
    Number.isFinite(floor) &&
    floor > 0 &&
    floor <= MINIMUM_LIQUIDITY
    ? floor
    : MINIMUM_LIQUIDITY
}

export type LiquidityWithdrawalState = {
  // The market, with its answers, and all of its liquidity rows, read under
  // the market's lock.
  contract: Contract
  liquidities: LiquidityProvision[]
  // Who is withdrawing.
  userId: string
  // The largest of the providers' own trading positions, sales and loans on
  // the market, which settlement adds to their liquidity payout in one sum
  // (liquiditySettlementRoundsExactly). 0 where it isn't known (a preview).
  largestPosition?: number
}

// What can stop a withdrawal, or hold part of one back.
export type LiquidityWithdrawalCheck =
  // A pool side would fall under its floor (MINIMUM_LIQUIDITY, or the
  // switches' poolFloor), or the worst outcome would be left unfunded.
  | 'floor'
  // An answer's p would be pushed outside 1%-99%.
  | 'band'
  // A price would move.
  | 'price'
  // The pools are too large to take the amount off exactly, or not valid.
  | 'pools'
  // The answers' pools of this market give nothing back (the switch is off,
  // or the market keeps no LP shares).
  | 'linked-pools'
  // A provider is paid no more than their net (`userId`: whose).
  | 'net'
  // Before LP shares: less than the providers' net total.
  | 'net-total'
  // The rows written would move a provider's share of what is left.
  | 'share-shift'
  // The market's payouts are too large to settle to within the bound.
  | 'settlement'
  // On a market that keeps LP shares, an amount above the most named
  // (mostWithdrawable), though it passes: the checks of rounding refuse
  // amounts under it.
  | 'over-most'

export type LiquidityWithdrawalRefusalCode =
  | LiquidityWithdrawalCheck
  | 'unsupported-market'
  | 'resolved'
  | 'deleted'
  | 'resolved-answer'
  | 'not-permitted'
  | 'invalid-request'
  | 'invalid-pending'
  | 'no-liquidity'
  | 'no-value'
  | 'nothing-to-withdraw'
  // A pool side, pending balance or the amount is past
  // LIQUIDITY_MAGNITUDE_LIMIT.
  | 'too-large'
  // From removeContractLiquidityInTx (backend/shared), before a plan: the
  // market isn't there, or a withdrawal with the caller's key already is.
  | 'not-found'
  | 'already-withdrawn'

// The market's liquidity as a withdrawal finds it.
export type LiquidityWithdrawalSnapshot = {
  mode: 'units' | 'legacy'
  // Every bucket of pending liquidity, the market's first, split between
  // the rows that own part of it and what is joint.
  buckets: PendingBucket[]
  totalPending: number
  // The least the pools pay the providers in any outcome (P).
  worstCasePayout: number
  // What the pools and joint pending liquidity are worth at prices now (V),
  // and the LP shares out (S). A share is worth V / S.
  poolValue: number
  shares: number
}

export type LiquidityWithdrawalRefusal = {
  ok: false
  code: LiquidityWithdrawalRefusalCode
  // The HTTP status the API answers with.
  status: ErrorCode
  message: string
  // The most that can be asked for now and pass, where that applies.
  mostWithdrawable?: number
  // For an intent that comes to nothing: what holds the pools' part back.
  binds?: { check: LiquidityWithdrawalCheck; userId?: string }[]
  // For an intent: what it asked for (all pending plus the pools down to the
  // target), once the market could be read.
  amountAsked?: number
  // The market as found, once it could be read.
  snapshot?: LiquidityWithdrawalSnapshot
}

// What the caps on providers' parts held back: it stays in the market, in
// the pools as far as they were asked for it and as joint pending liquidity
// beyond that. For each provider at their cap, in order of user id: their
// part by LP shares before the cap and what they were paid of it, the
// difference, and the LP shares they keep beyond what the fraction everyone
// else burns would have left them.
export type LiquidityWithdrawalHeldBack = {
  total: number
  inPools: number
  inPending: number
  providers: {
    userId: string
    entitled: number
    paid: number
    excess: number
    sharesBefore: number
    sharesBurned: number
    sharesKept: number
  }[]
}

// What a preview of a withdrawal shows, from the plan the server works out
// (market/:contractId/liquidity-withdrawal-preview): the most that can be
// withdrawn, each provider's part, and the pending liquidity and pool it
// leaves; or why it is refused.
export type LiquidityWithdrawalPreview =
  | {
      ok: true
      amountPlanned: number
      mostWithdrawable: number
      providers: { userId: string; credit: number; ownPending: number }[]
      after: {
        subsidyPool: number
        answerSubsidyPools: { [answerId: string]: number }
        pool?: { YES: number; NO: number }
      }
    }
  | {
      ok: false
      code: LiquidityWithdrawalRefusalCode
      message: string
      mostWithdrawable?: number
    }

export const toLiquidityWithdrawalPreview = (
  plan: LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal
): LiquidityWithdrawalPreview =>
  plan.ok
    ? {
        ok: true,
        amountPlanned: plan.amountPlanned,
        mostWithdrawable: plan.mostWithdrawable,
        providers: plan.providers.map(({ userId, credit, ownPending }) => ({
          userId,
          credit,
          ownPending,
        })),
        after: {
          subsidyPool: plan.after.subsidyPool,
          answerSubsidyPools: plan.after.answerSubsidyPools,
          ...(plan.after.pool ? { pool: plan.after.pool } : {}),
        },
      }
    : {
        ok: false,
        code: plan.code,
        message: plan.message,
        ...(plan.mostWithdrawable !== undefined
          ? { mostWithdrawable: plan.mostWithdrawable }
          : {}),
      }

export type LiquidityWithdrawalProvider = {
  userId: string
  // What they are paid now: one REMOVE_SUBSIDY credit.
  credit: number
  // Of which their own pending liquidity coming back, and their part by LP
  // shares.
  ownPending: number
  byShares: number
  // Their part by LP shares before the cap on it, and whether it was cut.
  entitled: number
  capped: boolean
  // Their LP shares before, and those the withdrawal burns.
  sharesBefore: number
  sharesBurned: number
  // The row the withdrawal writes for them (with withdrawnBy and the
  // caller's data added by the writer).
  row: { amount: number; shares?: number }
}

export type LiquidityWithdrawalPlan = {
  ok: true
  snapshot: LiquidityWithdrawalSnapshot
  // What was asked for (for an intent: all pending plus the pools down to
  // the target), what the plan pays out, and the most that can be asked for
  // now and pass.
  amountAsked: number
  amountPlanned: number
  mostWithdrawable: number
  // What holds the plan below what was asked, or would stop more: the
  // pools' own limits, and each provider paid no more than their net.
  binds: { check: LiquidityWithdrawalCheck; userId?: string }[]
  // The plan's two parts: out of pending liquidity, and out of the pools.
  pendingTaken: number
  poolAmount: number
  // The least the pools pay the providers in any outcome, before and after.
  worstCasePayout: { before: number; after: number }
  // The fraction of everyone's LP shares burned (a provider at their cap
  // burns less).
  burnFraction: number
  // Every bucket: what leaves it for the rows that own part of it, and of
  // its joint part.
  buckets: {
    answerId?: string
    before: number
    joint: number
    ownTaken: number
    jointTaken: number
    after: number
  }[]
  // The add rows whose `pending` is lowered: before, after, what comes
  // off it, and the mana returned to the row's provider. `taken` is what
  // is written, off what the row says: `after` is a double, which can't
  // hold every balance less a small amount.
  pendingRows: {
    id: string
    userId: string
    answerId?: string
    before: number
    after: number
    taken: number
    returned: number
  }[]
  // Everyone paid, in order of user id.
  providers: LiquidityWithdrawalProvider[]
  // Every provider held at their cap, in order of user id: their part by LP
  // shares before the cap, and what they were paid of it. One with no room
  // left is paid nothing and is not among `providers`; their LP shares all
  // stay in the market.
  capped: { userId: string; entitled: number; byShares: number }[]
  // What the plan took from the buckets and the pools before the caps held
  // any of it back (amountPlanned plus heldBack.total, to rounding), and
  // what they held back.
  amountBeforeCaps: number
  heldBack: LiquidityWithdrawalHeldBack
  // The pools and buckets once it is written.
  after: {
    subsidyPool: number
    answerSubsidyPools: { [answerId: string]: number }
    // A binary market's pool, when the withdrawal changes it.
    pool?: { YES: number; NO: number }
    p?: number
    // The answers' pools, when it changes them.
    answers?: {
      id: string
      poolYes: number
      poolNo: number
      p: number
      prob: number
    }[]
  }
}

// The switches as committed (contract.ts), read when called.
export const getCommittedLiquidityWithdrawalSwitches =
  (): LiquidityWithdrawalSwitches => ({
    lpUnitsEnabled: LP_UNITS_ENABLED,
    linkedPoolWithdrawalEnabled: LINKED_MULTI_POOL_WITHDRAWAL_ENABLED,
  })

// A multiple choice market whose answers sum to one, on cpmm-multi-2. Its
// providers are paid out of every answer's pool and every pending subsidy
// together (getMultiLiquidityPoolPayouts), whichever answer wins. So mana
// taken out of pending liquidity comes out of what every outcome pays them
// by the same amount, as it does on a binary market, and so does mana taken
// out of the pools by removeCpmmMulti2SumToOneLiquidity.
const isLinkedMultiCpmm2 = (
  contract: Contract
): contract is CPMMMultiContract =>
  isMultiCpmm(contract) &&
  contract.mechanism === 'cpmm-multi-2' &&
  contract.outcomeType === 'MULTIPLE_CHOICE' &&
  contract.shouldAnswersSumToOne

type Refuse = (
  code: LiquidityWithdrawalRefusalCode,
  message: string,
  status?: ErrorCode
) => LiquidityWithdrawalRefusal

const refusal: Refuse = (code, message, status = 403) => ({
  ok: false,
  code,
  status,
  message,
})

// Whole cents of an amount, rounded down. The amount can be the double just
// under a whole number of cents (1.15 is 1.1499999999999999), which a plain
// floor of amount × 100 would take a cent off.
const toCents = (amount: number) =>
  Math.floor(amount * 100 * (1 + 1e-12) + 1e-9)
const cents = (amount: number) => toCents(amount) / 100

// A market, or an amount, past LIQUIDITY_MAGNITUDE_LIMIT.
const tooLarge = (): LiquidityWithdrawalRefusal => ({
  ...refusal(
    'too-large',
    `This market's liquidity is too large to withdraw from exactly: ${atMost(
      0
    )}`
  ),
  mostWithdrawable: 0,
})

const atMost = (most: number) =>
  `at most ${formatMoneyWithDecimals(
    most
  )} can be withdrawn from this market now`

// Taking `amount` out of the pools, holding every price: the pools after,
// or which of their limits stops it. On a market that keeps LP shares
// (`stored`), the pools as they would be stored are checked too: at the
// same prices, and worth exactly `amount` less at them, to within
// LIQUIDITY_PAYOUT_ROUNDING_MAX_ERROR (a lopsided pool whose price comes
// back a hair off would be worth more or less than what was paid for it,
// and a share's value would move). A market that keeps none is withdrawn
// from as branch A (#4391) did, with neither check: its providers are paid
// by what they put in, not by what the pools are worth.
const removeFromPools = (
  pools: LiquidityPools,
  amount: number,
  stored: boolean,
  floor: number
):
  | { after: LiquidityPools; check?: undefined }
  | { after?: undefined; check: LiquidityWithdrawalCheck; error: string } => {
  let after: LiquidityPools
  if (pools.kind === 'binary') {
    const { newPool, newP, error } = removeCpmmLiquidity(
      pools.pool,
      pools.p,
      amount,
      floor
    )
    if (
      error ||
      !Number.isFinite(newPool.YES) ||
      !Number.isFinite(newPool.NO) ||
      !(newP > 0 && newP < 1)
    )
      return { check: 'floor', error: 'Remaining liquidity too low' }
    const was = getCpmmProbability(pools.pool, pools.p)
    if (stored && !(Math.abs(getCpmmProbability(newPool, newP) - was) <= 1e-9))
      return { check: 'price', error: 'Withdrawing this would move a price' }
    after = {
      kind: 'binary',
      pool: { YES: newPool.YES, NO: newPool.NO },
      p: newP,
    }
  } else {
    const removal = removeCpmmMulti2SumToOneLiquidity(
      pools.answers,
      amount,
      floor
    )
    if (!removal.newPoolsByAnswer) return removalRefusal(removal.error)
    after = { kind: 'linked', answers: removal.newPoolsByAnswer }
  }
  if (!stored) return { after }
  const given = exactSum([
    getLiquidityPoolsValue(pools, 0),
    -getLiquidityPoolsValue(after, 0),
    -amount,
  ])
  if (!(Math.abs(given) <= LIQUIDITY_PAYOUT_ROUNDING_MAX_ERROR))
    return {
      check: 'pools',
      error: 'The pools are too large to withdraw this exactly',
    }
  return { after }
}

const removalRefusal = (
  error: string
): { check: LiquidityWithdrawalCheck; error: string } => {
  const check: LiquidityWithdrawalCheck =
    error === 'Remaining liquidity too low'
      ? 'floor'
      : error === 'Remaining liquidity too low at these prices'
      ? 'band'
      : error === 'Withdrawing this would move a price'
      ? 'price'
      : 'pools'
  return { check, error }
}

// The least the pools pay their providers in any outcome.
const getWorstCasePayout = (pools: LiquidityPools) =>
  pools.kind === 'binary'
    ? Math.min(pools.pool.YES, pools.pool.NO)
    : getCpmmMulti2SumToOneWorstPayout(pools.answers)

// The most the pools would give up, by their own limits.
const getPoolLimit = (
  pools: LiquidityPools,
  linkedPoolWithdrawalEnabled: boolean,
  floor: number
) =>
  pools.kind === 'binary'
    ? maximumRemovableLiquidity(pools.pool, floor)
    : linkedPoolWithdrawalEnabled
    ? getCpmmMulti2SumToOneRemovalLimit(pools.answers, floor)
    : 0

// Halving from the largest double's cents down to one takes about 1,024
// steps; ordinary amounts take 20 to 40.
const CENTS_SEARCH_STEPS = 1100

// The largest whole number of cents `fits` accepts, at or below `upper`,
// checked: so that the amount named goes through. The amounts a withdrawal
// accepts run from 0 up to its limit (see getCpmmMulti2SumToOneRemovalLimit),
// which is what lets a search over whole cents find it where a check binds
// below `upper`. The next cent is tried too, in case `upper` was a hair
// under a cent that also passes.
//
// It ends on every finite input, after at most CENTS_SEARCH_STEPS halvings.
// Past 2^53 cents (Ṁ90 trillion) a double can't hold every cent: the gap
// between two neighbours can be 2 cents with no double between them, so the
// search stops there, at the lower one, which passes. Exported for its tests.
export const largestThatFits = (
  upper: number,
  fits: (amount: number) => boolean
) => {
  const top = toCents(upper)
  if (!(Number.isFinite(top) && top > 0)) return 0
  const passes = (c: number) => c > 0 && fits(c / 100)
  let best = 0
  if (passes(top)) best = top
  else {
    let lo = 0
    let hi = top
    for (let step = 0; step < CENTS_SEARCH_STEPS && hi - lo > 1; step++) {
      // Not (lo + hi) / 2, which can round back onto lo.
      const mid = lo + Math.floor((hi - lo) / 2)
      if (!(mid > lo && mid < hi)) break
      if (passes(mid)) lo = mid
      else hi = mid
    }
    best = lo
  }
  if (best + 1 > best && passes(best + 1)) best += 1
  return best > 0 ? best / 100 : 0
}

const isPositive = (x: number) => Number.isFinite(x) && x > 0

// How much less than the full credit to try, in turn, where rounding it
// would take a provider's net under their pending: from an ulp up.
const NET_ROUNDING_STEPS = [
  0,
  2 ** -52,
  2 ** -51,
  2 ** -50,
  2 ** -49,
  2 ** -48,
  2 ** -46,
  2 ** -44,
  2 ** -40,
]

// The checks that stop the pools giving an amount, where they may give less.
const POOL_LIMITS: LiquidityWithdrawalRefusalCode[] = [
  'floor',
  'band',
  'price',
  'pools',
  'linked-pools',
  'share-shift',
]

// The refusals that say how much can be withdrawn instead.
const NAMES_THE_MOST: LiquidityWithdrawalRefusalCode[] = [
  'floor',
  'band',
  'price',
  'pools',
  'share-shift',
  'nothing-to-withdraw',
  'over-most',
]

export function getLiquidityWithdrawalPlan(
  state: LiquidityWithdrawalState,
  request: LiquidityWithdrawalRequest,
  switches: LiquidityWithdrawalSwitches = getCommittedLiquidityWithdrawalSwitches()
): LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal {
  const { contract, liquidities, userId } = state

  const linked = isLinkedMultiCpmm2(contract)
  const market = getLiquidityPoolsAndBuckets(contract)
  if ((contract.mechanism !== 'cpmm-1' && !linked) || !market)
    return refusal(
      'unsupported-market',
      'Liquidity can only be withdrawn from binary markets and from cpmm-multi-2 multiple choice markets whose answers sum to one'
    )
  // Resolution pays each liquidity provider out of the pools and pending
  // liquidity but never zeroes the pools, so a resolved market's pools are
  // still fully funded. Withdrawing against them would pay the providers a
  // second time (the REMOVE_SUBSIDY txns are drawn from the contract with
  // no balance check).
  if (contract.isResolved)
    return refusal('resolved', 'Cannot remove liquidity from a resolved market')
  if (contract.deleted) return refusal('deleted', 'Market is deleted')
  // A linked market resolves all of its answers at once, so none should be
  // resolved on an open one. If one is, its pools have paid out on their
  // own terms, and the payout reasoning doesn't hold.
  if (linked && contract.answers.some((a) => a.resolution || a.resolutionTime))
    return refusal(
      'resolved-answer',
      'Cannot remove liquidity from a market with a resolved answer'
    )

  // Who may withdraw: the market's creator and, on a sweepcash market, the
  // house alone.
  if (contract.token === 'CASH') {
    if (
      userId !== HOUSE_LIQUIDITY_PROVIDER_ID &&
      userId !== DEV_HOUSE_LIQUIDITY_PROVIDER_ID
    )
      return refusal(
        'not-permitted',
        'Only Manifold account is allowed to remove sweepcash liquidity. Complain to Sinclair'
      )
  } else if (userId !== contract.creatorId)
    return refusal('not-permitted', 'You are not the creator of this market')

  const asked =
    'amount' in request ? request.amount : request.allPendingThenPoolsDownTo
  if (
    !Number.isFinite(asked) ||
    ('amount' in request ? !(asked > 0) : !(asked >= 0))
  )
    return refusal(
      'invalid-request',
      'amount' in request
        ? 'The amount must be a positive number'
        : 'The payout to leave must be 0 or more',
      400
    )

  // Pending liquidity is kept as an exact decimal and read back as a float,
  // so taking all of what was read can leave a residue of a few 1e-15
  // either way. Anything that small counts as none.
  for (const stored of [
    market.buckets.market,
    ...Object.values(market.buckets.answers),
  ])
    if (!Number.isFinite(stored) || stored < -1e-9)
      return refusal(
        'invalid-pending',
        `This market's pending liquidity is ${stored}`,
        500
      )

  // Past LIQUIDITY_MAGNITUDE_LIMIT a double's rounding of a pool side, a
  // balance or a credit can move mana.
  if (
    !isWithinLiquidityMagnitude(market.pools, market.buckets, liquidities, [
      asked,
    ])
  )
    return tooLarge()

  const args = { state, request, switches, pools: market.pools, linked }
  return marketUsesLpUnits(contract, liquidities, switches.lpUnitsEnabled)
    ? planByShares({
        ...args,
        split: getPendingBucketSplit(market.buckets, liquidities),
      })
    : planBeforeShares({ ...args, pending: Math.max(0, market.buckets.market) })
}

type PlanArgs = {
  state: LiquidityWithdrawalState
  request: LiquidityWithdrawalRequest
  switches: LiquidityWithdrawalSwitches
  pools: LiquidityPools
  linked: boolean
}

// The most the pools and pending liquidity pay the providers in any
// outcome (getMultiLiquidityPoolPayouts, getLiquidityPoolPayouts), and a
// bound on any amount settlement can credit a provider
// (liquiditySettlementRoundsExactly).
const getSettlementBounds = (
  state: LiquidityWithdrawalState,
  pools: LiquidityPools,
  totalPending: number
) => {
  const maxPayout =
    (pools.kind === 'binary'
      ? Math.max(pools.pool.YES, pools.pool.NO)
      : getCpmmMulti2SumToOneMaxPayout(pools.answers)) + totalPending
  const settlementScale =
    maxPayout +
    getLiquidityProvidersNetTotal(state.liquidities) +
    (state.largestPosition ?? 0)
  return { maxPayout, settlementScale }
}

// A market that keeps LP shares.
const planByShares = (
  args: PlanArgs & { split: PendingBucket[] }
): LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal => {
  const { state, request, switches, pools, split } = args
  const { liquidities, userId } = state
  const floor = getPoolFloor(switches)

  const totalPending = exactSum(split.map((b) => b.total))
  const jointPending = getJointPending(split)
  const poolValue = getLiquidityPoolsValue(pools, jointPending)
  const sharesByUser = getLiquiditySharesByUser(liquidities)
  const shares = getLiquiditySharesTotal(liquidities)
  // By shares, as resolution splits the pools; the first provider where
  // nobody holds any.
  const weights = getCpmmLiquidityPoolWeights(liquidities)
  const rowsByUser = groupBy(liquidities, 'userId')
  // What each provider's rows say is still pending, all of it: in the
  // buckets, and in rows that name an answer with no bucket (none on an open
  // market), which a withdrawal leaves alone.
  const saidPending = mapValues(rowsByUser, (rows) =>
    rows.filter(hasOwnPending).map((l) => l.pending)
  )
  const inBuckets = new Set(split.flatMap((b) => b.rows.map((r) => r.id)))
  const saidElsewhere = mapValues(rowsByUser, (rows) =>
    rows
      .filter((l) => hasOwnPending(l) && !inBuckets.has(l.id))
      .map((l) => l.pending ?? 0)
  )
  // Each provider's net less all of their own pending, exactly: what they
  // have in the pools, at cost. A cancellation refunds each provider their
  // net, so what they are paid by LP shares may not take it below their
  // pending, which is still to come back to them. (Below 0 only for a
  // provider who had taken out more than they put in before they added.)
  const netLessPending = mapValues(rowsByUser, (rows, id) =>
    exactDecimalSum([
      ...rows.map((l) => l.amount),
      ...saidPending[id].map((x) => -x),
    ])
  )
  const worstBefore = getWorstCasePayout(pools)
  const snapshot: LiquidityWithdrawalSnapshot = {
    mode: 'units',
    buckets: split,
    totalPending,
    worstCasePayout: worstBefore,
    poolValue,
    shares,
  }
  const refuse: Refuse = (code, message, status) => ({
    ...refusal(code, message, status),
    snapshot,
  })

  // The withdrawer has to hold LP shares or pending liquidity of their own
  // that a bucket holds: a row whose bucket a scheduler from before LP
  // shares emptied is no stake in the market, and nor is being the first
  // provider where nobody holds any shares (who resolution would pay).
  const fundedPending = split.some((b) =>
    b.rows.some((r) => r.userId === userId && r.own > 0)
  )
  if (!((sharesByUser[userId] ?? 0) > 0) && !fundedPending)
    return refuse(
      'no-liquidity',
      "You don't have any liquidity in this market to withdraw"
    )

  const { maxPayout, settlementScale } = getSettlementBounds(
    state,
    pools,
    totalPending
  )
  // A market whose providers could be credited amounts too large for a
  // double to hold the bound gives nothing back.
  // The bound counts the providers' own trading positions, which only the
  // server reads (largestPosition): a preview without them can find room
  // here that the withdrawal then refuses, saying it has none.
  if (!liquiditySettlementRoundsExactly(maxPayout, settlementScale))
    return {
      ...refuse(
        'settlement',
        `This market's payouts are too large to withdraw from exactly: ${atMost(
          0
        )}`
      ),
      mostWithdrawable: 0,
    }

  // The plan that takes the fraction `fraction` of all pending liquidity
  // and `poolAsked` out of the pools, or what refuses it. `most` is only
  // worked out for a refusal's message.
  const evaluate = (
    fraction: number,
    poolAsked: number
  ):
    | { ok: true; plan: Omit<LiquidityWithdrawalPlan, PlanFrame> }
    | {
        ok: false
        code: LiquidityWithdrawalRefusalCode
        reason: string
        status?: ErrorCode
      } => {
    // 1. Pending liquidity, the same fraction of every bucket.
    const all = fraction === 1
    const taken = split.map((bucket) => ({
      bucket,
      rows: bucket.rows.map((row) => {
        const off = all ? row.pending : row.pending * fraction
        const returned = all ? row.own : row.own * fraction
        // What the row still says afterwards: never more, with what came
        // back, than it said (as the decimals they are kept as).
        let after = all ? 0 : row.pending - off
        for (
          let i = 0;
          i < 8 &&
          after > 0 &&
          exactDecimalSum([row.pending, -returned, -after]) < 0;
          i++
        )
          after *= 1 - Number.EPSILON
        return {
          id: row.id,
          userId: row.userId,
          before: row.pending,
          after,
          taken: off,
          returned,
        }
      }),
      jointAsked: all ? bucket.joint : bucket.joint * fraction,
    }))
    const jointAsked = exactSum(taken.map((t) => t.jointAsked))
    // 2. What is paid out by LP shares: the joint pending taken, and the
    // pools' part.
    const bySharesAsked = exactSum([jointAsked, poolAsked])
    if (poolAsked > 0) {
      if (pools.kind === 'linked' && !switches.linkedPoolWithdrawalEnabled)
        return {
          ok: false,
          code: 'linked-pools',
          reason:
            'Only liquidity still waiting to be added to the answers can be withdrawn from this market for now',
        }
      // The pools have to be able to give what was asked of them, whatever
      // the caps below then leave in.
      const removal = removeFromPools(pools, poolAsked, true, floor)
      if (removal.check)
        return { ok: false, code: removal.check, reason: removal.error }
    }
    if (bySharesAsked > 0 && !isPositive(poolValue))
      return {
        ok: false,
        code: 'no-value',
        reason: "This market's pools have no value to withdraw at",
      }

    // 3. Each provider's part by LP shares, capped at their net less all of
    // their own pending.
    const ids = Object.keys(rowsByUser).sort()
    const burnFraction =
      bySharesAsked > 0 ? Math.min(1, bySharesAsked / poolValue) : 0
    const returnedByUser: { [id: string]: number[] } = {}
    const leftByUser: { [id: string]: number[] } = {}
    for (const { rows } of taken)
      for (const row of rows) {
        ;(returnedByUser[row.userId] ??= []).push(row.returned)
        ;(leftByUser[row.userId] ??= []).push(row.after)
      }
    // Whether a credit of this much leaves `id`'s net at or above the
    // pending their rows still say (or, for a provider who was below that
    // before, no further below), exactly, as the rows will be kept.
    const keepsNet = (id: string, credit: number) =>
      exactDecimalSum([
        ...rowsByUser[id].map((l) => l.amount),
        -credit,
        ...(leftByUser[id] ?? []).map((x) => -x),
        ...saidElsewhere[id].map((x) => -x),
      ]) >= Math.min(0, netLessPending[id])
    // Everyone with a part in it, those whose cap leaves them nothing
    // included.
    const parts: (LiquidityWithdrawalProvider & { paid: boolean })[] = []
    for (const id of ids) {
      const own = exactSum(returnedByUser[id] ?? [])
      const entitled = (weights[id] ?? 0) * bySharesAsked
      if (!(own > 0) && !(entitled > 0)) continue
      const room = Math.max(0, netLessPending[id])
      const wanted = Math.min(entitled, room)
      // Rounding the credit can take the net a hair under the pending
      // left, at the cap or where all of a provider's net is pending: then
      // a hair less.
      let credit = NaN
      for (const step of NET_ROUNDING_STEPS) {
        const candidate =
          step === 0 ? own + wanted : (own + wanted) * (1 - step)
        if (keepsNet(id, candidate)) {
          credit = candidate
          break
        }
      }
      if (Number.isNaN(credit))
        return {
          ok: false,
          code: 'invalid-pending',
          status: 500,
          reason: `Liquidity provider ${id}'s pending liquidity can't be returned within what they have put into this market`,
        }
      const byShares =
        credit === own + wanted ? wanted : Math.max(0, credit - own)
      const sharesBefore = sharesByUser[id] ?? 0
      const capped = byShares < entitled
      // The LP shares their part is worth: the same fraction of everyone's
      // or, for a provider at their cap, what they were paid at a share's
      // value.
      const sharesBurned = !(byShares > 0)
        ? 0
        : capped
        ? Math.min(sharesBefore, (byShares * shares) / poolValue)
        : sharesBefore * burnFraction
      parts.push({
        userId: id,
        credit,
        ownPending: credit === own + wanted ? own : Math.min(own, credit),
        byShares,
        entitled,
        capped,
        sharesBefore,
        sharesBurned,
        row: { amount: -credit, shares: sharesBurned > 0 ? -sharesBurned : 0 },
        paid: credit > 0,
      })
    }
    if (parts.some((p) => !Number.isFinite(p.credit + p.sharesBurned)))
      return {
        ok: false,
        code: 'no-value',
        reason: "This market's liquidity can't be split between its providers",
      }
    const providers = parts
      .filter((p) => p.paid)
      .map(({ paid: _, ...provider }) => provider)
    const capped = parts
      .filter((p) => p.capped)
      .map(({ userId, entitled, byShares }) => ({
        userId,
        entitled,
        byShares,
      }))

    // 4. What the caps hold back stays in the market: in the pools first,
    // then as joint pending liquidity.
    const heldBack = exactSum(
      parts.filter((p) => p.capped).map((p) => p.entitled - p.byShares)
    )
    const poolAmount = heldBack >= poolAsked ? 0 : poolAsked - heldBack
    const jointHeld = heldBack > poolAsked ? heldBack - poolAsked : 0
    const heldBackDetail: LiquidityWithdrawalHeldBack = {
      total: heldBack,
      inPools: exactSum([poolAsked, -poolAmount]),
      inPending: jointHeld,
      providers: parts
        .filter((p) => p.capped)
        .map((p) => ({
          userId: p.userId,
          entitled: p.entitled,
          paid: p.byShares,
          excess: Math.max(0, exactSum([p.entitled, -p.byShares])),
          sharesBefore: p.sharesBefore,
          sharesBurned: p.sharesBurned,
          sharesKept: Math.max(
            0,
            exactSum([p.sharesBefore * burnFraction, -p.sharesBurned])
          ),
        })),
    }
    const amountBeforeCaps = exactSum([
      ...taken.flatMap((t) => t.rows.map((r) => r.returned)),
      jointAsked,
      poolAsked,
    ])
    const buckets = taken.map(({ bucket, rows, jointAsked: asked }) => {
      const ownTaken = exactSum(rows.map((r) => r.returned))
      const jointTaken =
        jointHeld > 0 && jointAsked > 0
          ? Math.max(0, asked - (jointHeld * asked) / jointAsked)
          : asked
      const left = exactSum([bucket.total, -ownTaken, -jointTaken])
      return {
        ...(bucket.answerId === undefined ? {} : { answerId: bucket.answerId }),
        before: bucket.total,
        joint: bucket.joint,
        ownTaken,
        jointTaken,
        // Taking everything empties it outright, whatever the rounding.
        after: all && !(jointHeld > 0) ? 0 : Math.max(0, left),
      }
    })

    // 5. The pools, with what they really give up.
    let poolsAfter = pools
    if (poolAmount > 0) {
      const removal = removeFromPools(pools, poolAmount, true, floor)
      if (removal.check)
        return { ok: false, code: removal.check, reason: removal.error }
      poolsAfter = removal.after
    }

    const amountPlanned = exactSum(providers.map((p) => p.credit))
    if (!(amountPlanned > 0))
      return {
        ok: false,
        code: 'nothing-to-withdraw',
        reason:
          bySharesAsked > 0
            ? 'Every provider has been paid back what they have put into this market'
            : 'Nothing can be withdrawn from this market now',
      }
    // The credits are what leaves the buckets and the pools.
    const pendingTaken = exactSum(
      buckets.flatMap((b) => [b.ownTaken, b.jointTaken])
    )
    if (
      !(
        Math.abs(exactSum([amountPlanned, -pendingTaken, -poolAmount])) <=
        LIQUIDITY_PAYOUT_ROUNDING_MAX_ERROR
      )
    )
      return {
        ok: false,
        code: 'settlement',
        reason: "This market's payouts are too large to withdraw from exactly",
      }

    // 6. Nobody's share of what is left may move, other than by a provider
    // at their cap keeping the LP shares they weren't paid for.
    const shift = getLiquidityWithdrawalShareShift(
      liquidities,
      parts.map((p) => ({ ...p, row: p.paid ? p.row : undefined })),
      poolValue
    )
    if (!(shift * maxPayout <= LIQUIDITY_SHARE_MOVE_MAX_ERROR))
      return {
        ok: false,
        code: 'share-shift',
        reason:
          "That is too close to everything in this market to keep each provider's share exact",
      }

    const pendingRows = taken.flatMap(({ bucket, rows }) =>
      rows
        .filter((r) => r.after !== r.before)
        .map((r) => ({
          id: r.id,
          userId: r.userId,
          ...(bucket.answerId === undefined
            ? {}
            : { answerId: bucket.answerId }),
          before: r.before,
          after: r.after,
          taken: r.taken,
          returned: r.returned,
        }))
    )
    return {
      ok: true,
      plan: {
        amountPlanned,
        pendingTaken,
        poolAmount,
        worstCasePayout: {
          before: worstBefore,
          after: getWorstCasePayout(poolsAfter),
        },
        burnFraction,
        buckets,
        pendingRows,
        providers,
        capped,
        amountBeforeCaps,
        heldBack: heldBackDetail,
        after: {
          subsidyPool: buckets[0].after,
          answerSubsidyPools: Object.fromEntries(
            buckets.slice(1).map((b) => [b.answerId, b.after])
          ),
          ...(poolAmount > 0 && poolsAfter.kind === 'binary'
            ? { pool: poolsAfter.pool, p: poolsAfter.p }
            : {}),
          ...(poolAmount > 0 && poolsAfter.kind === 'linked'
            ? {
                answers: Object.entries(poolsAfter.answers).map(
                  ([id, { pool, p }]) => ({
                    id,
                    poolYes: pool.YES,
                    poolNo: pool.NO,
                    p,
                    prob: getCpmmProbability(pool, p),
                  })
                ),
              }
            : {}),
        },
      },
    }
  }

  // An amount: pending liquidity first, every bucket by the same fraction,
  // then the pools.
  const partsOf = (amount: number) =>
    amount >= totalPending
      ? {
          fraction: totalPending > 0 ? 1 : 0,
          poolAsked: Math.max(0, exactSum([amount, -totalPending])),
        }
      : { fraction: amount / totalPending, poolAsked: 0 }
  const fits = (amount: number) => {
    if (!(amount > 0 && amount <= LIQUIDITY_MAGNITUDE_LIMIT)) return false
    const { fraction, poolAsked } = partsOf(amount)
    return evaluate(fraction, poolAsked).ok
  }
  // The most that passes, and no more: an amount above it is refused even
  // where it passes, so that the most named is never below an amount that
  // goes through, and every plan names the same most. The checks of
  // rounding (the shares' shift, the pools' value as stored) can refuse an
  // amount and pass a larger one, so a search can't find the largest that
  // passes; this makes what it finds the largest. It is everything the
  // pools and pending give, exactly, where that passes (all pending of
  // Ṁ123.456 is 123.456), and otherwise the most to the cent; within the
  // limit, as an amount asked for is.
  const poolLimit = getPoolLimit(
    pools,
    switches.linkedPoolWithdrawalEnabled,
    floor
  )
  const upper = Math.min(
    exactSum([totalPending, poolLimit]),
    LIQUIDITY_MAGNITUDE_LIMIT
  )
  const most = fits(upper) ? upper : largestThatFits(upper, fits)
  const overMost = (amount: number) => amount > most
  const overMostRefusal = () =>
    refuse(
      'over-most',
      `Some amounts under this one can't be withdrawn exactly: ${atMost(most)}`
    )
  const capsOf = (capped: LiquidityWithdrawalPlan['capped']) =>
    capped.map((p) => ({ check: 'net' as const, userId: p.userId }))

  if ('amount' in request) {
    const { fraction, poolAsked } = partsOf(request.amount)
    const result = evaluate(fraction, poolAsked)
    if (result.ok && overMost(request.amount))
      return { ...overMostRefusal(), mostWithdrawable: most }
    if (!result.ok)
      return {
        ...refuse(
          result.code,
          result.code === 'linked-pools'
            ? `${result.reason}, which is ${formatMoneyWithDecimals(
                cents(totalPending)
              )}`
            : NAMES_THE_MOST.includes(result.code)
            ? `${result.reason}: ${atMost(most)}`
            : result.reason,
          result.status
        ),
        mostWithdrawable: most,
      }
    return {
      ok: true,
      snapshot,
      amountAsked: request.amount,
      mostWithdrawable: most,
      binds: capsOf(result.plan.capped),
      ...result.plan,
    }
  }

  // An intent: all pending liquidity, then the pools down to a worst-case
  // payout of the target, or as near it as the checks allow.
  const target = request.allPendingThenPoolsDownTo
  const fraction = totalPending > 0 ? 1 : 0
  const wanted = Number.isFinite(worstBefore)
    ? Math.max(0, exactSum([worstBefore, -target]))
    : 0
  const amountAsked = exactSum([totalPending, wanted])
  if (!(amountAsked <= LIQUIDITY_MAGNITUDE_LIMIT))
    return { ...tooLarge(), snapshot }
  const binds: LiquidityWithdrawalPlan['binds'] = []
  let poolAsked = wanted
  let result = evaluate(fraction, poolAsked)
  if (!result.ok && poolAsked > 0 && POOL_LIMITS.includes(result.code)) {
    binds.push({ check: result.code as LiquidityWithdrawalCheck })
    // The most of what was wanted that the pools give with all pending
    // liquidity out.
    const poolUpper = Math.min(wanted, poolLimit)
    const poolFits = (amount: number) =>
      amount > 0 && evaluate(fraction, amount).ok
    poolAsked = poolFits(poolUpper)
      ? poolUpper
      : largestThatFits(poolUpper, poolFits)
    result = evaluate(fraction, poolAsked)
  }
  // No more than the most named: down to it, where the plan would go above.
  if (result.ok && overMost(exactSum([totalPending, poolAsked]))) {
    binds.push({ check: 'over-most' })
    const parts = partsOf(most)
    result = evaluate(parts.fraction, parts.poolAsked)
  }
  if (!result.ok)
    return {
      ...refuse(
        result.code,
        result.code === 'nothing-to-withdraw' && !(amountAsked > 0)
          ? 'Nothing is pending in this market, and its pools are at or under the payout to leave'
          : result.reason,
        result.status
      ),
      mostWithdrawable: most,
      binds,
      amountAsked,
    }
  return {
    ok: true,
    snapshot,
    amountAsked,
    mostWithdrawable: most,
    binds: [...binds, ...capsOf(result.plan.capped)],
    ...result.plan,
  }
}

type PlanFrame =
  | 'ok'
  | 'snapshot'
  | 'amountAsked'
  | 'mostWithdrawable'
  | 'binds'

// How far the rows a withdrawal writes move any provider's share of the
// pools from where it should be, as resolution will work the shares out
// from the rows once they are written (each provider's credit off their
// net, and their burn off their LP shares).
//
// Providers who were paid their whole part burn the same fraction of their
// shares, so their shares of what is left stay in proportion to each
// other: each is compared with their share before, scaled by what those
// providers hold between them afterwards (exactly their share before where
// nobody was capped). A provider held at their cap keeps the LP shares they
// weren't paid for, so their share of what is left rises, and only they
// move it: they are compared with the share they hold if the shares they
// burn are worth exactly what they were paid by shares, at V / S. Anything
// else that moves a share is rounding: of each provider's shares as a
// double, and of the burn. A share of what is left can move by about an ulp
// over the fraction of it that is left, so the closer a withdrawal comes to
// everything, the further.
export function getLiquidityWithdrawalShareShift(
  liquidities: LiquidityProvision[],
  // Everyone with a part in the withdrawal: what they are paid by shares,
  // whether a cap cut it, and the row written for them, if one is.
  providers: {
    userId: string
    byShares: number
    capped: boolean
    row?: { amount: number; shares?: number }
  }[],
  poolValue: number
) {
  const written = providers.flatMap(({ userId, row }) =>
    row
      ? [
          {
            userId,
            contractId: liquidities[0]?.contractId ?? '',
            createdTime: Infinity,
            ...row,
          } as LiquidityProvision,
        ]
      : []
  )
  const before = getCpmmLiquidityPoolWeights(liquidities)
  const after = getCpmmLiquidityPoolWeights([...liquidities, ...written])
  const cappedIds = new Set(
    providers.filter((p) => p.capped).map((p) => p.userId)
  )
  const ids = Object.keys({ ...before, ...after })
  let shift = 0
  const compare = (now: number, expected: number) => {
    const move = Math.abs(now - expected)
    shift = Number.isNaN(move) ? NaN : Math.max(shift, move)
  }
  const sharesByUser = getLiquiditySharesByUser(liquidities)
  const shares = getLiquiditySharesTotal(liquidities)
  // With nobody at a cap, or nobody holding any shares (the first provider
  // then stands for all of them), every share stays where it was.
  if (cappedIds.size === 0 || !(shares > 0)) {
    for (const id of ids) compare(after[id] ?? 0, before[id] ?? 0)
    return shift
  }
  // The providers paid in full, between them.
  const free = ids.filter((id) => !cappedIds.has(id))
  const freeBefore = exactSum(free.map((id) => before[id] ?? 0))
  const freeAfter = exactSum(free.map((id) => after[id] ?? 0))
  for (const id of free)
    compare(
      after[id] ?? 0,
      freeBefore > 0 ? ((before[id] ?? 0) * freeAfter) / freeBefore : 0
    )
  // The providers at their cap: the shares they hold once they have burned
  // what they were paid is worth, over the shares everyone then holds.
  const paid = exactSum(providers.map((p) => p.byShares))
  const sharesLeft = shares * (1 - paid / poolValue)
  for (const id of cappedIds) {
    const byShares = providers.find((p) => p.userId === id)?.byShares ?? 0
    const held = (sharesByUser[id] ?? 0) - (byShares * shares) / poolValue
    compare(after[id] ?? 0, sharesLeft > 0 ? held / sharesLeft : NaN)
  }
  return shift
}

// A market that keeps no LP shares yet: as withdrawals were before them.
// The market's own pending liquidity first, then a binary market's pool; to
// every provider in proportion to what they have put in, net
// (getLiquidityWithdrawalShares), each provider's net then shrinking by the
// same fraction, so nobody's share of what is left changes. Withdrawing the
// providers' whole net contribution would leave every share at 0, so the
// amount must stay below it. The answers' pools of a linked market give
// nothing back here, and its answers' own pending liquidity is left alone.
const planBeforeShares = (
  args: PlanArgs & { pending: number }
): LiquidityWithdrawalPlan | LiquidityWithdrawalRefusal => {
  const { state, request, switches, pools, linked, pending } = args
  const { liquidities, userId } = state
  const floor = getPoolFloor(switches)

  const netTotal = getLiquidityProvidersNetTotal(liquidities)
  const weights = getCpmmLiquidityPoolWeights(liquidities)
  const worstBefore = getWorstCasePayout(pools)
  const market = getLiquidityPoolsAndBuckets(state.contract)
  const split = getPendingBucketSplit(
    market?.buckets ?? { market: pending, answers: {} },
    liquidities
  )
  const totalPending = exactSum(split.map((b) => b.total))
  const snapshot: LiquidityWithdrawalSnapshot = {
    mode: 'legacy',
    buckets: split,
    totalPending,
    worstCasePayout: worstBefore,
    poolValue: getLiquidityPoolsValue(pools, totalPending),
    shares: netTotal,
  }
  const refuse: Refuse = (code, message, status) => ({
    ...refusal(code, message, status),
    snapshot,
  })
  if (!weights[userId])
    return refuse(
      'no-liquidity',
      "You don't have any liquidity in this market to withdraw"
    )
  const { maxPayout } = getSettlementBounds(state, pools, totalPending)

  const evaluate = (
    amount: number
  ):
    | { ok: true; plan: Omit<LiquidityWithdrawalPlan, PlanFrame> }
    | { ok: false; code: LiquidityWithdrawalRefusalCode; reason: string } => {
    if (!(amount < netTotal))
      return {
        ok: false,
        code: 'net-total',
        reason: `Liquidity providers have put ${formatMoneyWithDecimals(
          netTotal
        )} into this market, so less than that can be withdrawn`,
      }
    const takeFromPending = Math.min(pending, amount)
    const takeFromPool = amount - takeFromPending
    let poolsAfter = pools
    if (takeFromPool > 0) {
      // Only what is still pending comes out of a linked market that keeps
      // no LP shares.
      if (linked)
        return {
          ok: false,
          code: 'linked-pools',
          reason: `Only liquidity still waiting to be added to the answers can be withdrawn from this market for now, which is ${formatMoneyWithDecimals(
            pending
          )}`,
        }
      const removal = removeFromPools(pools, takeFromPool, false, floor)
      if (removal.check)
        return { ok: false, code: removal.check, reason: removal.error }
      poolsAfter = removal.after
    }
    const credits = getLiquidityWithdrawalShares(liquidities, amount)
    const providers: LiquidityWithdrawalProvider[] = Object.keys(credits)
      .sort()
      .map((id) => ({
        userId: id,
        credit: credits[id],
        ownPending: 0,
        byShares: credits[id],
        entitled: credits[id],
        capped: false,
        sharesBefore: weights[id] * netTotal,
        sharesBurned: credits[id],
        row: { amount: -credits[id] },
      }))
    // The negative rows have to leave every provider's share of what is
    // left where it was, to within what rounding allows, as the resolution
    // after this will work the shares out. Withdrawing all but a sliver of
    // the providers' net contribution can move the shares further. (Branch A
    // had no such check, and this is the one place it refuses what A would
    // pass, besides a pool that would come out not a number or with p at 0
    // or 1, which A would have written. A's withdrawal had no settlement
    // bound either, nor a check of the pools' value after, and neither does
    // this: a market too large for a double to hold the bound, or whose
    // lopsided pool is worth a hair more or less than the credit after,
    // withdraws as it did under A.)
    const shift = getLiquidityWithdrawalShareShift(liquidities, providers, NaN)
    if (!(shift * maxPayout <= LIQUIDITY_SHARE_MOVE_MAX_ERROR))
      return {
        ok: false,
        code: 'share-shift',
        reason: `That is too close to all ${formatMoneyWithDecimals(
          netTotal
        )} the providers have put into this market to keep each one's share exact: withdraw less`,
      }
    const emptied = takeFromPending >= pending
    return {
      ok: true,
      plan: {
        amountPlanned: amount,
        pendingTaken: takeFromPending,
        poolAmount: takeFromPool,
        worstCasePayout: {
          before: worstBefore,
          after: getWorstCasePayout(poolsAfter),
        },
        burnFraction: netTotal > 0 ? amount / netTotal : 0,
        buckets: split.map((b, i) => ({
          ...(b.answerId === undefined ? {} : { answerId: b.answerId }),
          before: b.total,
          joint: b.total,
          ownTaken: 0,
          jointTaken: i === 0 ? takeFromPending : 0,
          after: i === 0 ? (emptied ? 0 : pending - takeFromPending) : b.total,
        })),
        pendingRows: [],
        providers,
        capped: [],
        amountBeforeCaps: amount,
        heldBack: { total: 0, inPools: 0, inPending: 0, providers: [] },
        after: {
          subsidyPool: emptied ? 0 : pending - takeFromPending,
          answerSubsidyPools: Object.fromEntries(
            split.slice(1).map((b) => [b.answerId, b.total])
          ),
          ...(takeFromPool > 0 && poolsAfter.kind === 'binary'
            ? { pool: poolsAfter.pool, p: poolsAfter.p }
            : {}),
        },
      },
    }
  }

  // The most that passes, found to the cent. The share-shift check above is
  // rounding, which near the providers' whole net can refuse an amount and
  // pass a larger one; so a plan that goes through names at least what it
  // plans, and never a most below an amount it accepts.
  const poolLimit = linked ? 0 : getPoolLimit(pools, false, floor)
  const mostWithdrawable = () =>
    largestThatFits(
      Math.min(pending + poolLimit, netTotal, LIQUIDITY_MAGNITUDE_LIMIT),
      (amount) =>
        amount > 0 && amount <= LIQUIDITY_MAGNITUDE_LIMIT && evaluate(amount).ok
    )

  if ('amount' in request) {
    const result = evaluate(request.amount)
    const most = mostWithdrawable()
    if (!result.ok)
      return { ...refuse(result.code, result.reason), mostWithdrawable: most }
    return {
      ok: true,
      snapshot,
      amountAsked: request.amount,
      mostWithdrawable: Math.max(most, request.amount),
      binds: [],
      ...result.plan,
    }
  }

  // All of the market's own pending liquidity, then a binary pool down to
  // the target, or the most of that which passes: all that was asked, else
  // the most to the cent up to it, else the pending liquidity alone.
  const wantedFromPool = Number.isFinite(worstBefore)
    ? Math.max(0, worstBefore - request.allPendingThenPoolsDownTo)
    : 0
  const amountAsked = pending + wantedFromPool
  // The amount the intent comes to, within the limit as an amount asked
  // for is.
  if (!(amountAsked <= LIQUIDITY_MAGNITUDE_LIMIT))
    return {
      ...tooLarge(),
      snapshot,
    }
  const most = mostWithdrawable()
  const binds: LiquidityWithdrawalPlan['binds'] = []
  let result = amountAsked > 0 ? evaluate(amountAsked) : undefined
  if (result && !result.ok) {
    binds.push({ check: result.code as LiquidityWithdrawalCheck })
    for (const amount of [Math.min(amountAsked, most), pending]) {
      if (result.ok || !(amount > 0) || !(amount < amountAsked)) continue
      result = evaluate(amount)
    }
  }
  if (!result || !result.ok)
    return {
      ...refuse(
        result?.code ?? 'nothing-to-withdraw',
        result?.reason ??
          'Nothing is pending in this market, and its pool is at or under the payout to leave'
      ),
      mostWithdrawable: most,
      binds,
      amountAsked,
    }
  return {
    ok: true,
    snapshot,
    amountAsked,
    mostWithdrawable: Math.max(most, result.plan.amountPlanned),
    binds,
    ...result.plan,
  }
}
