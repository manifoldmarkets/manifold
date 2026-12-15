import { type Answer } from 'common/answer'
import { type Contract } from 'common/contract'
import { useEffect, useRef, useState } from 'react'
import { getContract, getContracts } from 'common/supabase/contracts'
import { getPublicContractIdsInTopics } from 'web/lib/supabase/contracts'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { difference, maxBy, sortBy, uniqBy } from 'lodash'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useIsPageVisible } from './use-page-visible'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'
import { useBatchedGetter } from 'client-common/hooks/use-batched-getter'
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

export function useLiveContractFrom<C extends Contract>(initial: C) {
  const isPageVisible = useIsPageVisible()
  const [stored, setContract, hasLoaded] = useBatchedGetter<C>(
    queryHandlers,
    'markets',
    initial.id,
    initial,
    isPageVisible
  )

  // A late batch can predate a broadcast. On ties keep the websocket patches.
  const shown = useRef(initial)
  const contract =
    maxBy(
      [stored, shown.current, initial].filter((c) => c?.id === initial.id),
      (c) => c.lastUpdatedTime ?? 0
    ) ?? initial

  useEffect(() => {
    shown.current = contract
    // Future broadcasts merge into the stored copy.
    if (stored !== contract) setContract(withStoredExtras(contract, stored))
  }, [stored, contract, setContract])

  useContractUpdates(initial, setContract)
  return { contract, hasLoaded }
}

const hasAnswers = (c: unknown): c is { answers: Answer[] } =>
  typeof c === 'object' &&
  c !== null &&
  Array.isArray((c as { answers?: unknown }).answers)

// Home's copy leaves out the description and resolved answers. The market page
// reads the same stored copy, so keep those from the older one.
function withStoredExtras<C extends Contract>(next: C, stored: C | undefined) {
  if (!stored || stored.id !== next.id) return next
  const merged = { ...next }
  let changed = false
  if (next.description === undefined && stored.description !== undefined) {
    merged.description = stored.description
    changed = true
  }
  if (hasAnswers(merged) && hasAnswers(stored)) {
    const ids = new Set(merged.answers.map((a) => a.id))
    const resolved = stored.answers.filter(
      (a) => a.resolution && !ids.has(a.id)
    )
    if (resolved.length) {
      merged.answers = sortBy([...merged.answers, ...resolved], (a) => a.index)
      changed = true
    }
  }
  return changed ? merged : next
}
