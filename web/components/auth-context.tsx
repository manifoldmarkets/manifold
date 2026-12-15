'use client'
import { createContext, ReactNode, useEffect, useRef, useState } from 'react'
import { isEqual, pickBy } from 'lodash'
import { onIdTokenChanged, User as FirebaseUser } from 'firebase/auth'
import { auth, firebaseLogout } from 'web/lib/firebase/users'
import { createUser, getSupabaseToken } from 'web/lib/api/api'
import { MAX_SIGNUP_VISITS } from 'common/api/schema'
import { sleep } from 'common/util/time'
import {
  AUTH_COOKIE_NAME,
  BANNED_TRADING_USER_IDS,
  TEN_YEARS_SECS,
} from 'common/envs/constants'
import { getCookie, setCookie } from 'web/lib/util/cookie'
import {
  type PrivateUser,
  type User,
  type UserAndPrivateUser,
} from 'common/user'
import {
  nativePassUsers,
  nativeSetStreak,
  nativeSignOut,
} from 'web/lib/native/native-messages'
import { clearLocalStoragePreservingNativeInfo } from 'web/lib/native/is-native'
import { isShellPage } from 'web/lib/native/native-message-source'
import { streakBonusPerDay } from 'common/native-message'
import { safeLocalStorage } from 'web/lib/util/local'
import { getSavedContractVisitsLocally } from 'web/hooks/use-save-visits'

import { useWebsocketUser, useWebsocketPrivateUser } from 'web/hooks/use-user'
import { trackUserChanges } from 'client-common/hooks/use-websocket-user'
import {
  setWebsocketFirebaseUser,
  setWebsocketLocalUser,
} from 'client-common/hooks/use-api-subscription'
import { useEffectCheckEquality } from 'web/hooks/use-effect-check-equality'
import { getPrivateUser, getUserSafe } from 'web/lib/supabase/users'
import toast from 'react-hot-toast'
import { ensureDeviceToken } from 'web/lib/util/device-token'
import { Row } from './layout/row'
import { TokenNumber } from './widgets/token-number'
import { updateSupabaseAuth } from 'web/lib/supabase/db'
import { setLocalOnlyUserId } from 'common/util/api'

const IS_LOCAL_ONLY =
  typeof process !== 'undefined' &&
  process.env.NEXT_PUBLIC_LOCAL_ONLY === 'true'
const LOCAL_TEST_USER =
  typeof process !== 'undefined'
    ? process.env.NEXT_PUBLIC_LOCAL_TEST_USER
    : undefined

// Either we haven't looked up the logged in user yet (undefined), or we know
// the user is not logged in (null), or we know the user is logged in.
export type AuthUser =
  | undefined
  | null
  | (UserAndPrivateUser & { authLoaded: boolean })
