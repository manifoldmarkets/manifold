import { useRef } from 'react'

import { liveNow } from 'common/util/fresh-read'
import { createTradeRefreshTimer } from 'common/util/own-trade-schedule'
import { useEvent } from './use-event'
import { useSafeLayoutEffect } from './use-safe-layout-effect'
import { lastOwnTradeTime, onOwnTrade } from '../lib/own-trades'

// A trade's own broadcasts normally land within this time of its reply. A
// refresh read that starts later can't overlap them.
export const OWN_TRADE_SETTLE_MS = 1000

/** Calls refresh after the signed-in user trades on this market, once a read
 * can include the trade: OWN_TRADE_SETTLE_MS after its reply, plus
 * maxCachedAgeMs for a read that a cache can answer with an older copy.
 * refresh gets that time as notBefore. Trades made while a refresh waits
 * share one more (createTradeRefreshTimer): a trade can wait up to two delays
 * for its read. A view mounted before that time, after the trade, refreshes
 * too: its first read may be an older cached copy. A failed refresh is
 * logged: live updates still arrive. With commentReply, only bets made in
 * reply to a comment count (a list of those bets alone). */
export const useRefreshAfterOwnTrade = (
  contractId: string | undefined,
  maxCachedAgeMs: number,
  refresh: (notBefore: number) => Promise<void> | void,
  commentReply = false
) => {
  const onTrade = useEvent(async (notBefore: number) => {
    try {
      await refresh(notBefore)
    } catch (error) {
      console.error(error)
    }
  })

  // The market of this view and its latest trade a refresh has run for (or
  // that the view's own first load on the market came after).
  const covered = useRef<{ contractId: string; time: number }>()

  // In the commit that moves the view to another market (layout effect): a
  // timer due before passive effects run would call the refresh for the
  // market shown now.
  useSafeLayoutEffect(() => {
    if (!contractId) return
    const delayMs = OWN_TRADE_SETTLE_MS + maxCachedAgeMs
    const cover = (time: number) => {
      const was = covered.current
      covered.current = {
        contractId,
        time: was?.contractId === contractId ? Math.max(was.time, time) : time,
      }
    }
    const timer = createTradeRefreshTimer(
      delayMs,
      (notBefore) => {
        cover(notBefore - delayMs)
        void onTrade(notBefore)
      },
      liveNow
    )
    const was = covered.current
    const firstOnMarket = was?.contractId !== contractId
    if (firstOnMarket) covered.current = { contractId, time: -Infinity }
    const lastTrade = lastOwnTradeTime(contractId, commentReply)
    if (lastTrade !== undefined && lastTrade > covered.current!.time) {
      if (lastTrade + delayMs > liveNow()) timer.schedule(lastTrade)
      else {
        cover(lastTrade)
        // Overdue for a view whose effects ran again with its state kept
        // (e.g. Suspense hid and showed it): its refresh was cancelled
        // meanwhile. A view new on the market loads after the trade.
        if (!firstOnMarket) void onTrade(lastTrade + delayMs)
      }
    }
    const unsubscribe = onOwnTrade((trade) => {
      if (trade.contractId !== contractId) return
      if (commentReply && !trade.commentReply) return
      timer.schedule(trade.time)
    })
    return () => {
      unsubscribe()
      timer.dispose()
    }
  }, [contractId, maxCachedAgeMs, commentReply])
}

/** The value as last committed, for a refresh that lands later to check what
 * the view shows: a render React throws away or hasn't committed yet (e.g. one
 * that suspended) doesn't change it, as it doesn't change where the view's
 * state setters write. Set in the same commit as those. */
export const useCommittedRef = <T>(value: T) => {
  const ref = useRef(value)
  useSafeLayoutEffect(() => {
    ref.current = value
  })
  return ref
}

/** Whether the view is mounted, for a refresh landing after it unmounts: its
 * state setter can still write the state it persists (React can run an
 * update at once), which a later mount restores. Cleared in the same commit
 * that unmounts the view. */
export const useIsMountedRef = () => {
  const mounted = useRef(false)
  useSafeLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}
