import { LimitBet } from 'common/bet'

// Tells this client's live views that the signed-in user just traded on a
// market (see ownTradeContractId in common/api/own-trade), so they can read it
// again rather than rely only on the trade's broadcasts.
export type OwnTrade = {
  contractId: string
  // When the trade's reply arrived: the trade is committed by then.
  time: number
  // Bets the reply holds in full (see ownTradeBets), to show at once.
  bets?: LimitBet[]
}
type OwnTradeListener = (trade: OwnTrade) => void

const listeners = new Set<OwnTradeListener>()
// Per market, the user's last trade: a view mounted after it can still catch
// up with it.
const lastTrades = new Map<string, number>()

export const lastOwnTradeTime = (contractId: string) =>
  lastTrades.get(contractId)

export function onOwnTrade(listener: OwnTradeListener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// Long past any catch-up a view mounted later makes (see
// useRefreshAfterOwnTrade), and any read in flight.
const TRADE_MEMORY_MS = 10 * 60_000

export function notifyOwnTrade(contractId: string, bets?: LimitBet[]) {
  const trade = { contractId, time: Date.now(), bets }
  lastTrades.forEach((time, id) => {
    if (time < trade.time - TRADE_MEMORY_MS) lastTrades.delete(id)
  })
  lastTrades.set(contractId, trade.time)
  listeners.forEach((listener) => {
    try {
      listener(trade)
    } catch (error) {
      console.error(error)
    }
  })
}
