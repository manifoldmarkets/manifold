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
import { isEqual, sortBy, uniqBy } from 'lodash'
import { useBatchedGetter } from 'client-common/hooks/use-batched-getter'
import { queryHandlers } from 'web/lib/supabase/batch-query-handlers'
import {
  useCommittedRef,
  useIsAliveRef,
  useIsMountedRef,
  useRefreshAfterOwnTrade,
} from 'client-common/hooks/use-refresh-after-own-trade'
import { useSafeLayoutEffect } from 'client-common/hooks/use-safe-layout-effect'
import {
  createSharedReader,
  liveNow,
  readAfterChanges,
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
// Whether a row is the position's: the market's, the user's, and the
// answer's if one is given.
const belongsTo =
  (contractId: string, userId: string | undefined, answerId?: string) =>
  (m: ContractMetric) =>
    m.contractId === contractId &&
    m.userId === userId &&
    (!answerId || m.answerId === answerId)

const ownRows = (
  metrics: ContractMetric[] | undefined,
  answerId: string | undefined
) =>
  answerId && metrics ? metrics.filter((m) => m.answerId === answerId) : metrics

// The rows live updates set, and when, by user and market, then by
// metricKey: a read is placed against them row by row, so updates to other
// answers don't hold it back. Shared by the views, so one mounted later takes
// a row another view stored before it. Also when a live update last set a
// market's summary row alone, with none of the answer rows it's built from.
type LiveRow = { time: number; row: ContractMetric }
type LiveMarketRows = { rows: Map<string, LiveRow>; summaryAlone: number }
const liveRows = new Map<string, LiveMarketRows>()
// How long live rows are kept. A read that took longer to land is dropped.
const LIVE_ROW_MEMORY_MS = 120_000
const recordLiveRows = (
  userId: string,
  contractId: string,
  rows: ContractMetric[],
  summaryAlone: boolean
) => {
  const time = liveNow()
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
  if (summaryAlone) market.summaryAlone = time
  liveRows.set(marketKey, market)
}

// A read of a user's rows, numbered in the order the requests started: the
// views that join one request share its number.
type MetricsRead = { rows: ContractMetric[]; seq: number }
let lastMetricsSeq = 0
// A user's rows for a market, read once for all the views that refresh them
// after a trade.
const readMyMetrics = createSharedReader<MetricsRead>()
// One answer's rows, if answerId is given.
const fetchMyMetrics = async (
  userId: string,
  contractId: string,
  answerId?: string
): Promise<MetricsRead> => {
  const seq = ++lastMetricsSeq
  let query = db
    .from('user_contract_metrics')
    .select('data, margin_loan, loan, user_id, contract_id, answer_id')
    .eq('contract_id', contractId)
    .eq('user_id', userId)
  if (answerId) query = query.eq('answer_id', answerId)
  const { data, error } = await query
  // A failed read must not clear the position shown.
  if (error || !data) throw error ?? new Error('No metrics read')
  return { rows: (data as unknown as MetricRow[]).map(decodeMetric), seq }
}

// The newest read applied to each stored position (by user, market and
// answer), in request order: a view whose read lands after a newer one, its
// own or another view's, applies that one instead. No view, and no copy it
// stores, goes back to an older position.
type AppliedRead = MetricsRead & { startedAt: number }
const newestReads = new Map<string, AppliedRead>()
const newestRead = (key: string, read: AppliedRead) => {
  const forgotten = liveNow() - LIVE_ROW_MEMORY_MS
  newestReads.forEach((applied, appliedKey) => {
    if (applied.startedAt < forgotten) newestReads.delete(appliedKey)
  })
  const newest = newestReads.get(key)
  if (newest && newest.seq > read.seq) return newest
  newestReads.set(key, read)
  return read
}

// The reads of each position that landed, and when, with the position's rows.
// Two reads in flight together can reach the database in either order, so
// request order doesn't tell which is newer. If they disagree, a read started
// after both landed does: it's taken.
type Landing = {
  seq: number
  at: number
  rows: ContractMetric[]
  readAgainFrom?: number
}
const landings = new Map<string, Landing[]>()
// If a read that just landed, with the position's rows, disagrees with
// another that landed while it was in flight: when to read again from, just
// after it landed. Judged once per read, by the first view to see it land;
// the views sharing it read again together (readMyMetrics).
const readAgainFrom = (
  key: string,
  read: { seq: number; startedAt: number },
  rows: ContractMetric[]
) => {
  const now = liveNow()
  const recent = (landing: Landing) => landing.at >= now - LIVE_ROW_MEMORY_MS
  // Every position's, so one left behind is forgotten too.
  landings.forEach((positionLandings, positionKey) => {
    if (!positionLandings.some(recent)) landings.delete(positionKey)
  })
  const landed = (landings.get(key) ?? []).filter(recent)
  const judged = landed.find((landing) => landing.seq === read.seq)
  if (judged) return judged.readAgainFrom
  const sorted = sortBy(rows, metricKey)
  const disagrees = landed.some(
    (landing) => landing.at >= read.startedAt && !isEqual(landing.rows, sorted)
  )
  const from = disagrees ? now + 1 : undefined
  landings.set(key, [
    ...landed,
    { seq: read.seq, at: now, rows: sorted, readAgainFrom: from },
  ])
  return from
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
    const belongs = belongsTo(contract.id, userId, answerId)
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
    if (!userId) return
    const atContract = contract
    const belongs = belongsTo(atContract.id, userId, answerId)
    // The latest rows, revalued: a read may have stored newer ones since
    // this render (e.g. the position after the user's trade).
    setSavedMetrics((stored) =>
      ownRows(
        updateMetricsWithNewProbs(stored?.filter(belongs) ?? [], atContract),
        answerId
      )
    )
  }, [
    'answers' in contract
      ? JSON.stringify(contract.answers)
      : contract.lastBetTime,
  ])

  // What the view shows, as committed, for reads that land after it.
  const shown = useCommittedRef({ contract, answerId, userId: user?.id })

  const mounted = useIsMountedRef()
  // Kept while Suspense hides the view: its own load still applies then.
  const alive = useIsAliveRef()
  // Counts the positions shown, so a read is placed only in the one it was
  // for: not in a later visit to the same position, which may show a newer
  // one (another tab may have stored it). The same position shown again
  // after Suspense hid it is the same visit.
  const visit = useRef({ position: '', count: 0 })
  useSafeLayoutEffect(() => {
    const position = `${userId}-${contract.id}-${answerId}`
    if (visit.current.position !== position)
      visit.current = { position, count: visit.current.count + 1 }
  }, [userId, contract.id, answerId])

  // A refresh after a trade takes a read started no earlier than notBefore,
  // shared by the views. Without notBefore (a load), the view reads alone,
  // from now: what it restored from storage may be newer than any read in
  // flight (another tab may have stored it). A read taken again after one
  // that disagreed is part of the load or refresh that made it (ownLoad, and
  // the refresh's isCurrent). A read that lands too late to place against the
  // live rows remembered (a request out for minutes) is dropped: a load is
  // taken once more, from then; a refresh returns false, and is taken again
  // (useRefreshAfterOwnTrade). So does a read taken again after a
  // disagreement: it's part of the load or refresh that made it.
  const refreshMyMetrics = useEvent(
    async (
      notBefore?: number,
      ownLoad = notBefore === undefined,
      isCurrent: () => boolean = () => true,
      again = true
    ): Promise<boolean | void> => {
      if (!userId) return
      const contractId = contract.id
      const readAnswerId = answerId
      const key = `${userId}-${contractId}-${readAnswerId}`
      // Only for the visit it was for: the view may have moved on while it was
      // in flight, and back.
      const readVisit = visit.current.count
      // A refresh after a trade, landing while Suspense hides the view (or
      // after it shows again, made before), is taken again when it shows
      // (useRefreshAfterOwnTrade); its own load isn't.
      const isShown = () =>
        (ownLoad ? alive.current : mounted.current && isCurrent()) &&
        visit.current.count === readVisit

      // A multiple choice market's rows are valued together: its summary is
      // built from its answer rows. A broadcast of the summary alone (after a
      // multi-answer trade) leaves the answer rows a read holds from before it
      // stale, so the read is taken again, after it.
      const liveSummaryTime = () =>
        'answers' in contract
          ? liveRows.get(`${userId}-${contractId}`)?.summaryAlone ?? -Infinity
          : -Infinity
      const result = await readAfterChanges({
        notBefore: notBefore ?? -Infinity,
        // This read skips the CDN.
        maxAgeMs: 0,
        read: async (readNotBefore, cancelled) => {
          if (notBefore !== undefined)
            return readMyMetrics(
              `${userId}-${contractId}`,
              readNotBefore,
              () => fetchMyMetrics(userId, contractId),
              cancelled
            )
          // A view's own read: of its answer only, as on main. Taken again no
          // earlier than asked.
          const wait = readNotBefore - liveNow()
          if (wait > 0)
            await new Promise((resolve) => setTimeout(resolve, wait))
          const startedAt = liveNow()
          return {
            value: await fetchMyMetrics(userId, contractId, readAnswerId),
            startedAt,
          }
        },
        lastChange: liveSummaryTime,
        cancelled: () => !isShown(),
      })
      if (!result || !isShown()) return
      if (liveNow() - result.startedAt > LIVE_ROW_MEMORY_MS) {
        if (!ownLoad) return false
        if (again) return refreshMyMetrics(undefined, true, isCurrent, false)
        return
      }
      const belongs = (m: ContractMetric) =>
        m.contractId === contractId &&
        m.userId === userId &&
        (!readAnswerId || m.answerId === readAnswerId)
      const readAgain = readAgainFrom(
        key,
        { seq: result.value.seq, startedAt: result.startedAt },
        result.value.rows.filter(belongs)
      )
      const { rows: value, startedAt } = newestRead(key, {
        ...result.value,
        startedAt: result.startedAt,
      })
      const now = shown.current
      // This read skips the CDN: a row a live update set since it started may
      // be newer, and is taken as the update left it. Any other row is the
      // read's. Those rows are kept as the read lands: React can run the
      // update after they're forgotten (as other rows are set). A row set
      // since is taken over the one kept.
      const liveSince = () =>
        Array.from(liveRows.get(`${userId}-${contractId}`)?.rows.values() ?? [])
          .filter((l) => l.time >= startedAt && belongs(l.row))
          .map((l) => l.row)
      const kept = liveSince()
      setSavedMetrics((stored) => {
        const current = liveSince()
        const currentKeys = new Set(current.map(metricKey))
        const live = [
          ...current,
          ...kept.filter((row) => !currentKeys.has(metricKey(row))),
        ]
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
      if (readAgain !== undefined)
        return refreshMyMetrics(readAgain, ownLoad, isCurrent, again)
    }
  )

  // For some reason all of the deps trigger this effect the very first time the bet summary is rendered
  useEffect(() => {
    refreshMyMetrics().catch(console.error)
  }, [user?.id, contract.id, answerId, contract.resolution])

  // The trade is committed before its reply, and this read skips the CDN.
  useRefreshAfterOwnTrade(contract.id, 0, (notBefore, isCurrent) =>
    refreshMyMetrics(notBefore, false, isCurrent)
  )

  const applyUpdate = useEvent(
    async (newMetrics: Omit<ContractMetric, 'id'>[]) => {
      // Only rows for what's shown: a late broadcast from before the market,
      // answer or account changed must not be stored under the new key.
      const belongsNow = (m: Omit<ContractMetric, 'id'>) =>
        m.contractId === contract.id &&
        m.userId === userId &&
        (!answerId || m.answerId === answerId)
      const metrics = newMetrics.filter(belongsNow) as ContractMetric[]
      // The summary alone, judged before the answer filter: an answer's view
      // must know of it too.
      const forMarket = newMetrics.filter(
        (m) => m.contractId === contract.id && m.userId === userId
      )
      const summaryAlone =
        forMarket.length > 0 && forMarket.every((m) => m.answerId == null)
      if (userId && (metrics.length > 0 || summaryAlone))
        recordLiveRows(userId, contract.id, metrics, summaryAlone)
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
