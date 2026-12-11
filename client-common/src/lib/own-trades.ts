import { LimitBet } from 'common/bet'
import { liveNow } from 'common/util/fresh-read'

// Tells this client's live views that the signed-in user just traded on a
// market (see ownTradeContractId in common/api/own-trade), so they can read it
// again rather than rely only on the trade's broadcasts.
export type OwnTrade = {
  contractId: string
  // When the trade's reply arrived (liveNow): the trade is committed by then.
  time: number
  // Bets the reply holds in full (see ownTradeBets), to show at once.
  bets?: LimitBet[]
  // A bet made in reply to a comment (see isCommentReplyTrade).
  commentReply?: boolean
}
type OwnTradeListener = (trade: OwnTrade) => void

const listeners = new Set<OwnTradeListener>()
// Per market, the user's last trade: a view mounted after it can still catch
// up with it.
const lastTrades = new Map<string, number>()
// Per market, the user's last bet in reply to a comment.
const lastCommentReplies = new Map<string, number>()
// Per market, the latest of each kind the history has forgotten (see
// notifyOwnTrade), kept however long ago.
const forgottenTrades = new Map<string, number>()
const forgottenCommentReplies = new Map<string, number>()

export const lastOwnTradeTime = (contractId: string, commentReply = false) =>
  (commentReply ? lastCommentReplies : lastTrades).get(contractId)

/** The latest trade (or bet in reply to a comment) on a market that the
 * history has since forgotten, if any. */
export const lastForgottenOwnTradeTime = (
  contractId: string,
  commentReply = false
) => (commentReply ? forgottenCommentReplies : forgottenTrades).get(contractId)

export function onOwnTrade(listener: OwnTradeListener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// Long past any catch-up a view mounted later makes (see
// useRefreshAfterOwnTrade), and any read in flight.
const TRADE_MEMORY_MS = 10 * 60_000

export function notifyOwnTrade(
  contractId: string,
  bets?: LimitBet[],
  commentReply = false
) {
  const trade = { contractId, time: liveNow(), bets, commentReply }
  // A market's trades are forgotten only here, when the user trades again.
  for (const [times, forgotten] of [
    [lastTrades, forgottenTrades],
    [lastCommentReplies, forgottenCommentReplies],
  ] as const)
    times.forEach((time, id) => {
      if (time >= trade.time - TRADE_MEMORY_MS) return
      times.delete(id)
      forgotten.set(id, Math.max(forgotten.get(id) ?? -Infinity, time))
    })
  lastTrades.set(contractId, trade.time)
  if (commentReply) lastCommentReplies.set(contractId, trade.time)
  listeners.forEach((listener) => {
    try {
      listener(trade)
    } catch (error) {
      console.error(error)
    }
  })
}
