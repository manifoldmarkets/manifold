import { type Contract } from 'common/contract'
import {
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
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

// Broadcasts arrive in order, so replaying a few that the base copy already
// has is harmless. This covers the request's travel time, which makes a Home
// build look slightly newer than it is.
const REPLAY_MARGIN_MS = 1_000

type ContractPatch<C> = { at: number; apply: (contract: C) => C }

/**
 * A live market that starts from a copy fetched for the caller: a Home build,
 * or the row a resumed bet just fetched. It reads the shared market cache only
 * for this mount's own fetch, since the cache can hold an older copy from an
 * earlier page, and it never writes the cache: Home's copy leaves out the
 * description and resolved answers, and the market page reads the cache.
 *
 * Shows whichever of the caller's copy (taken at `takenAt`, by default when
 * first seen) and this mount's fetch is newer, plus the broadcasts received
 * since it was taken. lastUpdatedTime alone can't decide: closing a market,
 * perp price ticks and the daily change job leave it as it was.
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
  const requestedAt = useRef(Date.now())
  useEffect(() => {
    if (isPageVisible) requestedAt.current = Date.now()
  }, [isPageVisible])
  const fetchedAt = useMemo(() => requestedAt.current, [fetched])
  const initialAt = useMemo(() => takenAt ?? Date.now(), [initial, takenAt])

  const [patches, setPatches] = useState<ContractPatch<C>[]>([])
  const addPatch = useCallback((update: SetStateAction<C>) => {
    const patch: ContractPatch<C> = {
      at: Date.now(),
      apply: isFunction(update) ? update : () => update,
    }
    setPatches((list) => [...list, patch])
  }, [])
  useContractUpdates(initial, addPatch)

  const loaded = hasLoaded && fetched?.id === initial.id ? fetched : undefined
  // A copy with a later lastUpdatedTime was taken later. On a tie, compare
  // when each was taken; this mount's fetch wins an exact tie because it was
  // sent after the caller's copy was taken.
  const updatedDiff =
    (loaded?.lastUpdatedTime ?? 0) - (initial.lastUpdatedTime ?? 0)
  const fromFetch =
    !!loaded &&
    (updatedDiff > 0 || (updatedDiff === 0 && fetchedAt >= initialAt))
  const base = fromFetch && loaded ? loaded : initial
  const since = (fromFetch ? fetchedAt : initialAt) - REPLAY_MARGIN_MS
  const contract = useMemo(
    () =>
      patches
        .filter((patch) => patch.at >= since)
        .reduce((copy, patch) => patch.apply(copy), base),
    [base, since, patches]
  )

  // Either copy can become the base again, and later ones are taken later.
  const keepFrom =
    Math.min(initialAt, loaded ? fetchedAt : initialAt) - REPLAY_MARGIN_MS
  useEffect(() => {
    setPatches((list) =>
      list.some((patch) => patch.at < keepFrom)
        ? list.filter((patch) => patch.at >= keepFrom)
        : list
    )
  }, [keepFrom])

  return { contract, hasLoaded: !!loaded }
}
