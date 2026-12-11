import { useEffect } from 'react'

import { reloadUser } from 'client-common/hooks/use-websocket-user'
import { OWN_TRADE_SETTLE_MS } from 'client-common/hooks/use-refresh-after-own-trade'
import { onOwnTrade } from 'client-common/lib/own-trades'

/** After a trade by the signed-in user, reads them again in full, in case the
 * trade's balance broadcast was missed. One reload runs at a time: trades
 * made while one waits or runs get exactly one more after it, so a steady
 * trader's reloads each land. Mount once, for the signed-in user. */
export const useRefreshBalanceAfterOwnTrade = (userId: string | undefined) => {
  useEffect(() => {
    if (!userId) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    let again = false
    const schedule = () => {
      if (timer !== undefined || running) {
        again = true
        return
      }
      timer = setTimeout(() => {
        timer = undefined
        running = true
        reloadUser(userId).finally(() => {
          running = false
          if (again && !disposed) {
            again = false
            schedule()
          }
        })
      }, OWN_TRADE_SETTLE_MS)
    }
    const unsubscribe = onOwnTrade(schedule)
    return () => {
      disposed = true
      unsubscribe()
      clearTimeout(timer)
    }
  }, [userId])
}
