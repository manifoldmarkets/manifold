// Tells this client's live views that the signed-in user just traded on a
// market (see ownTradeContractId), so they can read it again rather than rely
// only on the websocket broadcast for the trade.
type OwnTradeListener = (contractId: string) => void

const listeners = new Set<OwnTradeListener>()

export function onOwnTrade(listener: OwnTradeListener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyOwnTrade(contractId: string) {
  listeners.forEach((listener) => {
    try {
      listener(contractId)
    } catch (error) {
      console.error(error)
    }
  })
}
