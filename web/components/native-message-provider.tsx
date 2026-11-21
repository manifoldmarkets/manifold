import { app } from 'web/lib/firebase/init'
import { setFirebaseUserViaJson } from 'common/firebase-auth'
import { getSourceUrl, Notification } from 'common/notification'
import {
  handlePushNotificationPermissionStatus,
  setPushToken,
} from 'web/lib/supabase/notifications'
import { useRouter } from 'next/router'
import {
  setInstalledAppPlatform,
  setIsNativeOld,
} from 'web/lib/native/is-native'
import { useNativeMessages } from 'web/hooks/use-native-messages'
import { createContext, useContext, useEffect, useRef } from 'react'
import { usePrivateUser } from 'web/hooks/use-user'
import { useEvent } from 'client-common/hooks/use-event'
import { auth } from 'web/lib/firebase/users'
import { User as FirebaseUser } from 'firebase/auth'
import { postMessageToNative } from 'web/lib/native/post-message'
import {
  isShellPage,
  SIGN_IN_REQUESTED,
} from 'web/lib/native/native-message-source'
import { takeReviewRequest } from 'web/lib/native/store-review-request'
import {
  IS_NATIVE_V2_KEY,
  MesageTypeMap,
  NATIVE_PLATFORM_V2_KEY,
  NATIVE_VERSION_KEY,
  nativeToWebMessageType,
} from 'common/native-message'
import { usePersistentLocalState } from 'web/hooks/use-persistent-local-state'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { useNativeQuestSync } from 'web/hooks/use-native-quest-sync'

type NativeContextType = {
  isNative: boolean
  platform: string
  version: string
  isIOS: boolean
}

export const NativeContext = createContext<NativeContextType | undefined>(
  undefined
)

