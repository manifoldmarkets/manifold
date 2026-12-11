import { API, APIParams, APIResponse } from 'common/api/schema'
import { maxCachedAgeMs } from 'common/api/cache'
import { Bet, LimitBet } from 'common/bet'
import { User } from 'common/user'
import { createSharedReader } from 'common/util/fresh-read'
import {
  isOpenOrder,
  mergeReadBets,
  reconcileOpenOrders,
} from 'common/live-reads'
import { sortBy, uniq, uniqBy } from 'lodash'
import { Dispatch, SetStateAction, useEffect, useRef } from 'react'
import { useApiSubscription } from './use-api-subscription'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { usePersistentInMemoryState } from './use-persistent-in-memory-state'
import { useRefreshAfterOwnTrade } from './use-refresh-after-own-trade'
import { onOwnTrade } from '../lib/own-trades'

// How much older than its request a read of bets can be: the CDN and the
// browser cache them. A refresh after the user's own trade waits this long.
const BETS_MAX_AGE_MS = maxCachedAgeMs(API.bets.cache)

// Reads after the user's own trade, shared by the views showing the same list.
const readBets = createSharedReader<APIResponse<'bets'>>()

// Records when live updates changed each bet, so a read can be placed against
// them bet by bet: on a busy market, other bets' updates don't hold it back.
const useLiveBetUpdates = () => {
  const updated = useRef(new Map<string, number>())
  const record = (bets: { id: string }[]) => {
    const now = Date.now()
    // Only updates since the oldest state a new read can hold matter.
    if (updated.current.size > 1000)
      updated.current.forEach((time, id) => {
        if (time < now - 2 * BETS_MAX_AGE_MS) updated.current.delete(id)
      })
    bets.forEach((bet) => updated.current.set(bet.id, now))
  }
  // Whether a live update to the bet may be newer than a read that started at
  // startedAt: a cached copy can be up to BETS_MAX_AGE_MS older than that.
  const isNewerThanRead = (id: string, startedAt: number) =>
    (updated.current.get(id) ?? -Infinity) >= startedAt - BETS_MAX_AGE_MS
  return { record, isNewerThanRead }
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

  const liveUpdates = useLiveBetUpdates()
  const shownKey = useRef(optionsKey)
  shownKey.current = optionsKey
  const latestRead = useRef(0)

  useApiSubscription({
    topics: [`contract/${contractId}/new-bet`],
    onBroadcast: (msg) => {
      const bets = msg.data.bets as Bet[]
      liveUpdates.record(bets)
      addBets(bets)
    },
    enabled,
  })

  listenToOrderUpdates(
    contractId,
    (update) => setNewBets(update),
    enabled,
    liveUpdates.record
  )

  // The user's own cancelled order shows at once, from the cancel's reply.
  useEffect(() => {
    if (!enabled) return
    return onOwnTrade((trade) => {
      if (trade.contractId !== contractId || !trade.bets?.length) return
      const bets = trade.bets.filter((b) => !betShouldBeFiltered(b, apiOptions))
      setNewBets((currentBets) => mergeReadBets(currentBets, bets, () => false))
    })
  }, [optionsKey, enabled])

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
      const { value: bets, startedAt } = await readBets(key, notBefore, () =>
        api(apiOptions)
      )
      if (readId !== latestRead.current || shownKey.current !== key) return
      setNewBets((currentBets) =>
        mergeReadBets(
          currentBets,
          bets.filter((b) => !betShouldBeFiltered(b, apiOptions)),
          (id) => liveUpdates.isNewerThanRead(id, startedAt)
        )
      )
    }
  )

  return newBets
}

export const listenToOrderUpdates = (
  contractId: string,
  setNewBets: Dispatch<SetStateAction<Bet[]>>,
  enabled: boolean,
  onUpdates?: (bets: LimitBet[]) => void
) => {
  useApiSubscription({
    topics: [`contract/${contractId}/orders`],
    onBroadcast: (msg) => {
      const betUpdates = msg.data.bets as LimitBet[]
      onUpdates?.(betUpdates)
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
      const now = Date.now()
      return sortBy(
        uniqBy([...newBets, ...(bets ?? [])], 'id'),
        'createdTime'
      ).filter((bet) => isOpenOrder(bet, now))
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

  const liveUpdates = useLiveBetUpdates()
  const shownContractId = useRef(contractId)
  shownContractId.current = contractId
  const latestRead = useRef(0)

  useApiSubscription({
    enabled,
    topics: [`contract/${contractId}/orders`],
    onBroadcast: ({ data }) => {
      const bets = data.bets as LimitBet[]
      liveUpdates.record(bets)
      addBets(bets)
    },
  })

  // The user's own cancelled order goes at once, from the cancel's reply.
  useEffect(() => {
    if (!enabled) return
    return onOwnTrade((trade) => {
      if (trade.contractId === contractId && trade.bets?.length)
        addBets(trade.bets)
    })
  }, [contractId, enabled])

  // The user's own order shows placed, filled or cancelled even if its
  // broadcast is missed.
  useRefreshAfterOwnTrade(
    enabled ? contractId : undefined,
    BETS_MAX_AGE_MS,
    async (notBefore) => {
      const readContractId = contractId
      const readId = ++latestRead.current
      const { value, startedAt } = await readBets(
        JSON.stringify(params),
        notBefore,
        () => api(params)
      )
      if (
        readId !== latestRead.current ||
        shownContractId.current !== readContractId
      )
        return
      setBets((shown) =>
        reconcileOpenOrders(
          shown ?? [],
          value as LimitBet[],
          (id) => liveUpdates.isNewerThanRead(id, startedAt),
          Date.now()
        )
      )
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
