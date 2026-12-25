import {
  groupBy,
  mapValues,
  maxBy,
  omitBy,
  sortBy,
  sum,
  sumBy,
  uniq,
} from 'lodash'
import { fill, LimitBet } from './bet'
import { Fees, getFeesSplit, getTakerFee, noFees } from './fees'
import { LiquidityProvision } from './liquidity-provision'
import { BINARY_SEARCH_NAN_ERROR, binarySearch } from './util/algos'
import {
  EPSILON,
  exactDecimalSum,
  exactPartials,
  // util/math's correctly rounded sum (math.fsum), for the code below that
  // was written against it; this module's own exactSum, a compensated sum,
  // is the add-answer split's.
  exactSum as correctlyRoundedSum,
  floatingEqual,
  sumExactlyIfPossible,
  floatingGreaterEqual,
  floatingLesserEqual,
  logSigmoid,
} from './util/math'
import {
  calculateCpmmMultiArbitrageSellNo,
  calculateCpmmMultiArbitrageSellYes,
} from './calculate-cpmm-arbitrage'
import { Answer, answerP } from './answer'
import { MarketContract, MAX_CPMM_PROB, MIN_CPMM_PROB } from 'common/contract'
import { addObjects } from 'common/util/object'

// (GPnn labels cite machine-checked proofs: https://github.com/evand/manifold-math/tree/main/cpmm-multi-2/proofs)
export const CPMM_ARBITRAGE_ERROR_PREFIX =
  'calculateAmountToBuySharesFixedP only works for p = 0.5, got '

// Whether an error came from pricing a degenerate pool state: a NaN p (the
// prefix above, kept so existing log searches still match), or a NaN reaching a
// binary search. Sells log the pool state for these, and the bet panel explains
// them instead of showing the raw message.
export const isCpmmDegenerateStateError = (e: unknown): e is Error =>
  e instanceof Error &&
  (e.message.startsWith(CPMM_ARBITRAGE_ERROR_PREFIX) ||
    e.message.startsWith(BINARY_SEARCH_NAN_ERROR))

// Whether a trade left a pool with a side that isn't a positive, finite number:
// drained outright, as its residual underflows at a p far from 0.5. The answers
// table refuses to store these. A small side alone is fine: a cpmm-multi-2 long
// shot's NO side opens at about 0.001 of the ante.
export const isDrainedPool = (pool: { [outcome: string]: number }) =>
  Object.values(pool).some((side) => !(side > 0 && isFinite(side)))

// Whether a lossless add can deepen a cpmm-multi-2 answer at this probability:
// within the 1%-99% band bets are held to. Floating p to hold the probability
// moves p toward it as the pool fills, so adds only there keep every answer's p
// within [0.01, 0.99], where creation puts it (trades never move p). Beyond, p
// would follow an answer to 1e-6 or 0.999, and at such a p the pool has next to
// no depth on one side: a trade the size of the pool leaves a side below what a
// double can hold. The subsidy waits instead; resolution pays it out.
export const isDeepenableProb = (prob: number) =>
  prob >= MIN_CPMM_PROB && prob <= MAX_CPMM_PROB

export type CpmmState = {
  pool: { [outcome: string]: number }
  p: number
  collectedFees: Fees
}

export function getCpmmProbability(
  pool: { [outcome: string]: number },
  p: number
) {
  const { YES, NO } = pool
  return (p * NO) / ((1 - p) * YES + p * NO)
}

export function getCpmmProbabilityAfterBetBeforeFees(
  state: CpmmState,
  outcome: string,
  bet: number
) {
  const { pool, p } = state
  const shares = calculateCpmmShares(pool, p, bet, outcome)
  const { YES: y, NO: n } = pool

  const [newY, newN] =
    outcome === 'YES'
      ? [y - shares + bet, n + bet]
      : [y + bet, n - shares + bet]

  return getCpmmProbability({ YES: newY, NO: newN }, p)
}

export function getCpmmOutcomeProbabilityAfterBet(
  state: CpmmState,
  outcome: string,
  bet: number
) {
  const { newPool } = calculateCpmmPurchase(state, bet, outcome)
  const p = getCpmmProbability(newPool, state.p)
  return outcome === 'NO' ? 1 - p : p
}

// before liquidity fee
export function calculateCpmmShares(
  pool: {
    [outcome: string]: number
  },
  p: number,
  betAmount: number,
  betChoice: string
) {
  if (betAmount === 0) return 0

  const { YES: y, NO: n } = pool

  // At p = 0.5, YES * NO stays fixed, and a mana of the outcome buys
  // a + own * a / (other + a) shares (own is the outcome's side). The general
  // form below takes the difference of two numbers the size of the pool, so
  // it is off by up to one spacing of the pool (Ṁ0.002 at Ṁ1e13), however few
  // shares are bought; this form has no subtraction. It is the same function,
  // so it is used only where the pool stays valid (other + a > 0, finite
  // sides); elsewhere the general form fails as it always has.
  // calculateCpmmAmountToBuySharesFixedP is its inverse.
  if (p === 0.5) {
    const own = betChoice === 'YES' ? y : n
    const other = betChoice === 'YES' ? n : y
    if (other + betAmount > 0 && isFinite(own) && isFinite(other))
      return betAmount + (own * betAmount) / (other + betAmount)
  }

  const k = y ** p * n ** (1 - p)

  return betChoice === 'YES'
    ? // https://www.wolframalpha.com/input?i=%28y%2Bb-s%29%5E%28p%29*%28n%2Bb%29%5E%281-p%29+%3D+k%2C+solve+s
      y + betAmount - (k * (betAmount + n) ** (p - 1)) ** (1 / p)
    : n + betAmount - (k * (betAmount + y) ** -p) ** (1 / (1 - p))
}

export function getCpmmFees(
  state: CpmmState,
  betAmount: number,
  outcome: string
) {
  // Do a few iterations toward average probability of the bet minus fees.
  // Charging fees means the bet amount is lower and the average probability moves slightly less far.
  let fee = 0
  for (let i = 0; i < 10; i++) {
    const betAmountAfterFee = betAmount - fee
    const shares = calculateCpmmShares(
      state.pool,
      state.p,
      betAmountAfterFee,
      outcome
    )
    const averageProb = betAmountAfterFee / shares
    // A bet too small for the pool's floating point to register buys exactly 0
    // shares, at an average price of x/0. Charge it no fee rather than a NaN
    // one, which failed the whole trade: a sale next to a resting order probes
    // such fills. A drained pool at p = 0.5 keeps the NaN, one of the ways
    // cpmm-multi-1's arbitrage reports a degenerate pool, which its sell
    // diagnostics look for.
    fee =
      isFinite(averageProb) ||
      (floatingEqual(state.p, 0.5) && isDrainedPool(state.pool))
        ? getTakerFee(shares, averageProb)
        : 0
  }

  const totalFees = betAmount === 0 ? 0 : fee
  const fees = getFeesSplit(totalFees)

  const remainingBet = betAmount - totalFees

  return { remainingBet, totalFees, fees }
}

export function calculateCpmmSharesAfterFee(
  state: CpmmState,
  bet: number,
  outcome: string
) {
  const { pool, p } = state
  const { remainingBet } = getCpmmFees(state, bet, outcome)

  return calculateCpmmShares(pool, p, remainingBet, outcome)
}

// The side of the pool a purchase takes its shares from, after the purchase.
// That's side + amount - shares, but the subtraction cancels when the trade
// leaves the side many orders of magnitude below the amount, as it does when an
// answer is pushed far toward 0% or 100% at a p far from 0.5: it rounds a small
// positive side to 0, or to a few ulps of noise that later trades can't price.
// There, take the side straight from the invariant instead:
// side' = side * (other / (other + amount)) ^ ((1 - pSide) / pSide), where pSide
// is the side's exponent in it (p for YES, 1 - p for NO). Anywhere the
// subtraction keeps its precision, it's what this returns, bit for bit, and it
// always is at p = 0.5 (give or take the few ulps a fill can move p), so
// cpmm-multi-1 pools come out exactly as they did.
const poolSideAfterPurchase = (
  side: number,
  other: number,
  pSide: number,
  amount: number,
  shares: number
) => {
  const subtracted = side - shares + amount
  if (floatingEqual(pSide, 0.5) || subtracted > 1e-6 * (side + amount))
    return subtracted
  return side * Math.exp(-((1 - pSide) / pSide) * Math.log1p(amount / other))
}

export function calculateCpmmPurchase(
  state: CpmmState,
  bet: number,
  outcome: string,
  freeFees?: boolean
) {
  const { pool, p } = state
  const { remainingBet, fees } = freeFees
    ? {
        remainingBet: bet,
        fees: noFees,
      }
    : getCpmmFees(state, bet, outcome)

  const shares = calculateCpmmShares(pool, p, remainingBet, outcome)
  const { YES: y, NO: n } = pool

  const { liquidityFee: fee } = fees

  const [newY, newN] =
    outcome === 'YES'
      ? [
          poolSideAfterPurchase(y, n, p, remainingBet, shares) + fee,
          n + remainingBet + fee,
        ]
      : [
          y + remainingBet + fee,
          poolSideAfterPurchase(n, y, 1 - p, remainingBet, shares) + fee,
        ]

  const postBetPool = { YES: newY, NO: newN }

  const { newPool, newP } = addCpmmLiquidity(postBetPool, p, fee)

  return { shares, newPool, newP, fees }
}

export function calculateCpmmAmountToProb(
  state: CpmmState,
  prob: number,
  outcome: 'YES' | 'NO'
) {
  if (prob <= 0 || prob >= 1 || isNaN(prob)) return Infinity
  if (outcome === 'NO') prob = 1 - prob

  const { pool, p } = state
  const { YES: y, NO: n } = pool
  const k = y ** p * n ** (1 - p)
  return outcome === 'YES'
    ? // https://www.wolframalpha.com/input?i=-1+%2B+t+-+((-1+%2B+p)+t+(k%2F(n+%2B+b))^(1%2Fp))%2Fp+solve+b
      ((p * (prob - 1)) / ((p - 1) * prob)) ** -p *
        (k - n * ((p * (prob - 1)) / ((p - 1) * prob)) ** p)
    : (((1 - p) * (prob - 1)) / (-p * prob)) ** (p - 1) *
        (k - y * (((1 - p) * (prob - 1)) / (-p * prob)) ** (1 - p))
}

export function calculateCpmmAmountToProbIncludingFees(
  state: CpmmState,
  prob: number,
  outcome: 'YES' | 'NO'
) {
  const amount = calculateCpmmAmountToProb(state, prob, outcome)
  const shares = calculateCpmmShares(state.pool, state.p, amount, outcome)
  const averageProb = amount / shares
  const fees = getTakerFee(shares, averageProb)
  return amount + fees
}

export function calculateCpmmAmountToBuySharesFixedP(
  state: CpmmState,
  shares: number,
  outcome: 'YES' | 'NO'
) {
  const { YES: y, NO: n } = state.pool

  if (floatingEqual(state.p, 0.5)) {
    // Buying s YES shares for a mana leaves the pool at (y + a - s, n + a),
    // and p = 0.5 keeps YES * NO fixed:
    //   (y + a - s)(n + a) = y n  <=>  a^2 + b a - d / 4 = 0,
    // with b = y + n - s and d = 4 n s. For NO the sides swap: the pool goes
    // to (y + a, n + a - s), and d = 4 y s.
    // https://www.wolframalpha.com/input?i=%28y%2Bb-s%29%5E0.5+*+%28n%2Bb%29%5E0.5+%3D+y+%5E+0.5+*+n+%5E+0.5%2C+solve+b
    // The cost is the larger root, (r - b) / 2 with r = sqrt(b^2 + d). Written
    // that way, a b large and positive next to d (shares of a long shot priced
    // against its deep side, or a few shares from a big pool) cancels almost
    // every digit of r - b: the cost came out wrong by as much as the pool's
    // size times 1e-16, so a trade could be credited shares it never paid
    // for. Multiplying through by (r + b) gives the same root as
    // d / (2 (b + r)), with no subtraction; each form is used where it doesn't
    // subtract. b itself takes the shares off the side they come out of before
    // adding the other side: when that side holds about the shares, the
    // subtraction is exact, and the other side, a long shot's shallow one, isn't
    // rounded away first. For negative shares (a sale priced as a negative
    // purchase) d < 0 and b^2 + d cancels in turn; the same quantity is
    // ((other + s) + own)^2 - 4 own s, a sum of positives. Together these keep
    // the cost within a few ulps of the exact root
    // (calculate-cpmm-fixed-p-precision.test.ts). If an intermediate overflows,
    // the old form's Infinity or NaN comes back, not a price of 0.
    const own = outcome === 'YES' ? y : n
    const other = outcome === 'YES' ? n : y
    const b = own - shares + other
    const d = 4 * other * shares
    const r = Math.sqrt(
      shares >= 0 ? b * b + d : (other + shares + own) ** 2 - 4 * own * shares
    )
    return b > 0 && isFinite(r) ? d / (2 * (b + r)) : (r - b) / 2
  }

  // A NaN p only comes from a degenerate pool. Fail the way this always has
  // for it, rather than bisect on NaN.
  if (!isFinite(state.p)) throw new Error(CPMM_ARBITRAGE_ERROR_PREFIX + state.p)

  // General p (cpmm-multi-2): shares -> cost has no closed form. Trading `a`
  // mana for `shares` (s) of an outcome leaves the side it's paid from at
  // own + a - s and the other side at other + a, with own^pOwn *
  // other^(1 - pOwn) unchanged (pOwn is p for YES, 1 - p for NO), so the cost is
  // the root of
  //   h(a) = pOwn * log1p((a - s) / own) + (1 - pOwn) * log1p(a / other).
  // In log1p form h keeps its precision at extreme prices, where the cost is a
  // sliver of the shares. h rises and is concave in a, so Newton's method
  // started below the root climbs to it without overshooting, in a handful of
  // steps; a bracket catches any step that would leave it. A trade of s shares
  // costs, or pays, less than s mana, and a sale can't take more than the other
  // side.
  if (shares === 0) return 0
  const { p } = state
  const [own, other, pOwn] = outcome === 'YES' ? [y, n, p] : [n, y, 1 - p]
  let lo = shares > 0 ? Math.max(0, shares - own) : Math.max(shares, -other)
  let hi = shares > 0 ? shares : 0
  // Where the bracket is a single float, that's the cost: a mana a share when
  // the side the shares come from is below one ulp of them, and nothing for a
  // sale against an empty side.
  if (!(hi > lo)) return hi
  const h = (a: number) =>
    pOwn * Math.log1p((a - shares) / own) + (1 - pOwn) * Math.log1p(a / other)
  const slope = (a: number) =>
    pOwn / (own + a - shares) + (1 - pOwn) / (other + a)
  // Every share at the current price: below the root, buying or selling.
  const price = (pOwn * other) / ((1 - pOwn) * own + pOwn * other)
  let cost = shares * price
  if (!(cost > lo && cost < hi)) cost = lo + (hi - lo) / 2
  // h at a cost, or -Infinity where it would take more than the side holds:
  // when the side the shares come from is below one ulp of them, the bracket's
  // low end can round to such a cost, where log1p's argument passes -1.
  const residual = (a: number) => (a - shares <= -own ? -Infinity : h(a))
  // How far from 0 rounding alone leaves h at the root, where its two terms
  // cancel: a few ulps of either.
  const noise = (a: number) =>
    8 *
    Number.EPSILON *
    (Math.abs(pOwn * Math.log1p((a - shares) / own)) +
      Math.abs((1 - pOwn) * Math.log1p(a / other)))
  let value = residual(cost)
  for (let i = 0; i < 100; i++) {
    // Only a degenerate pool gets here; fail the way the bisection this
    // replaced did, which the sell diagnostics recognize.
    if (isNaN(value))
      throw new Error(
        BINARY_SEARCH_NAN_ERROR + ' at ' + JSON.stringify({ cost, lo, hi })
      )
    if (value === 0) return cost
    if (value < 0) lo = cost
    else hi = cost
    const derivative = slope(cost)
    let next = value === -Infinity ? NaN : cost - value / derivative
    // A step below half an ulp leaves the root within rounding of the cost:
    // the next float toward it, or two, settles which side. Not where the
    // slope is infinite: there the side the shares come from has rounded to
    // nothing (own + cost - shares is 0 while cost - shares is still above
    // -own, at a power of two), the step is 0 whatever h is, and only the
    // midpoint moves. Nudging there crawled a float a step until the
    // iterations ran out, returning a cost a fraction of the root.
    const nudged = next === cost && Number.isFinite(derivative)
    if (nudged)
      next = cost + (value < 0 ? 1 : -1) * Math.abs(cost) * Number.EPSILON
    if (!(next > lo && next < hi)) next = lo + (hi - lo) / 2
    // Down to adjacent floats: the high end is the least cost known to cover it.
    if (!(next > lo && next < hi)) return hi
    let nextValue = residual(next)
    // A nudge is right only where the root is within rounding of the cost, so
    // it either brackets the root or lands within rounding of it. Where h
    // keeps its sign and stays clear of 0, rounding has flattened h (the
    // cancellation in cost - shares) and the slope misled: take the midpoint,
    // which halves the bracket, rather than crawl a float at a time.
    if (
      nudged &&
      nextValue < 0 === value < 0 &&
      !(Math.abs(nextValue) <= noise(next))
    ) {
      next = lo + (hi - lo) / 2
      if (!(next > lo && next < hi)) return hi
      nextValue = residual(next)
    }
    // A step down to a few ulps means Newton has converged, where h(next) is
    // within rounding of 0. Not where h is so steep that the step is small
    // only because the slope is huge: a sale from a side below an ulp of the
    // shares starts within an ulp of the bracket's low end, where the slope is
    // pOwn over that ulp, and its first step is below the tolerance while h is
    // still -0.04, a few hundred ulps short of the root. There the iteration
    // goes on, and the bracket closes on the root where the steps can't. Nor
    // where next would drain the side (h is -Infinity): that is below the
    // root however small the step, and the bracket closes just above it.
    if (
      Number.isFinite(nextValue) &&
      Math.abs(next - cost) <= 1e-15 * Math.abs(next) &&
      Math.abs(nextValue) <= noise(next)
    )
      return next
    cost = next
    value = nextValue
  }
  return cost
}

