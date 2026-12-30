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
import { getEventEnvironment } from 'web/lib/util/event-environment'
import { track } from 'web/lib/service/analytics'
import { getDeviceHistory } from 'web/lib/util/device-token'
import { setHomeEnrollment } from 'web/lib/util/home-enrollment'

const experimentStart = getHomeExperimentStart(
  process.env.NEXT_PUBLIC_HOME_EXPERIMENT_START,
  process.env.NEXT_PUBLIC_BROWSE_EXPERIMENT_START
)

// Search's URL keys, plus old links that use topic instead of tf.
const browseKeys = [
  'q',
  's',
  'f',
  'ct',
  't',
  'p',
  'fy',
  'mt',
  'tf',
  'topic',
  'sw',
  'gids',
  'li',
  'hb',
]

// Only populated after mount, never shared by server renders.
let sessionVisit: HomeLandingAssignment | undefined

export function useHomeLanding(): HomeLandingAssignment | undefined {
  const router = useRouter()
  const preview = router.query.home === 'preview'
  const signedIn = useIsAuthorized()
  const [visit, setVisit] = useState(sessionVisit)
  const exposed = useRef(false)
  const browseParams = browseKeys.some((key) => key in router.query)

  useEffect(() => {
    if (preview || experimentStart === undefined || signedIn) return
    const assignment =
      sessionVisit ??
      getHomeLandingAssignment({
        preview: false,
        signedIn: false,
        experimentStart,
        history: readHistory(),
        now: Date.now(),
      })
    const { enrollment } = assignment
    // Only eligible browsers need Firebase and the profile to agree.
    if (enrollment && (signedIn !== false || auth.currentUser)) return
    sessionVisit = assignment
    setVisit(assignment)
    if (!enrollment) return
    setHomeEnrollment(enrollment)
    if (!exposed.current) {
      exposed.current = true
      const environment = getEventEnvironment()
      track(HOME_EXPOSURE_EVENT, {
        ...enrollment,
        mobile: window.innerWidth < 640,
        browseParams,
        environment,
      })
      track('home view', { ...enrollment, browseParams, environment })
    }
    return () => setHomeEnrollment(undefined)
  }, [preview, signedIn, browseParams])

  if (preview) return { showHome: true }
  if (signedIn || experimentStart === undefined) return { showHome: false }
  if (browseParams) return { ...visit, showHome: false }
  return visit
}

// This shared localStorage record is created on the first visit to any page.
function readHistory() {
  try {
    return getDeviceHistory()
  } catch {
    return undefined
  }
}
