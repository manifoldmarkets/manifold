import { useRouter } from 'next/router'
import { useEffect, useRef } from 'react'
import { PENDING_BET_KEY, readPendingBet } from 'common/signed-out-bet'
import { safeJsonParse } from 'common/util/json'
import { HOUR_MS } from 'common/util/time'
import { safeSessionStorage } from 'web/lib/util/local'
import { takeWantedPage } from './use-redirect-if-signed-out'
import { useUser } from './use-user'

// On the landing page: a visitor who was sent here from a page that needs an
// account goes back to it once they sign in. Only this visit to the landing
// page remembers it, so signing in anywhere else leaves them where they are.
export const useReturnAfterSignIn = () => {
  const user = useUser()
  const router = useRouter()
  const wanted = useRef<ReturnType<typeof takeWantedPage>>()

  useEffect(() => {
    wanted.current = takeWantedPage() ?? wanted.current
    // A bet they pressed on another page reopens here after they sign in.
    const bet = safeJsonParse(safeSessionStorage?.getItem(PENDING_BET_KEY))
    if (readPendingBet(bet, Date.now())) wanted.current = undefined

    // Whoever presses something in the page itself is using it, and may sign in
    // for that: a bet, a vote. The menus with "Sign in" are outside of <main>.
    const onClick = (e: MouseEvent) => {
      if ((e.target as Element).closest('main')) wanted.current = undefined
    }
    window.addEventListener('click', onClick, true)
    return () => window.removeEventListener('click', onClick, true)
  }, [])

  useEffect(() => {
    const page = wanted.current
    // The welcome steps for a new account come first.
    if (!page || !user || user.shouldShowWelcome) return
    wanted.current = undefined
    if (Date.now() - page.time < HOUR_MS) router.replace(page.path)
  }, [user?.id, user?.shouldShowWelcome])
}
