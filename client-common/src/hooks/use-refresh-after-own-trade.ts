import { useEffect, useRef } from 'react'

import { liveNow } from 'common/util/fresh-read'
import { createTradeRefreshTimer } from 'common/util/own-trade-schedule'
import { useEvent } from './use-event'
import { useSafeLayoutEffect } from './use-safe-layout-effect'
import {
  lastForgottenOwnTradeTime,
  lastOwnTradeTime,
  onOwnTrade,
} from '../lib/own-trades'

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

  // What the view has refreshed for, kept while Suspense hides it (its
  // effects cleaned up, its state kept): its market, the latest trade a
  // refresh covered (one that landed while the view was shown, or the trade
  // its own first load on the market came after), the latest trade a
  // refresh was scheduled for, when it was hidden, and what a read must
  // cover once the view shows if a trade made while it was hidden has been
  // forgotten (see below).
  const retained = useRef<{
    contractId: string
    covered: number
    pending: number
    hiddenAt?: number
    recoverTo?: number
  }>()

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
    const hiddenAt = state.hiddenAt
    state.hiddenAt = undefined
    let active = true
    const run = (tradeTime: number, notBefore: number) =>
      void onTrade(notBefore).then(() => {
        // A view hidden while it was out may have dropped what it read.
        if (active) state.covered = Math.max(state.covered, tradeTime)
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
    // A trade on the market made while the view was hidden (unheard), that
    // the history has forgotten since: one read now covers it, and every
    // trade before now. Until a read covering that lands while the view is
    // shown, one is made each time it shows.
    const forgotten = lastForgottenOwnTradeTime(contractId, commentReply)
    if (
      hiddenAt !== undefined &&
      forgotten !== undefined &&
      forgotten > hiddenAt
    )
      state.recoverTo = Math.max(
        state.recoverTo ?? -Infinity,
        liveNow() - delayMs
      )
    const recovering =
      state.recoverTo !== undefined && state.covered < state.recoverTo
    if (recovering) {
      const now = liveNow()
      run(now - delayMs, now)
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
      // cancelled, or may have been dropped, while it was hidden. The read
      // for a forgotten trade, if one is made, covers it.
      else if (!recovering) run(lastTrade, lastTrade + delayMs)
    }
    const unsubscribe = onOwnTrade((trade) => {
      if (trade.contractId !== contractId) return
      if (commentReply && !trade.commentReply) return
      schedule(trade.time)
    })
    return () => {
      active = false
      // Kept if Suspense hides the view (shown again, the effect runs again).
      state.hiddenAt = liveNow()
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
