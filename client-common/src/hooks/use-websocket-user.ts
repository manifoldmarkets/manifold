import { useEffect, useRef } from 'react'
import { useApiSubscription } from './use-api-subscription'
import { useEvent } from './use-event'
import { useSafeLayoutEffect } from './use-safe-layout-effect'
import { User } from 'common/user'
import { useState } from 'react'
import { FullUser } from 'common/api/user-types'
import { PrivateUser } from 'common/user'
import { SUPPORTER_ENTITLEMENT_IDS } from 'common/supporter-config'
import { findLastIndex, isEqual } from 'lodash'

type UserUpdate = Partial<User> & { id: string }

type Tracker = {
  userId: string
  startedAt: number
  updates: UserUpdate[]
  // What base and since are made from, in time order.
  timed: { at: number; update: UserUpdate; full: boolean }[]
  // The latest full read of the user among them.
  base?: User
  // The changes after it (or after tracking started), merged.
  since: Partial<User>
}
// Changes being recorded for requests in flight (see trackUserChanges).
const trackers = new Set<Tracker>()
// The time of a change or of a read's start: strictly increasing, so events
// in the same millisecond keep the order they happened in.
let lastTick = 0
const tick = () => (lastTick = Math.max(Date.now(), lastTick + 0.001))
// When useWebsocketUser took each copy of a user it set (a read landed, a
// change arrived), on that clock: whenever React commits the copy, a holder
// of another copy can tell whether a full read it took since is newer.
const copyTimes = new WeakMap<object, number>()
/** When useWebsocketUser took this copy of the user, if it set it. */
export const userCopyTime = (user: User | null | undefined) =>
  user ? copyTimes.get(user) : undefined
/** The time of a full read of a user taken now, on the clock of
 * userCopyTime: copies taken before it are older. */
export const userReadTime = () => tick()
const addTimed = (
  tracker: Tracker,
  at: number,
  update: UserUpdate,
  full = false
) => {
  tracker.timed.push({ at, update, full })
  tracker.timed.sort((a, b) => a.at - b.at)
  const lastFull = findLastIndex(tracker.timed, (t) => t.full)
  tracker.base =
    lastFull >= 0 ? (tracker.timed[lastFull].update as User) : undefined
  tracker.since = Object.assign(
    {},
    ...tracker.timed.slice(lastFull + 1).map((t) => t.update)
  )
}
const recordChange = (update: UserUpdate) => {
  const at = tick()
  trackers.forEach((tracker) => {
    if (tracker.userId !== update.id) return
    tracker.updates.push(update)
    addTimed(tracker, at, update)
  })
}
// A full read of a user, placed at the time it started among the changes of
// the requests tracked since before then: it's newer than what they read.
const recordRead = (user: UserUpdate, startedAt: number) => {
  trackers.forEach((tracker) => {
    if (tracker.userId !== user.id || startedAt < tracker.startedAt) return
    addTimed(tracker, startedAt, user, true)
  })
}

