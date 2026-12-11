import { type Contract } from 'common/contract'
import { SetStateAction, useEffect, useRef, useState } from 'react'
import { getContract, getContracts } from 'common/supabase/contracts'
import { getPublicContractIdsInTopics } from 'web/lib/supabase/contracts'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { difference, isEqual, uniqBy } from 'lodash'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useIsPageVisible } from './use-page-visible'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'
import { useBatchedGetter } from 'client-common/hooks/use-batched-getter'
import { queryHandlers } from 'web/lib/supabase/batch-query-handlers'
import { useContractUpdates } from 'client-common/hooks/use-contract-updates'
import { isContractReadCurrent } from 'common/api/own-trade'
import { maxCachedAgeMs } from 'common/api/cache'
import { API } from 'common/api/schema'
import { createSharedReader } from 'common/util/fresh-read'
import { useRefreshAfterOwnTrade } from 'client-common/hooks/use-refresh-after-own-trade'
import { useEvent } from 'client-common/hooks/use-event'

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

// How much older than its request a market read can be: the CDN and the
// browser cache its responses.
const MARKET_READ_MAX_AGE_MS = maxCachedAgeMs(API['markets-by-ids'].cache)

// Every live view of a market refreshes at the same moment after a trade on
// it: they share one read.
const readMarket = createSharedReader<Contract | undefined>()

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
  const shownRef = useRef(contract)
  shownRef.current = contract

  // When the last live update was applied, to place reads against them.
  const lastLiveUpdate = useRef(0)
  const applyLiveUpdate = useEvent((update: SetStateAction<C>) => {
    lastLiveUpdate.current = Date.now()
    setContract(update)
  })
  useContractUpdates(initial, applyLiveUpdate)

  // The trader's own trade shows even if its broadcasts never arrive.
  useRefreshAfterOwnTrade(
    initial.id,
    MARKET_READ_MAX_AGE_MS,
    async (notBefore) => {
      const shownAtStart = shownRef.current
      const { value: read, startedAt } = await readMarket(
        initial.id,
        notBefore,
        () =>
          api('markets-by-ids', { ids: [initial.id] }).then(
            (contracts) => contracts[0]
          )
      )
      if (!read) return
      setContract((shown) => {
        // The view may have moved to another market while the read was in
        // flight.
        if (!shown || read.id !== shown.id) return shown
        // A live update applied, or another read landed, around this read:
        // either may be the newer. Only a later trade proves the read is.
        const mayBeOlder =
          lastLiveUpdate.current >= startedAt - MARKET_READ_MAX_AGE_MS ||
          shown !== shownAtStart
        const isCurrent = mayBeOlder
          ? (read.lastBetTime ?? 0) > (shown.lastBetTime ?? 0) &&
            !!read.isResolved === !!shown.isResolved
          : isContractReadCurrent(read, shown)
        // Unchanged, it keeps its identity, so its consumers don't run again.
        return !isCurrent || isEqual(read, shown) ? shown : (read as C)
      })
    }
  )
  return { contract: contract ?? initial, hasLoaded }
}
