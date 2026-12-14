import { API, APIParams, APIResponse } from 'common/api/schema'
import { maxCachedAgeMs } from 'common/api/cache'
import { Bet, LimitBet } from 'common/bet'
import { User } from 'common/user'
import {
  createReplaceMark,
  createSharedReader,
  liveNow,
  markReplaced,
  readAfterChanges,
  replacedAt,
} from 'common/util/fresh-read'
import {
  asCancelled,
  combineCopies,
  isOpenOrder,
  mergeReadBets,
  reconcileOpenOrders,
} from 'common/live-reads'
import { NON_POINTS_BETS_LIMIT } from 'common/supabase/bets'
import { sortBy, uniq, uniqBy } from 'lodash'
import { Dispatch, SetStateAction, useEffect, useRef, useState } from 'react'
import { useApiSubscription } from './use-api-subscription'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { useEvent } from './use-event'
import { useLazyRef } from './use-lazy-ref'
import {
  hasPersistentInMemoryState,
  updatePersistentInMemoryState,
  useKeyedPersistentInMemoryState,
  usePersistentInMemoryState,
} from './use-persistent-in-memory-state'
import {
  useCommittedRef,
  useIsAliveRef,
  useIsMountedRef,
  useRefreshAfterOwnTrade,
} from './use-refresh-after-own-trade'
import { useSafeLayoutEffect } from './use-safe-layout-effect'
import { onOwnTrade } from '../lib/own-trades'

// How much older than its request a read of bets can be: the CDN and the
// browser cache them. A refresh after the user's own trade waits this long.
const BETS_MAX_AGE_MS = maxCachedAgeMs(API.bets.cache)

// Reads after the user's own trade, shared by the views showing the same list.
const readBets = createSharedReader<APIResponse<'bets'>>()

// How long live updates are remembered. A read that took longer than this to
// land is dropped: the updates it would be placed against may be forgotten.
const LIVE_UPDATE_MEMORY_MS = 120_000

// Records the live updates (broadcasts, and cancels' replies) to each bet, so
// a read can be placed against them bet by bet: on a busy market, other
// bets' updates don't hold it back.
// keepFrom: copies recorded since are kept past that memory (e.g. while a
// load that may be older than them is out).
const useLiveBetUpdates = <B extends Bet>(keepFrom?: () => number) => {
  const updated = useLazyRef(() => new Map<string, { time: number; bet: B }>())
  // at: when the copies arrived (now, unless given), or a copy since.
  const record = (bets: B[], at = liveNow()) => {
    const now = liveNow()
    if (updated.current.size > 1000) {
      const kept = Math.min(
        now - LIVE_UPDATE_MEMORY_MS,
        keepFrom?.() ?? Infinity
      )
      updated.current.forEach(({ time }, id) => {
        if (time < kept) updated.current.delete(id)
      })
    }
    // Copies can arrive out of order (a cancel's broadcast holds the order as
    // read before the cancel was queued): the fills and the close both stay.
    // Returns the combined copies.
    return bets.map((bet) => {
      const known = updated.current.get(bet.id)
      const combined = combineCopies(bet, known?.bet)
      updated.current.set(bet.id, {
        time: Math.max(at, known?.time ?? -Infinity),
        bet: combined,
      })
      return combined
    })
  }
  // The latest copy of a bet a live update left.
  const liveCopy = (id: string) => updated.current.get(id)?.bet
  // That copy, if the update may be newer than a read that started at
  // startedAt: a cached copy can be up to BETS_MAX_AGE_MS older.
  const liveCopySince =
    (startedAt: number) =>
    (id: string): B | undefined => {
      const update = updated.current.get(id)
      return update && update.time >= startedAt - BETS_MAX_AGE_MS
        ? update.bet
        : undefined
    }
  // The same, with the copies there are now kept: React can run the update
  // that places the read after they're forgotten (on a busy market). A copy
  // left since is taken over the one kept.
  const liveCopiesSince = (startedAt: number) => {
    const kept = new Map<string, B>()
    updated.current.forEach(({ time, bet }, id) => {
      if (time >= startedAt - BETS_MAX_AGE_MS) kept.set(id, bet)
    })
    const since = liveCopySince(startedAt)
    return (id: string): B | undefined => since(id) ?? kept.get(id)
  }
  // Each bet with the copy a live update left, as it arrives: that copy may
  // be forgotten by the time React runs the update that shows the bet.
  const withLiveCopies = (bets: B[]) =>
    bets.map((bet) => combineCopies(bet, liveCopy(bet.id)))
  // The copies live updates left that may be newer than a read that started
  // at startedAt.
  const copiesSince = (startedAt: number) =>
    Array.from(updated.current.values())
      .filter(({ time }) => time >= startedAt - BETS_MAX_AGE_MS)
      .map(({ bet }) => bet)
  return { record, liveCopy, liveCopiesSince, withLiveCopies, copiesSince }
}

// Whether a read is too old to be placed against live updates: ones made
// since its floor may be forgotten.
const isTooOld = (startedAt: number) =>
  liveNow() - (startedAt - BETS_MAX_AGE_MS) > LIVE_UPDATE_MEMORY_MS

