import { useEffect } from 'react'
import { useEvent } from './use-event'
import { onOwnTrade } from '../lib/own-trades'

// A trade's own broadcasts normally land within this time of its reply. A
// refresh read that starts later can't overlap them.
export const OWN_TRADE_SETTLE_MS = 1000

/** Calls refresh after the signed-in user trades on this market, once a read
 * can include the trade: OWN_TRADE_SETTLE_MS after its reply, plus
 * maxCachedAgeMs for a read that a cache can answer with an older copy.
 * refresh gets that time as notBefore. Trades close together refresh once,
 * after the last. A failed refresh is logged: live updates still arrive. */
export const useRefreshAfterOwnTrade = (
  contractId: string | undefined,
  maxCachedAgeMs: number,
  refresh: (notBefore: number) => Promise<void> | void
) => {
  const onTrade = useEvent(async (notBefore: number) => {
    try {
      await refresh(notBefore)
    } catch (error) {
      console.error(error)
    }
  })

  useEffect(() => {
    if (!contractId) return
    const delayMs = OWN_TRADE_SETTLE_MS + maxCachedAgeMs
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = onOwnTrade((trade) => {
      if (trade.contractId !== contractId) return
      clearTimeout(timer)
      timer = setTimeout(() => onTrade(trade.time + delayMs), delayMs)
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [contractId, maxCachedAgeMs])
}
