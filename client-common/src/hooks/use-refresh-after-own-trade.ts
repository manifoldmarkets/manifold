import { useEffect, useRef } from 'react'

import { liveNow } from 'common/util/fresh-read'
import { createTradeRefreshTimer } from 'common/util/own-trade-schedule'
import { useEvent } from './use-event'
import { useSafeLayoutEffect } from './use-safe-layout-effect'
import { lastOwnTradeTime, onOwnTrade } from '../lib/own-trades'

// A trade's own broadcasts normally land within this time of its reply. A
// refresh read that starts later can't overlap them.
export const OWN_TRADE_SETTLE_MS = 1000

// Whether a trade is one a view refreshes for: on its market, and a bet in
// reply to a comment if it lists only those.
const refreshesFor = (
  trade: { contractId: string; commentReply?: boolean },
  contractId: string,
  commentReply: boolean
) => trade.contractId === contractId && (!commentReply || !!trade.commentReply)

/** Calls refresh after the signed-in user trades on this market, once a read
 * can include the trade: OWN_TRADE_SETTLE_MS after its reply, plus
 * maxCachedAgeMs for a read that a cache can answer with an older copy.
 * refresh gets that time as notBefore. Trades made while a refresh waits
 * share one more (createTradeRefreshTimer): a trade can wait up to two delays
 * for its read. A view mounted before that time, after the trade, refreshes
 * too: its first read may be an older cached copy. A failed refresh is
 * logged: live updates still arrive. With commentReply, only bets made in
 * reply to a comment count (a list of those bets alone). refresh also gets
 * isCurrent: false once the view that made the call is hidden or has moved
 * to another market. A read made before a hide that lands after the view
 * shows again isn't applied: the view makes its own then (below). refresh
 * returns false if it dropped what it read as too old to place: the trade is
 * read once more, from then. */
export const useRefreshAfterOwnTrade = (
  contractId: string | undefined,
  maxCachedAgeMs: number,
  refresh: (
    notBefore: number,
    isCurrent: () => boolean
  ) => Promise<boolean | void> | boolean | void,
  commentReply = false
) => {
  const onTrade = useEvent(
    async (notBefore: number, isCurrent: () => boolean) => {
      try {
        return await refresh(notBefore, isCurrent)
      } catch (error) {
        console.error(error)
      }
    }
  )

  // What the view has refreshed for, kept while Suspense hides it (its
  // layout effects cleaned up, its state kept): its market, the latest trade
  // a refresh covered (one that landed while the view was shown, or the
  // trade its own first load on the market came after), and the latest trade
  // on the market not yet covered (scheduled, or made while it was hidden).
  const retained = useRef<{
    contractId: string
    covered: number
    pending: number
  }>()

  // While Suspense hides the view, its trades on the market are noted
  // (passive effects aren't cleaned up then): shown again, it refreshes for
  // them, however long it was hidden.
  useEffect(() => {
    if (!contractId) return
    return onOwnTrade((trade) => {
      const state = retained.current
      if (state?.contractId !== contractId) return
      if (!refreshesFor(trade, contractId, commentReply)) return
      state.pending = Math.max(state.pending, trade.time)
    })
  }, [contractId, commentReply])

  // In the commit that moves the view to another market (layout effect): a
  // timer due before passive effects run would call the refresh for the
  // market shown now.
  useSafeLayoutEffect(() => {
    if (!contractId) {
      // Not refreshing (e.g. disabled): shown again, the view loads anew.
      retained.current = undefined
      return
    }
    const delayMs = OWN_TRADE_SETTLE_MS + maxCachedAgeMs
    const firstOnMarket = retained.current?.contractId !== contractId
    if (firstOnMarket)
      retained.current = { contractId, covered: -Infinity, pending: -Infinity }
    const state = retained.current!
    let active = true
    const isCurrent = () => active
    const run = (tradeTime: number, notBefore: number, again = true) =>
      void onTrade(notBefore, isCurrent).then((applied) => {
        // A view hidden while it was out may have dropped what it read.
        if (!active) return
        if (applied === false) {
          if (again) run(tradeTime, liveNow(), false)
          return
        }
        state.covered = Math.max(state.covered, tradeTime)
      })
    const timer = createTradeRefreshTimer(
      delayMs,
      (notBefore) => run(notBefore - delayMs, notBefore),
      liveNow
    )
    const schedule = (tradeTime: number) => {
      state.pending = Math.max(state.pending, tradeTime)
      timer.schedule(tradeTime)
    }
    // The pending trade too: the trade history forgets a market after a
    // while (a view hidden that long).
    const lastTrade = Math.max(
      lastOwnTradeTime(contractId, commentReply) ?? -Infinity,
      state.pending
    )
    if (lastTrade > state.covered) {
      if (lastTrade + delayMs > liveNow()) schedule(lastTrade)
      // A view new on the market loads after the trade.
      else if (firstOnMarket) state.covered = lastTrade
      // Overdue for a view shown again with its state kept: its refresh was
      // cancelled, or may have been dropped, while it was hidden. Pending
      // until a read lands while the view shows. Read from now: one still out
      // from before the hide (shared by the views) may be too old to place
      // when it lands.
      else {
        state.pending = Math.max(state.pending, lastTrade)
        run(lastTrade, liveNow())
      }
    }
    const unsubscribe = onOwnTrade((trade) => {
      if (refreshesFor(trade, contractId, commentReply)) schedule(trade.time)
    })
    return () => {
      // Kept if Suspense hides the view (shown again, the effect runs again).
      active = false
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

/** Whether the view is mounted, kept while Suspense hides it (that cleans up
 * its layout effects, not its passive ones, and keeps its state): for an
 * ordinary load, which applies while the view is hidden, as on main. */
export const useIsAliveRef = () => {
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  return alive
}