// Orders known closed, and when: filled or cancelled (a broadcast, a cancel's
// reply), or left out of a read of their market's open orders after the
// user's own trade. An order never opens again, so a copy that shows it open
// (a broadcast that arrives late, a cached page load) is older. Shared by the
// views, so one mounted since knows them too.
const closedOrders = new Map<string, { time: number; contractId: string }>()
// The same orders by market, and each market's as a set kept until they
// change (closedNow): an update queued on one market doesn't go through
// every market's.
const closedByMarket = new Map<string, Set<string>>()
const closedSnapshots = new Map<string, ReadonlySet<string>>()
const setClosed = (id: string, time: number, contractId: string) => {
  if (!closedOrders.has(id)) {
    const ids = closedByMarket.get(contractId) ?? new Set<string>()
    ids.add(id)
    closedByMarket.set(contractId, ids)
    closedSnapshots.delete(contractId)
  }
  closedOrders.set(id, { time, contractId })
}
const deleteClosed = (id: string, contractId: string) => {
  closedOrders.delete(id)
  const ids = closedByMarket.get(contractId)
  ids?.delete(id)
  if (ids && !ids.size) closedByMarket.delete(contractId)
  closedSnapshots.delete(contractId)
}
// Per market, the latest time an order was learnt closed of those forgotten
// (pruned from closedOrders): a load whose floor is no later can't be placed
// against the closes it may predate (closesForgottenSince). Kept while a load
// of the market is out: one sent later has a later floor.
const forgottenCloses = new Map<string, number>()
// Per market, the open orders loads out (any view's).
const marketLoadsOut = new Map<string, number>()
const closesForgottenSince = (contractId: string, floor: number) =>
  (forgottenCloses.get(contractId) ?? -Infinity) >= floor
// Where a market's open orders are stored (useUnfilledBets).
const unfilledBetsKey = (contractId: string) => `unfilled-bets-${contractId}`
// The open orders views mounted, by market, told when one of its orders is
// learnt closed: one may show it.
const closedListeners = new Map<string, Set<() => void>>()
// Drops the orders known closed from a market's stored orders, as last
// stored (any view may have stored them), once for its views.
const dropClosedStored = (contractId: string) =>
  updatePersistentInMemoryState<LimitBet[] | undefined>(
    unfilledBetsKey(contractId),
    (stored) => stored && stillOpen(stored, Date.now())
  )
const recordClosed = (orders: Pick<Bet, 'id' | 'contractId'>[]) => {
  if (!orders.length) return
  const now = liveNow()
  // An order learnt closed again now isn't forgotten: its close is known.
  const again = new Set(orders.map((order) => order.id))
  closedOrders.forEach(({ time, contractId }, id) => {
    if (time >= now - LIVE_UPDATE_MEMORY_MS || again.has(id)) return
    deleteClosed(id, contractId)
    forgottenCloses.set(
      contractId,
      Math.max(forgottenCloses.get(contractId) ?? -Infinity, time)
    )
  })
  forgottenCloses.forEach((_, contractId) => {
    if (!marketLoadsOut.get(contractId)) forgottenCloses.delete(contractId)
  })
  // The markets with an order learnt closed just now.
  const learnt = uniq(
    orders
      .filter((order) => !closedOrders.has(order.id))
      .map((order) => order.contractId)
  )
  orders.forEach((order) => setClosed(order.id, now, order.contractId))
  // After the update that learnt it, which can run while React renders.
  if (learnt.length)
    Promise.resolve().then(() =>
      learnt.forEach((contractId) => {
        dropClosedStored(contractId)
        closedListeners.get(contractId)?.forEach((listener) => listener())
      })
    )
}
// A cancel's reply closes its orders, whether or not a view of them is
// mounted to hear it.
onOwnTrade((trade) => recordClosed(trade.bets ?? []))
const isClosed = (bet: Bet) => !!(bet.isFilled || bet.isCancelled)
/** Orders a list of bets holds filled or cancelled (a read, a load or a
 * broadcast, e.g. a page of trade history): closed, whatever an open orders
 * list's cached read holds. */
export const recordClosedOrders = (bets: Bet[]) =>
  recordClosed(
    bets.filter((bet) => bet.limitProb !== undefined && isClosed(bet))
  )
// The orders shown with the fills a load's copies of them hold (an order
// only moves forward: combineCopies), still open. The same array if none
// changed and all are.
const withFills = (
  shown: LimitBet[],
  loaded: LimitBet[],
  now: number,
  closed?: ReadonlySet<string>
) => {
  const loadedById = new Map(loaded.map((bet) => [bet.id, bet]))
  const next = shown.map((bet) => {
    const copy = loadedById.get(bet.id)
    return copy ? combineCopies(bet, copy) : bet
  })
  return stillOpen(
    next.every((bet, i) => bet === shown[i]) ? shown : next,
    now,
    closed
  )
}
// The market's orders known closed now. An update queued now filters them
// too when React runs it: they may be forgotten by then (a view Suspense
// hides runs its updates as it shows again).
const noneClosed: ReadonlySet<string> = new Set()
const closedNow = (contractId: string): ReadonlySet<string> => {
  const ids = closedByMarket.get(contractId)
  if (!ids) return noneClosed
  const snapshot = closedSnapshots.get(contractId) ?? new Set(ids)
  closedSnapshots.set(contractId, snapshot)
  return snapshot
}
// The orders still open: neither closed (or expired) nor known to be (or
// known when the update was queued: closed). The same array if all are.
const stillOpen = (
  bets: LimitBet[],
  now: number,
  closed?: ReadonlySet<string>
) => {
  const open = bets.filter(
    (bet) =>
      isOpenOrder(bet, now) && !closedOrders.has(bet.id) && !closed?.has(bet.id)
  )
  return open.length === bets.length ? bets : open
}

