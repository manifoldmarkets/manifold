import { ContractMetric } from '../contract-metric'
import { DAY_MS } from '../util/time'
import { getPositionValue, unmergeEntryPrice } from './amm'
import { PerpDirection, PerpEvent, PerpPosition } from './position'

export const PERP_METRIC_PERIODS = ['day', 'week', 'month'] as const
export type PerpMetricPeriod = (typeof PERP_METRIC_PERIODS)[number]

export const PERP_METRIC_PERIOD_MS: Record<PerpMetricPeriod, number> = {
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 30 * DAY_MS,
}

type PeriodMetric = NonNullable<ContractMetric['from']>[string]

export type PerpMetricPeriodCutoff = {
  cutoff: number
  price: number | undefined
}

export type PerpMetricPeriodCutoffs = Record<
  PerpMetricPeriod,
  PerpMetricPeriodCutoff
>

export type PerpMetricPeriodCalculation = {
  from: Record<PerpMetricPeriod, PeriodMetric>
}

type ReplayedPosition = Pick<
  PerpPosition,
  'direction' | 'size' | 'costBasis' | 'originalCostBasis' | 'entryPrice'
>

type ReverseState = {
  positions: Partial<Record<PerpDirection, ReplayedPosition>>
  cashDeposited: number
  payouts: number
}

const ZERO_EPSILON = 1e-8

const finiteNumber = (value: unknown) => {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : undefined
}

const nearZero = (value: number) => Math.abs(value) <= ZERO_EPSILON
const clampNearZero = (value: number) => (nearZero(value) ? 0 : value)

const getEventDataNumber = (event: PerpEvent, key: string) =>
  finiteNumber(event.data?.[key])

const hasEventDataKey = (event: PerpEvent, key: string) =>
  event.data !== undefined &&
  Object.prototype.hasOwnProperty.call(event.data, key)

const orderedEvents = (events: PerpEvent[]) => {
  const seenIds: Record<string, boolean> = {}
  if (
    events.some((event) => {
      if (
        event.id === undefined ||
        !Number.isSafeInteger(event.id) ||
        !Number.isFinite(event.appliedTime) ||
        seenIds[event.id]
      ) {
        return true
      }
      seenIds[event.id] = true
      return false
    })
  ) {
    return undefined
  }
  return events.slice().sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
}

const initialPositions = (positions: PerpPosition[]) => {
  if (positions.length > 1) return undefined

  const result: ReverseState['positions'] = {}
  for (const position of positions) {
    if (
      (position.direction !== 'long' && position.direction !== 'short') ||
      !Number.isFinite(position.size) ||
      !Number.isFinite(position.costBasis) ||
      !Number.isFinite(position.originalCostBasis) ||
      !Number.isFinite(position.entryPrice) ||
      position.size <= 0 ||
      position.costBasis <= 0 ||
      position.originalCostBasis <= 0 ||
      position.entryPrice <= 0 ||
      result[position.direction] !== undefined
    ) {
      return undefined
    }
    result[position.direction] = {
      direction: position.direction,
      size: position.size,
      costBasis: position.costBasis,
      originalCostBasis: position.originalCostBasis,
      entryPrice: position.entryPrice,
    }
  }
  return result
}

const getPayout = (
  event: PerpEvent,
  requiresPayout: boolean
): number | undefined => {
  if (!requiresPayout && !hasEventDataKey(event, 'payout')) return 0
  const payout = getEventDataNumber(event, 'payout')
  return payout !== undefined && payout >= 0 ? payout : undefined
}

