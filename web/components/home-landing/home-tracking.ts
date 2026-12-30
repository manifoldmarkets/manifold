import { createContext, useContext } from 'react'

import type { HomeLandingAssignment } from 'common/home/home-rollout'
import { track } from 'web/lib/service/analytics'
import { getEventEnvironment } from 'web/lib/util/event-environment'

export const HomeTracking =
  createContext<HomeLandingAssignment['enrollment']>(undefined)

export function useTrackHome() {
  const enrollment = useContext(HomeTracking)
  return (name: string, fields: Parameters<typeof track>[1]) => {
    if (enrollment)
      void track(name, {
        ...fields,
        ...enrollment,
        environment: getEventEnvironment(),
      })
  }
}
