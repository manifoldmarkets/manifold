import { sortBy, uniq, uniqBy } from 'lodash'
import { Bet, LimitBet } from './bet'

// How a live view of bets combines a read with the live updates (broadcasts)
// it has applied, bet by bet. Unchanged, each returns what's shown, so its
// consumers don't run again.

/** For a bet, the copy a live update left if that update may be newer than
 * the read being merged (else undefined). */
export type LiveCopy<B extends Bet> = (id: string) => B | undefined

/** Whether an order moved between two copies of a bet: filled further, or
 * cancelled. Copies from a read and a broadcast differ in nothing else that's
 * shown. */
export const hasMoved = (shown: Bet, read: Bet) =>
  shown.amount !== read.amount ||
  shown.shares !== read.shares ||
  !!shown.isFilled !== !!read.isFilled ||
  !!shown.isCancelled !== !!read.isCancelled

/** The bets shown, with a read's bets added and its moved orders updated. A
 * bet a live update may have changed since the read keeps that update's copy:
 * the one shown, or, if it isn't shown (e.g. a fill of an order whose
 * placement was missed), the copy the update carried. */
export const mergeReadBets = <B extends Bet>(
  shown: B[],
  read: B[],
  liveCopy: LiveCopy<B>
) => {
  const shownById = new Map(shown.map((bet) => [bet.id, bet]))
  const updates = read.flatMap((bet) => {
    const current = shownById.get(bet.id)
    const live = liveCopy(bet.id)
    if (live) return current ? [] : [live]
    return !current || hasMoved(current, bet) ? [bet] : []
  })
  if (!updates.length) return shown
  return sortBy(uniqBy([...updates, ...shown], 'id'), 'createdTime')
}

export const isOpenOrder = (bet: LimitBet, now: number) =>
  !bet.isFilled && !bet.isCancelled && (!bet.expiresAt || bet.expiresAt > now)

/** The open orders to show after a read of them. An order a live update may
 * have changed since the read keeps that update's copy (the one shown, or the
 * one it carried); any other is as the read has it, gone if the read lacks it
 * (filled, cancelled or expired). */
export const reconcileOpenOrders = (
  shown: LimitBet[],
  read: LimitBet[],
  liveCopy: LiveCopy<LimitBet>,
  now: number
) => {
  const shownById = new Map(shown.map((bet) => [bet.id, bet]))
  const readById = new Map(read.map((bet) => [bet.id, bet]))
  const ids = uniq([...shownById.keys(), ...readById.keys()])
  const open = ids.flatMap((id) => {
    const current = shownById.get(id)
    const fromRead = readById.get(id)
    const live = liveCopy(id)
    const bet = live
      ? current ?? live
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

const fillCount = (bet: Bet) =>
  'fills' in bet && Array.isArray(bet.fills) ? bet.fills.length : 0

/** A cancelled order, from a cancel's reply and the copy shown. Either can be
 * the older: the reply can hold the order as read before a fill that landed
 * meanwhile. Fills only add up, so the copy with more of them is the newer. */
export const asCancelled = <B extends Bet>(
  reply: B,
  shown: B | undefined
): B => {
  const newer = shown && fillCount(shown) >= fillCount(reply) ? shown : reply
  return { ...newer, isCancelled: true }
}
