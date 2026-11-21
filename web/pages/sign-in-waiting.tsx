import Image from 'next/image'
import { useRouter } from 'next/router'
import { useEffect } from 'react'

import { Col } from 'web/components/layout/col'
import { useUser } from 'web/hooks/use-user'
import { useWindowSize } from 'web/hooks/use-window-size'
import { isShellPage } from 'web/lib/native/native-message-source'

// Where everybody ends up from here.
const DESTINATION = '/home'

// Where the app waits for its shell to hand over the signed-in user. The
// server sends a signed-in request for the landing page here when its address
// says it comes from the app (?nativePlatform=), which anybody can put in a
// link, so the page checks for itself: only the page the shell loaded waits. A
// browser has no shell to wait for and goes straight on. Either way the rest
// of the query the visitor arrived with goes along.
export default function SignInWaiting() {
  const router = useRouter()
  const user = useUser()
  const { isReady, query } = router
  useEffect(() => {
    if (!isReady) return
    const onward = { pathname: DESTINATION, query }
    if (!isShellPage(window)) router.replace(onward)
    else if (user) router.push(onward)
  }, [user, isReady])

  // Flappy is too small during an android native client side resizing, so we use dynamic sizing
  const { width, height } = useWindowSize()
  return (
    <Col style={{ width, height }} className="items-center justify-center">
      <Image
        alt={'Flappy manifold bird'}
        className="mb-6 block -scale-x-100 self-center"
        src="/logo-flapping-with-money.gif"
        width={200}
        height={200}
      />
    </Col>
  )
}
