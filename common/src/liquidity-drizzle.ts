import {
  getCpmmLossDifferenceCurvature,
  getCpmmLossDifferenceSlopeSign,
  getCpmmLossPartsAtLogOdds,
} from './calculate-cpmm'
import { MINUTE_MS } from './util/time'

// The scheduler's drizzle moves a market's pending liquidity into its pools
// at the pools' prices at that moment, and liquidity that goes in at a price
// stays shaped by it: if the price then goes back to where it was, the
// traders who take it there gain at the liquidity's cost. So a run's
// liquidity only goes in if prices going back to their time-weighted
// averages over the last DRIZZLE_PRICE_WINDOW_MS would cost it at most
// DRIZZLE_MAX_LOSS_SHARE of its amount. A price that has just moved far, in a
// pool that takes much of the liquidity, makes the run wait until the price
// has held (its average catches up with it inside the window) or come back.
export const DRIZZLE_PRICE_WINDOW_MS = 15 * MINUTE_MS
// Half a percent is what a price 5 points from its average costs at 50%, in
// a pool of even odds. A market's answers are added up, so a price counts by
// how much of the liquidity its pool takes.
export const DRIZZLE_MAX_LOSS_SHARE = 0.005
// How far a bet's time can be from the moment its price took hold: the
// servers that stamp bets keep their own clocks, and a bet is stamped before
// it commits. The average allows for every move in the window being this far
// out (getReferenceProbs), and the price history is read from this long
// before the window opens.
export const DRIZZLE_CLOCK_ERROR_MS = 2000
// The most time a drizzle may take from reading the price history to
// writing the pools: the window moves on meanwhile, and the check allows for
// this much of it (getReferenceProbs). A drizzle that takes longer waits.
export const DRIZZLE_CHECK_LIFETIME_MS = 2000

// What a price did inside the window, from the bets that moved it, taken in
// the order of their times. The window opens when the pool was made, if that
// is later than DRIZZLE_PRICE_WINDOW_MS ago: before then it had no price. A
// move stamped before the window opened counts as made when it opened.
export type PriceMoves = {
  // The sum, over the moves, of the price before each one times the seconds
  // it had stood there (since the move before it, or since the window
  // opened), and the sum of those seconds.
  weightedSeconds: number
  coveredSeconds: number
  // When the last move was made, and the price it left.
  lastMoveTime: number
  lastProbAfter: number
  // The widest gap between the price one move left and the price the next
  // one found, as a share of the larger of the two.
  widestBreak: number
  // Whether two moves of the price were stamped with the same time, so that
  // their order isn't known.
  hasTie: boolean
  // The lowest and the highest price any move started or ended at.
  minProb: number
  maxProb: number
  // How far the moves went, added up.
  totalMovement: number
  // Whether the pool was made inside the window, so that the window opens
  // when its making was stamped, which is as uncertain as a bet's time.
  openedInWindow: boolean
}

// The seconds the average is over: from the window opening to `now`.
const secondsCovered = (
  coveredSeconds: number,
  lastMoveTime: number,
  now: number
) => {
  // A move stamped after `now` (the servers' clocks differ a little) counts
  // as only just made.
  const sinceLastMove = Math.max(0, (now - lastMoveTime) / 1000)
  return { sinceLastMove, seconds: coveredSeconds + sinceLastMove }
}

// The time-weighted average of a price over the window that ends `now`, from
// the moves it made in the window (PriceMoves). From the last move until now
// the price is `probNow`. With no move in the window, the average is
// `probNow`.
export function getTimeWeightedProb(args: {
  probNow: number
  weightedSeconds?: number
  coveredSeconds?: number
  lastMoveTime?: number
  now: number
}) {
  const { probNow, weightedSeconds, coveredSeconds, lastMoveTime, now } = args
  if (
    weightedSeconds === undefined ||
    coveredSeconds === undefined ||
    lastMoveTime === undefined
  )
    return probNow
  const { sinceLastMove, seconds } = secondsCovered(
    coveredSeconds,
    lastMoveTime,
    now
  )
  if (!(seconds > 0)) return probNow
  return (weightedSeconds + sinceLastMove * probNow) / seconds
}

// The price a bet leaves is the price the next bet finds, to rounding: on
// the dev database over 120 days, to within 1e-14 of the price where no
// answer was added in between.
const SAME_PRICE = 1e-9

// Whether two prices are the same, to rounding.
export function isSamePrice(a: number, b: number) {
  return a === b || Math.abs(a - b) <= SAME_PRICE * Math.max(a, b)
}