export const NativeMessageProvider = (props: { children: React.ReactNode }) => {
  const { children } = props
  const router = useRouter()
  const privateUser = usePrivateUser()
  const [storedIsNative, setIsNative] = usePersistentLocalState(
    false,
    IS_NATIVE_V2_KEY
  )
  // The stored flag alone does not make this the app: a link carrying
  // ?nativePlatform= used to set it in any browser, sign-out keeps it, and a
  // frame shares it with the page around it. It counts only on the page the
  // shell itself loaded, which also puts right a browser that already carries
  // the flag, and keeps an embed inside the app from acting as the app when
  // the shell will not hear it.
  const isNative =
    storedIsNative && typeof window !== 'undefined' && isShellPage(window)
  const [platform, setPlatform] = usePersistentLocalState(
    '',
    NATIVE_PLATFORM_V2_KEY
  )
  const [version, setVersion] = usePersistentLocalState('', NATIVE_VERSION_KEY)

  // The native app re-sends 'nativeFbUser' on a retry schedule, and can send
  // different users in quick succession (an account switch). setFirebaseUserViaJson
  // awaits a token refresh before it commits, so running two concurrently is a
  // race: the slower one can commit last and win, restoring the wrong account.
  // Serialize every application onto one chain so they commit in arrival order
  // (the last-arrived user wins) and same-user retries collapse to a no-op once
  // that user is current.
  const fbUserHandoffChain = useRef<Promise<unknown>>(Promise.resolve())

  // Push quest completion to the streak widget (native only, once per session).
  useNativeQuestSync(privateUser?.id, isNative)

  useEffect(() => {
    postMessageToNative('startedListening', {})
  }, [])

  useEffect(() => {
    postMessageToNative('versionRequested', {})
  }, [])

  // An embed inside the app cannot sign in by itself, so it asks this page
  // (see firebaseLogin). While this page is on show the shell has a user (it
  // shows its own sign-in screen instead when it has none), so nobody signed
  // in here means the shell's hand-off has not landed yet: ask the shell to
  // send its user again. Not this page's sign-in button, which in the app
  // signs the shell's user out first.
  useEffect(() => {
    if (!isShellPage(window)) return
    const askForUser = () => {
      if (!auth.currentUser) postMessageToNative('startedListening', {})
    }
    window.addEventListener(SIGN_IN_REQUESTED, askForUser)
    return () => window.removeEventListener(SIGN_IN_REQUESTED, askForUser)
  }, [])

  useNativeMessages(['version'], (type, data) => {
    const { version } = data
    console.log('Native version', version)
    if (version) {
      setVersion(version)
    }
  })

  useEffect(() => {
    const { nativePlatform } = router.query
    // The app shell opens the site with ?nativePlatform=<os>. Anybody can put
    // that in a link or in an embed's address, so it counts only on the page
    // the shell itself loaded: the bridge object is there and the page is not
    // inside a frame. Anywhere else it changes nothing.
    if (typeof nativePlatform !== 'string' || !isShellPage(window)) return
    setIsNativeOld(true, nativePlatform)
    setIsNative(true)
    setPlatform(nativePlatform)
    if (privateUser) setInstalledAppPlatform(privateUser, nativePlatform)
  }, [privateUser, router.query])

  const handleNativeMessage = useEvent(
    async (type: nativeToWebMessageType, data: MesageTypeMap[typeof type]) => {
      if (type === 'nativeFbUser') {
        console.log('received nativeFbUser')
        const user = data as FirebaseUser
        // Re-check currentUser at execution time (not now): by the time this link
        // runs, an earlier one may have already made this user current, so the
        // retry collapses to a no-op.
        const apply = async () => {
          if (auth.currentUser?.email === user.email) return
          await setFirebaseUserViaJson(user, app, true)
        }
        const next = fbUserHandoffChain.current.then(apply, apply)
        fbUserHandoffChain.current = next
        await next
      } else if (type === 'pushNotificationPermissionStatus') {
        const { status } =
          data as MesageTypeMap['pushNotificationPermissionStatus']
        await handlePushNotificationPermissionStatus(status)
      } else if (type === 'pushToken') {
        const { token } = data as MesageTypeMap['pushToken']
        if (token !== privateUser?.pushToken) {
          await setPushToken(token)
        }
      } else if (type === 'notification') {
        const notification = data as Notification
        // TODO: mark the notification as seen
        const sourceUrl = getSourceUrl(notification)
        console.log('sourceUrl', sourceUrl)
        try {
          router.push(sourceUrl)
        } catch (e) {
          console.log(`Error navigating to notification route ${sourceUrl}`, e)
        }
      } else if (type === 'link') {
        const { url } = data as MesageTypeMap['link']
        const newRoute = url.startsWith('/') ? url : '/' + url
        console.log('Received link from native, current route', router.asPath)
        if (router.asPath === newRoute) return
        console.log('Navigating to link from native:', newRoute)
        try {
          await router.push(newRoute)
        } catch (e) {
          console.log(`Error navigating to linked route`, e)
        }
      } else if (type === 'hasReviewAction') {
        const {
          hasAction,
          isAvailable,
          reason: sentBack,
        } = data as MesageTypeMap['hasReviewAction']
        // The shell answers into this page whoever asked it. Act only on the
        // answer to the question this page asked, and with the reason it gave
        // (see store-review-request.ts).
        const reason = takeReviewRequest(sentBack, version)
        if (reason === null) return
        if (hasAction && isAvailable) {
          console.log('Store review is available, requesting review.')
          track('review_prompt_requested', { reason })
          postMessageToNative('storeReviewRequested', {})
          // Update the user's last review time optimistically. Apple's
          // requestReview() returns void and may silently no-op (3-prompts/year
          // cap), so we can't know whether the modal was actually shown — we
          // bump the timestamp regardless so cooldown logic stays predictable.
          api('me/private/update', { lastAppReviewTime: Date.now() }).catch(
            (e) => {
              console.error('Failed to update lastAppReviewTime', e)
            }
          )
        } else {
          console.log('Store review not available or action already taken.', {
            hasAction,
            isAvailable,
          })
          track('review_prompt_skipped', { reason, hasAction, isAvailable })
        }
      }
    }
  )

  useNativeMessages(
    [
      'nativeFbUser',
      'pushNotificationPermissionStatus',
      'pushToken',
      'notification',
      'link',
      'hasReviewAction',
    ],
    handleNativeMessage
  )

  // Outside the app there is no platform to report, whatever is stored.
  const shownPlatform = isNative ? platform : ''
  const isIOS = shownPlatform === 'ios'
  return (
    <NativeContext.Provider
      value={{ isNative, platform: shownPlatform, version, isIOS }}
    >
      {children}
    </NativeContext.Provider>
  )
}

export const useNativeInfo = () => {
  const context = useContext(NativeContext)
  if (context === undefined) {
    throw new Error('useNativeInfo must be used within a NativeMessageListener')
  }
  return context
}

export const useIsNativeIOS = () => {
  const { isNative, platform } = useNativeInfo()
  return isNative && platform === 'ios'
}
