import { useRouter } from 'next/router'
import { useEffect } from 'react'
import { WELCOME_EXPERIMENT, welcomeReturnDay } from 'common/onboarding'
import { isABTestAssignmentCurrent } from 'web/hooks/use-ab-test'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { useIsAuthorized, useUser, usePrivateUser } from 'web/hooks/use-user'
import { track } from 'web/lib/service/analytics'
import { ENV } from 'common/envs/constants'

const sent = new Set<string>()

// A visible navigation or foreground visit, never a timer in an idle tab.
// Keep measuring after signup and after enrollment is switched off. The
// report selects accounts in the launch window and deduplicates devices.
export function WelcomeReturnTracker() {
  const user = useUser()
  const account = usePrivateUser()
  const authorized = useIsAuthorized()
  const visible = useIsPageVisible()
  const { asPath, isReady, query } = useRouter()
  const replay = ENV === 'DEV' && !!(query.replay || query.explainer)
  const assignment = account?.welcomeGuide
  useEffect(() => {
    if (
      !authorized ||
      !visible ||
      document.hidden ||
      !isReady ||
      replay ||
      !user ||
      account?.id !== user.id ||
      assignment?.experiment !== WELCOME_EXPERIMENT ||
      !isABTestAssignmentCurrent('user:' + user.id)
    )
      return
    const day = welcomeReturnDay(user.createdTime, Date.now())
    if (!day) return
    const key = user.id + '-' + day
    if (sent.has(key)) return
    sent.add(key)
    void track('welcome guide return', { ...assignment, day })
      .then((stored) => {
        if (!stored) sent.delete(key)
      })
      .catch(() => sent.delete(key))
  }, [
    authorized,
    visible,
    isReady,
    asPath,
    replay,
    user?.id,
    user?.createdTime,
    account?.id,
    assignment?.experiment,
    assignment?.variant,
  ])
  return null
}
