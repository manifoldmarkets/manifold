import { type Contract } from 'common/contract'
import { type SetStateAction, useCallback, useEffect, useState } from 'react'
import { getContract, getContracts } from 'common/supabase/contracts'
import { getPublicContractIdsInTopics } from 'web/lib/supabase/contracts'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { difference, uniqBy } from 'lodash'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useIsPageVisible } from './use-page-visible'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'
import {
  subscribeToBatch,
  useBatchedGetter,
} from 'client-common/hooks/use-batched-getter'
import { isFunction } from 'client-common/hooks/use-persistent-in-memory-state'
import { queryHandlers } from 'web/lib/supabase/batch-query-handlers'
import { useContractUpdates } from 'client-common/hooks/use-contract-updates'

export const usePublicContracts = (
  contractIds: string[] | undefined,
  topicSlugs?: string[],
  ignoreSlugs?: string[]
) => {
  const [contracts, setContracts] = useState<Contract[] | undefined>()

  useEffectCheckEquality(() => {
    // Only query new ids
    const newIds = difference(
      contractIds ?? [],
      contracts?.map((c) => c.id) ?? []
    )
    if (newIds.length == 0) return
    if (topicSlugs) {
      getPublicContractIdsInTopics(newIds, topicSlugs, ignoreSlugs).then(
        (result) => {
          setContracts((old) => uniqBy([...result, ...(old ?? [])], 'id'))
        }
      )
    } else
      getContracts(db, newIds, 'id', true).then((result) => {
        setContracts((old) => uniqBy([...result, ...(old ?? [])], 'id'))
      })
  }, [contractIds, topicSlugs, ignoreSlugs])

  return contracts
}

export const useContracts = (
  contractIds: string[],
  pk: 'id' | 'slug' = 'id',
  initial: Contract[] = []
) => {
  const [contracts, setContracts] = useState(initial)

  useEffectCheckEquality(() => {
    if (contractIds) {
      getContracts(db, contractIds, pk).then((result) => {
        setContracts(result)
      })
    }
  }, [contractIds])

  return contracts
}

export const useContract = (contractId: string | undefined) => {
  const [contract, setContract] = useState<Contract | undefined | null>(
    undefined
  )

  useEffect(() => {
    if (contractId) {
      getContract(db, contractId).then((result) => {
        setContract(result)
      })
    }
  }, [contractId])

  return contract
}

/**
 * One market, read when asked for and past the browser's cache, with its
 * answers from the answers table: the contract row's own copy of them can
 * miss answers added since the last trade. Undefined while loading, null if
 * there is no such market or it couldn't be read.
 */
export const useFreshContract = (contractId: string) => {
  const [read, setRead] = useState<{ id: string; contract: Contract | null }>()

  useEffect(() => {
    // A request for an earlier id, or from a discarded effect, answers late.
    let current = true
    const settle = (contract: Contract | null) => {
      if (current) setRead({ id: contractId, contract })
    }
    api('markets-by-ids', { ids: [contractId] }, { cache: 'no-store' }).then(
      ([market]) => settle(market ?? null),
      (error) => {
        console.error(error)
        settle(null)
      }
    )
    return () => {
      current = false
    }
  }, [contractId])

  // Another id's read must not come back if this id is asked for again.
  if (read && read.id !== contractId) setRead(undefined)
  return read?.id === contractId ? read.contract : undefined
}

export function useLiveAllNewContracts(limit: number) {
  const [contracts, setContracts] = useState<Contract[]>([])

  useEffect(() => {
    api('search-markets-full', { sort: 'newest', limit }).then((result) =>
      setContracts(result)
    )
  }, [])

  useApiSubscription({
    topics: ['global/new-contract'],
    onBroadcast: ({ data }) => {
      setContracts((old) => [data.contract as Contract, ...old])
    },
  })

  return contracts
}

export function useLiveContract<C extends Contract = Contract>(initial: C): C {
  return useLiveContractWithStatus(initial).contract
}

export function useLiveContractWithStatus<C extends Contract = Contract>(
  initial: C
) {
  const isPageVisible = useIsPageVisible()
  // ian: Batching is helpful on pages like /browse
  const [contract, setContract, hasLoaded] = useBatchedGetter<C>(
    queryHandlers,
    'markets',
    initial.id,
    initial,
    isPageVisible
  )

  useContractUpdates(initial, setContract)
  return { contract: contract ?? initial, hasLoaded }
}