export const computeFills = (
  state: CpmmState,
  outcome: 'YES' | 'NO',
  betAmount: number,
  initialLimitProb: number | undefined,
  unfilledBets: LimitBet[],
  balanceByUserId: { [userId: string]: number | undefined },
  limitProbs?: { max: number; min: number },
  freeFees?: boolean
) => {
  if (isNaN(betAmount)) {
    throw new Error('Invalid bet amount: ${betAmount}')
  }
  if (isNaN(initialLimitProb ?? 0)) {
    throw new Error('Invalid limitProb: ${limitProb}')
  }
  const now = Date.now()
  const { max, min } = limitProbs ?? {}
  const limit = initialLimitProb ?? (outcome === 'YES' ? max : min)
  const limitProb = !limit
    ? undefined
    : limit > MAX_CPMM_PROB
    ? MAX_CPMM_PROB
    : limit < MIN_CPMM_PROB
    ? MIN_CPMM_PROB
    : limit

  const sortedBets = sortBy(
    unfilledBets.filter(
      (bet) =>
        bet.outcome !== outcome && (bet.expiresAt ? bet.expiresAt > now : true)
    ),
    (bet) => (outcome === 'YES' ? bet.limitProb : -bet.limitProb),
    (bet) => bet.createdTime
  )

  const takers: fill[] = []
  const makers: {
    bet: LimitBet
    amount: number
    shares: number
    timestamp: number
  }[] = []
  const ordersToCancel: LimitBet[] = []

  let amount = betAmount
  let cpmmState = { ...state }
  let totalFees = noFees
  const currentBalanceByUserId = { ...balanceByUserId }

  let i = 0
  // Each fill takes the next resting order or moves the pool up to one, so a bet
  // needs about two fills per order. Only a pool too degenerate to price keeps
  // returning fills that go nowhere; stop there rather than loop forever.
  const maxFills = 2 * sortedBets.length + 100
  for (let fills = 0; fills < maxFills; fills++) {
    const matchedBet: LimitBet | undefined = sortedBets[i]
    const fill = computeFill(
      amount,
      outcome,
      limitProb,
      cpmmState,
      matchedBet,
      currentBalanceByUserId[matchedBet?.userId ?? ''],
      freeFees
    )

    if (!fill) break

    const { taker, maker } = fill

    if (maker.matchedBetId === null) {
      // Matched against pool.
      cpmmState = maker.state
      takers.push(taker)
    } else {
      // Matched against bet.
      i++
      const { userId } = maker.bet
      const makerBalance = currentBalanceByUserId[userId]
      if (makerBalance !== undefined) {
        if (maker.amount > 0) {
          currentBalanceByUserId[userId] = makerBalance - maker.amount
        }
        const adjustedMakerBalance = currentBalanceByUserId[userId]
        if (adjustedMakerBalance !== undefined && adjustedMakerBalance <= 0) {
          // Now they've insufficient balance. Cancel maker bet.
          ordersToCancel.push(maker.bet)
        }
      }
      if (floatingEqual(maker.amount, 0)) continue

      takers.push(taker)
      makers.push(maker)
    }

    totalFees = addObjects(totalFees, taker.fees)
    amount -= taker.amount

    if (floatingEqual(amount, 0)) break
  }

  return { takers, makers, totalFees, cpmmState, ordersToCancel }
}

const computeFill = (
  amount: number,
  outcome: 'YES' | 'NO',
  limitProb: number | undefined,
  cpmmState: CpmmState,
  matchedBet: LimitBet | undefined,
  matchedBetUserBalance: number | undefined,
  freeFees?: boolean
) => {
  const prob = getCpmmProbability(cpmmState.pool, cpmmState.p)

  if (
    limitProb !== undefined &&
    (outcome === 'YES'
      ? floatingGreaterEqual(prob, limitProb) &&
        (matchedBet?.limitProb ?? 1) > limitProb
      : floatingLesserEqual(prob, limitProb) &&
        (matchedBet?.limitProb ?? 0) < limitProb)
  ) {
    // No fill.
    return undefined
  }

  const timestamp = Date.now()

  if (
    !matchedBet ||
    (outcome === 'YES'
      ? !floatingGreaterEqual(prob, matchedBet.limitProb)
      : !floatingLesserEqual(prob, matchedBet.limitProb))
  ) {
    // Fill from pool.
    const limit = !matchedBet
      ? limitProb
      : outcome === 'YES'
      ? Math.min(matchedBet.limitProb, limitProb ?? 1)
      : Math.max(matchedBet.limitProb, limitProb ?? 0)

    const buyAmount =
      limit === undefined
        ? amount
        : Math.min(
            amount,
            freeFees
              ? calculateCpmmAmountToProb(cpmmState, limit, outcome)
              : calculateCpmmAmountToProbIncludingFees(
                  cpmmState,
                  limit,
                  outcome
                )
          )

    const { shares, newPool, newP, fees } = calculateCpmmPurchase(
      cpmmState,
      buyAmount,
      outcome,
      freeFees
    )
    const newState = {
      pool: newPool,
      p: newP,
      collectedFees: addObjects(fees, cpmmState.collectedFees),
    }

    return {
      maker: {
        matchedBetId: null,
        shares,
        amount: buyAmount,
        state: newState,
        timestamp,
      },
      taker: {
        matchedBetId: null,
        shares,
        amount: buyAmount,
        timestamp,
        fees,
      },
    }
  }

  // Fill from matchedBet.
  const amountRemaining = matchedBet.orderAmount - matchedBet.amount
  const matchableUserBalance =
    matchedBetUserBalance && matchedBetUserBalance < 0
      ? 0
      : matchedBetUserBalance
  // What the order can still spend: what is left of its amount, within the
  // maker's balance. Nothing once it is filled to its amount or past it (a
  // stored order's amount can exceed its orderAmount), and nothing if this
  // isn't a finite number. Less than nothing would fill a negative number of
  // shares.
  // An order that can spend nothing fills nothing, and computeFills passes
  // over it.
  const amountLeft = Math.min(
    amountRemaining,
    matchableUserBalance ?? amountRemaining
  )
  const amountToFill =
    Number.isFinite(amountLeft) && amountLeft > 0 ? amountLeft : 0

  const takerPrice =
    outcome === 'YES' ? matchedBet.limitProb : 1 - matchedBet.limitProb
  const makerPrice =
    outcome === 'YES' ? 1 - matchedBet.limitProb : matchedBet.limitProb

  const feesOnOneShare = freeFees ? 0 : getTakerFee(1, takerPrice)
  const maxTakerShares = amount / (takerPrice + feesOnOneShare)
  const maxMakerShares = amountToFill / makerPrice
  const shares = Math.min(maxTakerShares, maxMakerShares)

  const takerFee = freeFees ? 0 : getTakerFee(shares, takerPrice)
  const fees = getFeesSplit(takerFee)

  const maker = {
    bet: matchedBet,
    matchedBetId: 'taker',
    amount: shares * makerPrice,
    shares,
    timestamp,
  }
  const taker = {
    matchedBetId: matchedBet.id,
    amount: shares * takerPrice + takerFee,
    shares,
    timestamp,
    fees,
  }
  return { maker, taker }
}

// Faster version assuming p = 0.5
export function calculateAmountToBuySharesFixedP(
  state: CpmmState,
  shares: number,
  outcome: 'YES' | 'NO',
  unfilledBets: LimitBet[],
  balanceByUserId: { [userId: string]: number },
  freeFees?: boolean
) {
  const { takers } = computeFills(
    state,
    outcome,
    // First, bet more than required to get shares.
    shares,
    undefined,
    unfilledBets,
    balanceByUserId,
    undefined,
    freeFees
  )

  let currShares = 0
  let currAmount = 0
  for (const fill of takers) {
    const { amount: fillAmount, shares: fillShares, matchedBetId } = fill

    if (floatingEqual(currShares + fillShares, shares)) {
      return currAmount + fillAmount
    }
    if (currShares + fillShares > shares) {
      // This is first fill that goes over the required shares.
      if (matchedBetId) {
        // Match a portion of the fill to get the exact shares.
        const remainingShares = shares - currShares
        const remainingAmount = fillAmount * (remainingShares / fillShares)
        return currAmount + remainingAmount
      }
      // Last fill was from AMM. Break to compute the cpmmState at this point.
      break
    }

    currShares += fillShares
    currAmount += fillAmount
  }

  const remaningShares = shares - currShares

  // Recompute up to currAmount to get the current cpmmState. With nothing
  // filled yet that's the state itself: a fill of nothing would re-derive p from
  // the pool's probability, which within 1e-11 of 100% keeps only a few digits
  // of it, and price the shares at a p the purchase itself doesn't use.
  const { cpmmState } =
    currAmount === 0
      ? { cpmmState: state }
      : computeFills(
          state,
          outcome,
          currAmount,
          undefined,
          unfilledBets,
          balanceByUserId,
          undefined,
          freeFees
        )
  const fillAmount = calculateCpmmAmountToBuySharesFixedP(
    cpmmState,
    remaningShares,
    outcome
  )
  const fillAmountFees = freeFees
    ? 0
    : getTakerFee(remaningShares, fillAmount / remaningShares)
  return currAmount + fillAmount + fillAmountFees
}

export function calculateCpmmMultiSumsToOneSale(
  answers: Answer[],
  answerToSell: Answer,
  shares: number,
  outcome: 'YES' | 'NO',
  limitProb: number | undefined,
  unfilledBets: LimitBet[],
  balanceByUserId: { [userId: string]: number },
  collectedFees: Fees
) {
  // Snap floating-point dust (e.g. -4.44e-16) to an exact zero no-op so it
  // can't invert the arbitrage binary search into NaN. Zero must stay legal:
  // the sell panel previews with 0 shares while its input is empty.
  if (floatingEqual(shares, 0)) {
    shares = 0
  } else if (shares < 0) {
    throw new Error('Cannot sell non-positive shares')
  }

  const { newBetResult, otherBetResults } =
    outcome === 'YES'
      ? calculateCpmmMultiArbitrageSellYes(
          answers,
          answerToSell,
          shares,
          limitProb,
          unfilledBets,
          balanceByUserId,
          collectedFees
        )
      : calculateCpmmMultiArbitrageSellNo(
          answers,
          answerToSell,
          shares,
          limitProb,
          unfilledBets,
          balanceByUserId,
          collectedFees
        )

  const buyAmount = sumBy(newBetResult.takers, (taker) => taker.amount)
  // Transform buys of opposite outcome into sells.
  const saleTakers = newBetResult.takers.map((taker) => ({
    ...taker,
    // You bought opposite shares, which combine with existing shares, removing them.
    shares: -taker.shares,
    // Opposite shares combine with shares you are selling for Ṁ of shares.
    // You paid taker.amount for the opposite shares.
    // Take the negative because this is money you gain.
    amount: -(taker.shares - taker.amount),
    isSale: true,
  }))

  const saleValue = -sumBy(saleTakers, (taker) => taker.amount)

  const transformedNewBetResult = {
    ...newBetResult,
    takers: saleTakers,
    outcome,
  }

  return {
    saleValue,
    buyAmount,
    newBetResult: transformedNewBetResult,
    otherBetResults,
  }
}

export function calculateAmountToBuyShares(
  state: CpmmState,
  shares: number,
  outcome: 'YES' | 'NO',
  unfilledBets: LimitBet[],
  balanceByUserId: { [userId: string]: number }
) {
  const prob = getCpmmProbability(state.pool, state.p)
  const minAmount = shares * (outcome === 'YES' ? prob : 1 - prob)
  const sharesFor = (amount: number) => {
    const { takers } = computeFills(
      state,
      outcome,
      amount,
      undefined,
      unfilledBets,
      balanceByUserId
    )
    return sumBy(takers, (taker) => taker.shares)
  }

  // Search for amount between bounds.
  // Min share price is based on current probability, and max is Ṁ1 each.
  const amount = binarySearch(
    minAmount,
    shares,
    (amount) => sharesFor(amount) - shares
  )
  // Within an ulp or so of 0% or 100%, the cost of the cheap side's shares is
  // a sliver of that bracket, finer than bisecting it resolves: selling 0.05
  // shares at 1 - 4e-15 costs 2e-16, and the amount found could buy a fifth
  // more shares than asked. Where it misses by more than a millionth, search
  // again on the log of the amount, which resolves it relative to its own size,
  // and take that if it buys the shares asked. (A miss can also be a jump no
  // amount lands in, where a maker's balance runs out; that stays as it was.)
  const missBy = (amount: number) => Math.abs(sharesFor(amount) - shares)
  if (!(missBy(amount) > 1e-6 * shares)) return amount
  const refined = Math.exp(
    binarySearch(
      Math.log(Math.max(minAmount, Number.MIN_VALUE)),
      Math.log(shares),
      (logAmount) => sharesFor(Math.exp(logAmount)) - shares,
      100
    )
  )
  return missBy(refined) <= 1e-9 * shares ? refined : amount
}

export function calculateCpmmAmountToBuyShares(
  contract: MarketContract,
  shares: number,
  outcome: 'YES' | 'NO',
  allUnfilledBets: LimitBet[],
  balanceByUserId: { [userId: string]: number },
  answer?: Answer
) {
  const startCpmmState =
    contract.mechanism === 'cpmm-1'
      ? contract
      : {
          pool: { YES: answer!.poolYes, NO: answer!.poolNo },
          p: answerP(answer!),
          collectedFees: contract.collectedFees,
        }

  const unfilledBets = answer?.id
    ? allUnfilledBets.filter((b) => b.answerId === answer.id)
    : allUnfilledBets

  // cpmm-multi-2 answers carry a general (non-0.5) p, so they take the same
  // general-p inverse as cpmm-1 (the startCpmmState above already supplies
  // answer.p). cpmm-multi-1 stays on the p=0.5 FixedP path (byte-identical).
  if (
    contract.mechanism === 'cpmm-1' ||
    contract.mechanism === 'cpmm-multi-2'
  ) {
    return calculateAmountToBuyShares(
      startCpmmState,
      shares,
      outcome,
      unfilledBets,
      balanceByUserId
    )
  } else if (contract.mechanism === 'cpmm-multi-1') {
    return calculateAmountToBuySharesFixedP(
      startCpmmState,
      shares,
      outcome,
      unfilledBets,
      balanceByUserId
    )
  } else {
    throw new Error('Only works for cpmm-1, cpmm-multi-1, and cpmm-multi-2')
  }
}

export function calculateCpmmSale(
  state: CpmmState,
  shares: number,
  outcome: 'YES' | 'NO',
  unfilledBets: LimitBet[],
  balanceByUserId: { [userId: string]: number }
) {
  // Snap floating-point dust (e.g. -4.44e-16) to an exact zero no-op so it
  // can't invert the arbitrage binary search into NaN. Zero must stay legal:
  // the sell panel previews with 0 shares while its input is empty.
  if (floatingEqual(shares, 0)) {
    shares = 0
  } else if (shares < 0) {
    throw new Error('Cannot sell non-positive shares')
  }

  const oppositeOutcome = outcome === 'YES' ? 'NO' : 'YES'
  const buyAmount = calculateAmountToBuyShares(
    state,
    shares,
    oppositeOutcome,
    unfilledBets,
    balanceByUserId
  )

  const { cpmmState, makers, takers, totalFees, ordersToCancel } = computeFills(
    state,
    oppositeOutcome,
    buyAmount,
    undefined,
    unfilledBets,
    balanceByUserId
  )

  // Transform buys of opposite outcome into sells.
  const saleTakers = takers.map((taker) => ({
    ...taker,
    // You bought opposite shares, which combine with existing shares, removing them.
    shares: -taker.shares,
    // Opposite shares combine with shares you are selling for Ṁ of shares.
    // You paid taker.amount for the opposite shares.
    // Take the negative because this is money you gain.
    amount: -(taker.shares - taker.amount),
    isSale: true,
  }))

  const saleValue = -sumBy(saleTakers, (taker) => taker.amount)

  return {
    saleValue,
    buyAmount,
    cpmmState,
    fees: totalFees,
    makers,
    takers: saleTakers,
    ordersToCancel,
  }
}