export function useBetsOnce(
  api: (params: APIParams<'bets'>) => Promise<APIResponse<'bets'>>,
  options: APIParams<'bets'>
) {
  const [bets, setBets] = usePersistentInMemoryState<Bet[] | undefined>(
    undefined,
    `use-bets-${JSON.stringify(options)}`
  )

  // Only the latest request counts, so one for earlier options landing late
  // can't replace its results.
  const latestRequest = useRef(0)
  useEffectCheckEquality(() => {
    const requestId = ++latestRequest.current
    api(options ?? {}).then((bets) => {
      recordClosedOrders(bets)
      if (requestId === latestRequest.current) setBets(bets)
    })
  }, [options])

  return bets
}

export const useContractBets = (
  contractId: string,
  opts: APIParams<'bets'> & { enabled?: boolean },
  useIsPageVisible: () => boolean,
  api: (params: APIParams<'bets'>) => Promise<APIResponse<'bets'>>
) => {
  const { enabled = true, ...apiOptions } = {
    contractId,
    ...opts,
  }
  const optionsKey = JSON.stringify(apiOptions)
  // Whether the list takes a bet.
  const listed = (bet: Bet) => !betShouldBeFiltered(bet, apiOptions)
  // The list with bets merged in (mergeReadBets), all filtered after merging:
  // a filter can depend on a bet's progress (e.g. open orders only, and a
  // broadcast may have filled one shown). The same list if what it shows is
  // unchanged.
  const mergeListed = (
    currentBets: Bet[],
    bets: Bet[],
    liveCopy: (id: string) => Bet | undefined
  ) => {
    const next = mergeReadBets(currentBets, bets, liveCopy).filter(listed)
    return next.length === currentBets.length &&
      next.every((bet, i) => bet === currentBets[i])
      ? currentBets
      : next
  }

  // Keyed: a read landing just after the options change merges into the list
  // stored for its own options, not the previous options' (e.g. another
  // account's trades). What's stored is what main stores: each view's list
  // as page loads and live updates leave it. A read after the user's own
  // trade and a cancel's reply change only what this view shows (local).
  const [newBets, setNewBets] = useKeyedPersistentInMemoryState<Bet[]>(
    [],
    `${optionsKey}-bets`
  )

  // When each of the list's loads out started: the live copies a load may be
  // older than are kept until it lands.
  const loadsOut = useLazyRef(() => new Set<{ startedAt: number }>())
  const liveUpdates = useLiveBetUpdates<Bet>(() =>
    loadsOut.current.size
      ? Math.min(...Array.from(loadsOut.current, (l) => l.startedAt)) -
        BETS_MAX_AGE_MS
      : Infinity
  )

  // For the options shown (useEvent): a broadcast handler subscribed under
  // earlier options (e.g. another account's) adds to this list, and keeps
  // only the bets it takes. Each is combined with the copy shown and the one
  // a live update left (mergeReadBets), so a load that holds an order filled
  // shows it filled, an older copy can't take back fills or a close shown
  // or heard already, and a load that changes nothing keeps the list and its
  // bets as they were.
  const addBets = useEvent((bets: Bet[]) => {
    recordClosedOrders(bets)
    const incoming = liveUpdates.withLiveCopies(bets)
    setNewBets((currentBets) =>
      mergeListed(currentBets, incoming, liveUpdates.liveCopy)
    )
  })

  const isPageVisible = useIsPageVisible()

  // A load adds the bets live updates (a read after the user's own trade,
  // broadcasts) left since its floor that it leaves out: a cached copy can be
  // older than them, and the list shows them alone (e.g. after a switch to
  // another account and back, it starts from the list stored).
  const addLoaded = useEvent((bets: Bet[], startedAt: number) => {
    const ids = new Set(bets.map((bet) => bet.id))
    const heard = liveUpdates
      .copiesSince(startedAt)
      .filter((bet) => bet.contractId === contractId && !ids.has(bet.id))
    addBets(heard.length ? [...bets, ...heard] : bets)
  })

  useEffect(() => {
    if (isPageVisible && enabled) {
      const load = { startedAt: liveNow() }
      loadsOut.current.add(load)
      api(apiOptions).then(
        (bets) => {
          loadsOut.current.delete(load)
          addLoaded(bets, load.startedAt)
        },
        (error) => {
          loadsOut.current.delete(load)
          throw error
        }
      )
    }
  }, [optionsKey, enabled, isPageVisible])

  // The list shown, as its state setter targets it.
  const shownKey = useCommittedRef(optionsKey)
  const mounted = useIsMountedRef()

  useApiSubscription({
    topics: [`contract/${contractId}/new-bet`],
    onBroadcast: (msg) => {
      const bets = msg.data.bets as Bet[]
      liveUpdates.record(bets)
      addBets(bets)
    },
    enabled,
  })

  // Filtered as updated: a filter can depend on a bet's progress (e.g. open
  // orders only). For the options shown (useEvent), as addBets: the
  // subscription outlives a change of options on the same market (e.g.
  // another account's trades).
  const updateListed = useEvent((update: SetStateAction<Bet[]>) =>
    setNewBets((currentBets) => {
      const next = typeof update === 'function' ? update(currentBets) : update
      return next.every(listed) ? next : next.filter(listed)
    })
  )
  listenToOrderUpdates(contractId, updateListed, enabled, liveUpdates.record)

  // The user's own cancelled order shows at once, from the cancel's reply.
  // Listened to from the commit that shows the list, so a reply landing
  // before effects run isn't missed.
  useSafeLayoutEffect(() => {
    if (!enabled) return
    const key = optionsKey
    return onOwnTrade((trade) => {
      if (trade.contractId !== contractId || !trade.bets?.length) return
      // As they arrive, with the copies live updates left: those may be
      // forgotten by the time React runs the update.
      const arrived = liveNow()
      const replies = liveUpdates.record(
        trade.bets.map((reply: Bet) =>
          asCancelled(reply, liveUpdates.liveCopy(reply.id))
        )
      )
      // Until this effect is cleaned up, the list shown can already be
      // another one's (e.g. after an account switch).
      if (shownKey.current !== key) return
      setNewBets(
        (currentBets) => {
          const shownById = new Map(currentBets.map((bet) => [bet.id, bet]))
          // With the fills the list shows, recorded as they arrived too: a
          // load landing later can hold the order from before them.
          const cancelled = liveUpdates.record(
            replies.map((reply) => asCancelled(reply, shownById.get(reply.id))),
            arrived
          )
          // Orders the list neither shows nor takes change nothing: it keeps
          // its identity.
          const changes = cancelled.filter(
            (bet) => shownById.has(bet.id) || listed(bet)
          )
          if (!changes.length) return currentBets
          return sortBy(
            uniqBy([...changes, ...currentBets], 'id'),
            'createdTime'
          ).filter(listed)
        },
        { local: true }
      )
    })
  }, [optionsKey, enabled])

  // The user's own trades show (e.g. in "Your trades", fed by the page's bets
  // since it loaded) even if their broadcasts are missed. Only lists bounded
  // by a user or a start time are read again after any trade: others can be
  // long. A list of bets made in reply to comments (comment threads) is read
  // again after the user's own one. Not a list of one kind of bet (e.g. open
  // orders): a bet leaves it as it changes, which merging a read can't show
  // (useUnfilledBets reads open orders).
  const isBounded = !!apiOptions.userId || apiOptions.afterTime !== undefined
  const commentRepliesOnly = !isBounded && !!apiOptions.commentRepliesOnly
  const oneKind = apiOptions.kinds !== undefined
  useRefreshAfterOwnTrade(
    enabled && !oneKind && (isBounded || commentRepliesOnly)
      ? contractId
      : undefined,
    BETS_MAX_AGE_MS,
    async (notBefore, isCurrent) => {
      const key = optionsKey
      const isShown = () =>
        mounted.current && isCurrent() && shownKey.current === key
      const result = await readBets(
        key,
        notBefore,
        () => api(apiOptions),
        () => !isShown()
      )
      if (!result) return
      const { value: bets } = result
      // For the open orders lists too, whether or not this list still shows.
      recordClosedOrders(bets)
      // Copies are ordered by how far along they are, so a read landing
      // after a newer one can't roll a bet back.
      if (!isShown()) return
      // Too old to place: the trade is read again (useRefreshAfterOwnTrade).
      if (isTooOld(result.startedAt)) return false
      // With the copies live updates left, and recorded as one: the list
      // shows it alone, so a load after a switch away and back can hold the
      // bets from before.
      const read = liveUpdates.record(bets)
      setNewBets(
        (currentBets) => mergeListed(currentBets, read, liveUpdates.liveCopy),
        { local: true }
      )
      return true
    },
    commentRepliesOnly
  )

  return newBets
}

