// Tells this client's live views that the signed-in user just traded on a
// market (see ownTradeContractId in common/api/own-trade), so they can read it
// again rather than rely only on the trade's broadcasts.
export type OwnTrade = {
  contractId: string
  // When the trade's reply arrived: the trade is committed by then.
  time: number
}
type OwnTradeListener = (trade: OwnTrade) => void

const listeners = new Set<OwnTradeListener>()

export function onOwnTrade(listener: OwnTradeListener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyOwnTrade(contractId: string) {
  const trade = { contractId, time: Date.now() }
  listeners.forEach((listener) => {
    try {
      listener(trade)
    } catch (error) {
      console.error(error)
    }
  })
}