export function getCpmmProbabilityAfterSale(
  state: CpmmState,
  shares: number,
  outcome: 'YES' | 'NO',
  unfilledBets: LimitBet[],
  balanceByUserId: { [userId: string]: number }
) {
  const { cpmmState } = calculateCpmmSale(
    state,
    shares,
    outcome,
    unfilledBets,
    balanceByUserId
  )
  return getCpmmProbability(cpmmState.pool, cpmmState.p)
}

export function getCpmmLiquidity(
  pool: { [outcome: string]: number },
  p: number
) {
  const { YES, NO } = pool
  return YES ** p * NO ** (1 - p)
}

export function getMultiCpmmLiquidity(pool: { YES: number; NO: number }) {
  return getCpmmLiquidity(pool, 0.5)
}

export function addCpmmLiquidity(
  pool: { [outcome: string]: number },
  p: number,
  amount: number
) {
  const prob = getCpmmProbability(pool, p)

  //https://www.wolframalpha.com/input?i=p%28n%2Bb%29%2F%28%281-p%29%28y%2Bb%29%2Bp%28n%2Bb%29%29%3Dq%2C+solve+p
  const { YES: y, NO: n } = pool
  const numerator = prob * (amount + y)
  const denominator = amount - n * (prob - 1) + prob * y
  let newP = numerator / denominator
  // 0/0 rescue: at general p an extreme buy can underflow a pool side to EXACTLY 0
  // (residual k^{1/(1-p)}/(pool+b)^{p/(1-p)} below one ulp), making prob and hence
  // both terms 0 when this is called with amount = 0 (calculateCpmmPurchase's
  // post-bet re-price). A zero add leaves p unchanged. Guarded on non-finiteness so
  // every well-conditioned call keeps the formula bit-for-bit. Not at p = 0.5:
  // cpmm-multi-1 pools reach this too when a trade exhausts a shallow pool, and
  // there the NaN is how the arbitrage reports the degenerate state (the sell
  // diagnostics and the bet panel's "buy NO in other answers first" match it).
  if (amount === 0 && !isFinite(newP) && !floatingEqual(p, 0.5)) {
    newP = p
  }

  const newPool = { YES: y + amount, NO: n + amount }

  const oldLiquidity = getCpmmLiquidity(pool, newP)
  const newLiquidity = getCpmmLiquidity(newPool, newP)
  const liquidity = newLiquidity - oldLiquidity

  return { newPool, liquidity, newP }
}

export function addCpmmLiquidityFixedP(
  pool: { YES: number; NO: number },
  amount: number
) {
  const prob = getCpmmProbability(pool, 0.5)
  const newPool = { ...pool }
  const sharesThrownAway = { YES: 0, NO: 0 }

  // Throws away some shares so that prob is maintained.
  if (prob < 0.5) {
    newPool.YES += amount
    newPool.NO += (prob / (1 - prob)) * amount
    sharesThrownAway.NO = amount - (prob / (1 - prob)) * amount
  } else {
    newPool.NO += amount
    newPool.YES += ((1 - prob) / prob) * amount
    sharesThrownAway.YES = amount - ((1 - prob) / prob) * amount
  }

  const oldLiquidity = getMultiCpmmLiquidity(pool)
  const newLiquidity = getMultiCpmmLiquidity(newPool)
  const liquidity = newLiquidity - oldLiquidity

  return { newPool, liquidity, sharesThrownAway }
}

// w * s * (1 - e^z), from the logs of w and s: by expm1 where z is small,
// where the two terms nearly cancel, and otherwise term by term in logs, so
// neither factor of a large product overflows on its own.
const valueLeft = (logW: number, logS: number, z: number) => {
  if (Math.abs(z) <= 1) return -Math.exp(logW + logS) * Math.expm1(z)
  return Math.exp(logW + logS) - Math.exp(logW + logS + z)
}

// What a pool's liquidity gives up if trading takes its price to the one
// whose log-odds are `logOdds`, in two parts: its YES shares valued at that
// price as they are, less the YES shares the trading leaves it, valued the
// same; and its NO shares likewise. Trades keep Y^p * N^(1-p), so a move that
// multiplies the odds by r leaves Y * r^-(1-p) and N * r^p: one part is a
// gain, the other a larger loss, and their sum is what the pool gives up.
// Everything is taken in logs, so a pool, or a price, too close to 0 or 1
// for a float still has its odds. At log-odds of minus or plus infinity (a
// price of 0 or 1) the trading leaves the pool only YES or only NO shares,
// worth nothing there, so it gives up its NO or its YES shares. Not numbers
// for a pool without shares on both sides or a weight outside 0 to 1.
export function getCpmmLossPartsAtLogOdds(
  pool: { [outcome: string]: number },
  p: number,
  logOdds: number
): [number, number] {
  const { YES: y, NO: n } = pool
  const usable =
    Number.isFinite(y) &&
    Number.isFinite(n) &&
    y > 0 &&
    n > 0 &&
    p > 0 &&
    p < 1 &&
    !Number.isNaN(logOdds)
  if (!usable) return [NaN, NaN]
  if (logOdds === -Infinity) return [0, n]
  if (logOdds === Infinity) return [y, 0]
  // The pool's own log-odds: its odds are pN / ((1 - p)Y).
  const poolLogOdds = Math.log(p) - Math.log1p(-p) + Math.log(n) - Math.log(y)
  const move = logOdds - poolLogOdds
  return [
    valueLeft(logSigmoid(logOdds), Math.log(y), -(1 - p) * move),
    valueLeft(logSigmoid(-logOdds), Math.log(n), p * move),
  ]
}

// The same at the price `prob`. Not numbers for a price outside 0 to 1.
export function getCpmmLossPartsAtProb(
  pool: { [outcome: string]: number },
  p: number,
  prob: number
): [number, number] {
  if (!(prob >= 0 && prob <= 1)) return [NaN, NaN]
  return getCpmmLossPartsAtLogOdds(pool, p, Math.log(prob) - Math.log1p(-prob))
}

// What a pool's liquidity gives up if trading takes its price to `prob`: its
// shares valued at that price as they are, less the shares the trading
// leaves it, valued the same. Zero at the pool's own price and more the
// further `prob` is from it on either side, up to the pool's NO shares at a
// price of 0 and its YES shares at 1; the traders who move the price gain
// it.
export function getCpmmLossAtProb(
  pool: { [outcome: string]: number },
  p: number,
  prob: number
) {
  const [yesPart, noPart] = getCpmmLossPartsAtProb(pool, p, prob)
  return yesPart + noPart
}

// The log of C in a pool's value at price q once trading has taken it there,
// C * q^p * (1 - q)^(1 - p), with C = Y^p N^(1-p) / (p^p (1-p)^(1-p)).
export function getCpmmLogValueScale(
  pool: { [outcome: string]: number },
  p: number
) {
  return (
    p * Math.log(pool.YES) +
    (1 - p) * Math.log(pool.NO) -
    p * Math.log(p) -
    (1 - p) * Math.log1p(-p)
  )
}

type PricedCpmmPool = { pool: { [outcome: string]: number }; p: number }

// For one pool before and after liquidity goes in: where the difference of
// their losses (getCpmmLossAtProb, after less before) is convex in the price
// and where it is concave. A pool's loss at price q is
// qY + (1 - q)N - C q^p (1 - q)^(1 - p), whose second derivative in q is
// C p (1 - p) q^(p - 2) (1 - q)^(-1 - p). So the difference is convex where
// constant + slope * x > 0, x being the price's log-odds, and concave where
// that is below 0: one of each side of x = -constant / slope at most.
export function getCpmmLossDifferenceCurvature(
  before: PricedCpmmPool,
  after: PricedCpmmPool
) {
  return {
    constant:
      getCpmmLogValueScale(after.pool, after.p) +
      Math.log(after.p) +
      Math.log1p(-after.p) -
      getCpmmLogValueScale(before.pool, before.p) -
      Math.log(before.p) -
      Math.log1p(-before.p),
    slope: after.p - before.p,
  }
}

// The sign of the slope, in the price, of that difference at the price whose
// log-odds are `logOdds`: the sign of q(1 - q) times the slope, which is
// (dY - dN) q(1 - q) - C' q^p' (1 - q)^(1 - p') (p' - q)
//   + C q^p (1 - q)^(1 - p) (p - q),
// each term taken in logs, so that none overflows or vanishes on its own.
export function getCpmmLossDifferenceSlopeSign(
  before: PricedCpmmPool,
  after: PricedCpmmPool,
  logOdds: number
) {
  const logQ = logSigmoid(logOdds)
  const logNotQ = logSigmoid(-logOdds)
  const q = Math.exp(logQ)
  // Each term as [its sign, the log of its size].
  const terms: [number, number][] = []
  const shift =
    after.pool.YES - before.pool.YES - (after.pool.NO - before.pool.NO)
  if (shift !== 0)
    terms.push([Math.sign(shift), Math.log(Math.abs(shift)) + logQ + logNotQ])
  const pools: [PricedCpmmPool, number][] = [
    [after, -1],
    [before, 1],
  ]
  for (const [{ pool, p }, sign] of pools) {
    const gap = p - q
    if (gap === 0) continue
    terms.push([
      sign * Math.sign(gap),
      getCpmmLogValueScale(pool, p) +
        p * logQ +
        (1 - p) * logNotQ +
        Math.log(Math.abs(gap)),
    ])
  }
  if (terms.length === 0) return 0
  const top = Math.max(...terms.map(([, size]) => size))
  if (!Number.isFinite(top)) return NaN
  return Math.sign(
    terms.reduce((sum, [sign, size]) => sum + sign * Math.exp(size - top), 0)
  )
}

export function addCpmmMultiLiquidityToAnswersIndependently(
  pools: { [answerId: string]: { YES: number; NO: number } },
  amount: number
) {
  const amountPerAnswer = amount / Object.keys(pools).length
  return mapValues(
    pools,
    (pool) => addCpmmLiquidityFixedP(pool, amountPerAnswer).newPool
  )
}

export function addCpmmMultiLiquidityAnswersSumToOne(
  pools: { [answerId: string]: { YES: number; NO: number } },
  amount: number
) {
  const answerIds = Object.keys(pools)
  const numAnswers = answerIds.length

  const newPools = { ...pools }

  let amountRemaining = amount
  while (amountRemaining > EPSILON) {
    const yesSharesThrownAway: { [answerId: string]: number } =
      Object.fromEntries(answerIds.map((answerId) => [answerId, 0]))

    for (const [answerId, pool] of Object.entries(newPools)) {
      const { newPool, sharesThrownAway } = addCpmmLiquidityFixedP(
        pool,
        amountRemaining / numAnswers
      )
      newPools[answerId] = newPool

      yesSharesThrownAway[answerId] += sharesThrownAway.YES
      const otherAnswerIds = answerIds.filter((id) => id !== answerId)
      for (const otherAnswerId of otherAnswerIds) {
        // Convert NO shares into YES shares for each other answer.
        yesSharesThrownAway[otherAnswerId] += sharesThrownAway.NO
      }
    }

    const minSharesThrownAway = Math.min(...Object.values(yesSharesThrownAway))
    amountRemaining = minSharesThrownAway
  }
  return newPools
}

// cpmm-multi-2: the depth W_i = (1−p_i)Y_i + p_iN_i the √variance rule below aims to give each
// answer: the uniform-optimum depth, reweighted by √(q_i(1−q_i)). Exact funding then moves the
// realized depths off these targets (see D below), furthest for the long shots of skewed
// many-answer markets. Needs n ≥ 2.
export function cpmmMulti2SumToOneTargetDepths(q: number[], ante: number) {
  const n = q.length
  const sqrtC = q.map((qi) => Math.sqrt(qi * (1 - qi)))
  const meanSqrtC = sqrtC.reduce((s, x) => s + x, 0) / n
  const Wbar = (ante * n) / (4 * (n - 1)) // uniform-optimum depth
  return sqrtC.map((c) => (Wbar * c) / meanSqrtC)
}

// cpmm-multi-2: the √variance sum-to-one CREATION pool rule (also used by new-contract.ts
// createAnswers). Given target probabilities q (Σ q = 1) and an `ante`, build per-answer pools whose
// effective depth W_i = (1−p_i)Y_i + p_iN_i ∝ √(q_i(1−q_i)) — the max-total-liquidity shape under
// the no-house-risk basket budget (every winning scenario pays exactly the ante). Structure: all
// answers share Y_i − N_i = D (all-winners-tight funding), p_i set so prob_i = q_i. Reduces to v1's
// asymmetric pool at uniform q and to a balanced pool at n = 2. See
// tasks/cpmm_multi_2/creation-liquidity-findings.md (GP13–GP15). It is HOMOGENEOUS degree-1 in ante
// (reserves ∝ ante, p invariant — GP17a), which is what makes the whole-market liquidity-add merge
// below well-defined.
export function cpmmMulti2SumToOnePools(
  q: number[],
  ante: number
): { poolYes: number; poolNo: number; p: number; prob: number }[] {
  const n = q.length
  if (n < 2) {
    return q.map((qi) => ({ poolYes: ante, poolNo: ante, p: qi, prob: qi }))
  }
  const D0 = (ante * (n - 2)) / (2 * (n - 1)) // uniform-optimum D (closed form)
  const W = cpmmMulti2SumToOneTargetDepths(q, ante)
  // Realize the depth profile W_i at the assumed D0:
  //   W_i = N_i(N_i + D0)/(N_i + q_i D0)  ⇒  N_i² + N_i(D0 − W_i) − W_i q_i D0 = 0.
  const N = q.map((qi, i) => {
    const Wi = W[i]
    const b = D0 - Wi
    return (-b + Math.sqrt(b * b + 4 * Wi * qi * D0)) / 2
  })
  // Force exact funding: Y_i = N_i + D with D = ante − ΣN_j makes every winning
  // scenario pay exactly the ante (all-winners-tight). p_i set so prob_i = q_i.
  const D = ante - N.reduce((s, x) => s + x, 0)
  return q.map((qi, i) => {
    const poolNo = N[i]
    const poolYes = poolNo + D
    const p = pForProbability({ YES: poolYes, NO: poolNo }, qi)
    return { poolYes, poolNo, p, prob: qi }
  })
}

// The p that makes pool (Y, N) display probability q — the GP6a weight
// p(q) = qY / (qY + (1 - q)N), the inverse of getCpmmProbability in p. Used by v2
// creation, the whole-market add re-price, and the "Other" split. If p ever needs
// clamping away from {0,1} (float64 representability, GP19b caveat), this is the
// single home for it.
export function pForProbability(pool: { YES: number; NO: number }, q: number) {
  return (q * pool.YES) / (q * pool.YES + (1 - q) * pool.NO)
}

// GP19a creation-feasibility guard. The √variance construction above is NOT total: for
// skewed prob vectors the funding term D goes negative enough that some poolYes < 0 and
// p ∉ (0,1). With one dominant answer and an even tail that first happens at n = 21
// (e.g. n = 30 with a 0.90 dominant answer), but two front-runners with a few long shots
// at the 1% floor hit it from n = 7 (e.g. 50.2/43.5/2/1.3/1/1/1). Exact characterization (GP19a, proofs/sanity_closure.py): sane ⟺
// Σⱼ Nⱼ(q,1) − minᵢ Nᵢ(q,1) < 1. The construction is homogeneous degree-1 in ante, so
// feasibility depends only on q — we test by constructing at ante = 1 and checking
// sanity directly (no duplicated algebra to drift). The small margin keeps p (and via
// re-pricing, reserves) representably far from {0,1} — float64 underflows exact-boundary
// states (GP19b caveat).
const CPMM_MULTI_2_SANITY_EPS = 1e-9
const isSanePool = (x: { poolYes: number; poolNo: number; p: number }) =>
  x.poolYes > 0 &&
  x.poolNo > 0 &&
  x.p > CPMM_MULTI_2_SANITY_EPS &&
  x.p < 1 - CPMM_MULTI_2_SANITY_EPS

export function cpmmMulti2SumToOneFeasible(q: number[]) {
  return cpmmMulti2SumToOnePools(q, 1).every(isSanePool)
}

