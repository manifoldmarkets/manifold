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
import { isEqual, uniqBy } from 'lodash'
import { useBatchedGetter } from 'client-common/hooks/use-batched-getter'
import { queryHandlers } from 'web/lib/supabase/batch-query-handlers'
import { useRefreshAfterOwnTrade } from 'client-common/hooks/use-refresh-after-own-trade'
import { createSharedReader } from 'common/util/fresh-read'
import { lastOwnTradeTime } from 'client-common/lib/own-trades'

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
  user_id: string
  contract_id: string
  answer_id: string | null
}
// The row's keys come from its columns, which the views filter on: an old
// row's data may lack them.
const decodeMetric = (row: MetricRow): ContractMetric => {
  const metric = row.data as unknown as ContractMetric
  return {
    ...metric,
    userId: row.user_id,
    contractId: row.contract_id,
    answerId: row.answer_id,
    loan: row.loan ?? metric.loan ?? 0,
    marginLoan: row.margin_loan ?? metric.marginLoan ?? 0,
  }
}

const metricKey = (
  m: Pick<ContractMetric, 'userId' | 'contractId'> & {
    answerId?: string | null
  }
) => `${m.userId}-${m.contractId}-${m.answerId ?? ''}`

// Valuing an answer's rows adds a market summary row: a view of one answer
// stores only that answer's rows.
const ownRows = (
  metrics: ContractMetric[] | undefined,
  answerId: string | undefined
) =>
  answerId && metrics ? metrics.filter((m) => m.answerId === answerId) : metrics

// When a live update last set each row (by metricKey), so a read is placed
// against them row by row: updates to other answers don't hold it back.
// Shared by the views, so one mounted later knows of an update another view
// stored before it.
const liveRows = new Map<string, number>()

// A user's rows for a market, read once for all the views that show them.
const readMyMetrics = createSharedReader<ContractMetric[]>()
const fetchMyMetrics = async (userId: string, contractId: string) => {
  const { data, error } = await db
    .from('user_contract_metrics')
    .select('data, margin_loan, loan, user_id, contract_id, answer_id')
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
    // Undefined for no rows, as stored on main.
    return metricsByContract[atContract.id] as ContractMetric[] | undefined
  }
  useEffect(() => {
    if (userId)
      setSavedMetrics(
        ownRows(updateMetricsWithNewProbs(savedMetrics ?? []), answerId)
      )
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

  const refreshMyMetrics = useEvent(async (notBefore = Date.now()) => {
    if (!userId) return
    const contractId = contract.id
    const readAnswerId = answerId
    const key = `${userId}-${contractId}-${readAnswerId}`

    const { value, startedAt } = await readMyMetrics(
      `${userId}-${contractId}`,
      notBefore,
      () => fetchMyMetrics(userId, contractId)
    )
    // Only for the user, market and answer it was for: the view may have
    // moved on while it was in flight. A read older than one applied already
    // is dropped.
    const now = shown.current
    const applied = lastApplied.current
    if (
      now.userId !== userId ||
      now.contract.id !== contractId ||
      now.answerId !== readAnswerId ||
      (applied.key === key && startedAt <= applied.startedAt)
    )
      return
    lastApplied.current = { key, startedAt }
    const belongs = (m: ContractMetric) =>
      m.contractId === contractId &&
      m.userId === userId &&
      (!readAnswerId || m.answerId === readAnswerId)
    // This read skips the CDN: a row a live update set since it started may
    // be newer, and stays as shown. Any other row is the read's.
    const isLiveSince = (m: ContractMetric) =>
      (liveRows.get(metricKey(m)) ?? -Infinity) >= startedAt
    setSavedMetrics((stored) => {
      const kept = (stored ?? []).filter((m) => belongs(m) && isLiveSince(m))
      const keptKeys = new Set(kept.map(metricKey))
      const rows = [
        ...kept,
        ...value.filter((m) => belongs(m) && !keptKeys.has(metricKey(m))),
      ]
      // Valued at the price shown now, which may have moved during the read.
      const next = rows.length
        ? ownRows(updateMetricsWithNewProbs(rows, now.contract), readAnswerId)
        : []
      // Unchanged: keep the array, so the views don't re-render.
      return stored && isEqual(stored, next) ? stored : next
    })
  })

  // For some reason all of the deps trigger this effect the very first time the bet summary is rendered
  // A load, not a trade: a read in flight will do, so the views mounted
  // together share one, unless it started before the user's last trade on the
  // market or before a resolution this view just saw.
  const lastResolution = useRef(contract.resolution)
  useEffect(() => {
    const resolved = lastResolution.current !== contract.resolution
    lastResolution.current = contract.resolution
    const notBefore = resolved
      ? Date.now()
      : lastOwnTradeTime(contract.id) ?? -Infinity
    refreshMyMetrics(notBefore).catch(console.error)
  }, [user?.id, contract.id, answerId, contract.resolution])

  // The trade is committed before its reply, and this read skips the CDN.
  useRefreshAfterOwnTrade(contract.id, 0, refreshMyMetrics)

  const applyUpdate = useEvent(
    async (newMetrics: Omit<ContractMetric, 'id'>[]) => {
      // Only rows for what's shown: a late broadcast from before the market,
      // answer or account changed must not be stored under the new key.
      const belongsNow = (m: Omit<ContractMetric, 'id'>) =>
        m.contractId === contract.id &&
        m.userId === userId &&
        (!answerId || m.answerId === answerId)
      const metrics = newMetrics.filter(belongsNow) as ContractMetric[]
      const time = Date.now()
      metrics.forEach((m) => liveRows.set(metricKey(m), time))
      if (metrics.length > 0)
        // On top of the latest rows, so broadcasts landing before a render
        // don't undo each other.
        setSavedMetrics((stored) =>
          uniqBy(
            [...metrics, ...(stored ?? []).filter(belongsNow)],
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
