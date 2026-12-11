import { useEffect } from 'react'
import {
  applyLocalUserUpdate,
  trackUserChanges,
} from 'client-common/hooks/use-websocket-user'
import { useEvent } from 'client-common/hooks/use-event'
import { api } from 'web/lib/api/api'
import { onOwnTrade } from 'web/lib/api/own-trade-events'

// Reads that go through the CDN (e.g. markets-by-ids, cached for 1 second)
// can return a copy made just before the trade. Wait until any such copy has
// expired.
export const CDN_READ_DELAY_MS = 1500

/** Calls refresh after the signed-in user trades on this market, delayMs
 * after the trade's reply. Trades close together refresh once, after the
 * last. A failed refresh is logged; the websocket still delivers updates. */
export const useRefreshAfterOwnTrade = (
  contractId: string | undefined,
  delayMs: number,
  refresh: () => Promise<void> | void
) => {
  const onTrade = useEvent(async () => {
    try {
      await refresh()
    } catch (error) {
      console.error(error)
    }
  })

  useEffect(() => {
    if (!contractId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = onOwnTrade((tradedContractId) => {
      if (tradedContractId !== contractId) return
      clearTimeout(timer)
      timer = setTimeout(onTrade, delayMs)
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [contractId, delayMs])
}

/** After any trade by the signed-in user, reads their balance again and
 * applies it like a broadcast. A broadcast that lands during the read wins,
 * as it may be newer than the read. Mount once, for the signed-in user. */
export const useRefreshBalanceAfterOwnTrade = (userId: string | undefined) => {
  useEffect(() => {
    if (!userId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = onOwnTrade(() => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        refreshBalance(userId).catch(console.error)
      }, 0)
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [userId])
}

const refreshBalance = async (userId: string) => {
  const changes = trackUserChanges(userId)
  try {
    const user = await api('user/by-id/:id', { id: userId })
    if (user.id !== userId) return
    const { since } = changes
    applyLocalUserUpdate({
      id: userId,
      balance: since.balance ?? user.balance,
      cashBalance: since.cashBalance ?? user.cashBalance,
    })
  } finally {
    changes.stop()
  }
}