// cpmm-multi-2: balanced creation pools. Every answer gets YES = NO = ante/n, with
// its own p set to its target so it reads back prob_i = q_i. If exactly one answer
// wins, the pools pay ante/n + (n − 1)·ante/n = ante whichever it is, and an
// independent answer pays ante/n either way, so none of the ante is thrown away.
// Unlike the √variance shape this exists for every probability vector. Independent
// answers open this way, each its own binary market, and the exact solve below uses
// it for a single answer.
export function cpmmMulti2BalancedPools(
  q: number[],
  ante: number
): { poolYes: number; poolNo: number; p: number; prob: number }[] {
  const amount = ante / q.length
  return q.map((qi) => ({ poolYes: amount, poolNo: amount, p: qi, prob: qi }))
}

// The most doublings the scale's first bound gets in cpmmMulti2MaxDepthPools:
// from the smallest positive double to the largest takes about 2,100.
const SCALE_DOUBLINGS = 2200

// cpmm-multi-2: the √variance shape solved exactly, for odds the closed form above
// can't open (cpmmMulti2SumToOneCreationPools). Every answer gets depth
// c·√(q_i(1 − q_i)), every winning scenario pays back exactly the ante, and c is
// the largest any shared D = Y_i − N_i allows. D = 0 (balanced pools, N_i = W_i)
// funds any q, so there is always a solution; searching D only deepens it. At
// uniform q the best D is D0, which makes these v1's pools.
export function cpmmMulti2MaxDepthPools(
  q: number[],
  ante: number
): { poolYes: number; poolNo: number; p: number; prob: number }[] {
  const n = q.length
  if (n < 2) return cpmmMulti2BalancedPools(q, ante)
  const shape = q.map((qi) => Math.sqrt(qi * (1 - qi)))
  // The N giving depth W at shared D: the positive root of N² + (D − W)N − WqD = 0,
  // written to avoid cancellation when D ≫ W.
  const noAt = (W: number, qi: number, D: number) => {
    const b = D - W
    const r = Math.sqrt(b * b + 4 * W * qi * D)
    return b > 0 ? (2 * W * qi * D) / (b + r) : (r - b) / 2
  }
  const fundingAt = (c: number, D: number) =>
    D + sum(q.map((qi, i) => noAt(c * shape[i], qi, D)))
  // Funding rises with c, so bisect for the c that spends exactly the ante.
  // It ends on every input: an ante too small for a double to scale (its
  // first bound rounds to 0) or too large, or funding that never reaches
  // it, gives NaN, which no caller writes (pools of NaN aren't valid).
  const scaleAt = (D: number) => {
    let hi = ante / sum(shape)
    if (!(hi > 0 && Number.isFinite(hi))) return NaN
    for (let i = 0; i < SCALE_DOUBLINGS && fundingAt(hi, D) < ante; i++) hi *= 2
    if (!(fundingAt(hi, D) >= ante && Number.isFinite(hi))) return NaN
    return binarySearch(0, hi, (c) => fundingAt(c, D) - ante)
  }
  // c rises with D while the shared D deepens answers more cheaply than their
  // own N, then falls to 0 at D = ante. Find the peak on a grid, then refine it.
  const grid = Array.from({ length: 32 }, (_, k) => (ante * k) / 32)
  const scales = grid.map(scaleAt)
  const best = scales.indexOf(Math.max(...scales))
  let left = grid[Math.max(0, best - 1)]
  let right = grid[Math.min(grid.length - 1, best + 1)]
  const golden = (Math.sqrt(5) - 1) / 2
  for (let i = 0; i < 60; i++) {
    const a = right - golden * (right - left)
    const b = left + golden * (right - left)
    if (scaleAt(a) < scaleAt(b)) left = a
    else right = b
  }
  const D = (left + right) / 2
  const c = scaleAt(D)
  const N = q.map((qi, i) => noAt(c * shape[i], qi, D))
  // Fund exactly: every winning scenario pays shared + ΣN = ante.
  const shared = Math.max(0, ante - sum(N))
  return q.map((qi, i) => {
    const pool = { YES: N[i] + shared, NO: N[i] }
    return {
      poolYes: pool.YES,
      poolNo: pool.NO,
      p: pForProbability(pool, qi),
      prob: qi,
    }
  })
}

// cpmm-multi-2 creation pools for answers that sum to one. The √variance closed form
// where it gives every answer at least half the depth it aims for
// (cpmmMulti2SumToOneTargetDepths; point liquidity is q(1 − q)/W, GP13), and the exact
// solution of the same shape otherwise, including where the closed form doesn't exist
// at all (GP19a). Its exact funding starves the long shots well before any pool goes
// negative: at 30 answers with a 58.5% favourite each 1.4% answer gets 0.2% of its
// target depth, and Ṁ1 moves it to 36% on a Ṁ1,000 market. Two front-runners near 50%
// with a few 1% long shots already leave those long shots about 5% of their target at 6
// answers, and can have no closed-form pools at all at 7. Either way every answer opens
// at its target and every winning scenario pays exactly the ante.
export function cpmmMulti2SumToOneCreationPools(q: number[], ante: number) {
  const n = q.length
  if (n >= 2 && cpmmMulti2SumToOneFeasible(q)) {
    const pools = cpmmMulti2SumToOnePools(q, ante)
    const target = cpmmMulti2SumToOneTargetDepths(q, ante)
    const depth = (x: { poolYes: number; poolNo: number; p: number }) =>
      (1 - x.p) * x.poolYes + x.p * x.poolNo
    if (pools.every((x, i) => depth(x) >= target[i] / 2)) return pools
  }
  return cpmmMulti2MaxDepthPools(q, ante)
}

const isSanePoolYesNo = (pool: { YES: number; NO: number }, p: number) =>
  isSanePool({ poolYes: pool.YES, poolNo: pool.NO, p })

// cpmm-multi-2: lossless whole-market liquidity add — √variance MERGE rule (GP17).
//
// v1 (addCpmmMultiLiquidityAnswersSumToOne, above) pins p = 0.5 and DISCARDS shares to hold each
// answer's probability on a skewed pool. v2 is lossless: probability is the invariant we preserve,
// p is the degree of freedom that floats to absorb the mana. The QUESTION is how to split the
// subsidy across answers. The old implementation EQUAL-split (amount/n into each), which is
// LMSR/balanced-shaped at the margin — inconsistent with the √variance CREATION rule above.
//
// The creation-consistent rule (Evan: "apply creation's allocation to the *added* mana at current
// probs; don't rearrange existing depth") is to MERGE a Δ = amount ante creation
// (cpmmMulti2SumToOneCreationPools, so the exact √variance shape wherever the closed form would
// starve an answer) computed at the CURRENT probabilities into the existing reserves, then re-price
// each answer's p to hold its probability. Properties (proofs/liquidity_add_split.py, GP17): each prob is preserved (unique
// re-pricing, GP17b) so Σ prob = 1 is inherited; conservation holds because the Δ-creation is
// all-winners-tight (locks exactly Δ) and resolution payout is linear in reserves, so the merge
// superposes two conservative markets (GP17c); on an untraded market it equals create(A+Δ) and at
// n = 2 it reduces EXACTLY to the old equal-split (GP17a/d). It concentrates the added depth in the
// uncertain answers instead of spreading it flat. drizzleMarket inherits this (it calls this fn),
// keeping the market on the √variance manifold rather than drifting toward balanced.
//
// Returns the new pool, the floated p, and the liquidity (k) added per answer for LP accounting.
export function addCpmmMultiLiquidityAnswersSumToOneV2(
  poolsByAnswer: {
    [answerId: string]: { pool: { YES: number; NO: number }; p: number }
  },
  amount: number,
  // Creation's shape for the added mana. A parameter so that a test can count
  // the solves the band check saves.
  creationShape = cpmmMulti2SumToOneCreationPools
) {
  const answerIds = Object.keys(poolsByAnswer)
  // Current probabilities (Σ = 1 for a sum-to-one market).
  const probs = answerIds.map((id) =>
    getCpmmProbability(poolsByAnswer[id].pool, poolsByAnswer[id].p)
  )
  type Result = {
    [answerId: string]: {
      pool: { YES: number; NO: number }
      p: number
      liquidity: number
    }
  }

  // GP19c guard: a sane TRADED market can sit at creation-infeasible probs, where the
  // √variance closed form's delta has dY_i < 0 on some answers, and a large enough add (or
  // drizzle, which accumulates to the same bound) drives a merged poolYes < 0. The delta
  // comes from creation's rule, which solves the shape exactly wherever the closed form
  // fails, so it's positive everywhere; the sanity check stays as a backstop. Rather
  // than cap or reject (drizzle must never brick), the fallback is per-answer lossless
  // adds (GP19e: floated p is the GP6a weight — sane and prob-preserving for ANY positive
  // reserves; the same op as a per-answer addLiquidity, so conservation is inherited),
  // weighted by the depth creation would give each answer.
  // The per-answer adds also stand in whenever some answer is outside the 1%-99% band
  // bets are held to (isDeepenableProb), or merging the creation shape would carry some
  // answer's p out of [0.01, 0.99] (further out than it already was), where it would be
  // left with next to no depth on one side. The merge re-derives every answer's p, and
  // for an answer near 0% or 100% that can move p toward the answer's price while the
  // pool stays lopsided: an answer at 1e-17 with p = 0.05 is priced by 1e-13 of NO, so a
  // trillionth of a mana moves it to 70%, below what the arbitrage's arithmetic can
  // resolve. Only answers inside the band take the per-answer adds, which keeps their p
  // inside too; the rest keep their pools and p. Callers leave the subsidy pending if no
  // answer can take it (canDeployCpmmMulti2Liquidity).
  // An answer outside the band settles it before the solve: creation's exact shape
  // (cpmmMulti2SumToOneCreationPools) takes some 75ms at 50 answers and 150ms at 100, on
  // every drizzle tick, and once a market has traded an answer outside the band is the
  // common case.

  // The merge, where it leaves every answer sane and its p in band.
  const mergeCreationShape = (): Result | undefined => {
    // Allocate the ADDED mana exactly as creation would, at the current probs (√variance shape).
    const delta = creationShape(probs, amount)
    const result: Result = {}
    answerIds.forEach((id, i) => {
      const { pool } = poolsByAnswer[id]
      const prob = probs[i]
      const newPool = {
        YES: pool.YES + delta[i].poolYes,
        NO: pool.NO + delta[i].poolNo,
      }
      // Re-price p so prob(newPool, newP) == prob (unique; same form as creation's p).
      const newP = pForProbability(newPool, prob)
      const liquidity =
        getCpmmLiquidity(newPool, newP) - getCpmmLiquidity(pool, newP)
      result[id] = { pool: newPool, p: newP, liquidity }
    })
    const keepsPInBand = (id: string) => {
      const p = result[id].p
      return (
        (p >= MIN_CPMM_PROB && p <= MAX_CPMM_PROB) ||
        Math.abs(p - 0.5) <= Math.abs(poolsByAnswer[id].p - 0.5)
      )
    }
    return answerIds.every(
      (id) => isSanePoolYesNo(result[id].pool, result[id].p) && keepsPInBand(id)
    )
      ? result
      : undefined
  }

  const deepenable = deepenableAnswerIds(poolsByAnswer)
  const merged =
    deepenable.length === answerIds.length ? mergeCreationShape() : undefined
  if (merged) return merged

  const result: Result = {}
  const depth = (id: string) => {
    const q = probs[answerIds.indexOf(id)]
    return Math.sqrt(q * (1 - q))
  }
  const totalDepth = sumBy(deepenable, depth)
  answerIds.forEach((id) => {
    const { pool, p } = poolsByAnswer[id]
    if (!deepenable.includes(id)) {
      result[id] = { pool, p, liquidity: 0 }
      return
    }
    const share = (amount * depth(id)) / totalDepth
    const { newPool, newP } = addCpmmLiquidity(pool, p, share)
    const liquidity =
      getCpmmLiquidity(newPool, newP) - getCpmmLiquidity(pool, newP)
    result[id] = { pool: newPool, p: newP, liquidity }
  })
  return result
}

const odds = (q: number) => q / (1 - q)

// cpmm-multi-2: grows a listed answer's YES − NO by `delta`, as splitting Other
// asks (addAnswerToCpmmMulti2Pools), holding its price wherever its p can stay
// in [0.01, 0.99]. `cost` is the NO it adds, which comes out of the liquidity
// budget, or frees into it when negative. In order of preference:
// 1. Add delta YES, or remove delta NO, and float p up to hold the price.
//    Adding YES keeps the pool deeper; removing NO, where NO is the bigger
//    side, moves p less. Raising p keeps a pool well-conditioned below 99%.
// 2. Shrink the pool in proportion, by at most half, which holds both the price
//    and p; only an answer with more NO than YES grows YES − NO this way.
// 3. Add delta YES and as much liquidity on both sides as brings p to 0.99,
//    within the budget.
// 4. Otherwise the price gives a little: keep p, or raise it to 0.99 below 99%,
//    and remove delta NO or add delta YES, whichever moves the price less. The
//    new Other takes up what the price gave, so the answers still sum to one.
// `upTo` is the last of these to try.
const foldIntoListedAnswer = (
  pool: { YES: number; NO: number },
  p: number,
  delta: number,
  budget: number,
  upTo: 'free' | 'budget' | 'any'
):
  | { pool: { YES: number; NO: number }; p: number; cost: number }
  | undefined => {
  const { YES: y, NO: n } = pool
  if (!(delta > 0)) return { pool, p, cost: 0 }
  const prob = getCpmmProbability(pool, p)
  const grown = { pool: { YES: y + delta, NO: n }, cost: 0 }
  const trimmed =
    n - delta > y
      ? { pool: { YES: y, NO: n - delta }, cost: -delta }
      : undefined
  if (prob <= MAX_CPMM_PROB)
    for (const option of trimmed ? [grown, trimmed] : [grown]) {
      const newP = pForProbability(option.pool, prob)
      if (newP <= MAX_CPMM_PROB) return { ...option, p: newP }
    }
  if (n - y >= 2 * delta) {
    const scale = 1 - delta / (n - y)
    return {
      pool: { YES: y * scale, NO: n * scale },
      p,
      cost: -n * (1 - scale),
    }
  }
  if (upTo === 'free') return undefined
  if (prob < MAX_CPMM_PROB) {
    const m = odds(MAX_CPMM_PROB) / odds(prob)
    const topUp = (y + delta - m * n) / (m - 1)
    if (topUp <= budget)
      return {
        pool: { YES: y + delta + topUp, NO: n + topUp },
        p: MAX_CPMM_PROB,
        cost: topUp,
      }
  }
  if (upTo === 'budget') return undefined
  return {
    ...(trimmed ?? grown),
    p: prob <= MAX_CPMM_PROB ? Math.max(p, MAX_CPMM_PROB) : p,
  }
}

// A sum of doubles to within a rounding of the result, however its terms
// cancel (Neumaier's compensated sum): the change in what a market pays, say,
// from balances of 1e18 that each moved by a few mana.
const exactSum = (terms: number[]) => {
  let total = 0
  let lost = 0
  for (const term of terms) {
    const next = total + term
    lost +=
      Math.abs(total) >= Math.abs(term)
        ? total - next + term
        : term - next + total
    total = next
  }
  return total + lost
}

// How far a balance moved, for the rounding a check allows on it: nothing if
// it didn't, else its size.
const movedBy = (was: number, is: number) =>
  was === is ? 0 : Math.max(Math.abs(was), Math.abs(is))

// A folded listed pool as the doubles that hold it can have it: its YES - NO
// grown by exactly `delta`, and the NO it adds (or, negative, frees) as its NO
// side actually moved. A side of 1e18 can't move by 25: shrinking such a pool
// in proportion leaves it as it was, and counting the NO it was meant to free
// would credit the split with mana no pool gave up. So what the fold didn't
// move goes on a side that can hold it, and only NO that left the pool counts
// as freed. What the listed answer pays if it wins holds its YES, not its NO,
// so the fold may be off by the rounding of its YES, as the sets added to that
// YES are (the check every split gets allows the same), and its NO not at
// all. An Other whose NO beyond its YES is below that rounding moves nothing:
// a listed pool at (130, 130) can't take 2^-46, half an ulp of 130, which a
// Ṁ100 market's liquidity adds leave between Other's sides. Undefined where
// neither side can hold it.
const exactFold = (
  pool: { YES: number; NO: number },
  folded: { YES: number; NO: number },
  delta: number
) => {
  const grew = (after: { YES: number; NO: number }) =>
    exactSum([after.YES, -pool.YES, -after.NO, pool.NO])
  const holds = (after: { YES: number; NO: number }) =>
    Number.isFinite(after.YES) &&
    Number.isFinite(after.NO) &&
    after.YES > 0 &&
    after.NO > 0 &&
    Math.abs(grew(after) - delta) <=
      8 * Number.EPSILON * (Math.max(pool.YES, after.YES) + Math.max(delta, 1))
  const short = delta - grew(folded)
  const exact = [
    folded,
    { YES: folded.YES + short, NO: folded.NO },
    { YES: folded.YES, NO: folded.NO - short },
  ].find(holds)
  return exact && { pool: exact, cost: exactSum([exact.NO, -pool.NO]) }
}

