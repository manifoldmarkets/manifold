import dynamic from 'next/dynamic'
import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'

import { ENV } from 'common/envs/constants'
import type { User } from 'common/user'
import { WELCOME_V3_ENABLED } from 'common/onboarding'
import { WEEK_MS } from 'common/util/time'
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useUser } from 'web/hooks/use-user'
import { setCachedReferralInfoForUser } from 'web/lib/firebase/users'
import { getWelcomeState, registerWelcome } from 'web/lib/util/signed-out-bet'

const WelcomeDialog = dynamic(() => import('./welcome-dialog'), { ssr: false })
const WelcomeTips = dynamic(() => import('./welcome-tips'), { ssr: false })
const implicitReferralPages = ['/', '/home', '/browse', '/feed']

export function Welcome({ hideSteps }: { hideSteps?: boolean }) {
  const user = useUser()
  const { pathname, query, isReady } = useRouter()
  // Finishing a genuine signup at a replay URL must not open a second modal.
  const signup = useRef<string>()
  if (user?.shouldShowWelcome) signup.current = user.id
  const replay =
    ENV === 'DEV' &&
    WELCOME_V3_ENABLED &&
    pathname === '/home' &&
    query.replay === '1' &&
    (query.guide === 'a' || query.guide === 'b') &&
    !!user &&
    user.id !== signup.current &&
    !user.shouldShowWelcome
  const onContractPage = pathname === '/[username]/[contractSlug]'
  // The market page already captures links together with their contract ID.
  useSaveReferral(onContractPage || replay ? undefined : user)
  const allowImplicit = implicitReferralPages.includes(pathname)

  // Report in on Page's first commit, before either bet modal can open.
  useEffect(() => {
    if (!hideSteps) return registerWelcome()
  }, [hideSteps])

  useEffect(() => {
    if (user && !user.shouldShowWelcome && !replay) {
      void setCachedReferralInfoForUser(user, { allowImplicit })
    }
  }, [user?.id, user?.shouldShowWelcome, allowImplicit, replay])

  if (!hideSteps && replay && user)
    return <DevReplay key={user.id + '-' + query.guide} user={user} />
  if (
    !hideSteps &&
    isReady &&
    WELCOME_V3_ENABLED &&
    user &&
    !user.shouldShowWelcome
  )
    return Date.now() - user.createdTime < WEEK_MS ? (
      <WelcomeTips key={user.id} />
    ) : null
  if (
    hideSteps ||
    !user?.shouldShowWelcome ||
    getWelcomeState(user.id).welcomeFinished
  )
    return null
  return (
    <WelcomeDialog
      key={user.id}
      user={user}
      pathname={pathname}
      onContractPage={onContractPage}
    />
  )
}

// Replay on the deployed dev Home with this account's actual feed, tickets
// and balance. Only the welcome writes are suppressed. A trade still counts.
function DevReplay({ user }: { user: User }) {
  const [state, setState] = useState<'welcome' | 'tips' | 'done'>('welcome')
  if (state === 'done') return null
  if (state === 'tips') return <WelcomeTips replay />
  return (
    <WelcomeDialog
      user={user}
      pathname="/home"
      onContractPage={false}
      onReplayFinish={(tips) => setState(tips ? 'tips' : 'done')}
    />
  )
}
