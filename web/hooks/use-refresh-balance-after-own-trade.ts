import { useEffect } from 'react'

import { User } from 'common/user'
import {
  applyLocalUserUpdate,
  trackUserChanges,
} from 'client-common/hooks/use-websocket-user'
import { OWN_TRADE_SETTLE_MS } from 'client-common/hooks/use-refresh-after-own-trade'
import { onOwnTrade } from 'client-common/lib/own-trades'
import { api } from 'web/lib/api/api'

/** After a trade by the signed-in user, reads their balance again and applies
 * it like a broadcast, in case the trade's broadcast was missed. Mount once,
 * for the signed-in user. */
export const useRefreshBalanceAfterOwnTrade = (userId: string | undefined) => {
  useEffect(() => {
    if (!userId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = onOwnTrade(() => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        refreshBalance(userId).catch(console.error)
      }, OWN_TRADE_SETTLE_MS)
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [userId])
}

// Reads that overlapped a balance change, and so were read again, before the
// refresh gives up: changes keep arriving, and they're current.
const MAX_OVERLAPPED_READS = 3

// Per user, the refresh running, and whether a later trade needs a new read.
const refreshes = new Map<string, { again: boolean }>()

// One refresh per user at a time, so an older read can't land after a newer
// one. A read is repeated if a trade came after it started, or if a balance
// change (a broadcast, a local update or a full read of the user) landed while
// it was in flight: that change may be newer than the read, or older.
const refreshBalance = async (userId: string) => {
  const running = refreshes.get(userId)
  if (running) {
    running.again = true
    return
  }
  const refresh = { again: false }
  refreshes.set(userId, refresh)
  try {
    let overlapped = 0
    while (overlapped < MAX_OVERLAPPED_READS) {
      refresh.again = false
      const changes = trackUserChanges(userId)
      let user: User
      try {
        user = await api('user/by-id/:id', { id: userId })
      } finally {
        changes.stop()
      }
      if (refresh.again) continue
      if (user.id !== userId) return
      const balanceChanged =
        changes.reloaded ||
        changes.updates.some(
          (update) =>
            update.balance !== undefined || update.cashBalance !== undefined
        )
      if (balanceChanged) {
        overlapped++
        continue
      }
      applyLocalUserUpdate({
        id: userId,
        balance: user.balance,
        cashBalance: user.cashBalance,
      })
      return
    }
  } finally {
    refreshes.delete(userId)
  }
}