// cpmm-multi-2: the least opening price of an answer added to a sum-to-one
// market. Nobody picks it. A contender worth more gets bought up from there,
// and a long shot barely moves anything.
export const NEW_ANSWER_PROB = 0.02

// An added answer's opening price, which it opens at wherever the pools can
// back it, and below wherever they can't (addAnswerToCpmmMulti2Pools): half
// of what Other has, as cpmm-multi-1's split gives it
// (createAnswerAndSumAnswersToOne), and never less than NEW_ANSWER_PROB.
// Other priced every unlisted answer together, and halving it
// claims nothing about which of them the new answer is. It also bounds what
// the first buyer can take from the pools by Other's own price. A fixed 2%
// opening didn't: an Other at 99% is a near-certain NO at 1%, so on a market
// opened with Other alone, a Ṁ100 buy of the first answer added took 1,184
// shares and left the pools paying Ṁ15 if it won. Opening at half, the same
// buy takes 192, as it does on cpmm-multi-1. Below 4% Other it's the 2%, and
// Other gives what it can toward it, down to 1%.
export const newAnswerOpeningProb = (otherProb: number) =>
  Math.max(NEW_ANSWER_PROB, otherProb / 2)

const clampP = (p: number, [lo, hi] = [MIN_CPMM_PROB, MAX_CPMM_PROB]) =>
  Math.min(hi, Math.max(lo, p))

type Cpmm2Pools = {
  [answerId: string]: { pool: { YES: number; NO: number }; p: number }
}

// Why a market's pools can't take another answer (addAnswerToCpmmMulti2Pools).
export type AddAnswerRefusal =
  // A p isn't in (0, 1), or a pool side or the fee isn't a number from 2^-1022
  // (a double's smallest normal number: below it a side keeps fewer digits,
  // and prices on it are off by more than a split can allow) to 1e300 (sums
  // of a market's balances stay finite). That's the range the split works
  // in. The answers table doesn't store pools outside it, and no trade or
  // liquidity add comes near either end.
  | { cause: 'pools' }
  // The doubles can't hold the split: once rounded, it breaks what every
  // split keeps: both sides of every pool positive and finite, every p in
  // band (a listed answer's no further out than it was), prices summing to
  // one, and every outcome paying what it did plus the fee, to within the
  // rounding of the balances it pays from. A fold of Other's NO beyond its
  // YES that is smaller than the listed pool's own rounding moves nothing
  // and is not a refusal: beside 1e18 of each side, 25 is such a fold.
  | { cause: 'precision' }
  // Other's pool can't be priced at what the listed answers leave it with a
  // p in [0.01, 0.99], and nor can the new answer's pool take the difference.
  // That takes an Other whose p is already outside the band, which creation,
  // liquidity adds and earlier splits never leave it.
  | { cause: 'other-pool'; otherProb: number }
  // No room for the new answer's price. Other is below otherProbNeeded, so it
  // has less than a new answer's lowest opening to give above its own 1%, and
  // the listed answers can't give the rest: their p is at its floor, and the
  // new Other's NO can't put enough YES into every pool to free it.
  // `answerId` is the listed answer keeping the most price it can't give, at
  // `answerProb`. With that answer down to answerProbNeeded and Other up to
  // otherProbNeeded by as much, on the same pools, the add goes through.
  | {
      cause: 'no-room'
      otherProb: number
      otherProbNeeded: number
      answerId?: string
      answerProb?: number
      answerProbNeeded?: number
    }

