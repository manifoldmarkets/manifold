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
import { beginTipsReplay, isTipsReplayRequest, tipsReplay } from './tips-replay'

const WelcomeDialog = dynamic(() => import('./welcome-dialog'), { ssr: false })
const WelcomeTips = dynamic(() => import('./welcome-tips'), { ssr: false })
const Preview = dynamic(() => import('./explainer-preview'), { ssr: false })
const implicitReferralPages = ['/', '/home', '/browse', '/feed']

export function Welcome({ hideSteps }: { hideSteps?: boolean }) {
  const user = useUser()
  const { pathname, query, isReady } = useRouter()
  // Finishing a genuine signup at a replay URL must not open a second modal.
  const signup = useRef<string>()
  if (user?.shouldShowWelcome) signup.current = user.id
  const browseReplay =
    pathname === '/browse' &&
    (query.replay === '1' || (query.intro === '1' && query.explainer === '12'))
  const replay =
    ENV === 'DEV' &&
    WELCOME_V3_ENABLED &&
    (browseReplay ||
      (pathname === '/home' && query.replay === '1' && !!user)) &&
    (query.guide === 'a' || query.guide === 'b') &&
    (!user || (user.id !== signup.current && !user.shouldShowWelcome))
  const preview =
    process.env.NODE_ENV === 'development' &&
    ENV === 'DEV' &&
    WELCOME_V3_ENABLED &&
    !hideSteps &&
    !user?.shouldShowWelcome &&
    pathname === '/browse' &&
    typeof query.explainer === 'string' &&
    /^(?:[1-9]|1[0-3])$/.test(query.explainer)
  const onContractPage = pathname === '/[username]/[contractSlug]'
  const tipsOnly =
    isTipsReplayRequest(query) && (pathname === '/browse' || onContractPage)
  const touring =
    WELCOME_V3_ENABLED &&
    user !== undefined &&
    (!user || (user.id !== signup.current && !user.shouldShowWelcome)) &&
    (tipsOnly || !!tipsReplay(user?.id ?? null))
  // The market page already captures links together with their contract ID.
  useSaveReferral(
    onContractPage || replay || touring || preview ? undefined : user
  )
  const allowImplicit = implicitReferralPages.includes(pathname)

  // Report in on Page's first commit, before either bet modal can open.
  useEffect(() => {
    if (!hideSteps) return registerWelcome()
  }, [hideSteps])

  useEffect(() => {
    if (user && !user.shouldShowWelcome && !replay && !touring && !preview) {
      void setCachedReferralInfoForUser(user, { allowImplicit })
    }
  }, [
    user?.id,
    user?.shouldShowWelcome,
    allowImplicit,
    replay,
    touring,
    preview,
  ])

  if (preview && !replay) {
    return (
      <Preview
        key={Number(query.explainer)}
        variant={Number(query.explainer)}
      />
    )
  }
  if (!hideSteps && (replay || touring)) {
    if (!isReady || user === undefined) return null
    return (
      <DevReplay
        key={String(user?.id) + '-' + query.guide}
        tipsOnly={touring}
        user={user ?? undefined}
        pathname={pathname}
      />
    )
  }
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

// Dev replay works on Browse and on signed-in Home. It skips welcome
// writes and onboarding analytics. Confirmed trades use the dev balance.
function DevReplay({
  user,
  pathname,
  tipsOnly,
}: {
  user?: User
  pathname: string
  tipsOnly: boolean
}) {
  const [state, setState] = useState<'welcome' | 'tips' | 'done'>('welcome')
  if (state === 'done') return null
  if (state === 'tips' || tipsOnly) return <WelcomeTips replay />
  return (
    <WelcomeDialog
      user={user}
      pathname={pathname}
      onContractPage={false}
      onReplayFinish={(tips) => {
        if (tips) beginTipsReplay(user?.id ?? null)
        setState(tips ? 'tips' : 'done')
      }}
    />
  )
}
