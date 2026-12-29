'use client'
import { AUTH_COOKIE_NAME } from 'common/envs/constants'
import { GoogleAuthProvider, signInWithCredential } from 'firebase/auth'
import { handleClientScriptLoad } from 'next/script'
import { useEffect, useRef } from 'react'
import { useUser } from 'web/hooks/use-user'
import { isFramedInShellPage } from 'web/lib/native/native-message-source'
import { getCookie } from 'web/lib/util/cookie'
import { auth } from './users'

async function handleResponse(response: any) {
  const idToken = response.credential
  const credential = GoogleAuthProvider.credential(idToken)
  try {
    const result = await signInWithCredential(auth, credential)
    console.log(result.user)
  } catch (error) {
    console.error('could not log in via onetap', error)
  }
}

const initGSI = () => {
  ;(window as any).google?.accounts.id.initialize({
    client_id:
      '128925704902-bpcbnlp2gt73au3rrjjtnup6cskr89p0.apps.googleusercontent.com',
    callback: handleResponse,
    // auto_select: true,
    // cancel_on_tap_outside: false,
    itp_support: true,
    prompt_parent_id: 'signup-prompt',
  })
}

export const GoogleOneTapSetup = () => {
  const user = useUser()
  // Stays true if they then sign in, so Google is set up once per page load.
  const isLoaded = useRef(false)

  useEffect(() => {
    if (user || isLoaded.current) return
    // Undefined means Firebase hasn't said yet, which can take seconds on
    // phones and in Safari. The cookie is there while someone is signed in, so
    // without one, load now rather than make the prompt late.
    if (user === undefined && getCookie(AUTH_COOKIE_NAME)) return
    isLoaded.current = true
    // Not <Script>: on a slow device that would ask for the script well after
    // the timer starts, leaving it less of the half second to arrive in.
    handleClientScriptLoad({ src: 'https://accounts.google.com/gsi/client' })
    setTimeout(() => initGSI(), 500)
  }, [user])

  return null
}

export const GoogleOneTapLogin = (props: { className?: string }) => {
  const user = useUser()

  useEffect(() => {
    if (isFramedInShellPage(window)) return
    const timeoutId = setTimeout(() => {
      if (!user && (window as any).google?.accounts?.id?.prompt) {
        ;(window as any).google.accounts.id.prompt()
      }
    }, 1000)

    return () => clearTimeout(timeoutId)
  }, [user])

  return <div id="signup-prompt" className={props.className} />
}