// cpmm-multi-2: the pools after adding an answer to a sum-to-one market, which
// splits "Other" into the new answer and a new Other. Other's pool belongs to
// every liquidity provider, so the split pays them exactly what Other's pool
// did, whichever answer wins, plus the fee for adding the answer. It splits the
// shares as cpmm-multi-1 does (createAnswerAndSumAnswersToOne):
// - Other's YES beyond its NO goes into both parts, as YES in Other pays
//   whichever of them wins.
// - Its NO beyond its YES, δ, becomes YES in every listed answer, as NO in
//   Other pays exactly when one of them wins. Each listed answer takes it
//   holding its price (foldIntoListedAnswer), paying for any liquidity that
//   needs out of the new Other's share, up to half of it.
// - The rest of Other's pool, as many YES as NO, is mana, and so is the fee.
//   The new answer's NO side takes the fee's worth, or half if there's less,
//   and the new Other's the rest. The fee is tiered by the market's liquidity
//   per answer, so the new answer gets a pool of its own about as deep as the
//   others', not a sliver of Other's. Where the fee is more than Other's
//   matched mana, part of it deepens the new Other: where liquidity sits, not
//   who's paid, and the new Other's NO is what sets are made of. All of the
//   fee in the new answer refused 1,610 adds of 20,000 bound-pinned ones,
//   against 705, and opened none higher. Where Other's YES beyond its NO dwarfs
//   the fee, so that no p in band would price the new answer at its opening
//   price on it (above 99(1 - q)/q - 1 times the new answer's NO share for an
//   opening at q: 4,850 times at 2%, 296 at 25%, 98 at 50%), the
//   new answer's side takes what that price needs out of the new Other's
//   share, as far as the new Other can hold its own price without it
//   (extraAt).
// - Any `sets`: the same YES in every pool, out of the new Other's NO. YES in
//   every answer pays the same whichever wins.
// Every outcome then pays the fee more than it did, and nothing else changes.
// A pool's p sets its prices without moving any value, so the prices come
// last, each on a p in [0.01, 0.99] (a listed answer's no further out than it
// was):
// - The new answer opens at newAnswerOpeningProb(what Other has before the
//   split), never higher, where the pools can back that, and otherwise at
//   the highest price they can back,
//   which can be below the 1% bets are held to. Two things back it. Its own
//   pool: one holding far more YES than NO can't be priced any higher than a
//   p of 0.99 puts it, and the fee and what the new Other can spare are all
//   the NO it gets. And room among the other prices, which comes next.
// - Its price comes out of the new Other down to 1% (an Other below 1% keeps
//   what it has), and the rest out of the listed answers, each the same share
//   of its price. A listed answer's p falls with its price, so one near 0.01
//   can't give its share. Sets leave its p more room, so the pools take the
//   fewest that let each listed answer give its share, up to half the new
//   Other's NO.
// - Sets cost an answer priced at a p of 0.99 some of its price, as its p
//   can't rise to hold it, and the new Other the NO it holds its own with.
//   Where the sets a listed answer needs would cost the rest more than the
//   new answer's price, the pools take the fewest that make room, none if
//   none are needed, and the listed answers that can give more make up what
//   the one at its floor can't.
// - Where the listed answers can't give the opening price on up to half the
//   new Other's NO as sets, the pools take as many as open the new answer
//   highest, up to all the new Other can spare and still hold its price on
//   the least NO a p of 0.99 asks (reserveAt).
// No listed price rises, the new Other is never priced below what it keeps,
// and the answers sum to one.
//
// It refuses only where no opening price works (AddAnswerRefusal). In a
// market whose p are all in band that takes an Other below 2% beside listed
// answers that can't give: with Other at 2% or more, Other alone has a new
// answer's price to give. And it checks every split it returns against what
// a split must keep, refusing one that rounding at the limits of a double
// has broken.
export function addAnswerToCpmmMulti2Pools(
  poolsByAnswer: Cpmm2Pools,
  otherAnswerId: string,
  newAnswerId: string,
  answerCost: number
):
  | { pools: Cpmm2Pools; refusal?: undefined }
  | { pools?: undefined; refusal: AddAnswerRefusal } {
  // The balances it splits: from a double's smallest normal number (below
  // it a side keeps fewer digits, and prices on it are off by more than the
  // checks below allow) to 1e300 (sums of a market's balances stay finite).
  // No market comes near either.
  const isInRange = (side: number) => side >= 2 ** -1022 && side <= 1e300
  const isUsable = ({ pool, p }: Cpmm2Pools[string]) =>
    isInRange(pool.YES) && isInRange(pool.NO) && p > 0 && p < 1
  if (!(answerCost <= 1e300) || !Object.values(poolsByAnswer).every(isUsable))
    return { refusal: { cause: 'pools' } }

  // Every split is held to what it must keep before it's returned, whatever
  // arithmetic made it, and refused if it breaks any of it.
  const checked = (
    pools: Cpmm2Pools
  ):
    | { pools: Cpmm2Pools; refusal?: undefined }
    | { pools?: undefined; refusal: AddAnswerRefusal } => {
    const ids = Object.keys(poolsByAnswer)
    const paid = Math.max(0, answerCost)
    if (
      Object.keys(pools).length !== ids.length + 1 ||
      pools[newAnswerId] === undefined
    )
      return { refusal: { cause: 'precision' } }
    // What each outcome pays is the sum of every NO, less the winner's NO,
    // plus its YES. Summing 1e18 of NO and comparing totals would hide a Ṁ25
    // slip, so this takes how much each balance moved, exactly, and allows
    // each outcome only a few ulps of the NO balances it pays from that moved
    // and of its own YES, which sets too small for it round away from.
    const listedIds = ids.filter((id) => id !== otherAnswerId)
    const was = poolsByAnswer[otherAnswerId].pool
    const parts = [pools[newAnswerId].pool, pools[otherAnswerId].pool]
    const noMoved = exactSum([
      ...listedIds.flatMap((id) => [
        pools[id].pool.NO,
        -poolsByAnswer[id].pool.NO,
      ]),
      parts[0].NO,
      parts[1].NO,
      -was.NO,
    ])
    const noSize =
      sumBy(listedIds, (id) =>
        movedBy(poolsByAnswer[id].pool.NO, pools[id].pool.NO)
      ) +
      parts[0].NO +
      Math.max(parts[1].NO, was.NO)
    const pays = (
      before: { YES: number; NO: number },
      after: { YES: number; NO: number },
      size: number
    ) =>
      Math.abs(
        exactSum([noMoved, after.YES, -before.YES, -after.NO, before.NO]) - paid
      ) <=
      16 * Number.EPSILON * size + 8 * Number.EPSILON * Math.max(paid, 1)
    const conserves =
      listedIds.every((id) => {
        const { pool: before } = poolsByAnswer[id]
        const { pool: after } = pools[id]
        return pays(
          before,
          after,
          noSize -
            movedBy(before.NO, after.NO) +
            Math.max(before.YES, after.YES)
        )
      }) &&
      parts.every((after) =>
        pays(was, after, noSize + Math.max(after.YES, was.YES))
      )
    const sane = ([id, { pool, p }]: [string, Cpmm2Pools[string]]) => {
      const was = id === otherAnswerId ? undefined : poolsByAnswer[id]?.p
      const lo = Math.min(MIN_CPMM_PROB, was ?? MIN_CPMM_PROB)
      const hi = Math.max(MAX_CPMM_PROB, was ?? MAX_CPMM_PROB)
      return (
        Number.isFinite(pool.YES) &&
        Number.isFinite(pool.NO) &&
        pool.YES > 0 &&
        pool.NO > 0 &&
        p > 0 &&
        p < 1 &&
        p >= lo - 1e-12 &&
        p <= hi + 1e-12
      )
    }
    const total = sumBy(Object.values(pools), ({ pool, p }) =>
      getCpmmProbability(pool, p)
    )
    return Object.entries(pools).every(sane) &&
      Math.abs(total - 1) <= 1e-9 &&
      conserves
      ? { pools }
      : { refusal: { cause: 'precision' } }
  }

  const { YES: y, NO: n } = poolsByAnswer[otherAnswerId].pool
  const fee = Math.max(0, answerCost)
  const delta = Math.max(0, n - y)
  const mana = fee + Math.min(y, n)
  const newNo = fee > 0 ? Math.min(fee, mana / 2) : mana / 2

  // Listed answers that hold their price without the budget go first; the rest
  // take it cheapest first, and any it can't cover gives a little of its price.
  const listed: Cpmm2Pools = {}
  let budget = (mana - newNo) / 2
  let cost = 0
  const pending: string[] = []
  let representable = true
  const take = (
    id: string,
    folded: { pool: { YES: number; NO: number }; p: number }
  ) => {
    const exact = exactFold(poolsByAnswer[id].pool, folded.pool, delta)
    if (!exact) representable = false
    else {
      cost += exact.cost
      budget -= exact.cost
      listed[id] = { pool: exact.pool, p: folded.p }
    }
  }
  for (const [id, { pool, p }] of Object.entries(poolsByAnswer)) {
    if (id === otherAnswerId) continue
    const folded = foldIntoListedAnswer(pool, p, delta, 0, 'free')
    if (!folded) pending.push(id)
    else take(id, folded)
  }
  const topUpCost = (id: string) => {
    const { pool, p } = poolsByAnswer[id]
    const m = odds(MAX_CPMM_PROB) / odds(getCpmmProbability(pool, p))
    return m > 1 ? (pool.YES + delta - m * pool.NO) / (m - 1) : Infinity
  }
  for (const id of sortBy(pending, topUpCost)) {
    const { pool, p } = poolsByAnswer[id]
    take(id, foldIntoListedAnswer(pool, p, delta, budget, 'any')!)
  }
  if (!representable) return { refusal: { cause: 'precision' } }

  const yesOver = Math.max(0, y - n)
  const otherNo = mana - newNo - cost
  const listedIds = Object.keys(listed)
  const probs = mapValues(listed, ({ pool, p }) => getCpmmProbability(pool, p))
  // What Other had, plus whatever a listed price gave.
  const room = 1 - sum(Object.values(probs))
  // A listed answer's p stays in [0.01, 0.99], or no further out than it was.
  const bounds = (id: string): [number, number] => {
    const { p } = poolsByAnswer[id]
    return [Math.min(MIN_CPMM_PROB, p), Math.max(MAX_CPMM_PROB, p)]
  }

  // What Other has before the split sets what the new answer opens at, and
  // it never opens higher. Folding Other's NO beyond its YES can take some of
  // a listed answer's price where its p can't hold it, which leaves more than
  // Other had to share out: the new Other takes that, not the new answer (one
  // trade on a new market at 99% gets there: Other at 2.66% opened the new
  // answer at 2.13%). A market opened with Other alone sums to one only from
  // this split, so its first answer and its new Other open at 50% each.
  const openAt = newAnswerOpeningProb(
    1 -
      sumBy(listedIds, (id) =>
        getCpmmProbability(poolsByAnswer[id].pool, poolsByAnswer[id].p)
      )
  )

  // The NO a pool holding `yes` more YES than NO is priced at q on, at a
  // given p. At a p of 0.99 that's the least NO a p in band prices it there
  // with: a pool is priced by a sliver of its NO there, so q takes NO in
  // proportion to the YES. At a p of 0.01 it's the most, for a q below 1%.
  const noAt = (yes: number, q: number, p: number) => {
    const r = odds(q) / odds(p)
    return (r * yes) / (1 - r)
  }
  // The new answer's and the new Other's pools with `sets` YES added to every
  // pool, out of the new Other's NO, and `extra` mana moved from the new
  // Other's share to the new answer's. Both parts hold Other's YES beyond its
  // NO, so the pools pay the same whichever answer wins.
  const newPoolAt = (sets: number, extra: number) => ({
    YES: yesOver + sets + newNo + extra,
    NO: newNo + extra,
  })
  const otherPoolAt = (sets: number, extra: number) => ({
    YES: yesOver + otherNo - extra,
    NO: otherNo - sets - extra,
  })
  const withSets = (pool: { YES: number; NO: number }, sets: number) => ({
    YES: pool.YES + sets,
    NO: pool.NO,
  })
  // What the new answer's pool prices it at when it aims for `openTo`: that,
  // as near as a p in band allows.
  const newProbAt = (sets: number, extra: number, openTo: number) => {
    const pool = newPoolAt(sets, extra)
    return getCpmmProbability(pool, clampP(pForProbability(pool, openTo)))
  }
  // The new Other gives what it can toward the new answer, down to 1%.
  const otherTargetFor = (newProb: number) =>
    room < MIN_CPMM_PROB ? room : Math.max(MIN_CPMM_PROB, room - newProb)
  // The most the new Other's pool can be priced at with all of its NO. That
  // covers what Other has, give or take the hair a market's prices can be off
  // summing to one.
  const otherMost = getCpmmProbability(otherPoolAt(0, 0), MAX_CPMM_PROB)
  // The least NO the new Other can be left and still hold its price, whatever
  // takes the rest (sets, or NO for the new answer). A pool holding `yes` more
  // YES than NO is priced at q by a p of 0.99 on NO in proportion to the YES
  // (noAt), and q is at least the lowest price it can be asked to hold: what
  // Other has below 1%, else 1% or what the opening leaves it. A pool with as
  // many YES as NO is priced at its p on any NO, so it keeps a hair of what
  // it has. That's all a p in band asks, and splitAt checks each split
  // against its own price.
  const lowestTarget =
    room < MIN_CPMM_PROB ? room : Math.max(MIN_CPMM_PROB, room - openAt)
  const reserveRate = noAt(1, lowestTarget, MAX_CPMM_PROB)
  const reserveAt = (sets: number) =>
    Math.max(reserveRate * (yesOver + sets), otherNo * 1e-12)
  // The most sets the new Other can spare: otherNo - sets >= reserveAt(sets).
  const allSets = Math.max(
    0,
    Math.min(
      otherNo * (1 - 1e-12),
      (otherNo - reserveRate * yesOver) / (1 + reserveRate)
    )
  )
  // The mana the new answer's pool takes beyond the fee's worth to open at
  // `openTo`. Where Other's YES beyond its NO is far above newNo (above
  // 99(1 - q)/q - 1 times it for an opening at q: 4,850 times at 2%, 1,880
  // at 5%, 296 at 25%, 98 at 50%, so an Other near 0% holding a heavy
  // position against it, or a mid-priced Other whose pool is YES-heavy at a
  // high p beside a small fee), no p in band prices the new answer at that
  // on newNo alone: it opens below it, even below the 1% bets are held to.
  // It takes what the price needs from the new Other's share, as far as
  // the new Other can spare it and still hold its own price at a p no higher
  // than 0.99; where it can't spare it all, as much as it can, which leaves
  // the new answer as near its price as the mana allows. The new Other keeps
  // the least NO it can hold its price on (reserveAt).
  // It also takes the NO a new Other below 1% can't hold. Other stays at what
  // it has there, and a pool is priced no lower than a p of 0.01 puts it: a
  // fee far above Other's own NO would leave the new Other more NO than that
  // prices at what Other had, and lift it by up to 1%, out of the listed
  // answers' prices.
  const extraAt = (sets: number, openTo: number) => {
    const spare = otherNo - sets - reserveAt(sets)
    const yes = yesOver + sets
    const otherHolds =
      room < MIN_CPMM_PROB && yes > 0
        ? noAt(yes, room, MIN_CPMM_PROB)
        : Infinity
    const least = Math.max(0, Math.min(spare, otherNo - sets - otherHolds))
    const needed = noAt(yes, openTo, MAX_CPMM_PROB) - newNo
    const most = Math.min(Math.max(least, needed), spare)
    if (!(most > least)) return least
    // Whether the new Other holds its price on what `extra` leaves it, with
    // the new answer at newProb.
    const holdsAt = (extra: number, newProb: number) =>
      pForProbability(otherPoolAt(sets, extra), otherTargetFor(newProb)) <=
      MAX_CPMM_PROB
    const otherHoldsAt = (extra: number) =>
      holdsAt(extra, newProbAt(sets, extra, openTo))
    if (otherHoldsAt(most)) return most
    // The most extra that `holds`, between one that does and one that doesn't.
    const mostThat = (
      holds: (extra: number) => boolean,
      from: number,
      to: number
    ) => {
      let [lo, hi] = [from, to]
      for (let i = 0; i < 100; i++) {
        const mid = lo + (hi - lo) / 2
        if (!(mid > lo && mid < hi)) break
        if (holds(mid)) lo = mid
        else hi = mid
      }
      return lo
    }
    // The new Other holds its price over one stretch of `extra`, if at all.
    // It ends where the new Other is left too little NO for the least it
    // could be asked to hold, its price with the new answer at openTo:
    let top = most
    if (!holdsAt(most, openTo)) {
      if (!holdsAt(least, openTo)) return least
      top = mostThat((extra) => holdsAt(extra, openTo), least, most)
      if (otherHoldsAt(top)) return top
    }
    // or sooner, where the two parts can't hold what Other had between them.
    // Short of openTo each is priced by a sliver of its NO, and together they
    // hold the most with the NO split evenly. So the stretch starts with no
    // extra, where the new answer's price leaves the new Other little enough
    // to hold, or it takes in the even split.
    if (otherHoldsAt(least)) return mostThat(otherHoldsAt, least, top)
    const even = (otherNo - sets - newNo) / 2
    if (even > least && even < top && otherHoldsAt(even))
      return mostThat(otherHoldsAt, even, top)
    return least
  }

  // The new answer's and the new Other's pools and prices with `sets` YES
  // added to every pool and the new answer aiming to open at `openTo`, and
  // what that leaves the listed answers to keep between them.
  const partsAt = (sets: number, openTo: number) => {
    const extra = extraAt(sets, openTo)
    const newPool = newPoolAt(sets, extra)
    const otherPool = otherPoolAt(sets, extra)
    const newProb = newProbAt(sets, extra, openTo)
    const otherP = clampP(pForProbability(otherPool, otherTargetFor(newProb)))
    const otherProb = getCpmmProbability(otherPool, otherP)
    const keep = 1 - newProb - otherProb
    return { newPool, otherPool, newProb, otherP, otherProb, keep }
  }

  type Split = { pools: Cpmm2Pools; opening: number }
  const works = (at: Split | 'short' | 'over'): at is Split =>
    typeof at === 'object'
  // The split with `sets` and the new answer aiming to open at `openTo`.
  // 'short' where that leaves too little room: the listed answers can't give
  // that much of their prices, or the new answer's pool can't be priced as
  // low as what they give. More sets make room, and so does a lower opening.
  // 'over' where it leaves too much: the sets cost the new Other the NO it
  // holds its price with, or a listed answer priced at a p of 0.99 more than
  // its share, and the new answer would have to open above its price to take
  // up the difference, or above anything its pool can be priced at. Fewer
  // sets cost less.
  const splitAt = (sets: number, openTo: number): Split | 'short' | 'over' => {
    const { newPool, otherPool, newProb, otherP, otherProb, keep } = partsAt(
      sets,
      openTo
    )
    // Sets mustn't cost the new Other its price. What its pool couldn't hold
    // even with all of its NO, the new answer takes up, sets or no sets.
    const otherTarget = otherTargetFor(newProb)
    const otherShort = Math.max(0, otherTarget - otherProb)
    if (sets > 0 && otherProb < Math.min(otherTarget, otherMost) * (1 - 1e-13))
      return 'over'
    // Each listed answer at s of its price, as near as its p allows.
    const pAt = (id: string, s: number) =>
      s === 1 && sets === 0
        ? listed[id].p
        : clampP(
            pForProbability(withSets(listed[id].pool, sets), s * probs[id]),
            bounds(id)
          )
    const keptAt = (s: number) =>
      sumBy(listedIds, (id) =>
        getCpmmProbability(withSets(listed[id].pool, sets), pAt(id, s))
      )
    // Within rounding, as the two checks below: with every listed answer at
    // its p floor, keptAt(0) and keep reach the same sum by different
    // arithmetic, and a strict comparison refused the add by an ulp.
    if (keptAt(0) > keep + 1e-12) return 'short'
    let [lo, hi] = [0, 1]
    // Within rounding of keeping every price, they keep them exactly.
    if (keptAt(1) <= keep + 1e-12) lo = 1
    else
      for (let i = 0; i < 100; i++) {
        const mid = (lo + hi) / 2
        if (keptAt(mid) > keep) hi = mid
        else lo = mid
      }
    const pools: Cpmm2Pools = {}
    for (const id of listedIds)
      pools[id] = { pool: withSets(listed[id].pool, sets), p: pAt(id, lo) }
    pools[otherAnswerId] = { pool: otherPool, p: otherP }
    // The new answer takes exactly what's left, so the answers sum to one.
    const left =
      1 -
      sumBy(Object.values(pools), ({ pool, p }) => getCpmmProbability(pool, p))
    // Rounding in what's left can carry its p a hair past an edge it was held
    // at, where it stays, leaving the sum off by no more than the rounding.
    const newP = clampP(pForProbability(newPool, left))
    const opening = getCpmmProbability(newPool, newP)
    if (!(Math.abs(opening - left) <= 1e-12))
      return opening > left ? 'short' : 'over'
    // Nor a listed answer more of its price than the new answer was to take,
    // and never the new answer above its opening price.
    if (sets > 0 && opening > newProb + otherShort + 1e-12) return 'over'
    if (opening > openAt * (1 + 1e-12)) return 'over'
    pools[newAnswerId] = { pool: newPool, p: newP }
    return { pools, opening }
  }

  // The share of its price every listed answer keeps, if each can.
  const { keep } = partsAt(0, openAt)
  const share = keep >= 1 - room - 1e-12 ? 1 : keep / (1 - room)
  // An answer's p falls with its price, so one near the bottom of its bounds
  // can't give its share. YES added to its pool raises the p any price needs,
  // so every pool takes the same YES, the fewest that let each give its share,
  // out of the new Other's NO, planned within half of it.
  const setsNeeded = (id: string) => {
    const target = share * probs[id]
    const { YES, NO } = listed[id].pool
    const [lo] = bounds(id)
    const sets = (odds(lo) * NO) / odds(target) - YES
    return isFinite(sets) ? sets : 0
  }
  const most = Math.max(0, Math.min(otherNo / 2, allSets))
  const sets =
    share >= 1 ? 0 : Math.min(most, Math.max(0, ...listedIds.map(setsNeeded)))

  // As planned, wherever that opens the new answer at its price.
  const isFull = (at: Split) => at.opening >= openAt * (1 - 1e-9)
  const planned = splitAt(sets, openAt)
  if (works(planned) && (sets === 0 || isFull(planned)))
    return checked(planned.pools)

  // Otherwise the sets planned are too many (the split is 'over', or opens
  // the new answer lower than fewer sets would) or too few. Sets lower the
  // least the listed answers can keep and the most they can, and leave the
  // new answer and the new Other less NO to be priced on. So a split aiming
  // for the opening price is 'short' up to some number of sets and 'over'
  // past another, and works in between, lower the more sets there are.
  const none = sets === 0 ? planned : splitAt(0, openAt)
  if (none === 'over')
    return { refusal: { cause: 'other-pool', otherProb: room } }
  if (works(none)) {
    // No sets open the new answer highest. The plan's give each listed answer
    // its share, so they stand where they open it as high.
    const asHigh =
      works(planned) && planned.opening >= none.opening * (1 - 1e-9)
    return checked((asHigh ? planned : none).pools)
  }

  // With no sets the listed answers can't give what the new answer's pool
  // could open at. The highest opening on up to `limit` sets, and the most
  // of them that are too few to open it at what its pool could.
  const openingWithin = (limit: number) => {
    let tooFew = 0
    let fewest = limit
    let found = splitAt(limit, openAt)
    if (found === 'short') tooFew = limit
    else
      for (let i = 0; i < 60; i++) {
        const mid = tooFew + (fewest - tooFew) / 2
        if (!(mid > tooFew && mid < fewest)) break
        const at = splitAt(mid, openAt)
        if (at === 'short') tooFew = mid
        else [fewest, found] = [mid, at]
      }
    // Halving from the limit reaches sets no closer to none than a 2^60th of
    // it. Where every count it tried was too many, a window that works can
    // still lie below, or between two of them: a listed answer on a pool of
    // next to nothing, priced at a p of 0.99, loses its price to sets a
    // fraction of its YES, so they work from 1e-22 to 1e-19, say, with a
    // limit of 6. There it halves their order of magnitude instead.
    if (!works(found) && tooFew === 0 && limit > 0) {
      const least = Math.log(Number.MIN_VALUE)
      let [lo, hi] = [least, Math.log(limit)]
      for (let i = 0; i < 60; i++) {
        const mid = lo + (hi - lo) / 2
        if (!(mid > lo && mid < hi)) break
        const at = splitAt(Math.exp(mid), openAt)
        if (at === 'short') lo = mid
        else {
          hi = mid
          if (works(at)) [fewest, found] = [Math.exp(mid), at]
        }
      }
      if (lo > least) tooFew = Math.exp(lo)
    }
    const fewestSplit = works(found) ? found : undefined
    if (fewestSplit && isFull(fewestSplit))
      return { split: fewestSplit, tooFew }
    // The fewest sets that work don't open the new answer at its price, if
    // any work at all. On too few, the listed answers can't give what its
    // pool could open at, but they can give something less, and more of it
    // the more sets there are. So the highest opening is one of two: on the
    // fewest sets that work, or on the most that are too few, at the most
    // the listed answers give there, above which the split is 'short'.
    let lowered: Split | undefined
    let [fits, tooHigh] = [0, openAt]
    for (let i = 0; i < 60; i++) {
      const mid = fits + (tooHigh - fits) / 2
      if (!(mid > fits && mid < tooHigh)) break
      const at = splitAt(tooFew, mid)
      if (at === 'short') tooHigh = mid
      else {
        fits = mid
        if (works(at)) lowered = at
      }
    }
    const split =
      fewestSplit && !(lowered && lowered.opening > fewestSplit.opening)
        ? fewestSplit
        : lowered
    return { split, tooFew }
  }
  // Sets take the new Other's NO, up to all it can spare and hold its price.
  // Within half of it where that opens the new answer at its price; else
  // whatever count opens it highest, so it opens low only where no count of
  // sets backs more.
  const withinHalf = openingWithin(most)
  if (withinHalf.split && isFull(withinHalf.split))
    return checked(withinHalf.split.pools)
  const beyond = allSets > most ? openingWithin(allSets) : withinHalf
  const best =
    withinHalf.split &&
    !(
      beyond.split &&
      beyond.split.opening > withinHalf.split.opening * (1 + 1e-9)
    )
      ? withinHalf.split
      : beyond.split
  if (best) return checked(best.pools)
  const { tooFew } = beyond

  // Not even the lowest price the new answer's pool can be given fits: the
  // least it opens at, what the new Other keeps and the least the listed
  // answers keep come to more than 1.
  const extra = extraAt(tooFew, 0)
  const lowest = getCpmmProbability(newPoolAt(tooFew, extra), MIN_CPMM_PROB)
  const otherPool = otherPoolAt(tooFew, extra)
  const otherKeeps = getCpmmProbability(
    otherPool,
    clampP(pForProbability(otherPool, otherTargetFor(lowest)))
  )
  const floors = mapValues(listed, ({ pool }, id) =>
    getCpmmProbability(withSets(pool, tooFew), bounds(id)[0])
  )
  const kept = sum(Object.values(floors))
  // Other has the difference to give once it's that much above 1%. It takes
  // less where the price Other gains comes off the listed answer that keeps
  // the most: the least an answer can keep falls faster than its price. So
  // the level is found for price moved to Other from that answer, on the
  // pools as they are.
  const answerId = maxBy(listedIds, (id) => floors[id])
  const shortAt = (other: number) => {
    const otherKeeps = Math.min(other, MIN_CPMM_PROB)
    if (answerId === undefined) return lowest + otherKeeps + kept - 1
    const was = probs[answerId]
    const now = was - (other - room)
    const floorOdds =
      now > 0 ? (odds(now) * odds(floors[answerId])) / odds(was) : 0
    const floor = floorOdds / (1 + floorOdds)
    return lowest + otherKeeps + kept - floors[answerId] + floor - 1
  }
  let needed =
    Math.max(room, MIN_CPMM_PROB) + Math.max(0, lowest + otherKeeps + kept - 1)
  if (shortAt(room) > 0 && shortAt(needed) <= 0) {
    let tooLow = room
    for (let i = 0; i < 60; i++) {
      const mid = tooLow + (needed - tooLow) / 2
      if (!(mid > tooLow && mid < needed)) break
      if (shortAt(mid) > 0) tooLow = mid
      else needed = mid
    }
  }
  return {
    refusal: {
      cause: 'no-room',
      otherProb: room,
      otherProbNeeded: needed,
      ...(answerId === undefined
        ? {}
        : {
            answerId,
            answerProb: probs[answerId],
            answerProbNeeded: probs[answerId] - (needed - room),
          }),
    },
  }
}

// cpmm-multi-2: lossless whole-market liquidity add for INDEPENDENT (non-sum-to-one / "Set")
// markets.
//
// An independent answer is literally its own standalone binary CPMM, so each answer takes the
// exact binary lossless add (addCpmmLiquidity — inject the subsidy into BOTH reserves and float
// that answer's p to hold its probability, discarding no shares). There is no Σ prob = 1 coupling
// between answers — each is independent — so unlike the v1 fixed-p path
// (addCpmmMultiLiquidityToAnswersIndependently → addCpmmLiquidityFixedP, which DISCARDS shares to
// pin p = 0.5 on a skewed pool and clobbers prob to N/(Y+N)) nothing is thrown away and each
// answer's true probability is preserved.
//
// Mathematically this is the same per-answer operation as addCpmmMultiLiquidityAnswersSumToOneV2
// (sum-to-one preserves Σ = 1 only as a *consequence* of each prob being individually preserved —
// GP6a); the two are kept as separate named functions to mirror the v1 sum-to-one / independent
// split and keep the drizzle call sites self-documenting. At p = 0.5 on a balanced pool both
// reserves get +amountPerAnswer, p stays 0.5, and prob is unchanged — i.e. it reduces to the v1
// fixed-p add with sharesThrownAway = 0.
export function addCpmmMultiLiquidityToAnswersIndependentlyV2(
  poolsByAnswer: {
    [answerId: string]: { pool: { YES: number; NO: number }; p: number }
  },
  amount: number
) {
  // Every answer takes an equal share, as on cpmm-multi-1: resolution credits
  // each whole-market provider with amount / n of every answer
  // (getIndependentMultiFixedPayouts), so any other split would move value
  // between providers. An answer outside 1%-99% can't be deepened
  // (isDeepenableProb), so its share waits as that answer's pending subsidy,
  // which drizzleAnswer adds once it's back in the band and resolution pays out.
  // Callers leave the whole subsidy pending when no answer can take any
  // (canDeployCpmmMulti2Liquidity).
  const deepenable = deepenableAnswerIds(poolsByAnswer)
  const amountPerAnswer =
    amount / Math.max(1, Object.keys(poolsByAnswer).length)
  return mapValues(poolsByAnswer, ({ pool, p }, id) => {
    if (!deepenable.includes(id))
      return { pool, p, liquidity: 0, pendingSubsidy: amountPerAnswer }
    const { newPool, liquidity, newP } = addCpmmLiquidity(
      pool,
      p,
      amountPerAnswer
    )
    return { pool: newPool, p: newP, liquidity, pendingSubsidy: 0 }
  })
}