// Records the changes made to a user, by broadcasts and local updates, until
// stop() is called: in order (updates). A fetch made meanwhile may have read
// the user before them: latest(result) is the user as of now, from the
// latest full read started since tracking did (result, or a newer one) with
// the changes after it applied.
export const trackUserChanges = (userId: string) => {
  const tracker: Tracker & {
    stop: () => void
    latest: <U extends User>(result: U) => U
  } = {
    userId,
    startedAt: tick(),
    updates: [],
    timed: [],
    since: {},
    stop: () => {
      trackers.delete(tracker)
    },
    latest: <U extends User>(result: U) =>
      ({ ...(tracker.base ?? result), ...tracker.since } as U),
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

// A full read of a user put in place elsewhere (the signed-in user's provider,
// e.g. on a token refresh), handed to each mounted useWebsocketUser of that
// user: later changes then apply to it, not to an older copy the hook holds.
const fullReadListeners = new Set<(user: User) => void>()
/** Hands a full read of a user, as new as any copy a useWebsocketUser took
 * before now (e.g. made with trackUserChanges' latest), to each mounted
 * useWebsocketUser of the user, as its copy. Returns when it's taken, on the
 * clock of userCopyTime. */
export const shareFullRead = (user: User) => {
  const at = tick()
  copyTimes.set(user, at)
  fullReadListeners.forEach((listener) => listener(user))
  return at
}

// Asks the mounted useWebsocketUser for a user to read them again in full,
// e.g. after their own trade in case its balance broadcast is missed. The read
// goes through the same path as every full load (latest read wins, changes
// made meanwhile applied on top), so it can't land over a newer one. Settles
// when the reads have.
const reloadListeners = new Set<(userId: string) => Promise<void>>()
export const reloadUser = async (userId: string) => {
  await Promise.all([...reloadListeners].map((listener) => listener(userId)))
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
          const startedAt = tick()
          const user = await getFullUserById(userId)
          if (generation !== refresh.generation) continue
          entitlementRefreshes.delete(userId)
          recordRead(user, startedAt)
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

// onRead: called with the user after each full read this hook applies, even
// one that changed nothing here, so a holder of another copy of the user (e.g.
// the signed-in user in context, also set from other reads) can check its copy
// against it.
export const useWebsocketUser = (
  userId: string | undefined,
  isPageVisible: boolean,
  getFullUserById: (id: string) => Promise<FullUser>,
  pollMembership = false,
  onRead?: (user: User) => void
) => {
  const [user, setUser] = useState<User | null | undefined>()

  // Unchanged, the user keeps its identity, so its consumers don't render
  // again: a reload after every trade mostly confirms what's shown.
  const applyUpdate = (update: UserUpdate) => {
    // Taken now, whenever React runs the update.
    const at = tick()
    setUser((prevUser) => {
      if (
        prevUser?.id !== update.id ||
        Object.entries(update).every(([key, value]) =>
          isEqual(prevUser[key as keyof User], value)
        )
      )
        return prevUser
      const next = { ...prevUser, ...update }
      copyTimes.set(next, at)
      return next
    })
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

  const onReadEvent = useEvent((user: User) => onRead?.(user))
  const latestFetch = useRef(0)
  // The user followed, as committed: a read or change of the user that
  // arrives after the commit that switches to them is theirs, and a read of
  // another account landing then isn't.
  const followed = useRef<string>()
  const refreshUser = async (id: string) => {
    const fetchId = ++latestFetch.current
    // Tracked until the result is set, so a change landing just as the fetch
    // settles isn't missed.
    const changes = trackUserChanges(id)
    try {
      const result = await refreshUserEntitlements(id, getFullUserById)
      // Only the latest fetch counts, so an earlier one landing late can't
      // overwrite it.
      if (fetchId === latestFetch.current && followed.current === id) {
        const next = changes.latest(result)
        copyTimes.set(next, tick())
        setUser((prevUser) => (isEqual(prevUser, next) ? prevUser : next))
        onReadEvent(next)
      }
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

  const reload = useEvent(async (id: string) => {
    if (id === userId) await refreshUser(id).catch(console.error)
  })
  useEffect(() => {
    reloadListeners.add(reload)
    return () => {
      reloadListeners.delete(reload)
    }
  }, [])

  // A full read of the user followed replaces another account's copy (one
  // held from before a switch), and a copy of the user taken before it.
  // Unchanged, the copy shown keeps its identity.
  const takeRead = (read: User) => {
    const readAt = copyTimes.get(read) ?? -Infinity
    setUser((prevUser) => {
      if (prevUser?.id !== read.id) return read
      return isEqual(prevUser, read) ||
        (copyTimes.get(prevUser) ?? -Infinity) >= readAt
        ? prevUser
        : read
    })
  }
  // The latest full read of each user shared since this hook mounted: the
  // user it comes to follow is taken from it as it does (a read shared
  // during the switch, or while it followed another account and back).
  // Reads shared before it mounted aren't taken: it loads its own.
  const heard = useRef(new Map<string, User>())
  useSafeLayoutEffect(() => {
    // Reads still out are for the account followed before (whether or not the
    // page is shown: hidden, the load effect has no cleanup to drop them).
    if (followed.current !== userId) latestFetch.current++
    followed.current = userId
    const read = userId && heard.current.get(userId)
    if (read) takeRead(read)
  }, [userId])
  // From mount to unmount (kept while Suspense hides the view).
  useEffect(() => {
    const onLocalUpdate = (update: UserUpdate) => {
      if (update.id === followed.current) applyUpdate(update)
    }
    const onSharedRead = (read: User) => {
      const known = heard.current.get(read.id)
      if (
        !known ||
        (copyTimes.get(known) ?? -Infinity) < (copyTimes.get(read) ?? -Infinity)
      )
        heard.current.set(read.id, read)
      if (read.id === followed.current) takeRead(read)
    }
    localUpdateListeners.add(onLocalUpdate)
    fullReadListeners.add(onSharedRead)
    return () => {
      localUpdateListeners.delete(onLocalUpdate)
      fullReadListeners.delete(onSharedRead)
    }
  }, [])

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
  getPrivateUser: () => Promise<PrivateUser | null>
) => {
  const [privateUser, setPrivateUser] = useState<
    PrivateUser | null | undefined
  >()

  useApiSubscription({
    topics: [`private-user/${userId ?? '_'}`],
    onBroadcast: () => {
      getPrivateUser().then((result) => {
        if (result) {
          setPrivateUser(result)
        }
      })
    },
  })

  useEffect(() => {
    if (!isPageVisible) return

    if (userId) {
      getPrivateUser().then((result) => setPrivateUser(result))
    } else {
      setPrivateUser(null)
    }
  }, [userId, isPageVisible])

  // getPrivateUser reads the signed-in account, which can differ from userId
  // during an account switch.
  return privateUser && privateUser.id !== userId ? undefined : privateUser
}
