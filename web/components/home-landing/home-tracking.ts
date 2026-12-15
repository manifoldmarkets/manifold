import { createContext, useContext } from 'react'

import { track } from 'web/lib/service/analytics'

export const HomeTracking = createContext(false)

export function useTrackHome() {
  const enabled = useContext(HomeTracking)
  return enabled ? track : () => undefined
}
