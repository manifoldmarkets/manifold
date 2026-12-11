import { ContractMetric, isSummary } from 'common/contract-metric'
import { Contract } from 'common/contract'
import { getTopContractMetrics } from 'common/supabase/contract-metrics'
import { db } from 'web/lib/supabase/db'
import { useEffect, useRef, useState } from 'react'
import { usePersistentLocalState } from './use-persistent-local-state'
import { useEvent } from 'client-common/hooks/use-event'
import { useApiSubscription } from 'client-common/hooks/use-api-subscription'
import { calculateUpdatedMetricsForContracts } from 'common/calculate-metrics'
import { useUser } from './use-user'
import { uniqBy } from 'lodash'
import { useBatchedGetter } from 'client-common/hooks/use-batched-getter'
import { queryHandlers } from 'web/lib/supabase/batch-query-handlers'
import { useRefreshAfterOwnTrade } from 'client-common/hooks/use-refresh-after-own-trade'
import {
  createSharedReader,
  readAfterLiveUpdates,
} from 'common/util/fresh-read'

export const useSavedContractMetrics = (
  contract: Contract,
  answerId?: string
) => {
  const allMetrics = useAllSavedContractMetrics(contract, answerId)
  return allMetrics?.find((m) =>
    answerId ? m.answerId === answerId : isSummary(m)
  )
}

// A user's rows for a market, read once for all the views that show them.
const readMyMetrics = createSharedReader<ContractMetric[]>()
const fetchMyMetrics = async (userId: string, contractId: string) => {
  const { data, error } = await db
    .from('user_contract_metrics')
    .select('data, margin_loan, loan')
    .eq('contract_id', contractId)
    .eq('user_id', userId)
  // A failed read must not clear the position shown.
  if (error || !data) throw error ?? new Error('No metrics read')
  return (data as any[]).map((m) => ({
    ...(m.data as ContractMetric),
    loan: m.loan ?? (m.data as any).loan ?? 0,
    marginLoan: m.margin_loan ?? (m.data as any).marginLoan ?? 0,
  })) as ContractMetric[]
}

export const useAllSavedContractMetrics = (
  contract: Contract,
  answerId?: string
) => {
  const user = useUser()
  const [savedMetrics, setSavedMetrics] = usePersistentLocalState<
    ContractMetric[] | undefined
  >(undefined, `contract-metrics-${contract.id}-${answerId}-${user?.id}-saved`)
  const updateMetricsWithNewProbs = (
    metrics: ContractMetric[],
    atContract = contract
  ) => {
    if (!user) return metrics
    const { metricsByContract } = calculateUpdatedMetricsForContracts([
      { contract: atContract, metrics },
    ])
    return metricsByContract[atContract.id] as ContractMetric[]
  }
  useEffect(() => {
    setSavedMetrics(updateMetricsWithNewProbs(savedMetrics ?? []))
  }, [
    'answers' in contract
      ? JSON.stringify(contract.answers)
      : contract.lastBetTime,
  ])

  // What the latest render shows, for reads that land after it.
  const shown = useRef({ contract, answerId, userId: user?.id })
  shown.current = { contract, answerId, userId: user?.id }
  const latestRead = useRef(0)
  // When a live update was last applied, to place reads against them.
  const lastLiveUpdate = useRef(0)

  const refreshMyMetrics = useEvent(async (notBefore = Date.now()) => {
    const userId = user?.id
    if (!userId) return
    const contractId = contract.id
    const readAnswerId = answerId
    const readId = ++latestRead.current

    const metrics = await readAfterLiveUpdates({
      notBefore,
      maxAgeMs: 0,
      read: (readNotBefore) =>
        readMyMetrics(`${userId}-${contractId}`, readNotBefore, () =>
          fetchMyMetrics(userId, contractId)
        ),
      lastLiveUpdate: () => lastLiveUpdate.current,
    })
    // Only the latest read counts, and only for the user, market and answer
    // it was for: the view may have moved on while it was in flight.
    const now = shown.current
    if (
      !metrics ||
      readId !== latestRead.current ||
      now.userId !== userId ||
      now.contract.id !== contractId ||
      now.answerId !== readAnswerId
    )
      return
    const mine = readAnswerId
      ? metrics.filter((m) => m.answerId === readAnswerId)
      : metrics
    // Valued at the price shown now, which may have moved during the read.
    setSavedMetrics(
      mine.length ? updateMetricsWithNewProbs(mine, now.contract) : []
    )
  })

  // For some reason all of the deps trigger this effect the very first time the bet summary is rendered
  useEffect(() => {
    refreshMyMetrics().catch(console.error)
  }, [user?.id, contract.id, answerId, contract.resolution])

  // The trade is committed before its reply, and this read skips the CDN.
  useRefreshAfterOwnTrade(contract.id, 0, refreshMyMetrics)

  const applyUpdate = useEvent(
    async (newMetrics: Omit<ContractMetric, 'id'>[]) => {
      lastLiveUpdate.current = Date.now()
      const metrics = newMetrics.filter((m) =>
        answerId ? m.answerId === answerId : true
      ) as ContractMetric[]
      if (metrics.length > 0)
        setSavedMetrics(
          uniqBy(
            [...metrics, ...(savedMetrics ?? [])],
            (m) => m.answerId + m.userId + m.contractId
          )
        )
    }
  )

  useApiSubscription({
    topics: [`contract/${contract.id}/user-metrics/${user?.id}`],
    onBroadcast: (msg) =>
      applyUpdate(msg.data.metrics as Omit<ContractMetric, 'id'>[]),
    enabled: !!user?.id,
  })

  return savedMetrics
}

export const useTopContractMetrics = (props: {
  playContract: Contract
  cashContract: Contract | null
  defaultTopManaTraders: ContractMetric[]
  defaultTopCashTraders: ContractMetric[]
  prefersPlay: boolean
}) => {
  const {
    playContract,
    cashContract,
    defaultTopManaTraders,
    defaultTopCashTraders,
    prefersPlay,
  } = props

  const [topManaTraders, setTopManaTraders] = useState<ContractMetric[]>(
    defaultTopManaTraders
  )
  const [topCashTraders, setTopCashTraders] = useState<ContractMetric[]>(
    defaultTopCashTraders
  )

  const topContractMetrics = prefersPlay ? topManaTraders : topCashTraders

  // If the contract resolves while the user is on the page, get the top contract metrics
  useEffect(() => {
    if (playContract.resolution) {
      getTopContractMetrics(playContract.id, 10, db).then(setTopManaTraders)
    }
  }, [playContract.resolution])
  useEffect(() => {
    if (cashContract?.resolution) {
      getTopContractMetrics(cashContract.id, 10, db).then(setTopCashTraders)
    }
  }, [cashContract?.resolution])

  return topContractMetrics
}

export const useHasContractMetrics = (contractId: string) => {
  const user = useUser()
  const [hasMetric] = useBatchedGetter<boolean>(
    queryHandlers,
    'contract-metrics',
    contractId,
    false,
    !!user?.id,
    user?.id
  )

  return hasMetric
}
