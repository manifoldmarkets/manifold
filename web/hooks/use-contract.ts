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

// Broadcasts that predate the base copy are skipped below, so replaying a few
// extra is harmless. This covers the request's travel time in Home's estimate
// of when its build was taken.
const REPLAY_MARGIN_MS = 3_000
// Enough history to move onto a newer copy: Home builds are under an hour old.
const PATCH_LOG_MS = 60 * 60_000
const PATCH_LOG_MAX = 1_000

type ContractPatch<C> = { at: number; apply: (contract: C) => C }

type LiveCopy<C> = {
  // The last copy of each kind already considered.
  initial: C
  fetched?: C
  base: C
  baseAt: number
  // The base with the broadcasts received since it was taken.
  shown: C
  log: ContractPatch<C>[]
}

// Perps stamp some updates with the oracle's time, so there lastUpdatedTime
// can go back.
const ordered = (contract: Contract) => contract.mechanism !== 'perp'
const updatedTime = (contract: Contract) => contract.lastUpdatedTime ?? 0

// A later lastUpdatedTime means the copy was taken later. On a tie compare when
// each copy was taken on this device; the copy seen last wins an exact tie.
function isNewerCopy(
  next: Contract,
  nextAt: number,
  current: Contract,
  currentAt: number
) {
  if (ordered(next) && ordered(current)) {
    const diff = updatedTime(next) - updatedTime(current)
    if (diff !== 0) return diff > 0
  }
  return nextAt >= currentAt
}

// A broadcast that would move lastUpdatedTime back predates the copy.
function applyPatch<C extends Contract>(copy: C, patch: ContractPatch<C>) {
  const next = patch.apply(copy)
  return ordered(copy) && updatedTime(next) < updatedTime(copy) ? copy : next
}

function rebase<C extends Contract>(
  state: LiveCopy<C>,
  base: C,
  baseAt: number
): LiveCopy<C> {
  const since = baseAt - REPLAY_MARGIN_MS
  const shown = state.log
    .filter((patch) => patch.at >= since)
    .reduce(applyPatch, base)
  return { ...state, base, baseAt, shown }
}

/**
 * A live market that starts from a copy fetched for the caller: a Home build,
 * or the row a resumed bet just fetched. Copies cached by earlier pages are
 * ignored, since they can be older; only this mount's own fetch is used.
 *
 * Shows the newer of the caller's copy (taken at `takenAt` on the
 * performance.now() clock, by default when first seen) and this mount's fetch,
 * with the broadcasts received since. lastUpdatedTime alone can't decide:
 * closing a market, perp price ticks and the daily change job leave it.
 *
 * The caller's copy never goes into the shared market cache: Home's copy
 * leaves out the description and resolved answers, and the market page reads
 * the cache. Broadcasts do update the cached full copy, as other cards do.
 */
export function useLiveContractFrom<C extends Contract>(
  initial: C,
  takenAt?: number
) {
  const isPageVisible = useIsPageVisible()
  const [fetched, setFetched, hasLoaded] = useBatchedGetter<C | undefined>(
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
  // Cached copies this hook updated, which aren't new fetches.
  const ownWrites = useRef(new WeakSet<C>())
  const hasCachedCopy = useRef(false)
  useEffect(() => {
    hasCachedCopy.current = fetched != null
  }, [fetched])

  const [state, setState] = useState<LiveCopy<C>>(() => {
    const at = takenAt ?? performance.now()
    return { initial, base: initial, baseAt: at, shown: initial, log: [] }
  })

  // Take each new copy as it arrives, before anything renders with the old one.
  let next = state
  if (initial !== next.initial) {
    const at = takenAt ?? performance.now()
    next = { ...next, initial }
    if (isNewerCopy(initial, at, next.base, next.baseAt))
      next = rebase(next, initial, at)
  }
  const loaded =
    hasLoaded &&
    fetched != null &&
    fetched.id === initial.id &&
    !ownWrites.current.has(fetched)
      ? fetched
      : undefined
  if (loaded && loaded !== next.fetched) {
    const at = requestedAt.current
    next = { ...next, fetched: loaded }
    if (isNewerCopy(loaded, at, next.base, next.baseAt))
      next = rebase(next, loaded, at)
  }
  if (next !== state) setState(next)

  const addPatch = useCallback(
    (update: SetStateAction<C>) => {
      const patch: ContractPatch<C> = {
        at: performance.now(),
        apply: isFunction(update) ? update : () => update,
      }
      setState((current) => {
        const cutoff = patch.at - PATCH_LOG_MS
        const kept =
          (current.log[0]?.at ?? cutoff) < cutoff
            ? current.log.filter((old) => old.at >= cutoff)
            : current.log
        return {
          ...current,
          log: [...kept.slice(1 - PATCH_LOG_MAX), patch],
          shown: applyPatch(current.shown, patch),
        }
      })
      if (!hasCachedCopy.current) return
      setFetched((cached) => {
        if (!cached) return cached
        const updated = patch.apply(cached)
        ownWrites.current.add(updated)
        return updated
      })
    },
    [setFetched]
  )
  useContractUpdates(initial, addPatch)

  return { contract: next.shown, hasLoaded: !!next.fetched }
}
