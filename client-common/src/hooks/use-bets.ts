import { API, APIParams, APIResponse } from 'common/api/schema'
import { maxCachedAgeMs } from 'common/api/cache'
import { Bet, LimitBet } from 'common/bet'
import { User } from 'common/user'
import {
  createSharedReader,
  readAfterLiveUpdates,
} from 'common/util/fresh-read'
import { sortBy, uniq, uniqBy } from 'lodash'
import { Dispatch, SetStateAction, useEffect, useRef } from 'react'
import { useApiSubscription } from './use-api-subscription'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { usePersistentInMemoryState } from './use-persistent-in-memory-state'
import { useRefreshAfterOwnTrade } from './use-refresh-after-own-trade'

// How much older than its request a read of bets can be: the CDN and the
// browser cache them. A refresh after the user's own trade waits this long.
const BETS_MAX_AGE_MS = maxCachedAgeMs(API.bets.cache)

// Reads after the user's own trade, shared by the views showing the same list.
const readBets = createSharedReader<APIResponse<'bets'>>()

// Whether an order moved between two copies of a bet: filled further, or
// cancelled. Copies from a read and a broadcast can differ in nothing else
// that's shown.
const hasMoved = (shown: Bet, read: Bet) =>
  shown.amount !== read.amount ||
  shown.shares !== read.shares ||
  !!shown.isFilled !== !!read.isFilled ||
  !!shown.isCancelled !== !!read.isCancelled

// The bets shown, with a read's bets added and its moved orders updated. With
// nothing new, the same list, so its consumers don't run again.
const mergeReadBets = <B extends Bet>(shown: B[], read: B[]) => {
  const shownById = new Map(shown.map((bet) => [bet.id, bet]))
  const updates = read.filter((bet) => {
    const current = shownById.get(bet.id)
    return !current || hasMoved(current, bet)
  })
  if (!updates.length) return shown
  return sortBy(uniqBy([...updates, ...shown], 'id'), 'createdTime')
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

  const [newBets, setNewBets] = usePersistentInMemoryState<Bet[]>(
    [],
    `${optionsKey}-bets`
  )

  const addBets = (bets: Bet[]) => {
    setNewBets((currentBets) => {
      const uniqueBets = sortBy(
        uniqBy([...currentBets, ...bets], 'id'),
        'createdTime'
      )
      return uniqueBets.filter((b) => !betShouldBeFiltered(b, apiOptions))
    })
  }

  const isPageVisible = useIsPageVisible()

  useEffect(() => {
    if (isPageVisible && enabled) {
      api(apiOptions).then(addBets)
    }
  }, [optionsKey, enabled, isPageVisible])

  // When a live update was last applied, to place reads against them.
  const lastLiveUpdate = useRef(0)
  const shownKey = useRef(optionsKey)
  shownKey.current = optionsKey
  const latestRead = useRef(0)

  useApiSubscription({
    topics: [`contract/${contractId}/new-bet`],
    onBroadcast: (msg) => {
      lastLiveUpdate.current = Date.now()
      addBets(msg.data.bets as Bet[])
    },
    enabled,
  })

  listenToOrderUpdates(
    contractId,
    (update) => {
      lastLiveUpdate.current = Date.now()
      setNewBets(update)
    },
    enabled
  )

  // The user's own trades show (e.g. in "Your trades", fed by the page's bets
  // since it loaded) even if their broadcasts are missed. Only lists bounded
  // by a user or a start time are read again: others can be long.
  const isBounded = !!apiOptions.userId || apiOptions.afterTime !== undefined
  useRefreshAfterOwnTrade(
    enabled && isBounded ? contractId : undefined,
    BETS_MAX_AGE_MS,
    async (notBefore) => {
      const key = optionsKey
      const readId = ++latestRead.current
      const bets = await readAfterLiveUpdates({
        notBefore,
        maxAgeMs: BETS_MAX_AGE_MS,
        read: (readNotBefore) =>
          readBets(key, readNotBefore, () => api(apiOptions)),
        lastLiveUpdate: () => lastLiveUpdate.current,
      })
      if (!bets || readId !== latestRead.current || shownKey.current !== key)
        return
      // As new as anything shown, so its copy of a moved order wins.
      setNewBets((currentBets) =>
        mergeReadBets(
          currentBets,
          bets.filter((b) => !betShouldBeFiltered(b, apiOptions))
        )
      )
    }
  )

  return newBets
}

export const listenToOrderUpdates = (
  contractId: string,
  setNewBets: Dispatch<SetStateAction<Bet[]>>,
  enabled: boolean
) => {
  useApiSubscription({
    topics: [`contract/${contractId}/orders`],
    onBroadcast: (msg) => {
      const betUpdates = msg.data.bets as LimitBet[]
      setNewBets((currentBets) =>
        currentBets.map(
          (bet) =>
            betUpdates.find((updatedBet) => updatedBet.id === bet.id) ?? bet
        )
      )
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

  const [bets, setBets] = usePersistentInMemoryState<LimitBet[] | undefined>(
    undefined,
    `unfilled-bets-${contractId}`
  )

  const addBets = (newBets: LimitBet[]) => {
    setBets((bets) => {
      return sortBy(
        uniqBy([...newBets, ...(bets ?? [])], 'id'),
        'createdTime'
      ).filter(
        (bet) =>
          !bet.isFilled &&
          !bet.isCancelled &&
          (!bet.expiresAt || bet.expiresAt > Date.now())
      )
    })
  }

  const isPageVisible = useIsPageVisible()
  const params = { contractId, kinds: 'open-limit', order: 'asc' } as const

  useEffect(() => {
    if (enabled)
      api(params).then(
        // Reset bets instead of adding to existing, since we want to exclude those recently filled/cancelled.
        (bets) => setBets(bets as LimitBet[])
      )
  }, [enabled, contractId, isPageVisible])

  // When a live update was last applied, to place reads against them.
  const lastLiveUpdate = useRef(0)
  const shownContractId = useRef(contractId)
  shownContractId.current = contractId
  const latestRead = useRef(0)

  useApiSubscription({
    enabled,
    topics: [`contract/${contractId}/orders`],
    onBroadcast: ({ data }) => {
      lastLiveUpdate.current = Date.now()
      addBets(data.bets as LimitBet[])
    },
  })

  // The user's own order shows placed, filled or cancelled even if its
  // broadcast is missed.
  useRefreshAfterOwnTrade(
    enabled ? contractId : undefined,
    BETS_MAX_AGE_MS,
    async (notBefore) => {
      const readContractId = contractId
      const readId = ++latestRead.current
      const openBets = await readAfterLiveUpdates({
        notBefore,
        maxAgeMs: BETS_MAX_AGE_MS,
        read: (readNotBefore) =>
          readBets(JSON.stringify(params), readNotBefore, () => api(params)),
        lastLiveUpdate: () => lastLiveUpdate.current,
      })
      if (
        openBets &&
        readId === latestRead.current &&
        shownContractId.current === readContractId
      )
        setBets((shown) => {
          // Orders gone from the read were filled or cancelled.
          const open = openBets as LimitBet[]
          const merged = mergeReadBets(shown ?? [], open)
          return merged === shown && shown.length === open.length
            ? shown
            : sortBy(open, 'createdTime')
        })
    }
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
