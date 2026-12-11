import { useEffect } from 'react'

import { useEvent } from './use-event'
import { lastOwnTradeTime, onOwnTrade } from '../lib/own-trades'

// A trade's own broadcasts normally land within this time of its reply. A
// refresh read that starts later can't overlap them.
export const OWN_TRADE_SETTLE_MS = 1000

/** Calls refresh after the signed-in user trades on this market, once a read
 * can include the trade: OWN_TRADE_SETTLE_MS after its reply, plus
 * maxCachedAgeMs for a read that a cache can answer with an older copy.
 * refresh gets that time as notBefore. A trade made while a refresh waits is
 * refreshed for once that one has run, so a steady trader still sees each
 * refresh on time. A view mounted before that time, after the trade,
 * refreshes too: its first read may be an older cached copy. A failed refresh
 * is logged: live updates still arrive. */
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
    // The latest trade not yet refreshed for.
    let next: number | undefined
    const schedule = (tradeTime: number) => {
      next = Math.max(next ?? tradeTime, tradeTime)
      if (timer !== undefined) return
      const notBefore = next + delayMs
      next = undefined
      timer = setTimeout(() => {
        timer = undefined
        void onTrade(notBefore)
        if (next !== undefined) schedule(next)
      }, Math.max(0, notBefore - Date.now()))
    }
    const lastTrade = lastOwnTradeTime(contractId)
    if (lastTrade !== undefined && lastTrade + delayMs > Date.now())
      schedule(lastTrade)
    const unsubscribe = onOwnTrade((trade) => {
      if (trade.contractId === contractId) schedule(trade.time)
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [contractId, maxCachedAgeMs])
}