type LiveCopy<C> = {
  // The caller's last copy, already considered.
  initial: C
  // When the copy on screen was taken, on the performance.now() clock.
  takenAt: number
  // That copy with the broadcasts received since.
  shown: C
  // Whether this mount's own fetch has returned the market.
  loaded: boolean
}

const startFrom = <C>(initial: C, takenAt?: number): LiveCopy<C> => ({
  initial,
  takenAt: takenAt ?? performance.now(),
  shown: initial,
  loaded: false,
})

// Perps stamp some updates with the oracle's time, so there lastUpdatedTime
// can go back.
const ordered = (contract: Contract) => contract.mechanism !== 'perp'
const updatedTime = (contract: Contract) => contract.lastUpdatedTime ?? 0

// Whether a full copy taken at `at` should replace the one on screen. One with
// an older lastUpdatedTime predates a broadcast already shown. On a tie, or for
// perps, the copy taken later wins; closing a market, perp price ticks and the
// daily change job leave lastUpdatedTime as it was. A fetch sent at `at` reads
// the database then or later, so it also wins a tie on time; a caller's copy
// with the same time is the same copy again.
function isNewerCopy(
  copy: Contract,
  at: number,
  state: LiveCopy<Contract>,
  isFetch: boolean
) {
  if (ordered(copy) && ordered(state.shown)) {
    const diff = updatedTime(copy) - updatedTime(state.shown)
    if (diff !== 0) return diff > 0
  }
  return isFetch ? at >= state.takenAt : at > state.takenAt
}

/**
 * A live market that starts from a copy fetched for the caller: a Home build,
 * or the row a resumed bet just fetched. It switches to this mount's own fetch
 * when that is newer, and applies broadcasts as they arrive, like every live
 * card. The fetch and the broadcasts go through one state queue, so they apply
 * in the order they arrive.
 *
 * It neither reads nor writes the shared market cache: copies cached by
 * earlier pages can be older than the caller's, and Home's copy leaves out the
 * description and resolved answers that the market page reads from the cache.
 *
 * `initial` should keep its identity between renders: a new object is taken as
 * a new copy. `takenAt` is when it was taken on the performance.now() clock; by
 * default, when this hook first sees it.
 */
export function useLiveContractFrom<C extends Contract>(
  initial: C,
  takenAt?: number
) {
  const { id } = initial
  const isPageVisible = useIsPageVisible()
  const [state, setState] = useState(() => startFrom(initial, takenAt))

  // Take each new copy from the caller before anything renders with the old.
  let next = state
  if (id !== next.initial.id) {
    // Another market: start again from its copy.
    next = startFrom(initial, takenAt)
  } else if (initial !== next.initial) {
    const at = takenAt ?? performance.now()
    next = isNewerCopy(initial, at, next, false)
      ? { ...next, initial, takenAt: at, shown: initial }
      : { ...next, initial }
  }
  if (next !== state) setState(next)

  // Each update checks it is for the market still shown, since an old
  // subscription or fetch can still answer just after a switch.
  useEffect(() => {
    if (!isPageVisible) return
    // The fetch is sent after this and skips the browser's cache, and only
    // its own answer comes back here, so its copy is from now or later.
    const at = performance.now()
    return subscribeToBatch<C | undefined>(
      queryHandlers,
      'markets-fresh',
      id,
      (fetched) => {
        if (fetched?.id !== id) return
        setState((current) => {
          if (current.initial.id !== id) return current
          return isNewerCopy(fetched, at, current, true)
            ? { ...current, takenAt: at, shown: fetched, loaded: true }
            : { ...current, loaded: true }
        })
      }
    )
  }, [id, isPageVisible])

  const update = useCallback(
    (action: SetStateAction<C>) =>
      setState((current) =>
        current.initial.id !== id
          ? current
          : {
              ...current,
              shown: isFunction(action) ? action(current.shown) : action,
            }
      ),
    [id]
  )
  useContractUpdates(initial, update)

  return { contract: next.shown, hasLoaded: next.loaded }
}
