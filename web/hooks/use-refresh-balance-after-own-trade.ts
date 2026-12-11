import { useEffect } from 'react'

import { reloadUser } from 'client-common/hooks/use-websocket-user'
import { OWN_TRADE_SETTLE_MS } from 'client-common/hooks/use-refresh-after-own-trade'
import { onOwnTrade } from 'client-common/lib/own-trades'

/** After a trade by the signed-in user, reads them again in full, in case the
 * trade's balance broadcast was missed. Trades made while a read waits are
 * covered by it or by one more read right after, so a steady trader isn't
 * held back. Mount once, for the signed-in user. */
export const useRefreshBalanceAfterOwnTrade = (userId: string | undefined) => {
  useEffect(() => {
    if (!userId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let again = false
    const schedule = () => {
      if (timer !== undefined) {
        again = true
        return
      }
      timer = setTimeout(() => {
        timer = undefined
        reloadUser(userId)
        if (again) {
          again = false
          schedule()
        }
      }, OWN_TRADE_SETTLE_MS)
    }
    const unsubscribe = onOwnTrade(schedule)
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [userId])
}
