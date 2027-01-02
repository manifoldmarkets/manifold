import { useEffect, useRef, useState } from 'react'

import {
  onConnectionIdentified,
  useApiSubscription,
} from './use-api-subscription'
import {
  createPrivateUserSession,
  type PrivateUserSession,
} from '../lib/private-user-session'
import { PrivateUser, User } from 'common/user'
import { FullUser } from 'common/api/user-types'
import { SUPPORTER_ENTITLEMENT_IDS } from 'common/supporter-config'

type UserUpdate = Partial<User> & { id: string }

// Changes being recorded for requests in flight (see trackUserChanges).
const trackers = new Set<{
  userId: string
  updates: UserUpdate[]
  since: Partial<User>
}>()
const recordChange = (update: UserUpdate) => {
  trackers.forEach((tracker) => {
    if (tracker.userId !== update.id) return
    tracker.updates.push(update)
    tracker.since = { ...tracker.since, ...update }
  })
}

// Records the changes made to a user, by broadcasts and local updates, until
// stop() is called: in order (updates), and merged (since). A fetch made
// meanwhile may have read the user before them, so they should be applied
// again on top of its result.
export const trackUserChanges = (userId: string) => {
  const tracker = {
    userId,
    updates: [] as UserUpdate[],
    since: {} as Partial<User>,
    stop: () => {
      trackers.delete(tracker)
    },
  }
  trackers.add(tracker)
  return tracker
}

// Changes this client knows it just made, e.g. from a mutation's response.
// They're applied like a broadcast, in case that broadcast is missed (e.g. the
// websocket was down).
const localUpdateListeners = new Set<(update: UserUpdate) => void>()
export const applyLocalUserUpdate = (update: UserUpdate) => {
  recordChange(update)
  localUpdateListeners.forEach((listener) => listener(update))
}

const entitlementRefreshes = new Map<
  string,
  { generation: number; promise: Promise<FullUser> }
>()

// Mutation replies and broadcasts can arrive out of order. Treat them as
// invalidations, and only apply a fresh read after the last observed change.
// Full-user loads must use this same coordinator: they carry entitlements too.
// Coalesce overlapping requests, but repeat a read invalidated while in flight.
export const refreshUserEntitlements = (
  userId: string,
  getFullUserById: (id: string) => Promise<FullUser>
) => {
  const pending = entitlementRefreshes.get(userId)
  if (pending) {
    pending.generation++
    return pending.promise
  }
  const refresh: { generation: number; promise: Promise<FullUser> } = {
    generation: 0,
    // Defer the first read until the coordinator is registered, so every
    // caller joins the same promise, including initial/full-user loads.
    promise: Promise.resolve()
      .then(async () => {
        while (true) {
          const generation = refresh.generation
          const user = await getFullUserById(userId)
          if (generation !== refresh.generation) continue
          entitlementRefreshes.delete(userId)
          applyLocalUserUpdate({ id: userId, entitlements: user.entitlements })
          return user
        }
      })
      .finally(() => {
        if (entitlementRefreshes.get(userId) === refresh)
          entitlementRefreshes.delete(userId)
      }),
  }
  entitlementRefreshes.set(userId, refresh)
  return refresh.promise
}

