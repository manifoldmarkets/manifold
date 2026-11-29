import { getCpmmLossAtProb } from './calculate-cpmm'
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
// a pool of even odds. Prices of answers that take little of the liquidity
// count for little, so a long shot's small moves don't hold a market up.
export const DRIZZLE_MAX_LOSS_SHARE = 0.005

// What a price did inside the window, from the bets that moved it, taken in
// the order of their times.
export type PriceMoves = {
  // The sum, over the moves, of the price before each one times the seconds
  // it had stood there (since the move before it, or since the window began),
  // and the sum of those seconds.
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
  // A move stamped after `now` (the servers' clocks differ a little) counts
  // as only just made.
  const sinceLastMove = Math.max(0, (now - lastMoveTime) / 1000)
  const seconds = coveredSeconds + sinceLastMove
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
// undefined: it didn't move). On an unbroken path, its time-weighted average.
// Otherwise the lowest and the highest price in the window: the liquidity
// loses most at the price furthest from this one, so those two cover every
// price the pool was at, whatever the order.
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
  const referenceProbs = unbroken
    ? [timeWeightedProb]
    : [moves.minProb, moves.maxProb]
  return { probNow, timeWeightedProb, unbroken, referenceProbs }
}

export type PricedPool = { pool: { YES: number; NO: number }; p: number }

// A pool as it is and as it would be with a run's liquidity in, and the
// prices to check it against (getReferenceProbs).
export type PoolDeepening = {
  before: PricedPool
  after: PricedPool
  referenceProbs: number[]
}

// What liquidity stands to lose if, once it is in, each pool's price goes to
// the worst for it of that pool's reference prices: the pool's loss there
// with the liquidity in, less its loss there without it. That difference is
// what a trader who took the price from the reference to where it is now,
// and takes it back once the liquidity is in, comes out ahead by. NaN when
// it can't be worked out.
export function getDeepeningLoss(deepenings: PoolDeepening[]) {
  let total = 0
  for (const { before, after, referenceProbs } of deepenings) {
    if (referenceProbs.length === 0) return NaN
    let worst = 0
    for (const prob of referenceProbs) {
      const loss =
        getCpmmLossAtProb(after.pool, after.p, prob) -
        getCpmmLossAtProb(before.pool, before.p, prob)
      if (!Number.isFinite(loss)) return NaN
      worst = Math.max(worst, loss)
    }
    total += worst
  }
  return total
}

// Whether liquidity of `amount` can go in, given what it stands to lose
// (getDeepeningLoss). Never on a loss that isn't a number.
export function isSettledDeepening(loss: number, amount: number) {
  return amount > 0 && loss <= DRIZZLE_MAX_LOSS_SHARE * amount
}
