import { type Contract } from 'common/contract'
import { useEffect, useState } from 'react'
import { getContract, getContracts } from 'common/supabase/contracts'
import { getPublicContractIdsInTopics } from 'web/lib/supabase/contracts'
import { useEffectCheckEquality } from './use-effect-check-equality'
import { difference, uniqBy } from 'lodash'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { useIsPageVisible } from './use-page-visible'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'
import { useBatchedGetter } from 'client-common/hooks/use-batched-getter'
import { queryHandlers } from 'web/lib/supabase/batch-query-handlers'
import { useContractUpdates } from 'client-common/hooks/use-contract-updates'
import { isContractReadCurrent } from 'common/api/own-trade'
import {
  CDN_READ_DELAY_MS,
  useRefreshAfterOwnTrade,
} from './use-refresh-after-own-trade'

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

// Every live view of a market refreshes at the same moment after a trade on
// it: they share one read.
const marketReadsAfterTrade = new Map<string, Promise<Contract | undefined>>()
const readMarketAfterTrade = (contractId: string) => {
  let read = marketReadsAfterTrade.get(contractId)
  if (!read) {
    read = api('markets-by-ids', { ids: [contractId] })
      .then((contracts) => contracts[0])
      .finally(() => marketReadsAfterTrade.delete(contractId))
    marketReadsAfterTrade.set(contractId, read)
  }
  return read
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
  // The trader's own trade shows even if its broadcast never arrives.
  useRefreshAfterOwnTrade(initial.id, CDN_READ_DELAY_MS, async () => {
    const read = await readMarketAfterTrade(initial.id)
    if (!read) return
    // Compared with the market shown now: the view may have moved to another
    // market while the read was in flight.
    setContract((shown) =>
      shown?.id === read.id && isContractReadCurrent(read, shown)
        ? (read as C)
        : shown
    )
  })
  return { contract: contract ?? initial, hasLoaded }
}
