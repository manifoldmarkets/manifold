import type { SportsOpeningLine } from 'common/sports-kickoff-interface'

export type EntrantLeague =
  | 'atp'
  | 'pga'
  | 'mma'
  | 'cs'
  | 'dota'
  | 'valorant'
  | 'lol'

export type EntrantOffer = {
  league: EntrantLeague
  eventId: string
  parentId: number
  season: number
  question: string
  start: number
  close: number
  /** Native answers are bound in this order. A null ID denotes the field or draw answer. */
  entrants: { id: number | null; name: string }[]
  line: SportsOpeningLine
}

/** How one participant or esports league's creation run is asked for. */
export type EntrantRunOptions = {
  /**
   * Sports Admin's preview, or its creation of selected events: runs while
   * the league is switched off. A real manual run needs keys. The hourly
   * jobs never set it.
   */
  manual?: true
  /** Check every event as funding would, and write nothing. */
  dryRun?: boolean
  /** Only these events. */
  keys?: readonly string[]
  /** The provider budget the requests count against. */
  role?: 'api' | 'scheduler' | 'dev'
}

/** One event's outcome in such a run. */
export type EntrantRunRow = {
  eventId: string | null
  question: string | null
  status: 'created' | 'dry-run' | 'skipped' | 'error'
  reason: string | null
  startTime?: number
  ante?: number
  contractId?: string
}

/** The rows for selected events the provider no longer lists. */
export function missingSelections(
  keys: readonly string[] | undefined,
  offered: readonly { eventId: string }[]
): EntrantRunRow[] {
  const present = new Set(offered.map((offer) => offer.eventId))
  return (keys ?? [])
    .filter((key) => !present.has(key))
    .map((eventId) => ({
      eventId,
      question: null,
      status: 'skipped',
      reason: 'selected event missing from current slate',
    }))
}

export type EntrantObservation =
  | { kind: 'winner'; id: number | 'draw'; score?: string }
  | { kind: 'cancel' }
  | { kind: 'scheduled'; start: number; close: number; resumptionTime?: number }
  | { kind: 'live' }

export type FundedEntrants = Pick<
  EntrantOffer,
  'eventId' | 'parentId' | 'season'
> & {
  entrantIds: readonly (number | null)[]
  hasOfficialResult?: boolean
  entrantNames?: readonly (string | null)[]
}

/** Match or bout outcomes use only the opponents and disposition on the provider record. */
export function headToHeadFinal(
  funded: FundedEntrants,
  sides: readonly unknown[],
  result: { cancelled: boolean; final: boolean; winner: unknown }
): Extract<EntrantObservation, { kind: 'cancel' | 'winner' }> | undefined {
  const positive = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n > 0
  if (
    result.cancelled ||
    sides.some((id) => positive(id) && !funded.entrantIds.includes(id))
  )
    return { kind: 'cancel' }
  if (!result.final) return
  const id = result.winner
  if (id === 'draw')
    return funded.entrantIds.includes(null) ? { kind: 'winner', id } : undefined
  return positive(id) && funded.entrantIds.includes(id)
    ? { kind: 'winner', id }
    : undefined
}