const reverseEvent = (
  positions: ReverseState['positions'],
  event: PerpEvent
) => {
  if (
    event.userId === null ||
    (event.direction !== 'long' && event.direction !== 'short') ||
    !Number.isFinite(event.ts)
  ) {
    return undefined
  }

  const sizeDelta = finiteNumber(event.sizeDelta)
  const costBasisDelta = finiteNumber(event.costBasisDelta)
  const originalCostBasisDelta = finiteNumber(event.originalCostBasisDelta)
  if (
    sizeDelta === undefined ||
    costBasisDelta === undefined ||
    originalCostBasisDelta === undefined
  ) {
    return undefined
  }

  const after = positions[event.direction]
  const afterSize = after?.size ?? 0
  const afterCostBasis = after?.costBasis ?? 0
  const afterOriginalCostBasis = after?.originalCostBasis ?? 0
  const beforeSize = clampNearZero(afterSize - sizeDelta)
  const beforeCostBasis = clampNearZero(afterCostBasis - costBasisDelta)
  const beforeOriginalCostBasis = clampNearZero(
    afterOriginalCostBasis - originalCostBasisDelta
  )
  if (beforeSize < 0 || beforeCostBasis < 0 || beforeOriginalCostBasis < 0) {
    return undefined
  }

  const isFullExit = afterSize === 0 && beforeSize > 0
  // At the entry price a capped charge can use the entire margin. Only the
  // temporary row between that charge and its liquidation may have zero basis.
  const exhaustedByFunding =
    event.eventType === 'liquidation' &&
    event.data?.reason === 'funding' &&
    costBasisDelta <= 0 &&
    beforeCostBasis === 0
  switch (event.eventType) {
    case 'open':
      if (
        sizeDelta <= 0 ||
        costBasisDelta <= 0 ||
        originalCostBasisDelta <= 0 ||
        beforeSize !== 0
      ) {
        return undefined
      }
      break
    case 'add':
      if (
        sizeDelta <= 0 ||
        costBasisDelta <= 0 ||
        originalCostBasisDelta <= 0 ||
        beforeSize <= 0 ||
        after === undefined
      ) {
        return undefined
      }
      break
    case 'close':
      if (
        sizeDelta >= 0 ||
        costBasisDelta >= 0 ||
        originalCostBasisDelta >= 0
      ) {
        return undefined
      }
      // A full close removes the row; a partial one leaves it open with the
      // same entry price and leverage, smaller — so the surviving row is what
      // this event's deltas get added back onto. Rejecting anything else
      // still catches a close replayed against no exposure at all.
      if (!isFullExit && afterSize <= 0) return undefined
      break
    case 'liquidation':
      // Never partial: liquidation forfeits the whole position's margin.
      if (
        sizeDelta >= 0 ||
        (costBasisDelta >= 0 && !exhaustedByFunding) ||
        originalCostBasisDelta >= 0 ||
        !isFullExit
      ) {
        return undefined
      }
      break
    case 'funding':
      if (
        originalCostBasisDelta !== 0 ||
        beforeSize <= 0 ||
        afterSize <= 0 ||
        (sizeDelta !== 0 && Math.sign(sizeDelta) !== Math.sign(costBasisDelta))
      ) {
        return undefined
      }
      break
    case 'adl':
      if (
        sizeDelta > 0 ||
        costBasisDelta > 0 ||
        originalCostBasisDelta > 0 ||
        beforeSize <= 0
      ) {
        return undefined
      }
      break
    default:
      return undefined
  }

  const payout = getPayout(
    event,
    event.eventType === 'close' ||
      event.eventType === 'liquidation' ||
      (event.eventType === 'adl' && isFullExit)
  )
  if (payout === undefined) return undefined

  const isEntry = event.eventType === 'open' || event.eventType === 'add'
  const openingFee =
    isEntry && hasEventDataKey(event, 'fee')
      ? getEventDataNumber(event, 'fee')
      : 0
  if (openingFee === undefined || openingFee < 0) return undefined
  const cashDeposited =
    isEntry && originalCostBasisDelta > 0
      ? originalCostBasisDelta + openingFee
      : 0
  if (!Number.isFinite(cashDeposited)) return undefined

  if (beforeSize === 0) {
    if (!nearZero(beforeCostBasis) || !nearZero(beforeOriginalCostBasis)) {
      return undefined
    }
    delete positions[event.direction]
    return { cashDeposited, payout }
  }
  if (
    (!exhaustedByFunding && beforeCostBasis <= 0) ||
    beforeOriginalCostBasis <= 0
  )
    return undefined

  let entryPrice: number | undefined
  if (event.eventType === 'add') {
    const eventPrice = finiteNumber(event.oraclePrice)
    if (eventPrice === undefined || eventPrice <= 0 || after === undefined) {
      return undefined
    }
    // Exact inverse of the harmonic merge in openPosition. These two must
    // always change together: inverting a different formula than the engine
    // applied reports historical P&L that never happened.
    entryPrice = unmergeEntryPrice(
      beforeSize,
      after.size,
      after.entryPrice,
      sizeDelta,
      eventPrice
    )
  } else if (after !== undefined) {
    entryPrice = after.entryPrice
  } else {
    entryPrice = getEventDataNumber(event, 'entryPrice')
  }
  if (
    entryPrice === undefined ||
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0
  ) {
    return undefined
  }

  positions[event.direction] = {
    direction: event.direction,
    size: beforeSize,
    costBasis: beforeCostBasis,
    originalCostBasis: beforeOriginalCostBasis,
    entryPrice,
  }
  return { cashDeposited, payout }
}