// onUpdates may return the copies to show instead (e.g. combined with copies
// recorded earlier). Each is combined with the copy shown: a broadcast that
// arrives late can't take back fills or a close shown already.
export const listenToOrderUpdates = (
  contractId: string,
  setNewBets: Dispatch<SetStateAction<Bet[]>>,
  enabled: boolean,
  onUpdates?: (bets: LimitBet[]) => Bet[] | void
) => {
  useApiSubscription({
    topics: [`contract/${contractId}/orders`],
    onBroadcast: (msg) => {
      const betUpdates = msg.data.bets as LimitBet[]
      // Shared with the open orders lists (one mounted later included): a
      // cached read can still hold the order open.
      recordClosed(betUpdates.filter(isClosed))
      const updates: Bet[] = onUpdates?.(betUpdates) || betUpdates
      const updatesById = new Map(updates.map((bet) => [bet.id, bet]))
      setNewBets((currentBets) => {
        // Orders not shown change nothing: the list keeps its identity.
        if (!currentBets.some((bet) => updatesById.has(bet.id)))
          return currentBets
        return currentBets.map((bet) => {
          const update = updatesById.get(bet.id)
          return update ? combineCopies(update, bet) : bet
        })
      })
    },
    enabled,
  })
}
export const listenToUserOrders = (
  userId: string,
  setNewBets: Dispatch<SetStateAction<LimitBet[]>>,
  enabled: boolean
) => {
  useApiSubscription({
    topics: [`user/${userId}/orders`],
    onBroadcast: (msg) => {
      const betUpdates = msg.data.bets as LimitBet[]
      console.log('betUpdates', betUpdates)
      setNewBets((currentBets) => {
        const currentBetsMap = new Map(currentBets.map((bet) => [bet.id, bet]))
        betUpdates.forEach((updatedBet) => {
          currentBetsMap.set(updatedBet.id, updatedBet)
        })
        return Array.from(currentBetsMap.values())
      })
    },
    enabled,
  })
}

export function betShouldBeFiltered(bet: Bet, options?: APIParams<'bets'>) {
  if (!options) {
    return false
  }
  const shouldBeFiltered =
    // if contract filter exists, and bet doesn't match contract
    (options.contractId && bet.contractId != options.contractId) ||
    // if user filter exists, and bet doesn't match user
    (options.userId && bet.userId != options.userId) ||
    // if answer filter exists, and bet isn't on that answer
    (options.answerId && bet.answerId !== options.answerId) ||
    // if afterTime filter exists, and bet is before that time
    (options.afterTime && bet.createdTime <= options.afterTime) ||
    // if beforeTime filter exists, and bet is after that time
    (options.beforeTime !== undefined &&
      bet.createdTime >= options.beforeTime) ||
    // if redemption filter is true, and bet is redemption
    (options.filterRedemptions && bet.isRedemption) ||
    // if open-limit kind exists, and bet is not filled/cancelled
    (options.kinds === 'open-limit' && (bet.isFilled || bet.isCancelled)) ||
    // if commentRepliesOnly is true, and bet is not a comment reply
    (options.commentRepliesOnly && !bet.replyToCommentId) ||
    // if minAmount exists, and bet amount is below the minimum
    (options.minAmount !== undefined &&
      Math.abs(bet.amount) < options.minAmount) ||
    // if excludeApi is true, and bet was made via API
    (options.excludeApi && bet.isApi)

  return shouldBeFiltered
}

