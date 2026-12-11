import { sortBy, uniq, uniqBy } from 'lodash'
import { Answer } from './answer'
import { isContractReadCurrent } from './api/own-trade'
import { Bet, LimitBet } from './bet'
import { Contract } from './contract'

// How a live view combines a read with the live updates (broadcasts) it has
// applied. Unchanged, each returns what's shown, so its consumers don't run
// again.

/** Whether an order moved between two copies of a bet: filled further, or
 * cancelled. Copies from a read and a broadcast differ in nothing else that's
 * shown. */
export const hasMoved = (shown: Bet, read: Bet) =>
  shown.amount !== read.amount ||
  shown.shares !== read.shares ||
  !!shown.isFilled !== !!read.isFilled ||
  !!shown.isCancelled !== !!read.isCancelled

/** The bets shown, with a read's bets added and its moved orders updated,
 * except bets a live update may have changed since the read (isNewerLive). */
export const mergeReadBets = <B extends Bet>(
  shown: B[],
  read: B[],
  isNewerLive: (id: string) => boolean
) => {
  const shownById = new Map(shown.map((bet) => [bet.id, bet]))
  const updates = read.filter((bet) => {
    if (isNewerLive(bet.id)) return false
    const current = shownById.get(bet.id)
    return !current || hasMoved(current, bet)
  })
  if (!updates.length) return shown
  return sortBy(uniqBy([...updates, ...shown], 'id'), 'createdTime')
}

export const isOpenOrder = (bet: LimitBet, now: number) =>
  !bet.isFilled && !bet.isCancelled && (!bet.expiresAt || bet.expiresAt > now)

/** The open orders to show after a read of them. An order a live update may
 * have changed since the read (isNewerLive) stays as shown, or gone if not
 * shown. Any other is as the read has it: gone if the read lacks it (filled,
 * cancelled or expired). */
export const reconcileOpenOrders = (
  shown: LimitBet[],
  read: LimitBet[],
  isNewerLive: (id: string) => boolean,
  now: number
) => {
  const shownById = new Map(shown.map((bet) => [bet.id, bet]))
  const readById = new Map(read.map((bet) => [bet.id, bet]))
  const ids = uniq([...shownById.keys(), ...readById.keys()])
  const open = ids.flatMap((id) => {
    const current = shownById.get(id)
    const fromRead = readById.get(id)
    const bet = isNewerLive(id)
      ? current
      : fromRead && current && !hasMoved(current, fromRead)
      ? current
      : fromRead
    return bet && isOpenOrder(bet, now) ? [bet] : []
  })
  const unchanged =
    open.length === shown.length &&
    open.every((bet) => shownById.get(bet.id) === bet)
  return unchanged ? shown : sortBy(open, 'createdTime')
}

type WithAnswers = { answers: Answer[] }
const hasAnswers = (contract: Contract): contract is Contract & WithAnswers =>
  'answers' in contract && Array.isArray(contract.answers)

/** What to show when a page's full load of a market lands. Older than the
 * market shown (a live update landed meanwhile), it keeps what's shown, but
 * adds the answers only the load has: a page can start with some of a
 * market's answers, and the full load is what completes them. A load of
 * another market replaces. */
export const keepNewerMarket = <C extends Contract>(loaded: C, shown: C): C => {
  if (loaded.id !== shown.id || isContractReadCurrent(loaded, shown))
    return loaded
  if (!hasAnswers(loaded) || !hasAnswers(shown)) return shown
  const shownById = new Map(shown.answers.map((answer) => [answer.id, answer]))
  if (loaded.answers.every((answer) => shownById.has(answer.id))) return shown
  const loadedIds = new Set(loaded.answers.map((answer) => answer.id))
  return {
    ...shown,
    answers: [
      ...loaded.answers.map((answer) => shownById.get(answer.id) ?? answer),
      ...shown.answers.filter((answer) => !loadedIds.has(answer.id)),
    ],
  }
}
