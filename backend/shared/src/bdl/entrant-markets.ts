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