export const useSubscribeGlobalBets = (options?: APIParams<'bets'>) => {
  const [newBets, setNewBets] = usePersistentInMemoryState<Bet[]>(
    [],
    'global-new-bets'
  )

  const addBets = (bets: Bet[]) => {
    setNewBets((currentBets) => {
      const uniqueBets = sortBy(
        uniqBy([...currentBets, ...bets], 'id'),
        'createdTime'
      )
      return uniqueBets.filter((b) => !betShouldBeFiltered(b, options))
    })
  }

  useApiSubscription({
    topics: [`global/new-bet`],
    onBroadcast: (msg) => {
      addBets(msg.data.bets as Bet[])
    },
  })

  return newBets
}

export const useUnfilledBets = (
  contractId: string,
  api: (params: APIParams<'bets'>) => Promise<APIResponse<'bets'>>,
  useIsPageVisible: () => boolean,
  options?: {
    enabled?: boolean
  }
) => {
  const { enabled = true } = options ?? {}

  // Keyed: a read or live update landing just after the view moves to
  // another market goes into that market's stored orders, not the previous
  // market's.
  const storeKey = unfilledBetsKey(contractId)
  // When a page load, or a read after the user's own trade, last replaced
  // the orders shown: a read whose floor is earlier can't be placed against
  // it.
  const lastLoad = useLazyRef(() => createReplaceMark(-Infinity))
  // The copies a load dropped (out of order) or a read held of orders, each
  // kept with the most fills: one the view didn't show then can come in
  // later (by a load, a read or a broadcast) as an older copy, and a read's
  // are shown by this view alone (a load after it moves away and back can
  // be older). An order only moves forward, so its fills are added to that
  // copy. Never used to keep an order a read leaves out. Each is kept, from
  // when it was last added to, for as long as a copy that can still apply
  // may be older.
  const droppedCopies = useLazyRef(
    () => new Map<string, { time: number; bet: LimitBet }>()
  )
  // The view's loads out, by number, with when each started.
  const loadsOut = useLazyRef(() => new Map<number, number>())
  const withDroppedFills = (bet: LimitBet) =>
    combineCopies(bet, droppedCopies.current.get(bet.id)?.bet)
  const keepDroppedCopies = (bets: LimitBet[]) => {
    const now = liveNow()
    // And while a load of this view's that may be older is out.
    const firstOut = Math.min(...loadsOut.current.values())
    droppedCopies.current.forEach(({ time }, id) => {
      if (
        time < now - LIVE_UPDATE_MEMORY_MS - BETS_MAX_AGE_MS &&
        time < firstOut - BETS_MAX_AGE_MS
      )
        droppedCopies.current.delete(id)
    })
    bets.forEach((bet) =>
      droppedCopies.current.set(bet.id, {
        time: now,
        bet: withDroppedFills(bet),
      })
    )
  }
  // Orders another view stored after this one rendered (e.g. between its
  // commit and effects) are taken up like orders restored from memory (see
  // below): a read from before is taken again. What's stored is what main
  // stores: each view's orders as page loads and live updates leave them
  // (and less the orders learnt closed: dropClosedStored). A read after the
  // user's own trade, a cancel's reply and the orders a view drops as closed
  // change only what it shows (local).
  const [bets, setBets] = useKeyedPersistentInMemoryState<
    LimitBet[] | undefined
  >(undefined, storeKey, () => markReplaced(lastLoad.current, liveNow()))

  // Each added copy is combined with the copy shown, so a broadcast that
  // arrives late can't take back fills a read showed. Only the shown
  // market's orders are added (useEvent: for the market shown): a broadcast
  // for the market the view just left can land before its subscription
  // moves.
  const addBets = useEvent(
    (newBets: LimitBet[], options?: { local?: boolean }) => {
      const ours = newBets.filter((bet) => bet.contractId === contractId)
      if (!ours.length) return
      // As they arrive: a dropped load's fills and the closes known may be
      // forgotten by the time React runs the update.
      const incoming = ours.map(withDroppedFills)
      const closed = closedNow(contractId)
      setBets((bets, fromStore) => {
        // Orders taken from memory, which another view may have stored: like a
        // restore, so a read from before can't remove one this view never
        // loaded.
        if (fromStore) markReplaced(lastLoad.current, liveNow())
        const shownById = new Map((bets ?? []).map((bet) => [bet.id, bet]))
        const added = incoming.map((bet) =>
          combineCopies(bet, shownById.get(bet.id))
        )
        return stillOpen(
          sortBy(uniqBy([...added, ...(bets ?? [])], 'id'), 'createdTime'),
          Date.now(),
          closed
        )
      }, options)
    }
  )

  const isPageVisible = useIsPageVisible()
  const params = { contractId, kinds: 'open-limit', order: 'asc' } as const

  // Orders restored from memory (the list mounted again, or the view back on
  // a market) may be any age, and the live updates since may be missed: like
  // a page load. Marked as they're shown, so a read from before is taken
  // again. Orders closed meanwhile go (e.g. by a cancel whose reply came
  // while no list was mounted).
  // The view's own list only: one Suspense kept while hidden can be older
  // than what's stored, which drops them as last stored. The same market's
  // orders shown again after Suspense hid them aren't restored: the view kept
  // them, and its live updates and loads, while hidden.
  const lastShownKey = useRef<string>()
  useSafeLayoutEffect(() => {
    const shownAgain = lastShownKey.current === storeKey
    lastShownKey.current = storeKey
    if (!hasPersistentInMemoryState(storeKey)) {
      // Nothing shown for this market: another market's loads don't hold
      // its reads back.
      if (!shownAgain) lastLoad.current = createReplaceMark(-Infinity)
      return
    }
    if (!shownAgain) markReplaced(lastLoad.current, liveNow())
    dropClosedStored(contractId)
    const closed = closedNow(contractId)
    setBets((shown) => shown && stillOpen(shown, Date.now(), closed), {
      local: true,
    })
  }, [storeKey])
  // An order learnt closed elsewhere (e.g. by the user's trades list) goes
  // from what this view shows, without storing its list over the market's
  // stored orders (another view may have stored since this one did): those
  // drop it once, as last stored (recordClosed). Listened to from the commit
  // that shows the orders, and checked then: one learnt before effects run
  // isn't missed. Still listened to while Suspense hides the view (until
  // passive cleanup), with the closes known as it hears them: they may be
  // forgotten by the time it shows again and React runs the update.
  const onClosed = useEvent(() => {
    const closed = closedNow(contractId)
    setBets(
      (shown, fromStore) => {
        if (fromStore) markReplaced(lastLoad.current, liveNow())
        return shown && stillOpen(shown, Date.now(), closed)
      },
      { local: true }
    )
  })
  useSafeLayoutEffect(() => {
    // One learnt since this render, if any: only then, as an update here
    // runs effects early.
    if (bets && stillOpen(bets, Date.now()) !== bets) {
      dropClosedStored(contractId)
      onClosed()
    }
    const listeners = closedListeners.get(contractId) ?? new Set()
    closedListeners.set(contractId, listeners)
    listeners.add(onClosed)
  }, [storeKey])
  useEffect(
    () => () => {
      const listeners = closedListeners.get(contractId)
      listeners?.delete(onClosed)
      if (listeners && !listeners.size) closedListeners.delete(contractId)
    },
    [storeKey]
  )
  const liveUpdates = useLiveBetUpdates<LimitBet>()
  // The market whose orders are shown, as the state setter targets it.
  const shownContractId = useCommittedRef(contractId)
  const mounted = useIsMountedRef()
  // Kept while Suspense hides the view: an ordinary load still applies then.
  const alive = useIsAliveRef()
  // The newest read applied, so an older one landing later is dropped.
  const lastApplied = useRef({ contractId: '', startedAt: -Infinity })
  // When a read last placed each market's orders: a load whose cached copy
  // can be older than that (its floor is earlier) may predate what it showed.
  const readsLanded = useLazyRef(() => new Map<string, number>())
  const isEnabled = useCommittedRef(enabled)
  // Adds only the fills a response's copies hold to the orders shown (an
  // order only moves forward): from a load out of order, or a read put off.
  // To what this view shows only, as a read is.
  const addFills = (marketId: string, response: LimitBet[]) => {
    // As it lands: the closes known, and a dropped load's fills, may be
    // forgotten by the time React runs the update.
    const closed = closedNow(marketId)
    const copies = response.map(withDroppedFills)
    keepDroppedCopies(copies)
    setBets(
      (shown, fromStore) => {
        // Taken from memory, which another view may have stored: like a
        // restore (see addBets).
        if (fromStore) markReplaced(lastLoad.current, liveNow())
        return shown && withFills(shown, copies, Date.now(), closed)
      },
      { local: true }
    )
  }
  // Loads apply in the order sent: one sent before a load already shown, or
  // before the view moved to another market and back, is dropped. An earlier
  // one still shows while a later one is out.
  const loads = useRef({ sent: 0, shown: 0, visitStart: 0, contractId: '' })
  // Loads again when a load that would be shown took too long to land: at
  // once, or if a later load is out, when the later loads have all failed
  // (one that lands decides for itself).
  const [reloads, setReloads] = useState(0)
  // The load whose reload is owed, if one is: settled by a later load.
  const reloadOwedBy = useRef<number>()
  const laterLoadOut = (load: number) =>
    Array.from(loadsOut.current.keys()).some((other) => other > load)
  // Reads the market's open orders, started no earlier than notBefore, and
  // places them against the live updates since: after the user's own trade
  // (isCurrent: while that's still wanted), or to settle loads that disagree
  // (settling: kept while Suspense hides the view, as a load is).
  const readOrders = useEvent(
    async (
      notBefore: number,
      isCurrent: () => boolean,
      settling = false
    ): Promise<boolean | void> => {
      const readContractId = contractId
      const isOnMarket = () =>
        (settling ? alive : mounted).current &&
        shownContractId.current === readContractId
      const isShown = () => isOnMarket() && isCurrent()
      const result = await readAfterChanges({
        notBefore,
        maxAgeMs: BETS_MAX_AGE_MS,
        read: (readNotBefore, cancelled) =>
          readBets(
            JSON.stringify(params),
            readNotBefore,
            () => api(params),
            cancelled
          ).then((landed) => {
            // A read that settles loads, put off while it was out (by a load
            // out of order): the read after it sets which orders show, but
            // its fills hold (an order only moves forward).
            if (landed && settling && !isCurrent() && isOnMarket())
              addFills(readContractId, landed.value as LimitBet[])
            return landed
          }),
        lastChange: () => lastLoad.current.time,
        // Not taken again for orders the view no longer shows.
        cancelled: () => !isShown(),
      })
      if (!result) return
      const { value, startedAt } = result
      const applied = lastApplied.current
      if (!isShown()) return
      // Too old to place: read again (useRefreshAfterOwnTrade, settleLater).
      if (isTooOld(startedAt)) return false
      if (
        applied.contractId === readContractId &&
        startedAt <= applied.startedAt
      )
        return
      lastApplied.current = { contractId: readContractId, startedAt }
      readsLanded.current.set(readContractId, liveNow())
      // Marked now, before the update runs: a read checked after this one
      // lands is taken again, even if React hasn't run this update yet.
      const update = {}
      markReplaced(lastLoad.current, liveNow(), update)
      // As it lands: the closes known, a dropped load's fills, and the live
      // copies it's placed against may be forgotten by the time React runs
      // the update.
      const read = (value as LimitBet[]).map(withDroppedFills)
      keepDroppedCopies(read)
      const closed = closedNow(readContractId)
      const liveSince = liveUpdates.liveCopiesSince(startedAt)
      setBets(
        (shown, fromStore) => {
          // A page load since this one was checked may be newer.
          if (
            replacedAt(lastLoad.current, update) >=
            startedAt - BETS_MAX_AGE_MS
          )
            return shown
          // Only the market's own orders, whatever the list holds.
          const all = shown ?? []
          const base = all.every((bet) => bet.contractId === readContractId)
            ? all
            : all.filter((bet) => bet.contractId === readContractId)
          // Expiry aside (a time of 0): this device's clock may be wrong, so
          // an order it shows expired isn't taken as closed.
          const next = reconcileOpenOrders(
            base,
            read,
            liveSince,
            0,
            // A full page may leave orders out: then none are removed. Nor
            // from orders taken from memory, which another view may have
            // stored: this view can't place the read against them.
            value.length < NON_POINTS_BETS_LIMIT && !fromStore
          )
          // The market's orders the read closed or left out are closed.
          const nextIds = new Set(next.map((bet) => bet.id))
          recordClosed(base.filter((bet) => !nextIds.has(bet.id)))
          return stillOpen(next, Date.now(), closed)
        },
        { local: true }
      )
      return true
    }
  )
  // Loads in flight together (or a load and a read after the user's own
  // trade) can reach the database in either order: the one sent later isn't
  // necessarily newer. A load dropped for one shown before it may hold the
  // newer orders, so they're read again (placed against the live updates
  // since) once a cached copy can't be from before it landed: one read, put
  // off by each load dropped before it lands (a read put off is dropped).
  // One that lands too late to place loads orders again instead, as a
  // refocus does.
  const settle = useRef<{
    at: number
    timer?: ReturnType<typeof setTimeout>
  }>({ at: -Infinity })
  const settleLater = (readContractId: string) => {
    if (!isEnabled.current) return
    const next = settle.current
    next.at = Math.max(next.at, liveNow() + BETS_MAX_AGE_MS + 1)
    clearTimeout(next.timer)
    next.timer = setTimeout(() => {
      next.timer = undefined
      const at = next.at
      // Not for a market the view left, nor once put off.
      const isCurrent = () => settle.current === next && next.at === at
      const isWanted = () =>
        isCurrent() &&
        isEnabled.current &&
        alive.current &&
        shownContractId.current === readContractId
      if (!isWanted()) return
      // Too late to place: read once more, from now; loaded if that is too.
      readOrders(at, isCurrent, true).then((placed) => {
        if (placed !== false || !isWanted()) return
        readOrders(liveNow(), isCurrent, true).then((again) => {
          if (again === false && isWanted()) setReloads((count) => count + 1)
        }, console.error)
      }, console.error)
    }, next.at - liveNow())
  }
  useEffect(() => () => clearTimeout(settle.current.timer), [])

  useEffect(() => {
    const order = loads.current
    if (order.contractId !== contractId) {
      order.contractId = contractId
      order.visitStart = order.sent + 1
      reloadOwedBy.current = undefined
      clearTimeout(settle.current.timer)
      settle.current = { at: -Infinity }
    }
    if (!enabled) {
      clearTimeout(settle.current.timer)
      settle.current = { at: -Infinity }
      return
    }
    const loadContractId = contractId
    const load = ++order.sent
    const startedAt = liveNow()
    loadsOut.current.set(load, startedAt)
    marketLoadsOut.set(
      loadContractId,
      (marketLoadsOut.get(loadContractId) ?? 0) + 1
    )
    const settled = () => {
      loadsOut.current.delete(load)
      const out = (marketLoadsOut.get(loadContractId) ?? 1) - 1
      if (out > 0) marketLoadsOut.set(loadContractId, out)
      else marketLoadsOut.delete(loadContractId)
    }
    const isShown = () =>
      alive.current && shownContractId.current === loadContractId
    api(params).then(
      // Reset bets instead of adding to existing, since we want to exclude those recently filled/cancelled.
      (bets) => {
        settled()
        // For the market shown: the view may have moved on.
        if (!isShown()) return
        const loaded = bets as LimitBet[]
        // As it lands: the closes known, and a dropped load's fills, may be
        // forgotten by the time React runs the update.
        const closed = closedNow(loadContractId)
        // Loads set which orders show in the order they were sent. One sent
        // before a load already shown, or before the view moved away and
        // back, or whose cached copy can be older than a read of the market
        // placed after the user's own trade (its floor is before that read
        // landed), only adds the fills its copies hold: copies are ordered
        // by progress, so that's safe from any load. Orders are read again
        // (settleLater): it may be the newer. To what this view shows only:
        // it stores nothing (its list can be older than one another view
        // stored since).
        const outOfOrder = load < order.visitStart || load <= order.shown
        const superseded =
          outOfOrder ||
          startedAt - BETS_MAX_AGE_MS <
            (readsLanded.current.get(loadContractId) ?? -Infinity)
        // One that may predate a close of the market's that's been forgotten
        // since (a load out for minutes) adds only its fills too, and orders
        // are loaded again (rather than read: a later load decides), unless
        // a later load is out.
        const tooOld = closesForgottenSince(
          loadContractId,
          startedAt - BETS_MAX_AGE_MS
        )
        const reload = tooOld && !outOfOrder
        if (superseded || tooOld) {
          if (superseded && !reload && load >= order.visitStart)
            settleLater(loadContractId)
          if (reload) {
            if (laterLoadOut(load))
              reloadOwedBy.current = Math.max(reloadOwedBy.current ?? 0, load)
            else {
              reloadOwedBy.current = undefined
              setReloads((count) => count + 1)
            }
          }
          addFills(loadContractId, loaded)
          return
        }
        if (load > (reloadOwedBy.current ?? Infinity))
          reloadOwedBy.current = undefined
        order.shown = load
        markReplaced(lastLoad.current, liveNow())
        const fromLoad = loaded.map(withDroppedFills)
        // The orders the load holds, each with the fills shown of it.
        setBets((shown) => {
          const shownById = new Map((shown ?? []).map((bet) => [bet.id, bet]))
          return stillOpen(
            fromLoad.map((bet) => {
              const copy = shownById.get(bet.id)
              return copy ? combineCopies(copy, bet) : bet
            }),
            Date.now(),
            closed
          )
        })
      },
      (error) => {
        settled()
        console.error(error)
        // The reload a load landing too late left to the loads after it,
        // once none is out.
        const owedBy = reloadOwedBy.current
        if (owedBy !== undefined && !laterLoadOut(owedBy) && isShown()) {
          reloadOwedBy.current = undefined
          setReloads((count) => count + 1)
        }
      }
    )
  }, [enabled, contractId, isPageVisible, reloads])

  useApiSubscription({
    enabled,
    topics: [`contract/${contractId}/orders`],
    onBroadcast: ({ data }) => {
      // As combined with the copies known: a late broadcast can't reopen an
      // order a cancel's reply closed.
      const bets = liveUpdates.record(data.bets as LimitBet[])
      recordClosed(bets.filter(isClosed))
      addBets(bets)
    },
  })

  // The user's own cancelled order goes at once, from the cancel's reply.
  // Listened to from the commit that shows the orders (as they're restored),
  // so a reply landing before effects run isn't missed.
  useSafeLayoutEffect(() => {
    if (!enabled) return
    return onOwnTrade((trade) => {
      if (trade.contractId !== contractId || !trade.bets?.length) return
      // Recorded closed already (see closedOrders).
      const cancelled = liveUpdates.record(
        trade.bets.map((reply) =>
          asCancelled(reply, liveUpdates.liveCopy(reply.id))
        )
      )
      // Until this effect is cleaned up, the orders shown can already be
      // another market's.
      if (shownContractId.current !== contractId) return
      addBets(cancelled, { local: true })
    })
  }, [contractId, enabled])

  // The user's own order shows placed, filled or cancelled even if its
  // broadcast is missed.
  useRefreshAfterOwnTrade(
    enabled ? contractId : undefined,
    BETS_MAX_AGE_MS,
    (notBefore, isCurrent) => readOrders(notBefore, isCurrent)
  )

  return bets
}

