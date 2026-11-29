import { getCpmmLossPartsAtProb } from './calculate-cpmm'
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
// out (getReferenceProbs).
export const DRIZZLE_CLOCK_ERROR_MS = 2000

// What a price did inside the window, from the bets that moved it, taken in
// the order of their times. The window opens when the pool was made, if that
// is later than DRIZZLE_PRICE_WINDOW_MS ago: before then it had no price.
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
  // one found.
  widestBreak: number
  // The lowest and the highest price any move started or ended at.
  minProb: number
  maxProb: number
  // How far the moves went, added up.
  totalMovement: number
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

// The price a bet leaves is the price the next bet finds, to rounding.
const SAME_PRICE = 1e-6

// Whether the moves in the window read as one path that ends at the price
// now: each starts where the one before it ended, and the last ended here.
// They do when every change of the price was a bet and the bets are read in
// the order they were made. When they don't (two bets stamped with the same
// millisecond and read the wrong way round, a price changed by something
// other than a bet), the seconds can't be matched to the prices that stood
// for them, and the average means nothing.
export function isUnbrokenPricePath(probNow: number, moves: PriceMoves) {
  return (
    moves.widestBreak <= SAME_PRICE &&
    Math.abs(probNow - moves.lastProbAfter) <= SAME_PRICE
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
// could tell on the average, widens it to every price visited.
//
// Otherwise the lowest and the highest price in the window, whatever the
// order.
//
// `seenProbs` is that widest range, whichever of the two applies: what to
// check against if the price has changed again since this was read.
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
      seenProbs: [probNow],
    }
  const timeWeightedProb = getTimeWeightedProb({ probNow, ...moves, now })
  const unbroken = isUnbrokenPricePath(probNow, moves)
  const seenProbs = [moves.minProb, moves.maxProb]
  if (!unbroken)
    return {
      probNow,
      timeWeightedProb,
      unbroken,
      referenceProbs: seenProbs,
      seenProbs,
    }
  const { seconds } = secondsCovered(
    moves.coveredSeconds,
    moves.lastMoveTime,
    now
  )
  const slack =
    seconds > 0
      ? ((DRIZZLE_CLOCK_ERROR_MS / 1000) * moves.totalMovement) / seconds
      : Infinity
  return {
    probNow,
    timeWeightedProb,
    unbroken,
    referenceProbs: [
      Math.max(moves.minProb, timeWeightedProb - slack),
      Math.min(moves.maxProb, timeWeightedProb + slack),
    ],
    seenProbs,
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

// What liquidity stands to lose in one pool if the pool's price goes to
// `prob`: the pool's loss there with the liquidity in, less its loss there
// without it (getCpmmLossAtProb).
const lossAt = (before: PricedPool, after: PricedPool, prob: number) => {
  const [afterYes, afterNo] = getCpmmLossPartsAtProb(after.pool, after.p, prob)
  const [beforeYes, beforeNo] = getCpmmLossPartsAtProb(
    before.pool,
    before.p,
    prob
  )
  const size =
    Math.abs(afterYes) +
    Math.abs(afterNo) +
    Math.abs(beforeYes) +
    Math.abs(beforeNo)
  return afterYes + afterNo - (beforeYes + beforeNo) + ROUNDING * size
}

const logOddsOf = (prob: number) => Math.log(prob) - Math.log1p(-prob)
const probOf = (logOdds: number) =>
  logOdds >= 0
    ? 1 / (1 + Math.exp(-logOdds))
    : Math.exp(logOdds) / (1 + Math.exp(logOdds))

// The spacing, in log-odds, of the prices tried between the ends of a range,
// and the most of them.
const LOG_ODDS_STEP = 0.1
const MAX_STEPS = 4000
const GOLDEN = (Math.sqrt(5) - 1) / 2
// The loss is made of powers of the odds no steeper than the odds
// themselves, so between two tried prices it can rise above both by no more
// than about an eighth of the step squared, as a share of itself. Twice
// that is added to what is found.
const BETWEEN_STEPS = 1 + LOG_ODDS_STEP ** 2 / 4

// The most `lossAt` comes to anywhere from `low` to `high`. The liquidity
// re-weights the pool, so that isn't always at an end of the range: every
// LOG_ODDS_STEP in between is tried, and the best of those is closed in on.
const worstLossBetween = (
  before: PricedPool,
  after: PricedPool,
  low: number,
  high: number
) => {
  const loss = (prob: number) => {
    const at = lossAt(before, after, prob)
    return Number.isFinite(at) ? at : NaN
  }
  const atEnds = Math.max(loss(low), loss(high))
  if (Number.isNaN(atEnds) || low === high) return atEnds

  let worst = atEnds
  const from = logOddsOf(Math.max(low, Number.MIN_VALUE))
  const to = logOddsOf(Math.min(high, 1 - Number.EPSILON / 2))
  if (!(to > from)) return worst
  const steps = Math.min(
    MAX_STEPS,
    Math.max(2, Math.ceil((to - from) / LOG_ODDS_STEP))
  )
  const width = (to - from) / steps
  let worstAt = from
  for (let i = 1; i < steps; i++) {
    const x = from + i * width
    const at = loss(probOf(x))
    if (Number.isNaN(at)) return NaN
    if (at > worst) {
      worst = at
      worstAt = x
    }
  }

  // A golden-section search between the tried prices either side of the
  // best one.
  let a = Math.max(from, worstAt - width)
  let b = Math.min(to, worstAt + width)
  let c = b - GOLDEN * (b - a)
  let d = a + GOLDEN * (b - a)
  let atC = loss(probOf(c))
  let atD = loss(probOf(d))
  for (let i = 0; i < 48 && b - a > 1e-12; i++) {
    if (Number.isNaN(atC) || Number.isNaN(atD)) return NaN
    worst = Math.max(worst, atC, atD)
    if (atC > atD) {
      b = d
      d = c
      atD = atC
      c = b - GOLDEN * (b - a)
      atC = loss(probOf(c))
    } else {
      a = c
      c = d
      atC = atD
      d = a + GOLDEN * (b - a)
      atD = loss(probOf(d))
    }
  }
  return worst > 0 ? worst * BETWEEN_STEPS : worst
}

// What liquidity stands to lose if, once it is in, each pool's price goes to
// the worst for it of the prices in that pool's range: the pool's loss there
// with the liquidity in, less its loss there without it. At one price, that
// difference is what a trader who took the price from there to where it is
// now, and takes it back once the liquidity is in, comes out ahead by. NaN
// when it can't be worked out.
export function getDeepeningLoss(deepenings: PoolDeepening[]) {
  let total = 0
  for (const { before, after, referenceProbs } of deepenings) {
    if (referenceProbs.length === 0) return NaN
    const low = Math.min(...referenceProbs)
    const high = Math.max(...referenceProbs)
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