const CACHED_USER_KEY = 'CACHED_USER_KEY_V2'
const getAdminToken = () => {
  const key = 'TEST_CREATE_USER_KEY'
  const cookie = getCookie(key)
  if (cookie) return cookie.replace(/"/g, '')

  // For our convenience. If there's a token in local storage, set it as a cookie
  const localStorageToken = safeLocalStorage?.getItem(key)
  if (localStorageToken) {
    setCookie(key, localStorageToken.replace(/"/g, ''))
  }
  return localStorageToken?.replace(/"/g, '') ?? ''
}

const stripUserData = (user: object) => {
  // there's some risk that this cookie could be too big for some clients,
  // so strip it down to only the keys that the server auth actually needs
  // in order to auth to the firebase SDK
  const whitelist = ['uid', 'emailVerified', 'isAnonymous', 'stsTokenManager']
  const stripped = pickBy(user, (_v, k) => whitelist.includes(k))
  // mqp: temp fix to get cookie size under 4k in edge cases
  delete (stripped as any).stsTokenManager.accessToken
  return JSON.stringify(stripped)
}

const setUserCookie = (data: object | undefined) => {
  const stripped = data ? stripUserData(data) : ''
  setCookie(AUTH_COOKIE_NAME, stripped, [
    ['path', '/'],
    ['max-age', (data === undefined ? 0 : TEN_YEARS_SECS).toString()],
    ['samesite', 'lax'],
    ['secure'],
  ])
}

// Only retry reads. A failed signup may already have committed.
async function readProfile<T>(
  isCurrent: () => boolean,
  read: () => Promise<T>,
  retries = 2
): Promise<T> {
  try {
    return await read()
  } catch (e) {
    if (!retries || !isCurrent()) throw e
    await sleep(500)
    if (!isCurrent()) throw e
    return readProfile(isCurrent, read, retries - 1)
  }
}

async function createOrRecoverUser(
  uid: string,
  isCurrent: () => boolean
): Promise<User> {
  try {
    const created = (await createUser({
      deviceToken: ensureDeviceToken(),
      adminToken: getAdminToken(),
      visitedContractIds: getSavedContractVisitsLocally()?.slice(
        -MAX_SIGNUP_VISITS
      ),
    })) as UserAndPrivateUser
    return created.user
  } catch (e) {
    // Another tab may have won, or we may have lost the signup response.
    if (!isCurrent()) throw e
    const user = await getUserSafe(uid)
    if (!user) throw e
    return user
  }
}

async function getSupabaseJwt() {
  const { jwt } = await getSupabaseToken()
  if (typeof jwt !== 'string' || !jwt)
    throw new Error('Missing Supabase token.')
  return jwt
}

export const AuthContext = createContext<AuthUser>(undefined)

export function AuthProvider(props: {
  children: ReactNode
  serverUser?: AuthUser
}) {
  const { children, serverUser } = props

  const [user, setUserState] = useState<User | undefined | null>(
    serverUser ? serverUser.user : serverUser
  )
  const [privateUser, setPrivateUserState] = useState<PrivateUser | undefined>(
    serverUser ? serverUser.privateUser : undefined
  )
  // Each queued write gets a new version, even before React renders it.
  const latestPrivate = useRef({ user: privateUser })
  // Keep the current object when nothing changed, so a token refresh or a
  // repeated socket update doesn't re-render every consumer. Compared with the
  // queued state, not the last render, so a pending switch isn't skipped.
  const setUser = (next: User | undefined | null) =>
    setUserState((prev) => (isEqual(prev, next) ? prev : next))
  const setPrivateUser = (next: PrivateUser | undefined) => {
    latestPrivate.current = { user: next }
    setPrivateUserState((prev) => (isEqual(prev, next) ? prev : next))
  }
  const [authLoaded, setAuthLoaded] = useState(false)
  // A sign-out and sign-in can return to the same uid during a pending load.
  const sawFbUser = useRef<string>()
  const authGeneration = useRef(0)
  // A cached profile can render before this session has loaded its credentials.
  const committedUserId = useRef<string>()

  const authUser = !user
    ? user
    : !privateUser
    ? privateUser
    : { user, privateUser, authLoaded }

  useEffect(() => {
    if (serverUser === undefined) {
      const cachedUser = safeLocalStorage?.getItem(CACHED_USER_KEY)
      const parsed = cachedUser ? JSON.parse(cachedUser) : undefined
      if (parsed) {
        setUser(parsed.user)
        setPrivateUser(parsed.privateUser)
        setAuthLoaded(false)
      } else setUser(undefined)
    }
  }, [serverUser])

  useEffect(() => {
    if (authUser) {
      if (
        BANNED_TRADING_USER_IDS.includes(authUser.user.id) ||
        authUser.user.userDeleted
      ) {
        const message = authUser.user.userDeleted
          ? 'You have deleted the account associated with this email. To restore your account please email info@manifold.markets'
          : 'You are banned from trading. To learn more please email info@manifold.markets'

        firebaseLogout().then(() => {
          alert(message)
        })
        return
      }
      // Persist to local storage, to reduce login blink next time.
      // Note: Cap on localStorage size is ~5mb
      safeLocalStorage?.setItem(CACHED_USER_KEY, JSON.stringify(authUser))
    } else if (authUser === null) {
      safeLocalStorage?.removeItem(CACHED_USER_KEY)
    }
  }, [authUser])

  const onAuthLoad = (
    fbUser: FirebaseUser,
    user: User,
    privateUser: PrivateUser
  ) => {
    committedUserId.current = fbUser.uid
    setUser(user)
    setPrivateUser(privateUser)
    setAuthLoaded(true)

    nativePassUsers(
      JSON.stringify({
        fbUser: fbUser.toJSON(),
        privateUser: privateUser,
      })
    )

    // generate auth token
    fbUser.getIdToken()
  }

  // LOCAL_ONLY mode: fetch user from local API instead of Firebase
  useEffect(() => {
    if (!IS_LOCAL_ONLY || !LOCAL_TEST_USER) return

    // Set the local user ID immediately so API calls include X-Local-User header
    const fetchLocalUser = async () => {
      try {
        const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'localhost:8088'
        const resp = await fetch(`http://${apiUrl}/v0/user/${LOCAL_TEST_USER}`)
        if (!resp.ok) {
          console.error('Failed to fetch local test user:', resp.statusText)
          setUser(null)
          setAuthLoaded(true)
          return
        }
        const userData = (await resp.json()) as User
        setLocalOnlyUserId(userData.id)
        // The local API trusts this id on the websocket too.
        setWebsocketLocalUser(userData.id)
        setUser(userData)
        setPrivateUser({
          id: userData.id,
          notificationPreferences: {},
        } as PrivateUser)
        setAuthLoaded(true)
      } catch (e) {
        console.error('Error fetching local test user:', e)
        setUser(null)
        setAuthLoaded(true)
      }
    }
    fetchLocalUser()
  }, [])

  useEffect(() => {
    if (IS_LOCAL_ONLY) return // Skip Firebase auth in LOCAL_ONLY mode

    return onIdTokenChanged(
      auth,
      async (fbUser) => {
        if (auth.currentUser?.uid !== fbUser?.uid) return
        if (!fbUser || fbUser.uid !== sawFbUser.current)
          authGeneration.current++
        if (!fbUser || fbUser.uid !== committedUserId.current) {
          committedUserId.current = undefined
          updateSupabaseAuth(undefined)
          setAuthLoaded(false)
          if (fbUser) {
            // Check queued updates too. React may not have rendered the
            // previous account yet, and requests already use the new token.
            setUserState((prev) => (prev?.id === fbUser.uid ? prev : undefined))
            if (latestPrivate.current.user?.id !== fbUser.uid)
              setPrivateUser(undefined)
          }
        }
        if (fbUser) {
          const { uid } = fbUser
          sawFbUser.current = uid
          const generation = authGeneration.current
          const isCurrent = () =>
            auth.currentUser?.uid === uid &&
            authGeneration.current === generation
          setUserCookie(fbUser.toJSON())

          // Tracked until the profile is set, so a change landing just as it
          // loads isn't missed.
          const changes = trackUserChanges(uid)
          try {
            let user: User | null = await readProfile(isCurrent, () =>
              getUserSafe(uid)
            )
            if (!isCurrent()) return

            // Only the public profile's 404 means this is a new account.
            if (user === null) {
              user = await createOrRecoverUser(uid, isCurrent)
              if (!isCurrent()) return
              if (user.id !== uid) {
                throw new Error('Profile does not match the signed-in account.')
              }
              setWebsocketFirebaseUser(auth.currentUser, { afterSignup: true })
            }

            const privateAtStart = latestPrivate.current
            const [privateUser, supabaseJwt] = await Promise.all([
              readProfile(isCurrent, getPrivateUser),
              readProfile(isCurrent, getSupabaseJwt).catch((e) => {
                // Only an established session has a JWT to fall back on.
                if (!isCurrent() || committedUserId.current !== uid) throw e
                console.error('Error getting supabase token', e)
                return null
              }),
            ])
            // Never install a stale callback's token or hand its user to native.
            if (!isCurrent()) return
            if (user.id !== uid || privateUser.id !== uid) {
              throw new Error('Profile does not match the signed-in account.')
            }

            if (supabaseJwt) updateSupabaseAuth(supabaseJwt)

            // Include broadcasts that arrived while the reads were in flight.
            const latest = latestPrivate.current
            onAuthLoad(
              fbUser,
              { ...user, ...changes.since },
              latest !== privateAtStart && latest.user?.id === uid
                ? latest.user
                : privateUser
            )
          } catch (e) {
            if (!isCurrent()) return
            console.error('Error loading account', e)
            if (committedUserId.current !== uid) {
              // Firebase is still signed in. Don't redirect as a signed-out
              // visitor or fall back to the previous account.
              setUser(undefined)
              setPrivateUser(undefined)
              safeLocalStorage?.removeItem(CACHED_USER_KEY)
            }
            // The app's sign-in waiting page has no toaster.
            if (isShellPage(window)) {
              window.alert(
                "Couldn't load your account. Reopen the app to try again."
              )
            } else {
              toast.error(
                "Couldn't load your account. Refresh the page to try again."
              )
            }
          } finally {
            changes.stop()
          }
        } else {
          // User logged out; reset to null
          setUserCookie(undefined)
          setUser(null)
          setPrivateUser(undefined)
          // Only propagate a sign-out we actually watched happen. Firebase fires
          // this observer with null once on init whenever nothing is persisted,
          // which inside the native WebView usually just means "the native
          // session hasn't been handed over yet" — and telling native to sign
          // out there makes it erase its stored credential and bounce the user
          // to the login screen. Deliberate logouts are unaffected:
          // firebaseLogout() calls nativeSignOut() itself.
          const wasSignedIn = sawFbUser.current !== undefined
          sawFbUser.current = undefined
          if (wasSignedIn) nativeSignOut()
          // A failed load may have removed the cache. Keep referrals on anonymous init.
          if (wasSignedIn || safeLocalStorage?.getItem(CACHED_USER_KEY))
            clearLocalStoragePreservingNativeInfo()
        }
      },
      (e) => {
        console.error(e)
      }
    )
  }, [])

  // The API websocket only sends a user's own topics (notifications, private
  // user, messages) to a connection that has shown their ID token. Its own
  // listener, so the socket hears of every sign-in and sign-out at once,
  // whatever the profile loading above is in the middle of.
  useEffect(() => {
    if (IS_LOCAL_ONLY) return
    return onIdTokenChanged(auth, () =>
      setWebsocketFirebaseUser(auth.currentUser)
    )
  }, [])

  const uid = authUser ? authUser.user.id : authUser

  // Whether this is the account signed in right now. Read it when an effect
  // runs, not from the render that queued the effect: one queued just before a
  // switch or sign-out can run after it. Local-only mode has no Firebase user.
  const isSignedInNow = (id: string) =>
    IS_LOCAL_ONLY || auth.currentUser?.uid === id

  const listenUser = useWebsocketUser(uid ?? undefined, true)
  useEffectCheckEquality(() => {
    // Only take live updates for the account that's signed in. Right after an
    // account switch the listener can still hold the previous account;
    // applying it would put that account back over the new one (and toast the
    // balance difference as a payment).
    if (
      !authLoaded ||
      !listenUser ||
      !user ||
      listenUser.id !== user.id ||
      !isSignedInNow(user.id)
    )
      return
    const balanceChange = listenUser.balance - user.balance
    const cashBalanceChange = listenUser.cashBalance - user.cashBalance

    if (balanceChange > 0 || cashBalanceChange > 0) {
      showToast(balanceChange, cashBalanceChange)
    }
    setUser(listenUser)
  }, [authLoaded, listenUser])

  // A cached profile can render before we know whose credential Firebase has.
  const listenPrivateUser = useWebsocketPrivateUser(
    authLoaded ? uid ?? undefined : undefined
  )
  // Even a repeat of the last broadcast can supersede an in-flight read.
  // Leave the equality check to setPrivateUser.
  useEffect(() => {
    if (
      authLoaded &&
      listenPrivateUser &&
      listenPrivateUser.id === user?.id &&
      isSignedInNow(listenPrivateUser.id)
    )
      setPrivateUser(listenPrivateUser)
  }, [authLoaded, listenPrivateUser])

  // Mirror the streak snapshot to the native app for the home/lock-screen
  // streak widget. Fires on initial load and whenever the live user's streak
  // fields change (e.g. right after a bet lights up the streak). No-ops on web.
  useEffect(() => {
    if (!user) return
    nativeSetStreak({
      loggedIn: true,
      streak: user.currentBettingStreak ?? 0,
      lastBetTime: user.lastBetTime ?? 0,
      lastStreakFreezeTime: user.lastStreakFreezeTime ?? 0,
      freezesLeft: user.streakForgiveness ?? 0,
      streakBonus: streakBonusPerDay(user),
      updatedAt: Date.now(),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    user?.currentBettingStreak,
    user?.lastBetTime,
    user?.lastStreakFreezeTime,
    user?.streakForgiveness,
  ])

  return (
    <AuthContext.Provider value={authUser}>{children}</AuthContext.Provider>
  )
}

const showToast = (manaChange: number, cashChange: number) => {
  toast.success(
    <Row className="gap-1">
      <span>Cha-ching! Received</span>
      {manaChange > 0 && (
        <Row className="items-center justify-center">
          +
          <TokenNumber
            amount={manaChange}
            className="font-bold"
            coinType="MANA"
          />
          {cashChange > 0 && <span className="mx-1">&</span>}
        </Row>
      )}
      {cashChange > 0 && (
        <Row className="items-center justify-center">
          +
          <TokenNumber
            amount={cashChange}
            className="font-bold"
            coinType="CASH"
          />
        </Row>
      )}
    </Row>,
    { duration: 5000, icon: '🎉' }
  )
}