const deepenableAnswerIds = (poolsByAnswer: {
  [answerId: string]: { pool: { YES: number; NO: number }; p: number }
}) =>
  Object.keys(poolsByAnswer).filter((id) =>
    isDeepenableProb(
      getCpmmProbability(poolsByAnswer[id].pool, poolsByAnswer[id].p)
    )
  )

// Whether a cpmm-multi-2 liquidity add has any answer it can deepen. With none,
// every answer outside 1%-99%, the subsidy stays pending; resolution pays
// pending subsidy out.
export const canDeployCpmmMulti2Liquidity = (poolsByAnswer: {
  [answerId: string]: { pool: { YES: number; NO: number }; p: number }
}) => deepenableAnswerIds(poolsByAnswer).length > 0

// The pool for a single answer at `prob`, minted out of `amount` mana worth of
// shares. 1 mana mints one YES and one NO share, but holding both sides equally
// would put the answer at 50%, so the excess on the cheap side is thrown away.
export const getPoolAtProb = (prob: number, amount: number) =>
  prob < 0.5
    ? { YES: amount, NO: (prob / (1 - prob)) * amount }
    : { YES: ((1 - prob) / prob) * amount, NO: amount }

// Seed pools for a brand new cpmm-multi-1 market whose answers start at `probs`,
// backed by exactly `ante` mana.
//
// When exactly one answer resolves YES, `amount` mana mints `amount` YES shares
// of *every* answer (a full set), and a NO share of one answer is a YES share of
// each other answer. So we spread the ante over the answers, keep only the
// shares that hold each answer at its target probability, and then recombine the
// leftovers into full sets to add back — the same recycling
// addCpmmMultiLiquidityAnswersSumToOne does when subsidising a live market.
export const getInitialAnswerPools = (
  probs: number[],
  ante: number,
  shouldAnswersSumToOne: boolean
) => {
  const n = probs.length
  // Independent answers are each their own binary market with their own ante.
  if (!shouldAnswersSumToOne || n === 1)
    return probs.map((prob) => getPoolAtProb(prob, ante / n))

  const pools = probs.map(() => ({ YES: 0, NO: 0 }))
  let amountRemaining = ante
  // Each round recovers a fraction of the previous one, so this converges
  // geometrically; the cap is just a guard against a pathological ratio.
  for (let round = 0; round < 1000 && amountRemaining > EPSILON; round++) {
    const amount = amountRemaining / n
    // Shares minted this round that the target probability left unused.
    const unusedYes = probs.map(() => 0)
    const unusedNo = probs.map(() => 0)
    probs.forEach((prob, i) => {
      const pool = getPoolAtProb(prob, amount)
      pools[i].YES += pool.YES
      pools[i].NO += pool.NO
      unusedYes[i] = amount - pool.YES
      unusedNo[i] = amount - pool.NO
    })
    // An unused NO share of one answer is a YES share of every other answer, so
    // we can rebuild (and re-spend) as many full sets as the scarcest answer has.
    const totalUnusedNo = sum(unusedNo)
    amountRemaining = Math.min(
      ...probs.map((_, i) => unusedYes[i] + totalUnusedNo - unusedNo[i])
    )
  }
  return pools
}

// Must be at least this many yes and no shares
export const MINIMUM_LIQUIDITY = 100

export function removeCpmmLiquidity(
  pool: { [outcome: string]: number },
  p: number,
  amount: number
) {
  const { newPool, liquidity, newP } = addCpmmLiquidity(pool, p, -1 * amount)

  const error =
    newPool.YES < MINIMUM_LIQUIDITY || newPool.NO < MINIMUM_LIQUIDITY

  return { newPool, liquidity, newP, error }
}

export function maximumRemovableLiquidity(pool: { [outcome: string]: number }) {
  const { YES: y, NO: n } = pool
  return Math.max(Math.min(y, n) - MINIMUM_LIQUIDITY, 0)
}

// cpmm-multi-2, answers that sum to one: taking liquidity back out of the
// answers' pools.
//
// The pools pay their providers, if answer j wins, the YES shares in j's pool
// and the NO shares in every other's: Y_j + Σ_{i≠j} N_i, which is ΣN + c_j with
// c_i = Y_i − N_i. A resolution split between answers pays the same mix of
// these, its weights summing to one. Withdrawing has to take the same amount
// off every one of these outcomes, or it would move value between providers
// and traders' counterparties: what each provider gets back now, plus what
// the pools then pay them, has to be what the pools would have paid them.
//
// The worst outcome for the pools pays P = ΣN + min c. Taking δ·N_i of NO out
// of every answer's pool and δ·(N_i + min c) of YES takes δ·P off every
// outcome, split ones included, for any 0 ≤ δ < 1. So withdrawing an amount A
// takes δ = A / P: every NO side shrinks by that fraction, and every YES side
// by that fraction of N_i + min c, which leaves an answer the pools would pay
// more on (c_i above min c) all of the extra. Every answer's p is then set to
// hold its probability, as an add does (pForProbability), so no price moves
// and the answers still sum to one. On a market that hasn't traded since it
// opened, every c_i is the same and every pool shrinks by δ: the reverse of
// adding liquidity at its prices (addCpmmMultiLiquidityAnswersSumToOneV2).
//
// What it can't do: a withdrawal of P or more would leave the worst outcome
// unfunded. Every pool side keeps at least `floor` shares (MINIMUM_LIQUIDITY,
// as on a binary market), as stored: a pool it leaves is one the next
// withdrawal accepts. No answer's p is pushed past 1%-99%, with one
// exception: an answer whose p is already outside it (from before adds kept
// to the band) may stay there, provided the withdrawal moves it no further
// out, so that one old answer does not stop every withdrawal from the
// market.
export type MultiPools = {
  [answerId: string]: { pool: { YES: number; NO: number }; p: number }
}

const MULTI_REMOVAL_TOLERANCE = 1e-9
// The most, in mana, that a withdrawal may change what any provider ends
// with in any outcome: what it gives them now plus what resolution then pays
// them, against what resolution would have paid them without it. It is
// split between what can move that: half for their share of the pools
// moving (the share check of getLiquidityWithdrawalPlan in
// common/src/liquidity-withdrawal.ts), a quarter for the pools giving up
// more or less than the amount (removeCpmmMulti2SumToOneLiquidity), and a
// quarter for the rounding of the credit and of the payouts themselves.
// Markets too large to be held to it (pool sides around 1e10 shares and up,
// or paying out around 3e10) give nothing back.
export const LIQUIDITY_WITHDRAWAL_MAX_ERROR = 1e-4
export const LIQUIDITY_SHARE_MOVE_MAX_ERROR = LIQUIDITY_WITHDRAWAL_MAX_ERROR / 2
const POOL_REMOVAL_ERROR = LIQUIDITY_WITHDRAWAL_MAX_ERROR / 4
export const LIQUIDITY_PAYOUT_ROUNDING_MAX_ERROR =
  LIQUIDITY_WITHDRAWAL_MAX_ERROR / 4
const PAYOUT_ROUNDING_ERROR = LIQUIDITY_PAYOUT_ROUNDING_MAX_ERROR

// The worst outcome's payout P, and each answer's N_i + min c, each added up
// exactly (correctlyRoundedSum): P is the YES side of the answer with the lowest c plus
// every other NO side, and that answer's N + min c is its YES side. (Picking
// that answer by c as rounded can pick one a hair above the lowest: the
// removal still takes the same amount off every outcome, which holds for
// any answer picked, and the floors keep the worst outcome funded.)
const getMultiRemovalBasis = (answers: MultiPools[string][]) => {
  const c = answers.map(({ pool }) => pool.YES - pool.NO)
  const k = c.indexOf(Math.min(...c))
  const worst = correctlyRoundedSum([
    answers[k].pool.YES,
    ...answers.filter((_, i) => i !== k).map(({ pool }) => pool.NO),
  ])
  const base = answers.map(({ pool }, i) =>
    i === k
      ? pool.YES
      : correctlyRoundedSum([pool.NO, -answers[k].pool.NO, answers[k].pool.YES])
  )
  return { worst, base }
}

// The least these pools pay their providers in any outcome, a split one
// included: P = ΣN + min c, as a withdrawal works it out. A withdrawal of W
// takes exactly W off it (removeCpmmMulti2SumToOneLiquidity). NaN for pools
// that aren't valid.
export function getCpmmMulti2SumToOneWorstPayout(poolsByAnswer: MultiPools) {
  const answers = Object.values(poolsByAnswer)
  if (answers.length === 0) return 0
  if (!answers.every(isValidMultiPool)) return NaN
  return getMultiRemovalBasis(answers).worst
}

// The most these pools pay their providers in any outcome, a split one
// included: ΣN + max c, added up exactly.
export function getCpmmMulti2SumToOneMaxPayout(poolsByAnswer: MultiPools) {
  const answers = Object.values(poolsByAnswer)
  if (answers.length === 0) return 0
  const c = answers.map(({ pool }) => pool.YES - pool.NO)
  const j = c.indexOf(Math.max(...c))
  if (j < 0) return NaN
  return correctlyRoundedSum([
    answers[j].pool.YES,
    ...answers.filter((_, i) => i !== j).map(({ pool }) => pool.NO),
  ])
}

const isValidMultiPool = ({ pool, p }: MultiPools[string]) =>
  Number.isFinite(pool.YES) &&
  Number.isFinite(pool.NO) &&
  pool.YES > 0 &&
  pool.NO > 0 &&
  p > 0 &&
  p < 1

// The most removeCpmmMulti2SumToOneLiquidity will take out of these pools,
// found by searching what it accepts, so the two can't disagree. The amounts
// it accepts run from 0 up to this, which is what lets a bisection find it.
// Its checks that depend on the amount are each monotone in it: the amount
// must stay below P; every NO side, and every YES side that shrinks, is a
// rounded product and difference of δ = A / P, so it only moves towards the
// floor as A grows (rounding is monotone); and the p of an answer that keeps
// extra only rises (towards 99%), the others' staying put. The rest can't
// refuse pools that pass the size rule: what the pools give up is within
// about 2.25 × noise of the amount (see the check), three quarters of what
// is allowed; a price is recomputed to within about 1e-13, against 1e-9;
// and an answer at 1% or 99% needs a few of the 64 ulp steps the nudge
// allows. Only p's own rounding isn't monotone: where the 99% bound is what
// limits a withdrawal, amounts within a few ulps below the limit can be
// refused too, a window far narrower than a cent. The figure a refusal
// names is rounded down to the cent and checked (removeContractLiquidity).
export function getCpmmMulti2SumToOneRemovalLimit(
  poolsByAnswer: MultiPools,
  floor = MINIMUM_LIQUIDITY
) {
  const answers = Object.values(poolsByAnswer)
  if (answers.length < 2 || !answers.every(isValidMultiPool)) return 0
  const { worst } = getMultiRemovalBasis(answers)
  if (!(Number.isFinite(worst) && worst > 0)) return 0
  const accepts = (amount: number) =>
    !removeCpmmMulti2SumToOneLiquidity(poolsByAnswer, amount, floor).error
  let [lo, hi] = [0, worst * (1 - 1e-12)]
  if (accepts(hi)) return hi
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2
    if (accepts(mid)) lo = mid
    else hi = mid
  }
  return lo
}

export function removeCpmmMulti2SumToOneLiquidity(
  poolsByAnswer: MultiPools,
  amount: number,
  floor = MINIMUM_LIQUIDITY
):
  | { newPoolsByAnswer: MultiPools; error?: undefined }
  | { newPoolsByAnswer?: undefined; error: string } {
  const ids = Object.keys(poolsByAnswer)
  if (!(Number.isFinite(amount) && amount > 0))
    return { error: 'The amount must be a positive number' }
  if (ids.length < 2) return { error: 'The market needs at least two answers' }
  const answers = ids.map((id) => poolsByAnswer[id])
  if (!answers.every(isValidMultiPool))
    return { error: 'An answer pool is not valid' }
  // A pool already below the floor gives nothing back, as on a binary market.
  if (!answers.every(({ pool }) => pool.YES >= floor && pool.NO >= floor))
    return { error: 'Remaining liquidity too low' }
  const { worst, base } = getMultiRemovalBasis(answers)
  if (!(Number.isFinite(worst) && worst > 0) || !(amount < worst))
    return { error: 'Remaining liquidity too low' }
  // What any write to these pools can be off by: a few ulps of the largest
  // side per answer. Where that could come near POOL_REMOVAL_ERROR, the
  // pools can't be trusted to give up what is paid out (a pool of 2^54
  // shares can't lose half a share), so nothing comes out.
  const noise =
    answers.length *
    Number.EPSILON *
    Math.max(...answers.flatMap(({ pool }) => [pool.YES, pool.NO]))
  if (!(3 * noise <= POOL_REMOVAL_ERROR))
    return { error: 'The pools are too large to withdraw from exactly' }
  const delta = amount / worst

  const newPoolsByAnswer: MultiPools = {}
  const newAnswers: MultiPools[string][] = []
  for (let i = 0; i < ids.length; i++) {
    const { pool, p } = answers[i]
    const prob = getCpmmProbability(pool, p)
    const newPool = {
      YES: pool.YES - delta * base[i],
      NO: pool.NO - delta * pool.NO,
    }
    if (!Number.isFinite(newPool.YES) || !Number.isFinite(newPool.NO))
      return { error: 'An answer pool is not valid' }
    if (!(newPool.YES >= floor) || !(newPool.NO >= floor))
      return { error: 'Remaining liquidity too low' }
    let newP = pForProbability(newPool, prob)
    // Re-solving p can put a price a few ulps on the other side of 1% or 99%
    // from where it was (an answer at exactly 1% to 0.0099999999999999998),
    // and adds and the drizzle would then stop deepening it
    // (isDeepenableProb). Move p back by ulps until it is on the same side.
    for (
      let tries = 0;
      tries < 64 &&
      isDeepenableProb(prob) &&
      !isDeepenableProb(getCpmmProbability(newPool, newP));
      tries++
    ) {
      const step = Math.max(Number.EPSILON * newP, Number.MIN_VALUE)
      newP += getCpmmProbability(newPool, newP) < MIN_CPMM_PROB ? step : -step
    }
    if (
      isDeepenableProb(prob) &&
      !isDeepenableProb(getCpmmProbability(newPool, newP))
    )
      return { error: 'Withdrawing this would move a price' }
    const inBand =
      newP >= MIN_CPMM_PROB * (1 - MULTI_REMOVAL_TOLERANCE) &&
      newP <= MAX_CPMM_PROB * (1 + MULTI_REMOVAL_TOLERANCE)
    const notFurtherOut =
      Math.abs(newP - 0.5) <= Math.abs(p - 0.5) + MULTI_REMOVAL_TOLERANCE
    if (!(newP > 0 && newP < 1) || !(inBand || notFurtherOut))
      return { error: 'Remaining liquidity too low at these prices' }
    const newProb = getCpmmProbability(newPool, newP)
    if (!(Math.abs(newProb - prob) <= MULTI_REMOVAL_TOLERANCE))
      return { error: 'Withdrawing this would move a price' }
    newPoolsByAnswer[ids[i]] = { pool: newPool, p: newP }
    newAnswers.push({ pool: newPool, p: newP })
  }

  // What the pools as stored will really pay less if answer j wins,
  // (Y_j − Y'_j) + Σ_{i≠j} (N_i − N'_i), less the amount, added up exactly
  // (the NO sides' partials once, then j's own terms), so that no withdrawal
  // pays out more than POOL_REMOVAL_ERROR beyond what the pools give up, or
  // less. A split resolution pays a mix of these. With P and the bases
  // summed exactly, this comes to at most ε·A + (n + 3)·ε·M / 2, M the
  // largest side: 2.25 × noise, as A < P ≤ n·M. So pools that pass the size
  // rule above always pass it.
  const noPartials = exactPartials(
    answers.flatMap(({ pool }, i) => [pool.NO, -newAnswers[i].pool.NO])
  )
  for (let j = 0; j < ids.length; j++) {
    const error = correctlyRoundedSum([
      ...noPartials,
      answers[j].pool.YES,
      -newAnswers[j].pool.YES,
      -answers[j].pool.NO,
      newAnswers[j].pool.NO,
      -amount,
    ])
    if (!(Math.abs(error) <= POOL_REMOVAL_ERROR))
      return { error: 'The pools are too large to withdraw this exactly' }
  }
  return { newPoolsByAnswer }
}

