import { ContractMetric, isSummary } from 'common/contract-metric'
import { Contract } from 'common/contract'
import { Json } from 'common/supabase/schema'
import { getTopContractMetrics } from 'common/supabase/contract-metrics'
import { db } from 'web/lib/supabase/db'
import { useEffect, useMemo, useRef, useState } from 'react'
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

// The columns read (margin_loan is missing from the generated types).
type MetricRow = {
  data: Json
  loan: number | null
  margin_loan: number | null
}
const decodeMetric = (row: MetricRow): ContractMetric => {
  const metric = row.data as unknown as ContractMetric
  return {
    ...metric,
    loan: row.loan ?? metric.loan ?? 0,
    marginLoan: row.margin_loan ?? metric.marginLoan ?? 0,
  }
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
  return (data as unknown as MetricRow[]).map(decodeMetric)
}

export const useAllSavedContractMetrics = (
  contract: Contract,
  answerId?: string
) => {
  const user = useUser()
  const [storedMetrics, setSavedMetrics] = usePersistentLocalState<
    ContractMetric[] | undefined
  >(undefined, `contract-metrics-${contract.id}-${answerId}-${user?.id}-saved`)
  // Just after the market, answer or account changes, the stored rows can
  // still be the previous key's: never show, value or store those.
  const userId = user?.id
  const savedMetrics = useMemo(() => {
    const belongs = (m: ContractMetric) =>
      m.contractId === contract.id &&
      m.userId === userId &&
      (!answerId || m.answerId === answerId)
    return storedMetrics?.every(belongs)
      ? storedMetrics
      : storedMetrics?.filter(belongs)
  }, [storedMetrics, contract.id, userId, answerId])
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
    if (userId) setSavedMetrics(updateMetricsWithNewProbs(savedMetrics ?? []))
  }, [
    'answers' in contract
      ? JSON.stringify(contract.answers)
      : contract.lastBetTime,
  ])

  // What the latest render shows, for reads that land after it.
  const shown = useRef({ contract, answerId, userId: user?.id })
  shown.current = { contract, answerId, userId: user?.id }
  // The newest read applied, so an older one landing later is dropped.
  const lastApplied = useRef({ key: '', startedAt: -Infinity })
  // When a live update was last applied, to place reads against them.
  const lastLiveUpdate = useRef(0)

  const refreshMyMetrics = useEvent(async (notBefore = Date.now()) => {
    if (!userId) return
    const contractId = contract.id
    const readAnswerId = answerId
    const key = `${userId}-${contractId}-${readAnswerId}`

    const read = await readAfterLiveUpdates({
      notBefore,
      maxAgeMs: 0,
      read: (readNotBefore) =>
        readMyMetrics(`${userId}-${contractId}`, readNotBefore, () =>
          fetchMyMetrics(userId, contractId)
        ),
      lastLiveUpdate: () => lastLiveUpdate.current,
    })
    // Only for the user, market and answer it was for: the view may have
    // moved on while it was in flight. A read older than one applied already
    // is dropped.
    const now = shown.current
    const applied = lastApplied.current
    if (
      !read ||
      now.userId !== userId ||
      now.contract.id !== contractId ||
      now.answerId !== readAnswerId ||
      (applied.key === key && read.startedAt <= applied.startedAt)
    )
      return
    lastApplied.current = { key, startedAt: read.startedAt }
    const mine = readAnswerId
      ? read.value.filter((m) => m.answerId === readAnswerId)
      : read.value
    // Valued at the price shown now, which may have moved during the read.
    setSavedMetrics(
      mine.length ? updateMetricsWithNewProbs(mine, now.contract) : []
    )
  })

  // For some reason all of the deps trigger this effect the very first time the bet summary is rendered
  // A load, not a trade: any read in flight will do, so the views mounted
  // together share one.
  useEffect(() => {
    refreshMyMetrics(-Infinity).catch(console.error)
  }, [user?.id, contract.id, answerId, contract.resolution])

  // The trade is committed before its reply, and this read skips the CDN.
  useRefreshAfterOwnTrade(contract.id, 0, refreshMyMetrics)

  const applyUpdate = useEvent(
    async (newMetrics: Omit<ContractMetric, 'id'>[]) => {
      lastLiveUpdate.current = Date.now()
      // Only rows for what's shown: a late broadcast from before the market,
      // answer or account changed must not be stored under the new key.
      const metrics = newMetrics.filter(
        (m) =>
          m.contractId === contract.id &&
          m.userId === userId &&
          (!answerId || m.answerId === answerId)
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