const reverseToCutoff = (
  currentPositions: ReverseState['positions'],
  events: PerpEvent[],
  cutoff: number
): ReverseState | undefined => {
  if (!Number.isFinite(cutoff)) return undefined
  const positions = { ...currentPositions }

  const state: ReverseState = {
    positions,
    cashDeposited: 0,
    payouts: 0,
  }
  for (const event of events) {
    if (event.appliedTime < cutoff) continue
    if (
      event.direction &&
      state.positions[event.direction]?.costBasis === 0 &&
      event.eventType !== 'funding'
    )
      return undefined
    const reversed = reverseEvent(state.positions, event)
    if (!reversed) return undefined
    state.cashDeposited += reversed.cashDeposited
    state.payouts += reversed.payout
  }
  if (
    Object.values(state.positions).some((p) => p.costBasis <= 0) ||
    !Number.isFinite(state.cashDeposited) ||
    !Number.isFinite(state.payouts)
  ) {
    return undefined
  }
  return state
}

const valuePositions = (
  positions: ReverseState['positions'],
  price: number | undefined
) => {
  const active = Object.values(positions)
  if (
    active.length > 0 &&
    (price === undefined || !Number.isFinite(price) || price <= 0)
  ) {
    return undefined
  }

  let value = 0
  for (const position of active) {
    const fullPosition: PerpPosition = {
      userId: '',
      contractId: '',
      direction: position.direction,
      size: position.size,
      costBasis: position.costBasis,
      originalCostBasis: position.originalCostBasis,
      entryPrice: position.entryPrice,
      leverage: position.size / position.costBasis,
      liquidationPrice: 0,
      openedTime: 0,
      updatedTime: 0,
    }
    value += getPositionValue(fullPosition, price ?? 0)
  }
  return Number.isFinite(value) && value >= -ZERO_EPSILON
    ? Math.max(0, value)
    : undefined
}

type ReplayArgs = {
  currentPositions: PerpPosition[]
  events: PerpEvent[]
  currentPrice: number | undefined
  /** Optional sink for why a boundary could not be reconstructed. Without
   * this the caller can only log that *something* failed for a
   * user/contract pair. */
  failures?: string[]
}

type PreparedReplay = {
  currentPositions: ReverseState['positions']
  events: PerpEvent[]
  currentValue: number
}

