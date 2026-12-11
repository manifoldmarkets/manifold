import { isEqual, sortBy, uniq, uniqBy } from 'lodash'

import { Bet, LimitBet } from './bet'

// How a live view combines a read made after the user's own trade with what
// it shows. A cached read holds the state as of a moment no earlier than its
// start less the cache's age: its floor. Whatever is shown that was set before
// the floor is older than the read, so the read's copy replaces it. Whatever
// was set at or after it may be newer, so it stays. Unchanged, each function
// returns what's shown, so its consumers don't run again.

// How far a bet has got. An order only moves forward: it fills, then it's
// filled or cancelled. Other bets don't change after they're placed.
const progress = (bet: Bet) => [
  bet.isFilled || bet.isCancelled ? 1 : 0,
  bet.fills?.length ?? 0,
  Math.abs(bet.amount),
]

/** Whether a copy of a bet is further along than another copy of it, so
 * newer, whenever either was read. */
export const isFurther = (a: Bet, b: Bet) => {
  const [pa, pb] = [progress(a), progress(b)]
  for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i]
  return false
}

/** The bets shown, with a read's bets added and the fills and closes it
 * knows of taken (combineCopies). Each bet the read has also takes the copy a
 * live update left (liveCopy), e.g. a fill broadcast for an order whose
 * placement was missed, or that arrived before the order was shown. */
export const mergeReadBets = <B extends Bet>(
  shown: B[],
  read: B[],
  liveCopy: (id: string) => B | undefined
) => {
  const shownById = new Map(shown.map((bet) => [bet.id, bet]))
  const updates = read.flatMap((bet) => {
    const current = shownById.get(bet.id)
    if (!current) return [combineCopies(bet, liveCopy(bet.id))]
    const combined = combineCopies(
      combineCopies(current, bet),
      liveCopy(bet.id)
    )
    return combined === current ? [] : [combined]
  })
  if (!updates.length) return shown
  return sortBy(uniqBy([...updates, ...shown], 'id'), 'createdTime')
}

/** The bets in either list, once each, the first list's first: a bet in both
 * is its two copies combined (combineCopies), so an older copy in one list
 * can't take back what the other shows. */
export const unionCopies = <B extends Bet>(first: B[], second: B[]) => {
  const secondById = new Map(second.map((bet) => [bet.id, bet]))
  const firstIds = new Set(first.map((bet) => bet.id))
  return [
    ...first.map((bet) => combineCopies(bet, secondById.get(bet.id))),
    ...second.filter((bet) => !firstIds.has(bet.id)),
  ]
}

export const isOpenOrder = (bet: LimitBet, now: number) =>
  !bet.isFilled && !bet.isCancelled && (!bet.expiresAt || bet.expiresAt > now)

/** The open orders to show after a read of them, taken after any page load
 * that could be newer (see readAfterChanges).
 *
 * Copies of an order combine (combineCopies): the most fills, closed if any
 * copy is. One only the read has is new, unless a live update closed it. One
 * only shown is closed, since the read holds a later state, unless a live
 * update placed or changed it at or after the floor (liveSince): it may be
 * newer than the read. A read that may be cut short by its limit (complete
 * false) removes nothing. */
export const reconcileOpenOrders = (
  shown: LimitBet[],
  read: LimitBet[],
  liveSince: (id: string) => LimitBet | undefined,
  now: number,
  complete = true
) => {
  const shownById = new Map(shown.map((bet) => [bet.id, bet]))
  const readById = new Map(read.map((bet) => [bet.id, bet]))
  const ids = uniq([...shownById.keys(), ...readById.keys()])
  const open = ids.flatMap((id) => {
    const current = shownById.get(id)
    const fromRead = readById.get(id)
    const live = liveSince(id)
    const bet = current
      ? fromRead
        ? combineCopies(combineCopies(current, fromRead), live)
        : live
        ? combineCopies(current, live)
        : complete
        ? undefined
        : current
      : fromRead && combineCopies(fromRead, live)
    return bet && isOpenOrder(bet, now) ? [bet] : []
  })
  const unchanged =
    open.length === shown.length &&
    open.every((bet) => shownById.get(bet.id) === bet)
  return unchanged ? shown : sortBy(open, 'createdTime')
}

/** A cancelled order, from a cancel's reply and the other copies known: the
 * one shown and the one a live update left. The reply holds the order as read
 * before the cancel was queued, so a fill shown since then still happened.
 * The cancel stops fills: the copy with the most fills is the one cancelled,
 * whether or not the reply is marked cancelled. An order a copy shows filled
 * stays filled, and isn't marked cancelled: its last fill came before the
 * cancel (combineCopies). The reply alone can be marked both. */
