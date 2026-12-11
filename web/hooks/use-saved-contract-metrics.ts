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
import { createSharedReader, readAfterChanges } from 'common/util/fresh-read'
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

// The rows live updates set, and when, by user and market, then by
// metricKey: a read is placed against them row by row, so updates to other
// answers don't hold it back. Shared by the views, so one mounted later takes
// a row another view stored before it.
// Also when a live update last set a summary row alone, with none of the
// answer rows it's built from.
type LiveRow = { time: number; row: ContractMetric }
type LiveMarketRows = { rows: Map<string, LiveRow>; summaryAlone: number }
const liveRows = new Map<string, LiveMarketRows>()
// How long live rows are kept. A read that took longer to land is dropped.
const LIVE_ROW_MEMORY_MS = 120_000
const recordLiveRows = (
  userId: string,
  contractId: string,
  rows: ContractMetric[]
) => {
  const time = Date.now()
  const forgotten = time - LIVE_ROW_MEMORY_MS
  liveRows.forEach((market, marketKey) => {
    market.rows.forEach((live, key) => {
      if (live.time < forgotten) market.rows.delete(key)
    })
    if (!market.rows.size && market.summaryAlone < forgotten)
      liveRows.delete(marketKey)
  })
  const marketKey = `${userId}-${contractId}`
  const market = liveRows.get(marketKey) ?? {
    rows: new Map<string, LiveRow>(),
    summaryAlone: -Infinity,
  }
  rows.forEach((row) => market.rows.set(metricKey(row), { time, row }))
  if (rows.every((row) => row.answerId == null)) market.summaryAlone = time
  liveRows.set(marketKey, market)
}

// Per market, the resolution last seen and when, so a view mounted after it
// doesn't take a read from before it.
const resolutionsSeen = new Map<
  string,
  { resolution: string | undefined; time: number }
>()
const resolutionTime = (contractId: string, resolution: string | undefined) => {
  const seen = resolutionsSeen.get(contractId)
  if (seen && seen.resolution === resolution) return seen.time
  // The first seen counts as long ago: no view could have read before it.
  const time = seen ? Date.now() : -Infinity
  resolutionsSeen.delete(contractId)
  resolutionsSeen.set(contractId, { resolution, time })
  // The oldest markets go first.
  if (resolutionsSeen.size > 500)
    resolutionsSeen.delete(resolutionsSeen.keys().next().value as string)
  return time
}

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

    // A multiple choice market's rows are valued together: its summary is
    // built from its answer rows. A broadcast of the summary alone (after a
    // multi-answer trade) leaves the answer rows a read holds from before it
    // stale, so the read is taken again, after it.
    const liveSummaryTime = () =>
      'answers' in contract
        ? liveRows.get(`${userId}-${contractId}`)?.summaryAlone ?? -Infinity
        : -Infinity
    const result = await readAfterChanges({
      notBefore,
      // This read skips the CDN.
      maxAgeMs: 0,
      read: (readNotBefore) =>
        readMyMetrics(`${userId}-${contractId}`, readNotBefore, () =>
          fetchMyMetrics(userId, contractId)
        ),
      lastChange: liveSummaryTime,
    })
    if (!result) return
    const { value, startedAt } = result
    // Only for the user, market and answer it was for: the view may have
    // moved on while it was in flight. A read older than one applied already
    // is dropped, and one older than the live rows remembered.
    const now = shown.current
    const applied = lastApplied.current
    if (
      now.userId !== userId ||
      now.contract.id !== contractId ||
      now.answerId !== readAnswerId ||
      (applied.key === key && startedAt <= applied.startedAt) ||
      Date.now() - startedAt > LIVE_ROW_MEMORY_MS
    )
      return
    lastApplied.current = { key, startedAt }
    const belongs = (m: ContractMetric) =>
      m.contractId === contractId &&
      m.userId === userId &&
      (!readAnswerId || m.answerId === readAnswerId)
    // This read skips the CDN: a row a live update set since it started may
    // be newer, and is taken as the update left it. Any other row is the
    // read's.
    setSavedMetrics((stored) => {
      const live = Array.from(
        liveRows.get(`${userId}-${contractId}`)?.rows.values() ?? []
      )
        .filter((l) => l.time >= startedAt && belongs(l.row))
        .map((l) => l.row)
      const liveKeys = new Set(live.map(metricKey))
      const rows = [
        ...live,
        ...value.filter((m) => belongs(m) && !liveKeys.has(metricKey(m))),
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
  // market or before a resolution a view saw.
  useEffect(() => {
    const notBefore = Math.max(
      resolutionTime(contract.id, contract.resolution),
      lastOwnTradeTime(contract.id) ?? -Infinity
    )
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
      if (userId && metrics.length > 0)
        recordLiveRows(userId, contract.id, metrics)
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
