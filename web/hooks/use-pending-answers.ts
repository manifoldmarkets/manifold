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
  enabled: boolean,
  closeTime?: number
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
  // And when the close time changes: reopening a market after the scheduler
  // refunded its answers must not bring them back from the stale list.
  useEffect(() => {
    if (isPageVisible) refresh()
    return () => {
      latestRequest.current++
    }
  }, [identity, isPageVisible, refresh, closeTime])

  useApiSubscription({
    topics: [`contract/${contractId}/pending-answers`],
    onBroadcast: refresh,
    enabled: active,
  })

  const pendingAnswers =
    active && loaded?.identity === identity ? loaded.answers : NONE

  // Scheduled refunds don't broadcast. Only fetch once a refund is due.
  useEffect(() => {
    if (!pendingAnswers.length) return
    const nextRefund = pendingAnswers.reduce(
      (earliest, answer) => Math.min(earliest, answer.expiresTime),
      closeTime ?? Infinity
    )
    const timer = setInterval(() => {
      if (Date.now() >= nextRefund) refresh()
    }, 60_000)
    return () => clearInterval(timer)
  }, [pendingAnswers, closeTime, refresh])

  return { pendingAnswers, refresh }
}