export const asCancelled = <B extends Bet>(
  reply: B,
  ...others: (B | undefined)[]
): B => {
  const combined = others.reduce<B>(
    (most, other) => combineCopies(most, other),
    reply
  )
  if (combined.isFilled)
    return combined.isCancelled ? { ...combined, isCancelled: false } : combined
  return combined.isCancelled ? combined : { ...combined, isCancelled: true }
}

const asOpen = (bet: Bet): Bet => ({
  ...bet,
  isFilled: false,
  isCancelled: false,
})

/** One copy of a bet from two that may have arrived out of order: the one
 * with the most fills, closed if either is. A cancel's broadcast can hold the
 * order as read before the cancel was queued, with fewer fills than a copy
 * that arrived before it. Filled, it isn't cancelled: its last fill came
 * before the cancel. A single copy can be marked both (e.g. a read of an
 * order filled before its cancel ran). */
export const combineCopies = <B extends Bet>(copy: B, other?: B): B => {
  if (!other)
    return copy.isFilled && copy.isCancelled
      ? { ...copy, isCancelled: false }
      : copy
  const most = isFurther(asOpen(other), asOpen(copy)) ? other : copy
  const isFilled = !!(copy.isFilled || other.isFilled)
  const isCancelled = !isFilled && !!(copy.isCancelled || other.isCancelled)
  return !!most.isFilled === isFilled && !!most.isCancelled === isCancelled
    ? most
    : { ...most, isFilled, isCancelled }
}

/** When live updates (and page loads) set what a market view shows, so a read
 * can be placed against them field by field and answer by answer. */
export type MarketChanges = {
  // When the whole market shown was last replaced, e.g. by a page load.
  all: number
  // Top-level fields set by a live update.
  fields: Map<string, number>
  // Per answer, its fields set by a live update ('*': the whole answer).
  answers: Map<string, Map<string, number>>
  // Per answer, the values live updates set its fields to: kept for an
  // answer the view doesn't show, which a read can bring.
  answerValues?: Map<string, Record<string, unknown>>
}

export const noMarketChanges = (all: number): MarketChanges => ({
  all,
  fields: new Map(),
  answers: new Map(),
  answerValues: new Map(),
})

type Fields = Record<string, unknown>
type WithAnswers = { answers?: (Fields & { id: string })[] }

// The read's copy, with each field set at or after floor kept as shown.
const keepNewerFields = <T extends Fields>(
  read: T,
  shown: T,
  changes: Map<string, number> | undefined,
  floor: number,
  skip?: string
) => {
  let merged = read
  changes?.forEach((time, field) => {
    if (time < floor || field === skip || field === '*') return
    if (merged === read) merged = { ...read }
    if (field in shown) (merged as Fields)[field] = shown[field]
    else delete (merged as Fields)[field]
  })
  return merged
}

/** A market read after the user's own trade, merged with the market shown: a
 * field (of the market, or of an answer) a live update set at or after the
 * read's floor stays as shown, the rest is the read's. Undefined if the whole
 * market was replaced at or after the floor (a page load, which may be newer
 * in any field): read again later. Answers only shown (added live, or a page
 * with all answers read) are kept. An answer added live that the read holds
 * is the read's but for those fields: the read is no older than its
 * creation. */
export const mergeMarketRead = <C extends object>(
  shown: C,
  read: C,
  floor: number,
  changes: MarketChanges
): C | undefined => {
  if (changes.all >= floor) return undefined
  const shownFields = shown as unknown as Fields & WithAnswers
  const readFields = read as unknown as Fields & WithAnswers
  // A copy: the read's object isn't changed.
  const merged = {
    ...keepNewerFields(
      readFields,
      shownFields,
      changes.fields,
      floor,
      'answers'
    ),
  } as Fields & WithAnswers
  const answersSetLive = (changes.fields.get('answers') ?? -Infinity) >= floor
  if (answersSetLive) {
    merged.answers = shownFields.answers
  } else if (readFields.answers && shownFields.answers) {
    const shownById = new Map(shownFields.answers.map((a) => [a.id, a]))
    const readIds = new Set(readFields.answers.map((a) => a.id))
    const answers = readFields.answers.map((answer) => {
      const current = shownById.get(answer.id)
      const answerChanges = changes.answers.get(answer.id)
      if (!answerChanges) return answer
      // An answer the view didn't show (e.g. it missed its creation): the
      // fields a live update set at or after the floor take that update's
      // values.
      if (!current)
        return keepNewerFields(
          answer,
          { ...answer, ...changes.answerValues?.get(answer.id) },
          answerChanges,
          floor
        )
      return keepNewerFields(answer, current, answerChanges, floor)
    })
    const onlyShown = shownFields.answers.filter((a) => !readIds.has(a.id))
    merged.answers = [...answers, ...onlyShown]
  }
  return isEqual(merged, shown) ? shown : (merged as unknown as C)
}
