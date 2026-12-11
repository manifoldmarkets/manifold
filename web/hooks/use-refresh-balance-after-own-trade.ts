import { useEffect } from 'react'

import { createSerialReloader } from 'common/util/own-trade-schedule'
import { reloadUser } from 'client-common/hooks/use-websocket-user'
import { OWN_TRADE_SETTLE_MS } from 'client-common/hooks/use-refresh-after-own-trade'
import { onOwnTrade } from 'client-common/lib/own-trades'

/** After a trade by the signed-in user, reads them again in full, in case the
 * trade's balance broadcast was missed. One reload runs at a time
 * (createSerialReloader). Mount once, for the signed-in user. */
export const useRefreshBalanceAfterOwnTrade = (userId: string | undefined) => {
  useEffect(() => {
    if (!userId) return
    const reloader = createSerialReloader(OWN_TRADE_SETTLE_MS, () =>
      reloadUser(userId)
    )
    const unsubscribe = onOwnTrade(reloader.schedule)
    return () => {
      unsubscribe()
      reloader.dispose()
    }
  }, [userId])
}
