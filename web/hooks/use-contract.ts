import { type Contract } from 'common/contract'
import {
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { getContract, getContracts } from 'common/supabase/contracts'
import { getPublicContractIdsInTopics } from 'web/lib/supabase/contracts'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { difference, uniqBy } from 'lodash'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useIsPageVisible } from './use-page-visible'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'
import { useBatchedGetter } from 'client-common/hooks/use-batched-getter'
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
  // The last copy of each kind already considered.
  initial: C
  fetched?: C
  // When the copy on screen was taken, on the performance.now() clock.
  takenAt: number
  // That copy with the broadcasts received since.
  shown: C
}

// Perps stamp some updates with the oracle's time, so there lastUpdatedTime
// can go back.
const ordered = (contract: Contract) => contract.mechanism !== 'perp'
const updatedTime = (contract: Contract) => contract.lastUpdatedTime ?? 0

// Whether a full copy taken at `at` should replace the one on screen. One with
// an older lastUpdatedTime predates a broadcast already shown. On a tie, or for
// perps, the copy taken later wins; closing a market, perp price ticks and the
// daily change job leave lastUpdatedTime as it was.
function isNewerCopy(copy: Contract, at: number, state: LiveCopy<Contract>) {
  if (ordered(copy) && ordered(state.shown)) {
    const diff = updatedTime(copy) - updatedTime(state.shown)
    if (diff !== 0) return diff > 0
  }
  return at >= state.takenAt
}

/**
 * A live market that starts from a copy fetched for the caller: a Home build,
 * or the row a resumed bet just fetched. Copies cached by earlier pages are
 * ignored, since they can be older than the caller's; only this mount's own
 * fetch is used. Broadcasts apply as they arrive, as for every live card.
 *
 * The caller's copy never goes into the shared market cache: Home's copy
 * leaves out the description and resolved answers, and the market page reads
 * the cache. Only the batch fetch itself stores its full rows there.
 *
 * `takenAt` is when the caller's copy was taken on the performance.now()
 * clock; by default, when this hook first sees it.
 */
export function useLiveContractFrom<C extends Contract>(
  initial: C,
  takenAt?: number
) {
  const isPageVisible = useIsPageVisible()
  const [fetched, , hasLoaded] = useBatchedGetter<C | undefined>(
    queryHandlers,
    'markets',
    initial.id,
    undefined,
    isPageVisible
  )
  // A fetch is sent when the page is visible, so its copy is from then or later.
  const requestedAt = useRef(performance.now())
  useEffect(() => {
    if (isPageVisible) requestedAt.current = performance.now()
  }, [isPageVisible])

  const [state, setState] = useState<LiveCopy<C>>(() => ({
    initial,
    takenAt: takenAt ?? performance.now(),
    shown: initial,
  }))

  // Take each new copy as it arrives, before anything renders with the old one.
  let next = state
  if (initial.id !== next.initial.id) {
    // Another market: start again from its copy.
    next = { initial, takenAt: takenAt ?? performance.now(), shown: initial }
  } else if (initial !== next.initial) {
    const at = takenAt ?? performance.now()
    next = isNewerCopy(initial, at, next)
      ? { ...next, initial, takenAt: at, shown: initial }
      : { ...next, initial }
  }
  const loaded =
    hasLoaded && fetched != null && fetched.id === initial.id
      ? fetched
      : undefined
  if (loaded && loaded !== next.fetched) {
    const at = requestedAt.current
    next = isNewerCopy(loaded, at, next)
      ? { ...next, fetched: loaded, takenAt: at, shown: loaded }
      : { ...next, fetched: loaded }
  }
  if (next !== state) setState(next)

  const update = useCallback((action: SetStateAction<C>) => {
    setState((current) => ({
      ...current,
      shown: isFunction(action) ? action(current.shown) : action,
    }))
  }, [])
  useContractUpdates(initial, update)

  return { contract: next.shown, hasLoaded: !!next.fetched }
}
