import { MIN_CPMM_PROB } from 'common/contract'
import { getCpmmProbability } from 'common/calculate-cpmm'
import type { Bet, Market, Answer } from './model'
import type { Quote } from './leaderboard'
import { upper } from './timeline'

const price = (v?: number): v is number =>
  v != null && Number.isFinite(v) && v >= 0 && v <= 1

// convertOtherAnswerShares writes grants first, then conversions for NO
// holders, each with its own Date.now(). They are one database transaction.
// With only YES holders there is no row at all for the smaller Other pool.
export function otherSplits(m: Market, bets: Bet[]) {
  const quotes: Quote[] = []
  const other = m.answers?.find((a) => a.isOther)
  if (!m.shouldAnswersSumToOne || !other) return { bets, quotes }
  const additions = m
    .answers!.filter(
      (a) =>
        !a.isOther && a.createdTime != null && a.createdTime > m.createdTime
    )
    .sort((a, b) => a.createdTime! - b.createdTime!)
  if (!additions.length) return { bets, quotes }
  const times = additions.map((a) => a.createdTime!)
  const splits = new Map<number, Map<string, number>>()
  const firstChanges = new Map<number, Map<string, Bet>>()
  const history: Bet[] = []
  const rows = bets.map((b) => {
    if (
      b.contractId !== m.id ||
      !b.answerId ||
      !b.userId ||
      !b.id ||
      (b.visibility && b.visibility !== 'public') ||
      !Number.isFinite(b.createdTime) ||
      !Number.isFinite(b.shares) ||
      !price(b.probAfter)
    )
      return b
    const index = upper(times, b.createdTime) - 1
    const transfer =
      b.isRedemption &&
      !b.isAutoRedemption &&
      !b.isRebalance &&
      b.amount === 0 &&
      b.probBefore === b.probAfter &&
      ((b.outcome === 'YES' && b.shares > 0) ||
        (b.outcome === 'NO' && b.shares < 0 && b.answerId === other.id))
    if (!transfer) {
      if (b.probBefore !== b.probAfter) {
        if (b.answerId === other.id) history.push(b)
        if (index >= 0) {
          const changes = firstChanges.get(index) ?? new Map<string, Bet>()
          const was = changes.get(b.answerId)
          if (!was || b.createdTime < was.createdTime)
            changes.set(b.answerId, b)
          firstChanges.set(index, changes)
        }
      }
      return b
    }
    if (index < 0) return b
    const observed = splits.get(index) ?? new Map<string, number>()
    observed.set(b.answerId, b.probAfter)
    splits.set(index, observed)
    return { ...b, createdTime: times[index] }
  })
  if (!splits.size) return { bets, quotes }
  history.sort((a, b) => a.createdTime - b.createdTime)
  let i = 0,
    previous: number | undefined
  for (const index of [...splits.keys()].sort((a, b) => a - b)) {
    const time = times[index]
    const observed = splits.get(index)!
    while (i < history.length && history[i].createdTime <= time)
      previous = history[i++].probAfter
    // A recorded price on Other always takes precedence.
    if (observed.has(other.id) || history[i - 1]?.createdTime === time) {
      previous = observed.get(other.id) ?? previous
      continue
    }
    const opening = observed.get(additions[index].id)
    if (!price(opening)) continue
    // The next change records the price just before that change. It can
    // only describe this split if no further answer has been added since.
    const firstPrice = (answer: Answer) => {
      const next = firstChanges.get(index)?.get(answer.id)
      if (next)
        return next.createdTime === time ? next.probAfter : next.probBefore
      if (index !== times.length - 1) return
      // Pool balances, unlike the public payout, still describe a quote
      // if the market has since resolved.
      if (answer.pool && price(answer.p))
        return getCpmmProbability(answer.pool, answer.p)
      if (!m.isResolved && !answer.resolution) return answer.probability
    }
    const recorded = firstPrice(other)
    // Between consecutive v2 splits, Other funds the opening down to 1%.
    // Below 1% it keeps its price (addAnswerToCpmmMulti2Pools).
    const after = price(recorded)
      ? recorded
      : m.mechanism === 'cpmm-multi-2' && price(previous)
      ? Math.max(Math.min(previous, MIN_CPMM_PROB), previous - opening)
      : undefined
    // If an older mechanism did not leave enough evidence, break the
    // series until its next observation rather than count Other twice.
    quotes.push({ id: other.id, time, price: after, split: true })
    // At the price floor some of the opening comes from listed answers.
    // They need their own observations, not a proportional approximation.
    if (
      price(previous) &&
      price(after) &&
      Math.abs(previous - after - opening) > 1e-8
    )
      for (const a of m.answers!) {
        if (
          a.isOther ||
          (a.createdTime ?? m.createdTime) >= time ||
          observed.has(a.id)
        )
          continue
        const value = firstPrice(a)
        quotes.push({
          id: a.id,
          time,
          price: price(value) ? value : undefined,
          split: true,
        })
      }
    previous = after
  }
  return { bets: rows, quotes }
}
