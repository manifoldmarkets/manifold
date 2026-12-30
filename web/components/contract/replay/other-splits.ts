import { MIN_CPMM_PROB } from 'common/contract'
import { getCpmmProbability, newAnswerOpeningProb } from 'common/calculate-cpmm'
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
  const earliest = new Map<string, Bet>()
  const firstChanges = new Map<number, Map<string, Bet>>()
  const history: Bet[] = []
  // V1 issues a batch of NO redemptions after creating the answer, before
  // granting shares. Only group the new answer's own zero-share batch,
  // never a normal arbitrage update accompanying a paid execution.
  const legacy = m.mechanism === 'cpmm-multi-1'
  const batches = new Map<number, Bet[]>()
  const executions = new Set<number>()
  const lastGrant = new Map<number, number>()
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
    if (legacy && index >= 0) {
      if (b.amount !== 0 && !b.isRedemption) executions.add(b.createdTime)
      if (
        b.isRedemption &&
        b.amount === 0 &&
        b.shares === 0 &&
        b.outcome === 'NO'
      ) {
        const group = batches.get(b.createdTime) ?? []
        group.push(b)
        batches.set(b.createdTime, group)
      }
    }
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
          const first = earliest.get(b.answerId)
          if (!first || b.createdTime < first.createdTime)
            earliest.set(b.answerId, b)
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
    lastGrant.set(index, Math.max(lastGrant.get(index) ?? 0, b.createdTime))
    const observed = splits.get(index) ?? new Map<string, number>()
    observed.set(b.answerId, b.probAfter)
    splits.set(index, observed)
    return { ...b, createdTime: times[index] }
  })
  const retimed = new Map<Bet, number>()
  if (legacy) {
    for (const [at, group] of batches) {
      const index = upper(times, at) - 1
      const time = times[index]
      if (executions.has(at) || at > (lastGrant.get(index) ?? Infinity))
        continue
      const added = group.find((b) => b.answerId === additions[index].id)
      if (
        !added ||
        firstChanges.get(index)?.get(added.answerId!) !== added ||
        !group.some((b) => b.answerId === other.id && b.userId === added.userId)
      )
        continue
      // Use all post-arbitrage prices together, including when there are
      // no Other holders and therefore no grants at all.
      for (const b of group) {
        if (b.userId !== added.userId) continue
        retimed.set(b, time)
        quotes.push({ id: b.answerId!, time, price: b.probAfter, split: true })
      }
      splits.delete(index)
    }
  } else if (m.mechanism === 'cpmm-multi-2') {
    // No account receives a transfer if nobody held Other. Creation still
    // changes the odds, even when there is no later trade on the new answer.
    for (const [i, a] of additions.entries()) {
      if (
        !splits.has(i) &&
        a.createdTime! > (other.createdTime ?? m.createdTime)
      )
        splits.set(i, new Map())
    }
  }
  // Pools still describe a quote after resolution, unlike a public payout.
  const poolPrice = (answer: Answer) => {
    if (answer.pool && price(answer.p))
      return getCpmmProbability(answer.pool, answer.p)
    if (!m.isResolved && !answer.resolution) return answer.probability
  }
  history.sort((a, b) => a.createdTime - b.createdTime)
  const missing = new Set<Answer>()
  let initialOther: { id: string; price: number } | undefined
  const initialListings = new Map<string, number>()
  // Listings before the first trade have no earlier Other row. Walk back
  // from the first recorded price. Above the floor, only Other funded each
  // new answer, so adding the two post-split prices exactly undoes it.
  if (m.mechanism === 'cpmm-multi-2') {
    const first = history[0]
    const firstListing = upper(times, other.createdTime ?? m.createdTime)
    let after = first ? first.probBefore : poolPrice(other)
    for (
      let j = (first ? upper(times, first.createdTime) : times.length) - 1;
      j >= firstListing;
      j--
    ) {
      if (!price(after) || after <= MIN_CPMM_PROB + 1e-8) break
      const added = additions[j]
      const opening =
        splits.get(j)?.get(added.id) ??
        earliest.get(added.id)?.probBefore ??
        poolPrice(added)
      if (!price(opening) || !price(after + opening)) break
      initialListings.set(added.id, opening)
      after += opening
      if (j === firstListing) initialOther = { id: other.id, price: after }
    }
  }
  let i = 0,
    previous: number | undefined = initialOther?.price
  for (const index of [...splits.keys()].sort((a, b) => a - b)) {
    const time = times[index]
    const observed = splits.get(index)!
    while (i < history.length && history[i].createdTime <= time)
      previous = history[i++].probAfter
    // A recorded price on Other always takes precedence.
    const observedOther =
      observed.get(other.id) ??
      (history[i - 1]?.createdTime === time ? previous : undefined)
    // The next change records the price just before that change. It can
    // only describe this split if no further answer has been added since.
    const firstPrice = (answer: Answer) => {
      const next = firstChanges.get(index)?.get(answer.id)
      if (next)
        return next.createdTime === time ? next.probAfter : next.probBefore
      if (index !== times.length - 1) return
      return poolPrice(answer)
    }
    const added = additions[index]
    for (const answer of missing) {
      const value = firstPrice(answer)
      if (!price(value)) continue
      quotes.push({ id: answer.id, time, price: value, split: true })
      missing.delete(answer)
    }
    let opening =
      observed.get(added.id) ??
      firstPrice(added) ??
      initialListings.get(added.id)
    if (!price(opening) && m.mechanism === 'cpmm-multi-2' && price(previous)) {
      // Further additions can only lower a listed price. If the first
      // observation still equals the solver's upper bound, the answer
      // necessarily opened there. Never assume the cap was affordable.
      const cap = newAnswerOpeningProb(previous)
      const later = earliest.get(added.id)?.probBefore ?? poolPrice(added)
      if (price(later) && Math.abs(later - cap) < 1e-8) opening = cap
    }
    if (!price(opening)) missing.add(added)
    if (!observed.has(added.id))
      quotes.push({
        id: added.id,
        time,
        price: price(opening) ? opening : undefined,
        split: true,
      })
    if (price(observedOther)) {
      previous = observedOther
      continue
    }
    const recorded = firstPrice(other)
    // Between consecutive v2 splits, Other funds the opening down to 1%.
    // Below 1% it keeps its price (addAnswerToCpmmMulti2Pools).
    const after = price(recorded)
      ? recorded
      : m.mechanism === 'cpmm-multi-2' && price(previous) && price(opening)
      ? Math.max(Math.min(previous, MIN_CPMM_PROB), previous - opening)
      : undefined
    // If an older mechanism did not leave enough evidence, break the
    // series until its next observation rather than count Other twice.
    quotes.push({ id: other.id, time, price: after, split: true })
    // At the price floor some of the opening comes from listed answers.
    // They need their own observations, not a proportional approximation.
    if (
      (price(previous) &&
        price(after) &&
        price(opening) &&
        Math.abs(previous - after - opening) > 1e-8) ||
      (!price(previous) && price(after) && after <= MIN_CPMM_PROB)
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
  return {
    initialOther,
    bets: retimed.size
      ? rows.map((b) => {
          const time = retimed.get(b)
          return time == null ? b : { ...b, createdTime: time }
        })
      : rows,
    quotes,
  }
}
