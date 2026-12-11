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
// The user's last trade on any market, kept however long ago.
let lastTradeAnywhere = -Infinity

export const lastOwnTradeTime = (contractId: string, commentReply = false) =>
  (commentReply ? lastCommentReplies : lastTrades).get(contractId)

/** When the user last traded on any market (-Infinity if not yet). */
export const lastOwnTradeTimeAnywhere = () => lastTradeAnywhere

export function onOwnTrade(listener: OwnTradeListener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// Long past any catch-up a view mounted later makes (see
// useRefreshAfterOwnTrade), and any read in flight.
export const TRADE_MEMORY_MS = 10 * 60_000

export function notifyOwnTrade(
  contractId: string,
  bets?: LimitBet[],
  commentReply = false
) {
  const trade = { contractId, time: liveNow(), bets, commentReply }
  for (const times of [lastTrades, lastCommentReplies])
    times.forEach((time, id) => {
      if (time < trade.time - TRADE_MEMORY_MS) times.delete(id)
    })
  lastTrades.set(contractId, trade.time)
  lastTradeAnywhere = trade.time
  if (commentReply) lastCommentReplies.set(contractId, trade.time)
  listeners.forEach((listener) => {
    try {
      listener(trade)
    } catch (error) {
      console.error(error)
    }
  })
}