// Whether the moves in the window read as one path that ends at the price
// now: no two at the same time, each starting where the one before it
// ended, and the last ending here. They do when every change of the price
// was a bet and the bets are read in the order they were made. When they
// don't (bets stamped with the same millisecond, which can be read either
// way round, a price changed by something other than a bet), the seconds
// can't be matched to the prices that stood for them, and the average means
// nothing.
export function isUnbrokenPricePath(probNow: number, moves: PriceMoves) {
  return (
    !moves.hasTie &&
    moves.widestBreak <= SAME_PRICE &&
    isSamePrice(probNow, moves.lastProbAfter)
  )
}

// The prices that liquidity going into a pool at `probNow` is checked
// against, given what the price did in the window that ends `now` (`moves`
// undefined: it didn't move), as the lowest and the highest of a range: the
// liquidity is checked at the worst price in it (getDeepeningLoss).
//
// On an unbroken path, the time-weighted average, give or take what the
// moves' times being out by DRIZZLE_CLOCK_ERROR_MS each could do to it: a
// move's time being out by a second puts a second of its size on the wrong
// side of it. A few moves leave the range a hair wide; a price thrown back
// and forth all through the window, which is the only way times that far out
// could tell on the average, widens it to every price visited. Likewise for
// the window's ends: it moves on by up to DRIZZLE_CHECK_LIFETIME_MS before the
// pools are written, and opens when a pool made inside it was stamped, give
// or take DRIZZLE_CLOCK_ERROR_MS. A second at either end moves the average by
// at most a second of the spread between the lowest and the highest price.
//
// Otherwise the lowest and the highest price in the window, whatever the
// order.
export function getReferenceProbs(args: {
  probNow: number
  moves: PriceMoves | undefined
  now: number
}) {
  const { probNow, moves, now } = args
  if (!moves)
    return {
      probNow,
      timeWeightedProb: probNow,
      unbroken: true,
      referenceProbs: [probNow],
    }
  const timeWeightedProb = getTimeWeightedProb({ probNow, ...moves, now })
  const unbroken = isUnbrokenPricePath(probNow, moves)
  if (!unbroken)
    return {
      probNow,
      timeWeightedProb,
      unbroken,
      referenceProbs: [moves.minProb, moves.maxProb],
    }
  const { seconds } = secondsCovered(
    moves.coveredSeconds,
    moves.lastMoveTime,
    now
  )
  const edgeSeconds =
    (DRIZZLE_CHECK_LIFETIME_MS +
      (moves.openedInWindow ? DRIZZLE_CLOCK_ERROR_MS : 0)) /
    1000
  const slack =
    seconds > 0
      ? ((DRIZZLE_CLOCK_ERROR_MS / 1000) * moves.totalMovement +
          edgeSeconds * (moves.maxProb - moves.minProb)) /
        seconds
      : Infinity
  return {
    probNow,
    timeWeightedProb,
    unbroken,
    referenceProbs: [
      Math.max(moves.minProb, timeWeightedProb - slack),
      Math.min(moves.maxProb, timeWeightedProb + slack),
    ],
  }
}

export type PricedPool = { pool: { YES: number; NO: number }; p: number }

// A pool as it is and as it would be with a run's liquidity in, and the
// range of prices to check it against (getReferenceProbs): the lowest and
// the highest of `referenceProbs`, which can be one price.
export type PoolDeepening = {
  before: PricedPool
  after: PricedPool
  referenceProbs: number[]
}

// A sum of products of floats is out by a few parts in 2^53 of the sizes of
// its terms. The loss below is a small difference of large terms, so it is
// taken to be that much more than it comes to.
const ROUNDING = 2 ** -48

// What liquidity stands to lose in one pool if the pool's price goes to the
// one whose log-odds are `logOdds`: the pool's loss there with the liquidity
// in, less its loss there without it (getCpmmLossAtProb).
const lossAt = (before: PricedPool, after: PricedPool, logOdds: number) => {
  const [afterYes, afterNo] = getCpmmLossPartsAtLogOdds(
    after.pool,
    after.p,
    logOdds
  )
  const [beforeYes, beforeNo] = getCpmmLossPartsAtLogOdds(
    before.pool,
    before.p,
    logOdds
  )
  const size =
    Math.abs(afterYes) +
    Math.abs(afterNo) +
    Math.abs(beforeYes) +
    Math.abs(beforeNo)
  return afterYes + afterNo - (beforeYes + beforeNo) + ROUNDING * size
}

const logOddsOf = (prob: number) => Math.log(prob) - Math.log1p(-prob)

