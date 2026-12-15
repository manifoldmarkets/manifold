import { useEffect, useMemo, useRef, useState } from 'react'

import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useEvent } from 'client-common/hooks/use-event'
import { PendingAnswer } from 'common/pending-answer'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { api } from 'web/lib/api/api'

const NONE: PendingAnswer[] = []

// The answers awaiting approval on a market that this user may see: all of
// them for its creator or a mod, otherwise their own. The websocket says only
// that the market's pending answers changed, never what they are (anyone can
// listen), so every change is a fetch.
export const usePendingAnswers = (
  contractId: string,
  userId: string | undefined,
  enabled: boolean
) => {
  // A new identity gets a fresh object, even if we later switch back. Never
  // render another viewer's rows while the replacement request is in flight.
  const identity = useMemo(
    () => ({ contractId, userId, enabled }),
    [contractId, userId, enabled]
  )
  const [loaded, setLoaded] = useState<{
    identity: typeof identity
    answers: PendingAnswer[]
  }>()
  const active = enabled && !!userId
  // Each request's number; an older one that lands late is dropped.
  const latestRequest = useRef(0)
  const refresh = useEvent(async () => {
    if (!active) return
    const request = ++latestRequest.current
    try {
      const latest = await api('get-pending-answers', { contractId })
      if (request === latestRequest.current)
        setLoaded({ identity, answers: latest })
    } catch (e) {
      console.error('Failed to load pending answers', e)
    }
  })

  // Again whenever the page comes back into view: a change announced while
  // the socket was down would otherwise be missed.
  const isPageVisible = useIsPageVisible()
  useEffect(() => {
    if (isPageVisible) refresh()
    return () => {
      latestRequest.current++
    }
  }, [identity, isPageVisible, refresh])

  useApiSubscription({
    topics: [`contract/${contractId}/pending-answers`],
    onBroadcast: refresh,
    enabled: active,
  })

  return {
    pendingAnswers:
      active && loaded?.identity === identity ? loaded.answers : NONE,
    refresh,
  }
}
