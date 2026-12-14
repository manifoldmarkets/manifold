import { isEqual } from 'lodash'
import { isMultiCpmm, type Contract, type Sports } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { parseBdlEventId } from 'common/sports-ids'
import { parseSportsKickoffMs } from 'common/sports-kickoff-interface'
import type { EntrantLeague, EntrantObservation } from './entrant-markets'

export const ENTRANT_RESULT_LEAGUES: EntrantLeague[] = [
  'atp',
  'pga',
  'mma',
  'cs',
  'dota',
  'lol',
  'valorant',
]

export type OfficialEntrantResult = Extract<
  EntrantObservation,
  { kind: 'winner' | 'cancel' }
>
export type EntrantResultRead = Partial<Sports> & {
  sportsOfficialWinner?: OfficialEntrantResult
  sportsLiveStatus?: string
  sportsLiveUpdatedTime?: number
}
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0

export function entrantWinnerIndex(
  league: string,
  entrants: readonly (number | null)[],
  winner: number | 'draw'
) {
  if (winner === 'draw') return league === 'mma' ? entrants.indexOf(null) : -1
  if (!positive(winner)) return -1
  const slot = entrants.indexOf(winner)
  return slot < 0 && league === 'pga' ? entrants.indexOf(null) : slot
}

/** Resolve through the provider and native answer IDs that were bound at funding. */
export function entrantResultFrom(
  c: Contract & Partial<Sports>,
  o?: EntrantResultRead
) {
  const result = o?.sportsOfficialWinner
  const event = parseBdlEventId(o?.sportsEventId)
  const league = c.sportsLeagueKey
  if (
    !o ||
    !result ||
    !event ||
    !league ||
    !ENTRANT_RESULT_LEAGUES.some((l) => l === league) ||
    event.league !== league ||
    o.sportsLeagueKey !== league ||
    c.sportsEventId !== o.sportsEventId ||
    c.sportsProvider !== 'bdl' ||
    o.sportsProvider !== 'bdl' ||
    !c.sportsStartKnown ||
    !o.sportsStartKnown ||
    c.sportsFixture ||
    c.sportsStartTimestamp !== o.sportsStartTimestamp ||
    !Number.isFinite(parseSportsKickoffMs(c.sportsStartTimestamp)) ||
    !positive(o.sportsLiveUpdatedTime) ||
    o.sportsLiveUpdatedTime > Date.now() ||
    !MANIFOLD_SPORTS_USER_IDS.includes(c.creatorId) ||
    c.token !== 'MANA' ||
    c.visibility !== 'public' ||
    c.deleted ||
    !isMultiCpmm(c) ||
    c.outcomeType !== 'MULTIPLE_CHOICE' ||
    !c.shouldAnswersSumToOne
  )
    return
  const field = league === 'pga',
    neutral = league === 'mma'
  const ids = c.sportsEntrantIds,
    native = c.sportsFundedAnswerIds,
    binding = c.sportsEntrantEvent
  if (
    !binding ||
    !positive(binding.parentId) ||
    !positive(binding.season) ||
    !isEqual(binding, o.sportsEntrantEvent) ||
    c.sportsCompetitionId !== league + '-' + binding.season ||
    c.sportsCompetitionId !== o.sportsCompetitionId ||
    c.sportsMarketType !== (field ? 'winner' : 'moneyline') ||
    o.sportsMarketType !== c.sportsMarketType ||
    c.addAnswersMode !== (field ? 'ONLY_CREATOR' : 'DISABLED') ||
    !Array.isArray(ids) ||
    !Array.isArray(native) ||
    ids.length < 2 ||
    !isEqual(ids, o.sportsEntrantIds) ||
    !isEqual(native, o.sportsFundedAnswerIds) ||
    ids.length !== native.length ||
    c.answers.length !== ids.length ||
    new Set(native).size !== native.length ||
    new Set(ids).size !== ids.length ||
    ids.some(
      (id, i) =>
        !positive(id) &&
        !(id === null && (field || neutral) && i === ids.length - 1)
    ) ||
    ((field || neutral) && ids.at(-1) !== null) ||
    (!field && ids.length !== (neutral ? 3 : 2)) ||
    (field && binding.parentId !== event.id) ||
    ('suffix' in event && event.suffix) ||
    ('entrantIds' in event &&
      !event.entrantIds.every((id) => ids.includes(id))) ||
    c.answers.some(
      (answer, i) =>
        !answer.id ||
        answer.index !== i ||
        answer.contractId !== c.id ||
        answer.id !== native[i] ||
        Boolean(answer.isOther) !== (field && i === ids.length - 1) ||
        (!c.isResolved &&
          (answer.resolution != null || answer.resolutionTime != null))
    ) ||
    (!field &&
      (c.sportsAwayTeamId !== String(ids[0]) ||
        c.sportsHomeTeamId !== String(ids[1]) ||
        c.sportsAwayTeam !== c.answers[0].text ||
        c.sportsHomeTeam !== c.answers[1].text)) ||
    (neutral && c.answers[2].text !== 'Draw or no contest')
  )
    return
  if (result.kind === 'cancel' && o.sportsLiveStatus === 'CANCELLED')
    return { outcome: 'CANCEL', name: 'N/A' }
  if (result.kind !== 'winner' || o.sportsLiveStatus !== 'FINISHED') return
  const winner = c.answers[entrantWinnerIndex(league, ids, result.id)]
  if (winner)
    return {
      outcome: winner.id,
      name: winner.text,
      ...(result.score ? { score: result.score } : {}),
    }
  return undefined
}