const prepareReplay = (
  args: ReplayArgs,
  recordFailure: (reason: string) => void,
  until?: PerpMetricPeriodCutoff
): PreparedReplay | undefined => {
  const firstPosition = args.currentPositions[0]
  const firstEvent = args.events[0]
  const userId = firstPosition?.userId ?? firstEvent?.userId
  const contractId = firstPosition?.contractId ?? firstEvent?.contractId
  if (
    userId === null ||
    args.currentPositions.some(
      (position) =>
        position.userId !== userId || position.contractId !== contractId
    ) ||
    args.events.some(
      (event) => event.userId !== userId || event.contractId !== contractId
    )
  ) {
    recordFailure('rows do not belong to exactly one user and contract')
    return undefined
  }

  const currentPositions = initialPositions(args.currentPositions)
  const events = orderedEvents(args.events)
  if (!currentPositions || !events) {
    recordFailure('invalid current position or event ids')
    return undefined
  }

  // A rollover can run after trades for the next season have already filled.
  // Undo them before valuing the ending position or counting its cash flows.
  const endPositions = until
    ? reverseToCutoff(currentPositions, events, until.cutoff)?.positions
    : currentPositions
  if (!endPositions) {
    recordFailure('could not replay events back to season end')
    return undefined
  }
  const mark = until ? until.price : args.currentPrice
  const currentValue = valuePositions(endPositions, mark)
  if (currentValue === undefined) {
    recordFailure(`no usable current price (got ${mark}) for an open position`)
    return undefined
  }

  return {
    currentPositions: endPositions,
    events: until ? events.filter((e) => e.appliedTime < until.cutoff) : events,
    currentValue,
  }
}

const profitSinceCutoff = (
  replay: PreparedReplay,
  { cutoff, price }: PerpMetricPeriodCutoff,
  recordFailure: (reason: string) => void
): PeriodMetric | undefined => {
  const { currentValue } = replay
  const previous = reverseToCutoff(
    replay.currentPositions,
    replay.events,
    cutoff
  )
  if (!previous) {
    recordFailure('could not replay events back to the cutoff')
    return undefined
  }
  const previousValue = valuePositions(previous.positions, price)
  if (previousValue === undefined) {
    recordFailure(
      `no usable boundary price (got ${price}) for a position open at the cutoff`
    )
    return undefined
  }

  const profit =
    currentValue + previous.payouts - previousValue - previous.cashDeposited
  const invested = previousValue + previous.cashDeposited
  const profitPercent = invested > 0 ? (profit / invested) * 100 : 0
  if (
    !Number.isFinite(profit) ||
    !Number.isFinite(invested) ||
    !Number.isFinite(profitPercent)
  ) {
    recordFailure(`non-finite result (profit=${profit}, invested=${invested})`)
    return undefined
  }

  return {
    profit,
    profitPercent,
    invested,
    prevValue: previousValue,
    value: currentValue,
  }
}

/**
 * Reconstructs each boundary by reversing at most 30 days of append-only
 * events from the authoritative current position. The cash-flow identity is:
 *
 *   period P&L = current value + payouts - boundary value - new margin
 *
 * Funding and partial ADL are captured in the reversed position state.
 * All three periods are written together or not at all.
 */
export const calculatePerpMetricPeriods = (
  args: ReplayArgs & { periods: PerpMetricPeriodCutoffs }
): PerpMetricPeriodCalculation | undefined => {
  const recordFailure = (reason: string) => args.failures?.push(reason)
  const replay = prepareReplay(args, recordFailure)
  if (!replay) return undefined

  const fromEntries = PERP_METRIC_PERIODS.map((period) => {
    const value = profitSinceCutoff(replay, args.periods[period], (reason) =>
      recordFailure(`${period}: ${reason}`)
    )
    return value && ([period, value] as const)
  })
  if (fromEntries.some((entry) => entry === undefined)) return undefined

  return {
    from: Object.fromEntries(
      fromEntries as [PerpMetricPeriod, PeriodMetric][]
    ) as Record<PerpMetricPeriod, PeriodMetric>,
  }
}

/**
 * The same identity measured from one fixed boundary instead of the rolling
 * periods — a league season's start. Sharing the replay means a season's
 * PERP total can never disagree with the portfolio's own period math. The
 * caller supplies every event applied since `since.cutoff`; the replay has no
 * horizon of its own.
 */
export const calculatePerpProfitSince = (
  args: ReplayArgs & {
    since: PerpMetricPeriodCutoff
    until?: PerpMetricPeriodCutoff
  }
): PeriodMetric | undefined => {
  const recordFailure = (reason: string) => args.failures?.push(reason)
  const replay = prepareReplay(args, recordFailure, args.until)
  return replay && profitSinceCutoff(replay, args.since, recordFailure)
}
