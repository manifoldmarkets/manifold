import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'

import {
  getHomeExperimentStart,
  getHomeLandingAssignment,
  HOME_EXPOSURE_EVENT,
  HomeLandingAssignment,
} from 'common/home/home-rollout'
import { useIsAuthorized } from 'web/hooks/use-user'
import { auth } from 'web/lib/firebase/users'
import { track } from 'web/lib/service/analytics'
import { getDeviceHistory } from 'web/lib/util/device-token'

const experimentStart = getHomeExperimentStart(
  process.env.NEXT_PUBLIC_HOME_EXPERIMENT_START,
  process.env.NEXT_PUBLIC_BROWSE_EXPERIMENT_START
)

export function useHomeLanding() {
  const router = useRouter()
  const preview = router.query.home === 'preview'
  const signedIn = useIsAuthorized()
  const [visit, setVisit] = useState<HomeLandingAssignment>()
  const exposed = useRef(false)

  useEffect(() => {
    if (preview || experimentStart === undefined || signedIn !== false) return
    // Wait for Firebase and the profile to agree, as on Browse.
    if (auth.currentUser) return
    const assignment = getHomeLandingAssignment({
      preview,
      signedIn,
      experimentStart,
      history: readHistory(),
      now: Date.now(),
    })
    setVisit(assignment)
    if (!assignment.enrollment || exposed.current) return
    exposed.current = true
    track(HOME_EXPOSURE_EVENT, {
      ...assignment.enrollment,
      mobile: window.innerWidth < 640,
    })
    track('home view', { variant: assignment.enrollment.variant })
  }, [preview, signedIn])

  if (preview || signedIn || experimentStart === undefined)
    return getHomeLandingAssignment({
      preview,
      signedIn: !!signedIn,
      now: Date.now(),
    })
  return signedIn === false ? visit : undefined
}

// This shared localStorage record is created on the first visit to any page.
function readHistory() {
  try {
    return getDeviceHistory()
  } catch {
    return undefined
  }
}
