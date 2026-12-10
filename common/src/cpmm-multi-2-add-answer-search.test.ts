import { mapValues, sortBy, sum, sumBy } from 'lodash'
import { Answer } from './answer'
import {
  addAnswerToCpmmMulti2Pools,
  addCpmmLiquidity,
  addCpmmMultiLiquidityAnswersSumToOneV2,
  canDeployCpmmMulti2Liquidity,
  getCpmmProbability,
  isDrainedPool,
  newAnswerOpeningProb,
  pForProbability,
} from './calculate-cpmm'
import {
  calculateCpmmMultiArbitrageBet,
  calculateCpmmMultiArbitrageSellNo,
} from './calculate-cpmm-arbitrage'
import { CPMMMulti, MAX_CPMM_PROB, MIN_CPMM_PROB } from './contract'
import { noFees } from './fees'
import { getNewContract } from './new-contract'
import { getAnswerCostFromLiquidity } from './tier'

// What addAnswerToCpmmMulti2Pools does where its plan doesn't fit: the sets the
// listed answers would need to give their share are too many or too few, the
// listed answers can't give the opening price at all, or nothing has room.

type Pools = {
  [answerId: string]: { pool: { YES: number; NO: number }; p: number }
}

const prob = ({ pool, p }: Pools[string]) => getCpmmProbability(pool, p)

const listedIn = (pools: Pools) =>
  Object.keys(pools).filter((id) => id !== 'other' && id !== 'new')

// An answer at probability q priced at p, with `yes` YES in its pool.
const poolAt = (q: number, p: number, yes: number) => {
  const pool = { YES: yes, NO: (yes * (q / (1 - q))) / (p / (1 - p)) }
  return { pool, p: pForProbability(pool, q) }
}

// The same, with p kept as the exact float rather than its round trip through
// the pool: an answer pinned at an edge of the band.
const pinnedAt = (q: number, p: number, yes: number) => ({
  pool: poolAt(q, p, yes).pool,
  p,
})

const seeded = (seed: number) => {
  const rand = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  const logUniform = (lo: number, hi: number) =>
    Math.exp(Math.log(lo) + rand() * (Math.log(hi) - Math.log(lo)))
  return { rand, logUniform }
}