export const useUnfilledBetsAndBalanceByUserId = (
  contractId: string,
  api: (params: APIParams<'bets'>) => Promise<APIResponse<'bets'>>,
  usersApi: (
    params: APIParams<'users/by-id/balance'>
  ) => Promise<APIResponse<'users/by-id/balance'>>,
  useIsPageVisible: () => boolean
) => {
  const unfilledBets =
    useUnfilledBets(contractId, api, useIsPageVisible, { enabled: true }) ?? []
  const userIds = uniq(unfilledBets.map((b) => b.userId))
  const balances = useUserBalances(userIds, usersApi, useIsPageVisible) ?? []

  const balanceByUserId = Object.fromEntries(
    balances.map(({ id, balance }) => [id, balance])
  )
  return { unfilledBets, balanceByUserId }
}

const useUserBalances = (
  userIds: string[],
  api: (
    params: APIParams<'users/by-id/balance'>
  ) => Promise<APIResponse<'users/by-id/balance'>>,
  useIsPageVisible: () => boolean
) => {
  const [users, setUsers] = usePersistentInMemoryState<
    { id: string; balance: number }[]
  >([], `user-balances-${userIds.join('-')}`)
  const isPageVisible = useIsPageVisible()

  // Load initial data
  useEffect(() => {
    if (!userIds.length || !isPageVisible) return
    api({ ids: userIds }).then((users) => {
      setUsers(users)
    })
  }, [userIds.join(','), isPageVisible])

  // Subscribe to updates
  useApiSubscription({
    topics: userIds.map((id) => `user/${id}`),
    onBroadcast: ({ data }) => {
      const { user } = data as { user: Partial<User> }
      if (!user) return
      const prevUser = users.find((u) => u.id === user.id)
      if (!prevUser) return
      setUsers((prevUsers) => {
        return prevUsers.map((prevU) =>
          prevU.id === user.id ? { ...prevU, ...user } : prevU
        )
      })
    },
    enabled: userIds.length > 0 && isPageVisible,
  })

  return users
}