export const useWebsocketUser = (
  userId: string | undefined,
  isPageVisible: boolean,
  getFullUserById: (id: string) => Promise<FullUser>,
  pollMembership = false
) => {
  const [user, setUser] = useState<User | null | undefined>()

  const applyUpdate = (update: UserUpdate) => {
    setUser((prevUser) =>
      prevUser?.id === update.id ? { ...prevUser, ...update } : prevUser
    )
  }

  useApiSubscription({
    topics: [`user/${userId ?? '_'}`],
    onBroadcast: ({ data }) => {
      const { entitlements, ...update } = data.user as UserUpdate
      recordChange(update)
      applyUpdate(update)
      if (entitlements !== undefined) {
        refreshUserEntitlements(update.id, getFullUserById).catch(console.error)
      }
    },
  })

  const latestFetch = useRef(0)
  const refreshUser = async (id: string) => {
    const fetchId = ++latestFetch.current
    // Tracked until the result is set, so a change landing just as the fetch
    // settles isn't missed.
    const changes = trackUserChanges(id)
    try {
      const result = await refreshUserEntitlements(id, getFullUserById)
      // Only the latest fetch counts, so an earlier one landing late can't
      // overwrite it.
      if (fetchId === latestFetch.current)
        setUser({ ...result, ...changes.since })
    } finally {
      changes.stop()
    }
  }

  useEffect(() => {
    if (!isPageVisible) return

    let disposed = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      if (!userId) return
      refreshUser(userId).catch((error) => {
        console.error(error)
        // Recover initial loads even before we know whether to poll a member.
        if (!disposed) retry = setTimeout(refresh, 60_000)
      })
    }
    if (userId) {
      refresh()
    } else {
      setUser(null)
    }
    return () => {
      disposed = true
      clearTimeout(retry)
      latestFetch.current++
    }
  }, [userId, isPageVisible])

  useEffect(() => {
    if (!userId) return
    const listener = (update: UserUpdate) => {
      if (update.id === userId) applyUpdate(update)
    }
    localUpdateListeners.add(listener)
    return () => {
      localUpdateListeners.delete(listener)
    }
  }, [userId])

  const hasMembership = user?.entitlements?.some(
    (entitlement) =>
      SUPPORTER_ENTITLEMENT_IDS.some(
        (id) => id === entitlement.entitlementId
      ) &&
      (entitlement.autoRenew ||
        entitlement.expiresTime === undefined ||
        entitlement.expiresTime > Date.now())
  )
  useEffect(() => {
    if (!pollMembership || !isPageVisible || !userId || !hasMembership) return
    // Scheduler changes may not reach the API websocket process. Reconcile
    // visible members once a minute; hidden tabs refresh on becoming visible.
    const interval = setInterval(() => {
      refreshUserEntitlements(userId, getFullUserById).catch(console.error)
    }, 60_000)
    return () => clearInterval(interval)
  }, [pollMembership, isPageVisible, userId, hasMembership])

  // When userId changes, the state holds the previous user until the new read
  // lands. That's still loading for this userId, not its user.
  return user && user.id !== userId ? undefined : user
}

export const useWebsocketPrivateUser = (
  userId: string | undefined,
  isPageVisible: boolean,
  getPrivateUser: () => Promise<PrivateUser | null>,
  session?: PrivateUserSession
) => {
  const [privateUser, setPrivateUser] = useState<
    PrivateUser | null | undefined
  >()

  const active = useRef<PrivateUserSession>()
  const refresh = async () => {
    const current = active.current
    if (!current) return
    const snapshot = await current.read(getPrivateUser)
    if (snapshot && current === active.current) current.apply(snapshot)
  }

  useApiSubscription({
    topics: [`private-user/${userId ?? '_'}`],
    onBroadcast: refresh,
  })

  // Before identification the server filters private broadcasts. If it
  // already succeeded before we subscribed, the initial read covers the gap.
  useEffect(() => {
    if (!userId) return
    // Web shares the session with auth. Standalone callers own their state.
    active.current = session ?? createPrivateUserSession(userId, setPrivateUser)
    const unsubscribe = onConnectionIdentified((uid) => {
      if (uid === userId) refresh()
    })
    return () => {
      active.current = undefined
      unsubscribe?.()
    }
  }, [userId, session])

  useEffect(() => {
    if (!isPageVisible) return

    if (userId) {
      refresh()
    } else {
      setPrivateUser(null)
    }
  }, [userId, session, isPageVisible])

  // getPrivateUser reads the signed-in account, which can differ from userId
  // during an account switch.
  return privateUser && privateUser.id !== userId ? undefined : privateUser
}
