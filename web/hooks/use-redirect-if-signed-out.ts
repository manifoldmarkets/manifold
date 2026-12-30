import { useRouter } from 'next/navigation'
import { useEffect, useRef } from 'react'
import { MINUTE_MS } from 'common/util/time'
import { useUser } from './use-user'
import { getIsNative } from 'web/lib/native/is-native'
import { safeSessionStorage } from 'web/lib/util/local'

const SIGNED_OUT_KEY = 'signed-out-of-page-at'

// The page a signed-out visitor was last sent to the landing page from.
let wantedPage: { path: string; time: number } | undefined

export const takeWantedPage = () => {
  const page = wantedPage
  wantedPage = undefined
  return page
}

export const useRedirectIfSignedOut = () => {
  const user = useUser()
  const router = useRouter()
  const wasSignedIn = useRef(false)
  useEffect(() => {
    if (user) wasSignedIn.current = true
    if (user !== null) return
    // Go to landing page if not logged in.
    if (getIsNative()) router.replace('/sign-in-waiting')
    else {
      // Somebody who signs out here is done with the page. It isn't for whoever
      // signs in next. Signing out also reloads the page, so leave a note.
      if (wasSignedIn.current)
        safeSessionStorage?.setItem(SIGNED_OUT_KEY, `${Date.now()}`)
      const signedOutAt = Number(safeSessionStorage?.getItem(SIGNED_OUT_KEY))
      const signedOutHere =
        wasSignedIn.current || Date.now() - signedOutAt < MINUTE_MS
      const { pathname, search, hash } = window.location
      wantedPage = signedOutHere
        ? undefined
        : { path: pathname + search + hash, time: Date.now() }
      router.replace('/')
    }
  }, [user])
}