const split = (before: Pools, fee: number) =>
  addAnswerToCpmmMulti2Pools(before, 'other', 'new', fee)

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
  fee: number
) => {
  const was = winner === 'new' ? 'other' : winner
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

// What a split breaks of what every split must keep, whatever it opens the new
// answer at: pools with both sides positive and finite, every p in
// [0.01, 0.99] (a listed answer's no further out than it was), probabilities
// that sum to one, and every outcome paying what it did plus the fee.
const brokenInvariants = (before: Pools, after: Pools, fee: number) => {
  const broken: string[] = []
  if (Object.keys(after).length !== Object.keys(before).length + 1)
    broken.push('answers')
  for (const [id, { pool, p }] of Object.entries(after)) {
    if (isDrainedPool(pool)) broken.push(`${id}: pool`)
    const was = id !== 'other' && before[id] ? before[id].p : 0.5
    if (
      !(
        p >= Math.min(MIN_CPMM_PROB, was) - 1e-12 &&
        p <= Math.max(MAX_CPMM_PROB, was) + 1e-12
      )
    )
      broken.push(`${id}: p`)
  }
  if (!(Math.abs(sumBy(Object.values(after), prob) - 1) <= 1e-9))
    broken.push('sum')
  // Whichever part of Other wins, the pools pay what Other winning did.
  for (const winner of Object.keys(after))
    if (!paysTheFee(before, after, winner, fee))
      broken.push(`${winner}: payout`)
  return broken
}

// What a split breaks of the prices it's meant to give, for a market whose p
// are all in band and whose Other holds no more NO than YES, so that what Other
// has is its price: no listed price rises, the new answer opens no higher than
// newAnswerOpeningProb, the new Other keeps its price below 1% and at least 1%
// above, and the listed answers give nothing while the new Other has more
// than that left.
const brokenPrices = (before: Pools, after: Pools) => {
  const broken: string[] = []
  const listed = listedIn(before)
  const room = 1 - sumBy(listed, (id) => prob(before[id]))
  for (const id of listed)
    if (!(prob(after[id]) <= prob(before[id]) * (1 + 1e-12)))
      broken.push(`${id}: rose`)
  if (!(prob(after.new) <= newAnswerOpeningProb(room) * (1 + 1e-9)))
    broken.push('new: above its opening price')
  const floor = Math.min(room, MIN_CPMM_PROB)
  if (!(prob(after.other) >= floor * (1 - 1e-9)))
    broken.push('other: below what it keeps')
  // A pool can't be priced lower than a p of 0.01 puts it.
  const lowest = after.other.p <= MIN_CPMM_PROB * (1 + 1e-9)
  if (!lowest && !(prob(after.other) <= room * (1 + 1e-9)))
    broken.push('other: rose')
  const gave = sumBy(listed, (id) => prob(before[id]) - prob(after[id]))
  if (gave > 1e-9 && !lowest && !(prob(after.other) <= floor * (1 + 1e-9)))
    broken.push('listed: gave before Other')
  return broken
}

// The highest price a brute-force search finds the new answer could open at:
// every split of Other's mana between the new answer's NO, the new Other's NO
// and sets, on a grid, with sets up to all of the new Other's NO. Its own
// arithmetic, sharing only the rules: prices on a p in [0.01, 0.99], the new
// Other at what it keeps (what it has below 1%, else what the new answer
// leaves it, down to 1%) and never short of that for the NO it gave up, the
// new answer no higher than newAnswerOpeningProb, no listed price up.
// Undefined where it finds no split at all. Only for an Other with no more NO
// than YES, which folds nothing into the listed pools.
const bestOpening = (before: Pools, fee: number) => {
  // Looked up once: under jest a global is slow to reach, and this is a loop.
  const { min, max } = Math
  const priceOf = (yes: number, no: number, p: number) =>
    (p * no) / ((1 - p) * yes + p * no)
  const { YES: y, NO: n } = before.other.pool
  if (n > y) throw new Error('Other holds more NO than YES')
  const listed = listedIn(before).map((id) => before[id])
  const over = y - n
  const mana = fee + n
  const newNo = fee > 0 ? min(fee, mana / 2) : mana / 2
  const otherNo = mana - newNo
  const was = listed.map((a) => priceOf(a.pool.YES, a.pool.NO, a.p))
  const room = 1 - sum(was)
  const openAt = max(0.02, room / 2)
  const grid = (top: number) => {
    const points = [0]
    for (let k = 0; k < 48; k++) points.push(top * 10 ** (-12 + (12 * k) / 47))
    for (let k = 1; k < 24; k++) points.push((top * k) / 24)
    return points
  }
  // The most Other's pool can be priced at with all of its NO.
  const otherMost = priceOf(over + otherNo, otherNo, 0.99)
  const keeps = (opening: number) =>
    room < 0.01 ? room : max(0.01, room - opening)
  let best: number | undefined
  for (const sets of grid(otherNo)) {
    // The least and the most the listed answers can be priced at between them.
    const least = sum(
      listed.map((a) => priceOf(a.pool.YES + sets, a.pool.NO, min(0.01, a.p)))
    )
    const atMost = sum(
      listed.map((a, i) =>
        min(was[i], priceOf(a.pool.YES + sets, a.pool.NO, max(0.99, a.p)))
      )
    )
    for (const extra of grid((otherNo - sets) * (1 - 1e-12))) {
      const newPool = [over + sets + newNo + extra, newNo + extra] as const
      const otherPool = [
        over + otherNo - extra,
        otherNo - sets - extra,
      ] as const
      if (!(otherPool[1] > 0)) continue
      const newLow = priceOf(...newPool, 0.01)
      const newHigh = min(priceOf(...newPool, 0.99), openAt)
      const otherLow = priceOf(...otherPool, 0.01)
      const otherHigh = priceOf(...otherPool, 0.99)
      // The two take opening + max(otherLow, keeps(opening)) between them,
      // which rises with the opening. The highest that leaves the listed
      // answers no less than the least they can be priced at:
      const opening = min(
        newHigh,
        1 - least - max(otherLow, room < 0.01 ? room : 0.01) + 1e-12
      )
      if (opening < newLow) continue
      if (otherHigh < min(keeps(opening), otherMost)) continue
      // And no more than the most they can.
      if (1 - opening - max(otherLow, keeps(opening)) > atMost + 1e-12) continue
      best = max(best ?? 0, opening)
    }
  }
  return best
}

// Markets with p at the edges of the band: listed answers mostly pinned at the
// 0.01 floor, some at 0.99, Other anywhere from 1e-9 to 97% on a pool of 1 to
// 1e9 YES, at each fee tier.
const feeTiers = [25, 100, 1000, 10_000]
const pinnedMarkets = (
  seed: number,
  markets: number,
  visit: (before: Pools, fee: number) => void
) => {
  const { rand, logUniform } = seeded(seed)
  for (let market = 0; market < markets; market++) {
    const n = 1 + Math.floor(rand() * 6)
    const u = rand()
    const room =
      u < 0.4
        ? 0.03 + 0.94 * rand()
        : u < 0.7
        ? 1e-4 + (0.03 - 1e-4) * rand()
        : logUniform(1e-9, 1e-2)
    const weights = Array.from({ length: n }, () =>
      rand() < 0.25 ? logUniform(1e-6, 1) : 0.1 + rand()
    )
    const total = sum(weights)
    const before: Pools = {}
    weights.forEach((weight, i) => {
      const v = rand()
      const p = v < 0.6 ? 0.01 : v < 0.8 ? 0.99 : 0.01 + 0.98 * rand()
      before[`a${i}`] = pinnedAt(
        ((1 - room) * weight) / total,
        p,
        logUniform(1, 1e7)
      )
    })
    const w = rand()
    const otherP = w < 0.35 ? 0.99 : w < 0.5 ? 0.01 : 0.01 + 0.98 * rand()
    before.other = pinnedAt(room, otherP, logUniform(1, 1e9))
    for (const fee of feeTiers) visit(before, fee)
  }
}

// The split as it was before this change (main at 0237cfca3), word for word
// but for the two names, to hold the new one against. It's the "before" in
// "never worse than before", so it isn't kept in step with calculate-cpmm.ts.
const odds = (q: number) => q / (1 - q)
const clampP = (p: number, [lo, hi] = [MIN_CPMM_PROB, MAX_CPMM_PROB]) =>
  Math.min(hi, Math.max(lo, p))
const foldBeforeThisChange = (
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

function splitBeforeThisChange(
  poolsByAnswer: {
    [answerId: string]: { pool: { YES: number; NO: number }; p: number }
  },
  otherAnswerId: string,
  newAnswerId: string,
  answerCost: number
) {
  const { YES: y, NO: n } = poolsByAnswer[otherAnswerId].pool
  const fee = Math.max(0, answerCost)
  const delta = Math.max(0, n - y)
  const mana = fee + Math.min(y, n)
  if (!(mana > 0)) return undefined
  const newNo = fee > 0 ? Math.min(fee, mana / 2) : mana / 2

  // Listed answers that hold their price without the budget go first; the rest
  // take it cheapest first, and any it can't cover gives a little of its price.
  const listed: {
    [answerId: string]: { pool: { YES: number; NO: number }; p: number }
  } = {}
  let budget = (mana - newNo) / 2
  let cost = 0
  const pending: string[] = []
  for (const [id, { pool, p }] of Object.entries(poolsByAnswer)) {
    if (id === otherAnswerId) continue
    const folded = foldBeforeThisChange(pool, p, delta, 0, 'free')
    if (!folded) {
      pending.push(id)
      continue
    }
    cost += folded.cost
    budget -= folded.cost
    listed[id] = { pool: folded.pool, p: folded.p }
  }
  const topUpCost = (id: string) => {
    const { pool, p } = poolsByAnswer[id]
    const m = odds(MAX_CPMM_PROB) / odds(getCpmmProbability(pool, p))
    return m > 1 ? (pool.YES + delta - m * pool.NO) / (m - 1) : Infinity
  }
  for (const id of sortBy(pending, topUpCost)) {
    const { pool, p } = poolsByAnswer[id]
    const folded = foldBeforeThisChange(pool, p, delta, budget, 'any')!
    cost += folded.cost
    budget -= folded.cost
    listed[id] = { pool: folded.pool, p: folded.p }
  }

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

  // What Other has sets what the new answer opens at. A market opened with
  // Other alone sums to one only from this split, so its first answer and its
  // new Other open at 50% each.
  const openAt = newAnswerOpeningProb(room)

  // The new answer's and the new Other's pools and prices with `sets` YES
  // added to every pool, out of the new Other's NO, and what that leaves the
  // listed answers to keep between them.
  const partsAt = (sets: number) => {
    const newPool = { YES: yesOver + sets + newNo, NO: newNo }
    const otherPool = { YES: yesOver + otherNo, NO: otherNo - sets }
    const newProb = getCpmmProbability(
      newPool,
      clampP(pForProbability(newPool, openAt))
    )
    // The new Other gives what it can toward the new answer, down to 1%.
    const otherTarget =
      room < MIN_CPMM_PROB ? room : Math.max(MIN_CPMM_PROB, room - newProb)
    const otherP = clampP(pForProbability(otherPool, otherTarget))
    const keep = 1 - newProb - getCpmmProbability(otherPool, otherP)
    return { newPool, otherPool, otherP, keep }
  }

  const splitAt = (sets: number) => {
    const { newPool, otherPool, otherP, keep } = partsAt(sets)
    const withSets = (pool: { YES: number; NO: number }) => ({
      YES: pool.YES + sets,
      NO: pool.NO,
    })
    // Each listed answer at s of its price, as near as its p allows.
    const pAt = (id: string, s: number) =>
      s === 1 && sets === 0
        ? listed[id].p
        : clampP(
            pForProbability(withSets(listed[id].pool), s * probs[id]),
            bounds(id)
          )
    const keptAt = (s: number) =>
      sumBy(listedIds, (id) =>
        getCpmmProbability(withSets(listed[id].pool), pAt(id, s))
      )
    if (keptAt(0) > keep) return undefined
    let [lo, hi] = [0, 1]
    // Within rounding of keeping every price, they keep them exactly.
    if (keptAt(1) <= keep + 1e-12) lo = 1
    else
      for (let i = 0; i < 100; i++) {
        const mid = (lo + hi) / 2
        if (keptAt(mid) > keep) hi = mid
        else lo = mid
      }
    const pools: {
      [answerId: string]: { pool: { YES: number; NO: number }; p: number }
    } = {}
    for (const id of listedIds)
      pools[id] = { pool: withSets(listed[id].pool), p: pAt(id, lo) }
    pools[otherAnswerId] = { pool: otherPool, p: otherP }
    // The new answer takes exactly what's left, so the answers sum to one.
    const left =
      1 -
      sumBy(Object.values(pools), ({ pool, p }) => getCpmmProbability(pool, p))
    // Rounding in what's left can carry its p a hair past an edge it was held
    // at, where it stays, leaving the sum off by no more than the rounding.
    const newP = clampP(pForProbability(newPool, left))
    if (!(Math.abs(getCpmmProbability(newPool, newP) - left) <= 1e-12))
      return undefined
    pools[newAnswerId] = { pool: newPool, p: newP }
    return pools
  }

  // The share of its price every listed answer keeps, if each can.
  const { keep } = partsAt(0)
  const share = keep >= 1 - room - 1e-12 ? 1 : keep / (1 - room)
  // An answer's p falls with its price, so one near the bottom of its bounds
  // can't give its share. YES added to its pool raises the p any price needs,
  // so every pool takes the same YES, the fewest that let each give its share,
  // out of the new Other's NO, which keeps at least half.
  const setsNeeded = (id: string) => {
    const target = share * probs[id]
    const { YES, NO } = listed[id].pool
    const [lo] = bounds(id)
    const sets = (odds(lo) * NO) / odds(target) - YES
    return isFinite(sets) ? sets : 0
  }
  const most = Math.max(0, otherNo / 2)
  const sets =
    share >= 1 ? 0 : Math.min(most, Math.max(0, ...listedIds.map(setsNeeded)))
  return splitAt(sets) ?? (sets < most ? splitAt(most) : undefined)
}

// 5,000 markets at four fee tiers. The same scan over 20,000 markets, 80,000
// states, passes too: this split refuses 3,129 of them, where the one before
// it refused 10,616 and the first cut of this change 11,722, and in 123 the
// one before it split by cutting into what Other keeps.
describe('addAnswerToCpmmMulti2Pools on 20,000 markets with p at the edges of the band', () => {
  const tally = {
    states: 0,
    refusedBefore: 0,
    refused: 0,
    belowOnePercent: 0,
    searched: 0,
    noHeavySplits: 0,
  }
  const brokeInvariants: string[] = []
  const brokePrices: string[] = []
  // Where the split before this change gave pools that keep every invariant
  // and this one refuses, for any reason but that one cutting into what the
  // new Other keeps.
  const worseThanBefore: string[] = []
  let cutIntoOther = 0
  const refusedWithRoom: string[] = []
  const badRefusals: string[] = []
  const openedBelowSearch: string[] = []

  beforeAll(() => {
    pinnedMarkets(4124, 5000, (before, fee) => {
      const state = tally.states++
      const tag = () => `${state}: fee ${fee} ${JSON.stringify(before)}`
      const priorPools = splitBeforeThisChange(before, 'other', 'new', fee)
      const prior =
        priorPools && brokenInvariants(before, priorPools, fee).length === 0
          ? priorPools
          : undefined
      if (!priorPools) tally.refusedBefore++
      const { pools, refusal } = split(before, fee)
      const { YES, NO } = before.other.pool
      const room = 1 - sumBy(listedIn(before), (id) => prob(before[id]))

      if (pools) {
        const broken = brokenInvariants(before, pools, fee)
        if (broken.length) brokeInvariants.push(`${broken} ${tag()}`)
        if (YES >= NO) {
          const prices = brokenPrices(before, pools)
          if (prices.length) brokePrices.push(`${prices} ${tag()}`)
        }
        // Whatever Other holds, no listed price rises and the new answer
        // opens no higher than Other before the split sets.
        for (const id of listedIn(before))
          if (!(prob(pools[id]) <= prob(before[id]) * (1 + 1e-12)))
            brokePrices.push(`${id}: rose ${tag()}`)
        if (!(prob(pools.new) <= newAnswerOpeningProb(room) * (1 + 1e-9)))
          brokePrices.push(`new: above its opening price ${tag()}`)
        if (YES < NO) tally.noHeavySplits++
        if (prob(pools.new) < MIN_CPMM_PROB) tally.belowOnePercent++
        // Against the search, for one split in seven: every fee tier, as
        // four of them come round per market.
        if (YES >= NO && state % 7 === 0) {
          tally.searched++
          const best = bestOpening(before, fee)
          if (best !== undefined && prob(pools.new) < best * (1 - 1e-6) - 1e-12)
            openedBelowSearch.push(`${prob(pools.new)} < ${best} ${tag()}`)
        }
        return
      }

      tally.refused++
      // Every refusal names Other, short of what it needs, which is never
      // more than 2%.
      if (
        refusal.cause !== 'no-room' ||
        !(refusal.otherProbNeeded > refusal.otherProb) ||
        !(refusal.otherProbNeeded <= 2 * MIN_CPMM_PROB + 1e-12) ||
        Math.abs(refusal.otherProb - room) > 1e-12
      )
        badRefusals.push(`${JSON.stringify(refusal)} ${tag()}`)
      if (room >= 2 * MIN_CPMM_PROB) refusedWithRoom.push(tag())
      // And the search finds no split at all, with any number of sets.
      if (YES >= NO && bestOpening(before, fee) !== undefined)
        badRefusals.push(`the search finds a split: ${tag()}`)
      if (prior) {
        // The split before this change took its sets out of NO the new Other
        // needed, which left Other below what it keeps: below its own price
        // where that's under 1%.
        const kept = Math.min(room, MIN_CPMM_PROB)
        if (prob(prior.other) < kept * (1 - 1e-9)) cutIntoOther++
        else worseThanBefore.push(tag())
      }
    })
  })

  it('keeps every invariant wherever it splits', () => {
    expect(tally.states).toBe(20_000)
    expect(brokeInvariants).toEqual([])
  })

  it('opens no higher than the opening price, never lifts a listed price, and keeps Other at what it has or 1%', () => {
    expect(brokePrices).toEqual([])
    // The first two hold for an Other with more NO than YES too.
    expect(tally.noHeavySplits).toBeGreaterThan(1000)
  })

  it('splits wherever the split before this change did, unless that one cut into what Other keeps', () => {
    expect(worseThanBefore).toEqual([])
    // A few markets in a thousand, each refused with Other named as too low.
    expect(cutIntoOther).toBeGreaterThan(0)
    expect(cutIntoOther).toBeLessThan(tally.states / 250)
  })

  it('refuses only where Other is below 2% and a brute-force search of the same pools finds no split', () => {
    expect(refusedWithRoom).toEqual([])
    expect(badRefusals).toEqual([])
  })

  it('opens the new answer as high as the search does', () => {
    expect(tally.searched).toBeGreaterThan(1000)
    expect(openedBelowSearch).toEqual([])
  })

  it('refuses under a third as often as before', () => {
    expect(tally.refused).toBeGreaterThan(0)
    expect(tally.refused).toBeLessThan(tally.refusedBefore / 3)
    // Many of the rest open below 1%, which is allowed.
    expect(tally.belowOnePercent).toBeGreaterThan(tally.refused)
  })
})

describe('addAnswerToCpmmMulti2Pools where its plan does not fit', () => {
  const expectSplit = (before: Pools, fee: number) => {
    const { pools, refusal } = split(before, fee)
    if (!pools) throw new Error('Refused: ' + JSON.stringify(refusal))
    expect(brokenInvariants(before, pools, fee)).toEqual([])
    expect(brokenPrices(before, pools)).toEqual([])
    return pools
  }

  it('makes room without sets where they would cost a favourite on a thin pool its price', () => {
    // As trading left one market: a favourite at 99.4% on a pool of almost
    // nothing, and an answer whose p many earlier adds took to its floor. The
    // sets that answer needs to give its share of 2% would take the
    // favourite's price down by far more than 2%, which summed short of one:
    // refused, before this change. With no sets the favourite gives the 2%
    // through its p, and the answer at its floor keeps its price.
    const before: Pools = {
      favourite: poolAt(1 - 0.0056 - 0.000017, 0.2185, 0.00185),
      atFloor: pinnedAt(0.0056, 0.01, 980),
      other: poolAt(0.000017, 0.057, 87578),
    }
    expect(splitBeforeThisChange(before, 'other', 'new', 25)).toBe(undefined)
    const after = expectSplit(before, 25)
    expect(prob(after.new)).toBeCloseTo(0.02, 12)
    expect(prob(after.other)).toBeCloseTo(prob(before.other), 12)
    expect(after.atFloor).toEqual(before.atFloor)
    expect(after.favourite.pool).toEqual(before.favourite.pool)
    expect(prob(after.favourite)).toBeCloseTo(prob(before.favourite) - 0.02, 12)
  })

  it('has the listed answers that can give make up for one at its p floor', () => {
    // Three answers priced at a p of 0.99, which sets take price from, beside
    // one at its floor. No sets: the three give the same share of their
    // prices, and the one at its floor none.
    const before: Pools = {
      a0: pinnedAt(0.4358, 0.99, 45.6444),
      a1: pinnedAt(0.2856, 0.01, 15616),
      a2: pinnedAt(0.072, 0.99, 2007.54),
      a3: pinnedAt(0.1953, 0.99, 79.1808),
      other: poolAt(0.0113, 0.7359, 5.91193e6),
    }
    const after = expectSplit(before, 25)
    expect(prob(after.new)).toBeCloseTo(0.02, 12)
    expect(prob(after.other)).toBeCloseTo(0.01, 12)
    expect(after.a1).toEqual(before.a1)
    const kept = prob(after.a0) / prob(before.a0)
    expect(kept).toBeLessThan(1)
    for (const id of ['a2', 'a3']) {
      expect(after[id].pool).toEqual(before[id].pool)
      expect(prob(after[id]) / prob(before[id])).toBeCloseTo(kept, 9)
    }
  })

  it('opens the new answer lower where the listed answers cannot give its opening price', () => {
    // A favourite at 99.98% with its p at the floor gives only what sets free.
    // Other's pool could price the new answer at 2% on NO from the new Other,
    // but the favourite can't give that at any sets: with all the new Other
    // can spare and hold its price, it gives 0.28%, so that's what the new
    // answer opens at. Before this change it opened at 0.006%, on the fee
    // alone, and on half the new Other's NO at 0.14%.
    const before: Pools = {
      favourite: pinnedAt(0.99978814, 0.01, 11575.8),
      other: poolAt(0.00021186, 0.0559, 4.31738e7),
    }
    const prior = splitBeforeThisChange(before, 'other', 'new', 25)!
    expect(prob(prior.new)).toBeCloseTo(0.0000575, 6)
    const after = expectSplit(before, 25)
    expect(prob(after.new)).toBeCloseTo(0.0027959, 6)
    expect(prob(after.other)).toBeCloseTo(prob(before.other), 12)
    expect(after.favourite.p).toBe(0.01)
    // Most of the new Other's NO went into every pool as YES, and it kept
    // what holds its price at a p of 0.99.
    const sets = after.favourite.pool.YES - before.favourite.pool.YES
    expect(sets).toBeGreaterThan(before.other.pool.NO * 0.98)
    expect(after.other.p).toBeCloseTo(MAX_CPMM_PROB, 9)
    expect(bestOpening(before, 25)!).toBeLessThanOrEqual(
      prob(after.new) * (1 + 1e-6)
    )
  })

  it("takes sets beyond half the new Other's NO wherever they open the new answer higher", () => {
    const other = { YES: 250, NO: 100 }
    const market = (favouriteYes: number): Pools => ({
      favourite: pinnedAt(0.995, 0.01, favouriteYes),
      other: { pool: other, p: pForProbability(other, 0.005) },
    })
    // On half the new Other's NO the favourite gives 0.12%; on all it can
    // spare, down to the NO that holds its price at a p of 0.99, 0.25%.
    // Before this change the add stopped at half and opened at 0.12%.
    const before = market(200)
    const after = expectSplit(before, 25)
    expect(prob(after.new)).toBeCloseTo(0.002481, 6)
    expect(after.other.pool.NO).toBeLessThan(0.02)
    expect(after.other.p).toBeCloseTo(MAX_CPMM_PROB, 9)
    expect(prob(after.other)).toBeCloseTo(0.005, 12)
    expect(prob(after.new)).toBeGreaterThanOrEqual(
      bestOpening(before, 25)! * (1 - 1e-6)
    )
    // A deeper favourite gives less than the lowest price the new answer's
    // pool can be given on half, which the split before this change refused.
    const deeper = market(300)
    expect(splitBeforeThisChange(deeper, 'other', 'new', 25)).toBe(undefined)
    expect(prob(expectSplit(deeper, 25).new)).toBeCloseTo(0.0016554, 6)
    // And a favourite on a pool that sets free 2% from at 66 of them: on half
    // (50) it gave 1.53%; now the new answer opens at its opening price.
    const full = expectSplit(
      {
        favourite: { pool: { YES: 16, NO: 315216 }, p: 0.01 },
        other: { pool: other, p: pForProbability(other, 0.005) },
      },
      25
    )
    expect(prob(full.new)).toBeCloseTo(0.02, 9)
    expect(prob(full.other)).toBeCloseTo(0.005, 12)
    expect(prob(full.favourite)).toBeCloseTo(0.975, 9)
  })

  it('leaves the new Other only the NO its price needs, not a fixed share', () => {
    // Other at 0.5% on a pool of 3 YES and 1 NO, beside a favourite at its p
    // floor. Freeing the 0.47% the new answer opens at takes 12.999 of the
    // new Other's 13 NO as sets, which leaves it 0.0008, what a p of 0.99
    // prices it at 0.5% on. Keeping a ten-thousandth of its NO, as the split
    // once did, stopped the sets at 12.9987 and refused the add.
    const after = expectSplit(
      {
        favourite: { pool: { YES: 13.7887, NO: 271651.1787 }, p: 0.01 },
        other: {
          pool: { YES: 3, NO: 1 },
          p: pForProbability({ YES: 3, NO: 1 }, 0.005),
        },
      },
      25
    )
    expect(prob(after.new)).toBeCloseTo(0.0046682, 6)
    expect(prob(after.other)).toBeCloseTo(0.005, 12)
    expect(after.other.pool.NO).toBeLessThan(0.001)
    expect(after.other.p).toBeCloseTo(MAX_CPMM_PROB, 9)
  })

  it('keeps a tiny Other at its price, its pool too small to take the fee', () => {
    // Other at 0.0101% on 1e-6 YES and 1e-8 NO. Half the fee's NO for the new
    // Other would price it at 1% at the least, which once lifted it there out
    // of the listed answers. The new answer's side takes all but the 1e-8 or
    // so that prices the new Other where it was, at a p of 0.01.
    const other = { pool: { YES: 1e-6, NO: 1e-8 }, p: 0.01 }
    const before: Pools = {
      a0: poolAt(0.6, 0.5, 3000),
      a1: poolAt(0.4 - prob(other), 0.5, 2000),
      other,
    }
    const after = expectSplit(before, 25)
    // Its 1e-8 of NO is what's left of 12.5 less what the new answer took,
    // so it's priced within 1e-7 of where it was, a p of 0.01 not quite
    // reaching it.
    expect(prob(after.other) / prob(other)).toBeCloseTo(1, 6)
    expect(prob(after.new)).toBeCloseTo(0.02, 9)
  })

  it('keeps an Other below 1% at its price where the fee is far above its NO', () => {
    // Other at 0.01% on Ṁ0.1 of NO. The fee's half would leave the new Other
    // 100 or 1,000 times the NO, and no p in band prices that as low as
    // 0.01%: before this change the new Other came out at 0.05% or 0.34%,
    // out of the listed answers' prices. The new answer's side takes the NO
    // the new Other can't hold.
    const other = { pool: { YES: 1000, NO: 0.1 }, p: 0.5 }
    const before: Pools = {
      a0: poolAt(0.6, 0.5, 3000),
      a1: poolAt(0.4 - prob(other), 0.5, 2000),
      other,
    }
    for (const [fee, lifted] of [
      [100, 0.00048],
      [1000, 0.0034],
    ]) {
      const prior = splitBeforeThisChange(before, 'other', 'new', fee)!
      expect(prob(prior.other)).toBeCloseTo(lifted, 4)
      const after = expectSplit(before, fee)
      expect(prob(after.other)).toBeCloseTo(prob(before.other), 12)
      expect(after.other.p).toBeCloseTo(MIN_CPMM_PROB, 12)
      expect(prob(after.new)).toBeCloseTo(0.02, 12)
      expect(after.new.pool.NO).toBeGreaterThan(0.9 * fee)
    }
  })

  it('finds the sets that work far below the most it may take', () => {
    // A favourite at 99.99999% on a pool of next to nothing, priced at a p of
    // 0.99: sets of a sliver of its YES take its price down. No sets leave
    // the new answer no room, 2e-24 of them give it its 2%, and 1e-19 are
    // too many. Halving from the 6 the new Other could spare never gets that
    // low; halving their order of magnitude does.
    const before: Pools = {
      favourite: pinnedAt(0.999999899, 0.99, 1e-25),
      longShot: pinnedAt(1e-9, 0.01, 100),
      other: pinnedAt(1e-7, 0.04, 200),
    }
    expect(splitBeforeThisChange(before, 'other', 'new', 25)).toBe(undefined)
    const after = expectSplit(before, 25)
    expect(prob(after.new)).toBeCloseTo(0.02, 9)
    expect(prob(after.other)).toBeCloseTo(prob(before.other), 15)
    // The sets, as the favourite's YES shows them (the long shot's 100 YES
    // can't).
    const sets = after.favourite.pool.YES - before.favourite.pool.YES
    expect(sets).toBeGreaterThan(1e-24)
    expect(sets).toBeLessThan(1e-19)
  })
})

describe('addAnswerToCpmmMulti2Pools, refusing', () => {
  // The same market with Other's price moved to `otherProb` and the difference
  // taken off (or put on) one listed answer, each on the pool it has: Other
  // by its p, the listed answer by its NO side.
  const withOtherAt = (before: Pools, id: string, otherProb: number): Pools => {
    const moved = otherProb - prob(before.other)
    const { pool, p } = before[id]
    const odds = (q: number) => q / (1 - q)
    const NO = (odds(prob(before[id]) - moved) * pool.YES) / odds(p)
    return {
      ...before,
      [id]: { pool: { YES: pool.YES, NO }, p },
      other: {
        pool: before.other.pool,
        p: pForProbability(before.other.pool, otherProb),
      },
    }
  }

  it('says how high Other has to be where a favourite at its p floor leaves no room', () => {
    // A favourite at 99.5% that many adds have taken to its p floor, on a pool
    // far deeper than Other's. It gives only what sets free, and Other's NO
    // and the fee have a few mana of them. Other, at 0.5%, keeps what it has.
    const before: Pools = {
      favourite: pinnedAt(0.995, 0.01, 1_000_000),
      other: poolAt(0.005, 0.5, 1000),
    }
    for (const fee of [25, 1000]) {
      const { pools, refusal } = split(before, fee)
      expect(pools).toBe(undefined)
      if (refusal?.cause !== 'no-room') throw new Error('Not for no room')
      expect(refusal.otherProb).toBeCloseTo(0.005, 12)
      expect(refusal.answerId).toBe('favourite')
      expect(refusal.answerProb).toBeCloseTo(0.995, 12)
      // Other needs a little over 1%: its own 1%, and the least the new
      // answer's pool can be priced at.
      const needed = refusal.otherProbNeeded
      expect(needed).toBeCloseTo(fee === 25 ? 0.010148 : 0.012525, 6)
      expect(refusal.answerProbNeeded).toBeCloseTo(0.995 - (needed - 0.005), 12)
      // And that's where the add starts to go through.
      const above = withOtherAt(before, 'favourite', needed * 1.001)
      const below = withOtherAt(before, 'favourite', needed * 0.999)
      expect(prob(above.favourite)).toBeCloseTo(1 - needed * 1.001, 9)
      expect(sumBy(Object.values(above), prob)).toBeCloseTo(1, 12)
      const after = split(above, fee).pools!
      expect(brokenInvariants(above, after, fee)).toEqual([])
      expect(brokenPrices(above, after)).toEqual([])
      expect(prob(after.other)).toBeCloseTo(MIN_CPMM_PROB, 9)
      expect(split(below, fee).refusal?.cause).toBe('no-room')
    }
  })

  it('names the answer whose price leaves no room, with what it has to come down to', () => {
    // A favourite at 1 - 1e-8, priced by a sea of NO no fee could move: no
    // trade can take an answer past 99%, but sales and the other legs of
    // trades can. Its p has room to fall, to a price of 99.99%, which frees
    // 0.01%, and the new answer's pool, on Ṁ150 of NO beside little more
    // YES, can't be priced below 0.4%.
    const before: Pools = {
      a0: poolAt(1 - 1e-8, 0.44, 1.2),
      other: poolAt(1e-8, 0.5, 40),
    }
    const { pools, refusal } = split(before, 300)
    expect(pools).toBe(undefined)
    if (refusal?.cause !== 'no-room') throw new Error('Not for no room')
    expect(refusal.answerId).toBe('a0')
    expect(refusal.otherProb).toBeCloseTo(1e-8, 12)
    // The room it has to give grows as its price comes off 100%: at
    // 99.99995% it has the 0.4%.
    expect(refusal.otherProbNeeded).toBeCloseTo(4.55e-7, 8)
    expect(refusal.answerProbNeeded).toBeCloseTo(1 - 4.55e-7, 8)
    const above = withOtherAt(before, 'a0', refusal.otherProbNeeded * 1.01)
    const after = split(above, 300).pools!
    expect(brokenInvariants(above, after, 300)).toEqual([])
    expect(prob(after.new)).toBeGreaterThan(0.004)
    const below = withOtherAt(before, 'a0', refusal.otherProbNeeded * 0.99)
    expect(split(below, 300).refusal?.cause).toBe('no-room')
  })

  it('never refuses a market whose p are in band with Other at 2% or more', () => {
    // Other then has a new answer's price to give above its own 1%, whatever
    // the listed answers can give.
    const { rand, logUniform } = seeded(2)
    let checked = 0
    let belowOpeningPrice = 0
    for (let trial = 0; trial < 3000; trial++) {
      const n = 1 + Math.floor(rand() * 5)
      const room = rand() < 0.5 ? 0.02 + 0.03 * rand() : 0.02 + 0.97 * rand()
      const weights = Array.from({ length: n }, () => 0.05 + rand())
      const before: Pools = {}
      weights.forEach((weight, i) => {
        before[`a${i}`] = pinnedAt(
          ((1 - room) * weight) / sum(weights),
          rand() < 0.7 ? 0.01 : 0.99,
          logUniform(1, 1e7)
        )
      })
      const otherP = rand() < 0.5 ? 0.99 : 0.01 + 0.98 * rand()
      before.other = pinnedAt(room, otherP, logUniform(1, 1e9))
      for (const fee of feeTiers) {
        const { pools, refusal } = split(before, fee)
        if (!pools) throw new Error('Refused: ' + JSON.stringify(refusal))
        expect(brokenInvariants(before, pools, fee)).toEqual([])
        if (prob(pools.new) < newAnswerOpeningProb(room) * (1 - 1e-9))
          belowOpeningPrice++
        checked++
      }
    }
    expect(checked).toBe(12_000)
    // Where the listed answers can't give and Other's pool can't back it,
    // the new answer opens lower.
    expect(belowOpeningPrice).toBeGreaterThan(100)
  })

  it("refuses an Other whose pool can't be priced in band, and pools that aren't there", () => {
    // Other at 30% on a p of 0.995, outside the band: at 0.99 its pool prices
    // it at 17.6%, the fee's worth prices the new answer at 5%, and the
    // listed answer's price can't rise to take up the rest.
    const before: Pools = {
      a0: poolAt(0.7, 0.5, 3000),
      other: { pool: { YES: 46433, NO: 100 }, p: 0.995 },
    }
    expect(prob(before.other)).toBeCloseTo(0.3, 5)
    expect(split(before, 25)).toEqual({
      refusal: { cause: 'other-pool', otherProb: expect.closeTo(0.3, 12) },
    })
    // A fee that deepens both parts gives them room.
    const after = split(before, 10_000).pools!
    expect(brokenInvariants(before, after, 10_000)).toEqual([])
    expect(prob(after.new)).toBeCloseTo(0.15, 12)

    const pools = { cause: 'pools' }
    const sound = { a0: poolAt(0.7, 0.5, 3000), other: poolAt(0.3, 0.5, 100) }
    for (const fee of [NaN, Infinity])
      expect(split(sound, fee)).toEqual({ refusal: pools })
    for (const side of [0, -1, NaN, Infinity])
      for (const id of ['a0', 'other']) {
        const drained = {
          ...sound,
          [id]: { pool: { YES: 100, NO: side }, p: 0.5 },
        }
        expect(split(drained, 25)).toEqual({ refusal: pools })
      }
    for (const p of [0, 1, NaN])
      expect(split({ ...sound, a0: { pool: sound.a0.pool, p } }, 25)).toEqual({
        refusal: pools,
      })
  })

  it('never opens above its opening price, even where a listed p rounds its price away', () => {
    // A listed answer at 99.5% on a p a hair below 1, which no market holds:
    // adjacent doubles of p price it far apart, so it gives far more than
    // the new answer's 2% or nothing. The split before this change opened
    // the new answer at 2.9% on what it gave; this one doesn't open it above
    // 2%, here by refusing.
    const other = { YES: 250, NO: 100 }
    const before: Pools = {
      a0: { pool: { YES: 100, NO: 2.20934381900406e-12 }, p: 1 - 2 ** -53 },
      other: { pool: other, p: pForProbability(other, 0.005) },
    }
    expect(prob(before.a0)).toBeCloseTo(0.995, 9)
    const prior = splitBeforeThisChange(before, 'other', 'new', 25)!
    expect(prob(prior.new)).toBeGreaterThan(0.028)
    const { pools } = split(before, 25)
    expect(
      pools === undefined ||
        prob(pools.new) <= newAnswerOpeningProb(0.005) * (1 + 1e-12)
    ).toBe(true)
  })

  it("splits where Other's NO beyond its YES is below the rounding of the listed pool", () => {
    // A Ṁ100 market at 18% and 82% Other, after Ṁ99 of liquidity added to the
    // listed answer and drizzled in four draws: its pool is (130, 130), and
    // Other's sides differ by 2^-46, half an ulp of 130. That excess NO
    // folds into the listed answer as YES, which can't move by it, so the
    // fold moves nothing. It once refused the add as 'precision'. Every
    // outcome pays the fee more, but for that rounding of 130.
    const other = { YES: 49.99999999999999, NO: 50.00000000000001 }
    expect(other.NO - other.YES).toBe(2 ** -46)
    const before: Pools = {
      a0: { pool: { YES: 130, NO: 130 }, p: 0.18 },
      other: { pool: other, p: pForProbability(other, 0.82) },
    }
    const after = split(before, 25).pools!
    expect(brokenInvariants(before, after, 25)).toEqual([])
    for (const winner of ['a0', 'new', 'other'])
      expect(paysTheFee(before, after, winner, 25)).toBe(true)
    expect(prob(after.a0)).toBeCloseTo(0.18, 12)
    expect(prob(after.new)).toBeCloseTo(0.41, 12)
    expect(prob(after.other)).toBeCloseTo(0.41, 12)
  })

  it('refuses no market as precision for float noise between the sides of Other', () => {
    // Other with sides a few ulps apart, either way, beside listed pools of 1
    // to 1e9 at their prices, at every fee tier.
    const { rand, logUniform } = seeded(130)
    const ulp = (x: number) => 2 ** (Math.floor(Math.log2(x)) - 52)
    let states = 0
    let noHeavy = 0
    const refused: string[] = []
    for (let market = 0; market < 1500; market++) {
      const n = 1 + Math.floor(rand() * 3)
      const room = 0.02 + 0.96 * rand()
      const before: Pools = {}
      let left = 1 - room
      for (let i = 0; i < n; i++) {
        const q = i === n - 1 ? left : left * (0.1 + 0.8 * rand())
        left -= q
        const YES = logUniform(1, 1e9)
        const pool = { YES, NO: rand() < 0.5 ? YES : YES * logUniform(0.1, 10) }
        before[`a${i}`] = { pool, p: pForProbability(pool, q) }
      }
      const side = logUniform(1e-3, 1e9)
      const noise = () => Math.round((rand() - 0.5) * 8) * ulp(side)
      const pool = { YES: side + noise(), NO: side + noise() }
      before.other = { pool, p: pForProbability(pool, room) }
      if (Object.values(before).some(({ p }) => !(p >= 0.01 && p <= 0.99)))
        continue
      for (const fee of feeTiers) {
        states++
        if (pool.NO > pool.YES) noHeavy++
        const { refusal } = split(before, fee)
        if (refusal?.cause === 'precision')
          refused.push(`fee ${fee} ${JSON.stringify(before)}`)
      }
    }
    expect(states).toBeGreaterThan(5000)
    expect(noHeavy).toBeGreaterThan(1000)
    expect(refused).toEqual([])
  })

  it('keeps the fee where the fold shrinks a pool far deeper than it, and refuses pools too extreme to split', () => {
    // No market holds pools like these. Other's 25 NO beyond its YES folds
    // into a listed answer with a NO side of 1e18 beside 10 YES by shrinking
    // it, which leaves 1e18 as it was: 25 is below its rounding. Counting the
    // 25 as freed anyway paid either part of Other 50 more than before, and
    // not counting it paid that answer 36, the fee short. The fold puts the
    // 25 on the YES side, which holds it, and counts only NO that left the
    // pool: every outcome pays exactly the fee more.
    const withPrice = (YES: number, NO: number, q: number) => ({
      pool: { YES, NO },
      p: pForProbability({ YES, NO }, q),
    })
    for (const otherYes of [1, 3e10]) {
      const fold = {
        a0: withPrice(10, 1e18, 0.991),
        other: withPrice(otherYes, otherYes + 25, 0.009),
      }
      const after = split(fold, 25).pools!
      for (const winner of ['a0', 'new', 'other'])
        expect(paysTheFee(fold, after, winner, 25)).toBe(true)
      expect(brokenInvariants(fold, after, 25)).toEqual([])
    }
    // Both sides of the listed pool too large to move by 25: 25 is below
    // the rounding of its YES, as it would be in any split of these pools,
    // and every outcome pays the fee more to within that rounding.
    const neither = {
      a0: { pool: { YES: 1e18, NO: 3e18 }, p: 0.99 },
      other: withPrice(1, 26, 0.0034),
    }
    const rounded = split(neither, 25).pools!
    for (const winner of ['a0', 'new', 'other'])
      expect(paysTheFee(neither, rounded, winner, 25)).toBe(true)
    // Sides past 1e300, whose sums can overflow, are outside what it splits.
    const huge = {
      a0: { pool: { YES: 1e308, NO: 1e308 }, p: 0.5 },
      other: { pool: { YES: 5e307, NO: 1.5e308 }, p: 0.25 },
    }
    expect(split(huge, 25)).toEqual({ refusal: { cause: 'pools' } })
    // Subnormal sides, which a double holds with too few digits to price:
    // one of them read 25% where its pool says 22.6%.
    const u = Number.MIN_VALUE
    const tiny = {
      a0: { pool: { YES: 4 * u, NO: 7 * u }, p: 0.125 },
      a1: { pool: { YES: 1000, NO: 3878.048780487803 }, p: 0.5 },
      other: withPrice(250, 100, 0.005),
    }
    expect(split(tiny, 25)).toEqual({ refusal: { cause: 'pools' } })
  })
})

// An addable market opened at `answerProbs`, or with `listed` answers at an
// even split when they're left out.
const openAddable = (
  answerProbs: number[] | undefined,
  ante: number,
  listed: number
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

describe('addAnswerToCpmmMulti2Pools on markets as trading leaves them', () => {
  // Markets opened by creation and taken wherever its own functions take
  // them: a favourite bought to its 99% cap or ground past it (NO on it, YES
  // back to the cap, the NO sold), answers added one after another and sold
  // down, Other bought and sold, liquidity added to the market and to single
  // answers. Before each add, and now and then, `visit` sees the pools.
  const tradedMarkets = (
    seed: number,
    markets: number,
    visit: (before: Pools, fee: number) => void
  ) => {
    const { rand, logUniform } = seeded(seed)
    const quietly = <T>(run: () => T) => {
      // The sells log their searches.
      const log = jest.spyOn(console, 'log').mockImplementation(() => {})
      try {
        return run()
      } finally {
        log.mockRestore()
      }
    }
    for (let market = 0; market < markets; market++) {
      const ante = [100, 1000, 10_000][Math.floor(rand() * 3)]
      const listed = 1 + Math.floor(rand() * 4)
      const otherAt = 5 + Math.floor(rand() * 40)
      const weights = Array.from({ length: listed }, () => 0.2 + rand())
      const answerProbs = weights.map((w) =>
        Math.max(1, Math.round(((100 - otherAt) * w) / sum(weights)))
      )
      let answers: Answer[] = openAddable(
        sum(answerProbs) <= 99 ? answerProbs : undefined,
        ante,
        listed
      )
      let liquidity = ante
      let added = 0
      const take = (
        results: { answer?: { id: string }; cpmmState: { pool: object } }[],
        ownId: string
      ) => {
        const pools = new Map(
          results.map((r) => [
            r.answer?.id ?? ownId,
            r.cpmmState.pool as { YES: number; NO: number },
          ])
        )
        const next = answers.map((a) => {
          const pool = pools.get(a.id)
          return pool
            ? {
                ...a,
                poolYes: pool.YES,
                poolNo: pool.NO,
                prob: getCpmmProbability(pool, a.p),
              }
            : a
        })
        if (next.some((a) => isDrainedPool({ YES: a.poolYes, NO: a.poolNo })))
          return false
        answers = next
        return true
      }
      // Buys `amount` of `outcome` on answer i, and returns the shares.
      const buy = (i: number, outcome: 'YES' | 'NO', amount: number) => {
        try {
          const { newBetResult, otherBetResults } = quietly(() =>
            calculateCpmmMultiArbitrageBet(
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
          )
          const shares = sumBy(newBetResult.takers, 'shares')
          const traded = [newBetResult, ...otherBetResults]
          return shares > 0 && take(traded, answers[i].id) ? shares : 0
        } catch {
          // A trade the arbitrage can't price is refused, as placeBet does.
          return 0
        }
      }
      const sellNo = (i: number, shares: number) => {
        if (!(shares > 0)) return
        try {
          const { newBetResult, otherBetResults } = quietly(() =>
            calculateCpmmMultiArbitrageSellNo(
              answers,
              answers[i],
              shares,
              undefined,
              [],
              {},
              noFees,
              'cpmm-multi-2'
            )
          )
          take([newBetResult, ...otherBetResults], answers[i].id)
        } catch {
          // As above.
        }
      }
      const withPools = (pools: Pools) => (a: Answer) => {
        const { pool, p } = pools[a.id]
        return {
          ...a,
          poolYes: pool.YES,
          poolNo: pool.NO,
          p,
          prob: getCpmmProbability(pool, p),
        }
      }
      const addAnswer = () => {
        if (answers.length >= 40) return
        const fee = getAnswerCostFromLiquidity(liquidity, answers.length)
        const before = toPools(answers)
        visit(before, fee)
        const id = `n${added++}`
        const { pools } = addAnswerToCpmmMulti2Pools(before, 'other', id, fee)
        if (!pools) return
        const other = answers.find((a) => a.isOther)!
        answers = [
          ...answers.filter((a) => !a.isOther),
          { ...other, id, isOther: false },
          other,
        ].map(withPools(pools))
        liquidity += fee
      }
      const favourite = Math.floor(rand() * listed)
      const steps = 8 + Math.floor(rand() * 16)
      for (let step = 0; step < steps; step++) {
        const amount = logUniform(1, 3 * ante)
        const u = rand()
        if (u < 0.3) buy(favourite, 'YES', 50 * ante)
        else if (u < 0.45) {
          const shares = buy(favourite, 'NO', amount)
          buy(favourite, 'YES', 50 * ante)
          sellNo(favourite, shares)
        } else if (u < 0.75) {
          addAnswer()
          // The new answer sold down, and the favourite bought back up.
          if (rand() < 0.8) buy(answers.length - 2, 'NO', amount / 10)
          if (rand() < 0.8) buy(favourite, 'YES', 50 * ante)
        } else if (u < 0.85)
          buy(answers.length - 1, rand() < 0.7 ? 'NO' : 'YES', amount)
        else if (u < 0.92) {
          const pools = toPools(answers)
          if (canDeployCpmmMulti2Liquidity(pools)) {
            const subsidy = logUniform(10, 2 * ante)
            answers = answers.map(
              withPools(addCpmmMultiLiquidityAnswersSumToOneV2(pools, subsidy))
            )
            liquidity += subsidy
          }
        } else {
          const i = Math.floor(rand() * answers.length)
          const a = answers[i]
          const pool = { YES: a.poolYes, NO: a.poolNo }
          const price = getCpmmProbability(pool, a.p)
          // As the drizzle does: only an answer inside 1%-99% is deepened.
          if (price >= MIN_CPMM_PROB && price <= MAX_CPMM_PROB) {
            const { newPool, newP } = addCpmmLiquidity(pool, a.p, amount)
            answers = answers.map(
              withPools({
                ...toPools(answers),
                [a.id]: { pool: newPool, p: newP },
              })
            )
            liquidity += amount
          }
        }
        if (rand() < 0.2)
          visit(
            toPools(answers),
            getAnswerCostFromLiquidity(liquidity, answers.length)
          )
      }
    }
  }

  it('adds an answer to every one of them', () => {
    let states = 0
    let atFloor = 0
    let pastTheBand = 0
    const broken: string[] = []
    tradedMarkets(22, 60, (before, fee) => {
      states++
      const listed = listedIn(before)
      if (listed.some((id) => before[id].p <= MIN_CPMM_PROB * (1 + 1e-9)))
        atFloor++
      if (listed.some((id) => prob(before[id]) > MAX_CPMM_PROB + 1e-6))
        pastTheBand++
      // Trading leaves every p in band.
      for (const { p } of Object.values(before))
        if (!(p >= MIN_CPMM_PROB - 1e-12 && p <= MAX_CPMM_PROB + 1e-12))
          broken.push(`p out of band: ${p}`)
      const { pools, refusal } = split(before, fee)
      if (!pools) broken.push(`refused: ${JSON.stringify(refusal)}`)
      else
        broken.push(
          ...brokenInvariants(before, pools, fee),
          ...(before.other.pool.YES >= before.other.pool.NO
            ? brokenPrices(before, pools)
            : [])
        )
    })
    expect(broken).toEqual([])
    expect(states).toBeGreaterThan(400)
    // The states the search is for come up: p at the floor, and a favourite
    // past 99%. (The split before this change refused about one add in a
    // thousand on markets like these taken further, to 60 answers and more.)
    expect(atFloor).toBeGreaterThan(30)
    expect(pastTheBand).toBeGreaterThan(100)
  })
})