// Every provider holds LP shares in a market's pools: ownership units of its
// liquidity (the `shares` of its provision rows; not YES or NO shares).
// Liquidity that is added is first its provider's own pending liquidity and
// holds no shares. As the drizzle puts each part of it into the pools, that
// part is issued shares at what the pools, and the pending liquidity that
// belongs to every provider, are worth at that moment (getLiquidityIssues,
// from common/src/liquidity-units.ts): it buys in at the price a share has
// then, so its provider neither takes part of what earlier providers gained
// from traders nor pays for what they lost, whenever anybody else added.
// Resolution pays the pools out by shares. A withdrawal pays every provider
// their part of the amount and burns the shares that part is worth
// (common/src/liquidity-withdrawal.ts), so a share keeps its value. Rows
// from before shares were kept count their amount: an add at par, a
// withdrawal taking its share off, as they were paid then.
//
// Shares are added up as the decimals the rows are kept as, exactly
// (exactDecimalSum, what Postgres gives adding them up), so the order the
// rows are read in can't change them, and a withdrawal works out every
// share as the resolution after it will. A provider whose shares come to 0
// or less holds none: we don't claw back from users that took out more than
// they had.
export const getLiquiditySharesByUser = (liquidities: LiquidityProvision[]) =>
  mapValues(groupBy(liquidities, 'userId'), (rows) =>
    Math.max(0, exactDecimalSum(rows.map((l) => l.shares ?? l.amount)))
  )

export function getCpmmLiquidityPoolWeights(liquidities: LiquidityProvision[]) {
  if (liquidities.length === 0) return {} // this should never happen

  const userShares = getLiquiditySharesByUser(liquidities)
  const totalShares = sumExactlyIfPossible(Object.values(userShares))
  // ... unless nobody holds any, in which case remaining liquidity goes to
  // the first liquidizer (presumably the creator): the earliest row, then
  // the smallest id, whatever order they come in.
  if (totalShares === 0) {
    const firstUser = sortBy(liquidities, ['createdTime', 'id'])[0].userId
    return { [firstUser]: 1 }
  }
  const weights = mapValues(userShares, (shares) => shares / totalShares)
  return omitBy(weights, (w) => w === 0)
}

// The shares outstanding.
export function getLiquiditySharesTotal(liquidities: LiquidityProvision[]) {
  return sumExactlyIfPossible(
    Object.values(getLiquiditySharesByUser(liquidities))
  )
}

// What each provider has put in, net of what they've taken out, in mana:
// what a cancellation refunds them (getMarketCancelPayouts). Exact, as the
// decimals the rows are kept as, and not floored at 0.
export const getLiquidityNetByUser = (liquidities: LiquidityProvision[]) =>
  mapValues(groupBy(liquidities, 'userId'), (rows) =>
    exactDecimalSum(rows.map((l) => l.amount))
  )

export function getLiquidityProvidersNetTotal(
  liquidities: LiquidityProvision[]
) {
  return sumExactlyIfPossible(
    Object.values(getLiquidityNetByUser(liquidities)).map((net) =>
      Math.max(0, net)
    )
  )
}

// What a binary market's pool and pending liquidity are worth at its price:
// the pool pays its YES shares if it resolves YES and its NO shares if NO,
// and pending liquidity is paid either way.
export function getCpmmPoolValue(
  pool: { [outcome: string]: number },
  p: number,
  pending: number
) {
  const prob = getCpmmProbability(pool, p)
  return correctlyRoundedSum([prob * pool.YES, (1 - prob) * pool.NO, pending])
}

// What a multiple choice market's pools and pending liquidity are worth at
// its prices, where the answers sum to one: answer j winning pays
// Y_j + Σ_{i≠j} N_i, so Σ_j q_j·(Y_j − N_j) + ΣN, with the answers'
// probabilities q_j scaled to sum to exactly 1. Pending liquidity, the
// market's and every answer's, is paid whichever answer wins.
export function getCpmmMultiSumToOnePoolValue(
  poolsByAnswer: MultiPools,
  pending: number
) {
  const answers = Object.values(poolsByAnswer)
  return getSumToOneValueAtProbs(
    answers.map(({ pool }) => pool),
    answers.map(({ pool, p }) => getCpmmProbability(pool, p)),
    pending
  )
}

const getSumToOneValueAtProbs = (
  pools: { YES: number; NO: number }[],
  probs: number[],
  pending: number
) => {
  const totalProb = correctlyRoundedSum(probs)
  return correctlyRoundedSum([
    ...pools.flatMap((pool, i) => [
      (probs[i] / totalProb) * pool.YES,
      -(probs[i] / totalProb) * pool.NO,
      pool.NO,
    ]),
    pending,
  ])
}

// The pool a trade to probability `prob` would leave: trades keep
// Y^p · N^(1−p), and at `prob` Y/N = p(1 − prob) / ((1 − p) prob).
export function getCpmmPoolAtProb(
  pool: { [outcome: string]: number },
  p: number,
  prob: number
) {
  const ratio = (p * (1 - prob)) / ((1 - p) * prob)
  const NO = pool.NO * (pool.YES / (pool.NO * ratio)) ** p
  return { YES: ratio * NO, NO }
}

// What a pool is worth, on its curve as it is, at price `prob`: the pool a
// trade there would leave, valued at that price. Greatest at prob = p,
// where YES = NO, and falling the further the price is from p on either
// side, so the most over any set of prices is at the one nearest p from
// below or from above.
export function getCpmmPoolValueAtProb(
  pool: { [outcome: string]: number },
  p: number,
  prob: number
) {
  const q = clampReferenceProb(prob)
  const at = getCpmmPoolAtProb(pool, p, q)
  return correctlyRoundedSum([q * at.YES, (1 - q) * at.NO])
}

// A price a trade can reach: strictly between 0 and 1.
const clampReferenceProb = (prob: number) =>
  Math.min(1 - 1e-12, Math.max(1e-12, prob))

// What a new answer's liquidity is issued shares at, on a multiple choice
// market whose answers sum to one. An answer's cost goes straight into the
// pools, with no wait for the drizzle and its check of the prices
// (common/src/liquidity-drizzle.ts), so it is priced here instead: each
// answer's pool at the most it is worth at its price now or at any of the
// prices its bets started or ended at over the drizzle's window
// (`visitedByAnswer`), added up, plus pending liquidity, if that is more
// than the pools at their prices now.
//
// Trades have no fees, so a price can be moved far and moved back for
// nothing, and a pool moved away from where it sat is worth little at the
// moved price: shares issued at that would buy the earlier providers'
// liquidity for a fraction of what it is worth once the price is back.
// Every price the window's bets passed through counts, the trade moving the
// price back included. So the answer's liquidity pays the higher price, and
// is never issued more than the price now gives.
//
// With the answers' prices summing to one, the pools are worth what each
// is worth at its own price added up (getCpmmMultiSumToOnePoolValue), so
// this is at least what they were worth at any moment of the window, if
// more where answers' best prices came at different moments.
export function getCpmmMultiSumToOneShareIssueValue(
  poolsByAnswer: MultiPools,
  pending: number,
  visitedByAnswer: { [answerId: string]: number[] }
) {
  const now = getCpmmMultiSumToOnePoolValue(poolsByAnswer, pending)
  const most = Object.entries(poolsByAnswer).map(([id, { pool, p }]) =>
    Math.max(
      ...[getCpmmProbability(pool, p), ...(visitedByAnswer[id] ?? [])].map(
        (prob) => getCpmmPoolValueAtProb(pool, p, prob)
      )
    )
  )
  const ref = correctlyRoundedSum([...most, pending])
  return Number.isNaN(ref) || Number.isNaN(now) ? NaN : Math.max(now, ref)
}

// The shares liquidity of `amount` is issued as it goes into pools that,
// with the pending liquidity that belongs to every provider, are worth
// `poolValue` just before it: amount × (shares out / poolValue), the price a
// share has then. Where nobody holds shares yet (a new market), at par. NaN
// where shares are out but the pools have no value to price at.
export function getNewLiquidityShares(
  liquidities: LiquidityProvision[],
  amount: number,
  poolValue: number
) {
  const totalShares = getLiquiditySharesTotal(liquidities)
  if (!(totalShares > 0)) return amount
  if (!(poolValue > 0)) return NaN
  return (amount * totalShares) / poolValue
}

// Where nobody holds shares but the pools are worth something (every
// provider has taken out at least what they had), resolution pays them to
// the first provider (getCpmmLiquidityPoolWeights). Liquidity issued shares
// then would hold every share and take all of it, so the first provider is
// first granted shares worth the pools, at par: a row with amount 0, after
// an offset bringing them to 0 if their rows come to less
// (getLiquiditySharesOffset; kept apart, so a hole far larger than the
// pools can't round the grant away). None is due where someone holds
// shares, or there are no rows or no value.
export function getLiquiditySharesGrant(
  liquidities: LiquidityProvision[],
  poolValue: number
) {
  if (liquidities.length === 0 || !(poolValue > 0)) return undefined
  if (getLiquiditySharesTotal(liquidities) > 0) return undefined
  const userId = sortBy(liquidities, ['createdTime', 'id'])[0].userId
  return { userId, shares: poolValue }
}

// A provider's rows added up, before the floor at 0.
const getRawShares = (liquidities: LiquidityProvision[], userId: string) =>
  exactDecimalSum(
    liquidities
      .filter((l) => l.userId === userId)
      .map((l) => l.shares ?? l.amount)
  )

// A provider whose rows come to fewer than 0 shares (from before shares were
// kept: they took out more than they had) holds none, and shares issued to
// them would only fill that hole: an issue to them first brings them back
// to 0, with a row of amount 0 and these shares. Nobody's share moves.
export function getLiquiditySharesOffset(
  liquidities: LiquidityProvision[],
  userId: string
) {
  const raw = getRawShares(liquidities, userId)
  return raw < 0 ? -raw : undefined
}

// How many rows of amount 0 an offset may take. The first brings its
// provider's rows to the double nearest 0 shares; the next take off what the
// decimals the rows are kept as still leave (rows of +10.000000000000002 and
// -110 need 99.999999999999998, which no single double is).
const MAX_OFFSET_ROWS = 4

// The shares each of `adds` is issued going into pools valued at
// `poolValue`, all at the one price a share has before any of them, and the
// rows of amount 0 due before them: the first provider's offset and grant
// (getLiquiditySharesGrant), then the offset of each provider issued to
// whose rows come to less than 0. An offset is as many rows as bring its
// provider to exactly 0 as decimals, up to MAX_OFFSET_ROWS.
//
// `valid` is false, and every issue NaN, where the price itself can't be
// trusted: shares that aren't a positive finite number, a grant that
// doesn't leave the first provider holding the pools' value, or a first
// provider no offset brings to 0. A provider whose own offset can't be made
// exact is `deferred`: their issues are NaN and their liquidity waits, and
// everyone else is issued at the same price (an offset only brings its
// provider to 0, so it moves nobody's shares and not the price).
export function getLiquidityIssues(
  liquidities: LiquidityProvision[],
  adds: { userId: string; amount: number }[],
  poolValue: number
) {
  const adjustments: { userId: string; shares: number }[] = []
  if (adds.length === 0)
    return {
      adjustments,
      shares: [] as number[],
      totalShares: getLiquiditySharesTotal(liquidities),
      valid: true,
      deferred: [] as string[],
    }
  // The rows that bring `id` to exactly 0 shares, if their rows come to
  // less; undefined if MAX_OFFSET_ROWS rows can't.
  const offsetFor = (rows: LiquidityProvision[], id: string) => {
    const added: { userId: string; shares: number }[] = []
    if (!(getRawShares(rows, id) < 0)) return added
    for (let i = 0; i <= MAX_OFFSET_ROWS; i++) {
      const raw = getRawShares([...rows, ...added.map(adjustmentRow)], id)
      if (raw === 0) return added
      if (!Number.isFinite(raw) || i === MAX_OFFSET_ROWS) return undefined
      added.push({ userId: id, shares: -raw })
    }
    return undefined
  }
  let invalid = false
  const grant = getLiquiditySharesGrant(liquidities, poolValue)
  if (grant) {
    const offset = offsetFor(liquidities, grant.userId)
    if (offset) adjustments.push(...offset)
    else invalid = true
    adjustments.push(grant)
  }
  const deferred = new Set<string>()
  for (const userId of uniq(adds.map((a) => a.userId))) {
    const offset = offsetFor(
      [...liquidities, ...adjustments.map(adjustmentRow)],
      userId
    )
    if (offset) adjustments.push(...offset)
    else deferred.add(userId)
  }
  const rows = [...liquidities, ...adjustments.map(adjustmentRow)]
  // One price for every add: the shares out and the value before them.
  const totalShares = getLiquiditySharesTotal(rows)
  const shares = adds.map(({ userId, amount }) =>
    deferred.has(userId)
      ? NaN
      : !(totalShares > 0)
      ? amount
      : !(poolValue > 0)
      ? NaN
      : (amount * totalShares) / poolValue
  )
  const issued = shares.filter((_, i) => !deferred.has(adds[i].userId))
  const total = totalShares + sum(issued)
  const granted = grant ? getLiquiditySharesByUser(rows)[grant.userId] ?? 0 : 0
  const valid =
    !invalid &&
    issued.every((s) => Number.isFinite(s) && s > 0) &&
    Number.isFinite(total) &&
    adjustments.every((a) => Number.isFinite(a.shares)) &&
    (!grant || Math.abs(granted - poolValue) <= 1e-9 * poolValue)
  return {
    // None where the price can't be trusted: nothing of the issue is
    // written.
    adjustments: valid ? adjustments : [],
    shares: valid ? shares : shares.map(() => NaN),
    // The shares out before the adds, the adjustments counted.
    totalShares,
    valid,
    deferred: [...deferred],
  }
}

// The same for one add: the rows of amount 0 due first, and its shares
// (NaN where nothing can be issued).
export function getLiquidityIssue(
  liquidities: LiquidityProvision[],
  userId: string,
  amount: number,
  poolValue: number
) {
  const { adjustments, shares } = getLiquidityIssues(
    liquidities,
    [{ userId, amount }],
    poolValue
  )
  return { adjustments, shares: shares[0] }
}

const adjustmentRow = (a: { userId: string; shares: number }) =>
  ({
    userId: a.userId,
    contractId: '',
    amount: 0,
    shares: a.shares,
    createdTime: Infinity,
  } as LiquidityProvision)

// On a market that keeps no LP shares yet, withdrawn liquidity goes back to
// every provider in proportion to what they have put in, net: what each is
// paid at resolution, plus what they got back now, is what they'd have been
// paid without the withdrawal, whichever way the market resolves. (Once a
// market keeps LP shares, getLiquidityWithdrawalPlan in
// common/src/liquidity-withdrawal.ts works the amounts out.)
export function getLiquidityWithdrawalShares(
  liquidities: LiquidityProvision[],
  amount: number
) {
  const weights = getCpmmLiquidityPoolWeights(liquidities)
  return mapValues(weights, (weight) => weight * amount)
}

// Whether a market's settlement rounds within PAYOUT_ROUNDING_ERROR: 16 ulps
// of `settlementScale`, which bounds any amount resolution or a cancellation
// can credit a provider, or add up on the way: the most the pools and
// pending liquidity pay the providers in any outcome (`maxPayout`), plus the
// providers' net total (a cancellation refunds each one's net), plus the
// largest of their own trading positions, sales and loans on the market,
// which settlement adds to their liquidity payout in one sum. It refuses
// markets whose providers could be credited around 1.4e10 and up.
export function liquiditySettlementRoundsExactly(
  maxPayout: number,
  settlementScale = maxPayout
) {
  const u = Number.EPSILON / 2
  return (
    maxPayout >= 0 &&
    settlementScale >= maxPayout &&
    16 * u * settlementScale <= PAYOUT_ROUNDING_ERROR
  )
}

const getK = (pool: { [outcome: string]: number }) => {
  const values = Object.values(pool)
  return sumBy(values, Math.log)
}

export const getLiquidity = (pool: { [outcome: string]: number }) => {
  return Math.exp(getK(pool) / Object.keys(pool).length)
}

export function getUserLiquidityShares(
  userId: string,
  pool: { [outcome: string]: number },
  liquidities: LiquidityProvision[]
) {
  const weights = getCpmmLiquidityPoolWeights(liquidities)
  const userWeight = weights[userId] ?? 0

  return mapValues(pool, (shares) => userWeight * shares)
}
