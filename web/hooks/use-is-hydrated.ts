import { useSyncExternalStore } from 'react'

const subscribe = () => () => undefined

// False on the server and while React hydrates server HTML, true in every
// render after that. Client-side navigations get true on the first render.
// Use it for output that depends on the viewer, like their timezone. Unlike
// useIsClient, it doesn't read a flag that other components set, so a part of
// the page that hydrates late still matches the server HTML.
export const useIsHydrated = () =>
  useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  )