// The search for a turn stays within these log-odds; the ends of a range are
// taken as they are, a price of 0 or 1 included. The price of any pool of
// finite shares lies far inside them (within log-odds of 2,200, from its
// shares and weight), and so does every price a range is made of
// (getReferenceProbs takes them from bets): only a range reaching 0 or 1 can
// have a turn beyond them, and there the most found is that of the range cut
// off at the limit.
const SEARCH_LIMIT = 1e4
const BISECTIONS = 200

// Where the difference of losses turns from rising to falling, between the
// log-odds `from` and `to`, if it does there. It is concave there, so its
// slope falls all the way, and the sign of the slope finds the turn.
const turnBetween = (
  before: PricedPool,
  after: PricedPool,
  from: number,
  to: number
) => {
  if (!(getCpmmLossDifferenceSlopeSign(before, after, from) > 0)) return
  if (!(getCpmmLossDifferenceSlopeSign(before, after, to) < 0)) return
  let low = from
  let high = to
  for (let i = 0; i < BISECTIONS; i++) {
    const mid = low + (high - low) / 2
    if (!(mid > low && mid < high)) break
    const sign = getCpmmLossDifferenceSlopeSign(before, after, mid)
    if (sign > 0) low = mid
    else if (sign < 0) high = mid
    else return mid
  }
  return low + (high - low) / 2
}

// The most `lossAt` comes to anywhere from the price `low` to the price
// `high`. The difference of losses is convex in the price on one side of one
// point and concave on the other (getCpmmLossDifferenceCurvature), so the
// most is at an end of the range, at that point, or at the turn of its
// concave side: those are the prices it is worked out at.
const worstLossBetween = (
  before: PricedPool,
  after: PricedPool,
  low: number,
  high: number
) => {
  const from = logOddsOf(low)
  const to = logOddsOf(high)
  if (Number.isNaN(from) || Number.isNaN(to)) return NaN
  const tried = [from, to]
  if (from < to) {
    const { constant, slope } = getCpmmLossDifferenceCurvature(before, after)
    if (!Number.isFinite(constant) || !Number.isFinite(slope)) return NaN
    const bend = slope !== 0 ? -constant / slope : NaN
    const cuts = bend > from && bend < to ? [from, bend, to] : [from, to]
    // The slope runs on through the bend, so the most is there only where
    // the slope is 0 at it (which the search for a turn can miss by
    // rounding), or where the concave side's turn lies beyond the search
    // limit: tried for those.
    if (cuts.length === 3) tried.push(bend)
    for (let i = 0; i + 1 < cuts.length; i++) {
      const start = Math.max(cuts[i], -SEARCH_LIMIT)
      const end = Math.min(cuts[i + 1], SEARCH_LIMIT)
      if (!(start < end)) continue
      const concave = constant + slope * ((start + end) / 2) < 0
      if (!concave) continue
      const turn = turnBetween(before, after, start, end)
      if (turn !== undefined) tried.push(turn)
    }
  }
  let worst = -Infinity
  for (const logOdds of tried) {
    const at = lossAt(before, after, logOdds)
    if (Number.isNaN(at)) return NaN
    worst = Math.max(worst, at)
  }
  return worst
}

const isSamePool = (a: PricedPool, b: PricedPool) =>
  a.pool.YES === b.pool.YES && a.pool.NO === b.pool.NO && a.p === b.p

// What liquidity stands to lose if, once it is in, each pool's price goes to
// the worst for it of the prices in that pool's range: the pool's loss there
// with the liquidity in, less its loss there without it. At one price, that
// difference is what a trader who took the price from there to where it is
// now, and takes it back once the liquidity is in, comes out ahead by. A pool
// that takes none of the liquidity loses nothing. NaN when it can't be
// worked out.
export function getDeepeningLoss(deepenings: PoolDeepening[]) {
  let total = 0
  for (const { before, after, referenceProbs } of deepenings) {
    if (isSamePool(before, after)) continue
    if (referenceProbs.length === 0) return NaN
    const low = Math.min(...referenceProbs)
    const high = Math.max(...referenceProbs)
    if (!(low >= 0 && high <= 1)) return NaN
    const worst = worstLossBetween(before, after, low, high)
    if (Number.isNaN(worst)) return NaN
    total += Math.max(0, worst)
  }
  return total
}

// Whether liquidity of `amount` can go in, given what it stands to lose
// (getDeepeningLoss). Never on numbers that aren't finite.
export function isSettledDeepening(loss: number, amount: number) {
  return (
    Number.isFinite(loss) &&
    Number.isFinite(amount) &&
    amount > 0 &&
    loss <= DRIZZLE_MAX_LOSS_SHARE * amount
  )
}
