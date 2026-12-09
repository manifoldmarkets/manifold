import {
  isMoneylineLeague,
  isMajorLeague,
  MONEYLINE_LEAGUES,
} from 'common/bdl/major-leagues'
import type { BdlLeagueKey } from 'common/bdl/leagues'
import { isEqual, isMatch, pick } from 'lodash'
import { Contract, isMultiCpmm, Sports } from 'common/contract'
import { SPORTS_CALENDAR } from 'common/sports-calendar'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { parseBdlEventId } from 'common/sports-ids'
import { parseSportsKickoffMs } from 'common/sports-kickoff-interface'
import type { SportsLiveScore } from 'common/sports-schedule'
import { majorAnswerIds } from './nba-answers'
import { entrantResultFrom, ENTRANT_RESULT_LEAGUES } from './entrant-result'

export const fundedSports = {
  sportsProvider: 'bdl',
  sportsMarketType: 'moneyline',
  sportsStartKnown: true,
} as const

export const FUNDED_RESULT_LEAGUES: readonly BdlLeagueKey[] = [
  ...MONEYLINE_LEAGUES,
  ...ENTRANT_RESULT_LEAGUES,
]
export type SportsObservation = Partial<Sports> & {
  sportsOfficialWinner?:
    | { kind: 'winner'; id: number | 'draw'; score?: string }
    | { kind: 'cancel' }
} & Pick<SportsLiveScore, 'sportsLiveUpdatedTime' | 'sportsLiveStatus'> &
  Partial<
    Pick<
      SportsLiveScore,
      | 'sportsHomeScore'
      | 'sportsAwayScore'
      | 'sportsLiveMinute'
      | 'sportsScoreUpdatedTime'
    >
  >
export type SportsResult = {
  outcome: string
  name: string
  score?: string
  resolutions?: Record<string, number>
}
export type FundedSportsContract = Contract &
  Partial<Sports> & {
    sportsFinalCutoffTime?: number
    sportsFinalObservation?: SportsObservation
    sportsCorrectionObservation?: SportsObservation
    sportsPendingCorrection?: unknown
  }
export const sameSportsOutcome = (
  left: SportsResult | undefined,
  right: SportsResult
) =>
  left?.outcome === right.outcome &&
  (left.outcome !== 'CHOOSE_MULTIPLE' ||
    isEqual(left.resolutions, right.resolutions))

const eventFields = [
  'sportsEventId',
  'sportsLeagueKey',
  'sportsCompetitionPhase',
  'sportsMarketType',
  'sportsCompetitionId',
  'sportsStartTimestamp',
  'sportsHomeTeamId',
  'sportsAwayTeamId',
  'sportsHomeTeam',
  'sportsAwayTeam',
] as const

const scoreIsValid = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function sportsResultFrom(
  c: FundedSportsContract,
  o: SportsObservation | undefined
): SportsResult | undefined {
  if (
    c.sportsLeagueKey &&
    ENTRANT_RESULT_LEAGUES.some((l) => l === c.sportsLeagueKey)
  )
    return entrantResultFrom(c, o)
  if (!o || !isMatch(o, fundedSports) || !isMatch(c, fundedSports)) return
  const event =
    typeof o.sportsEventId === 'string' && parseBdlEventId(o.sportsEventId)
  const start = parseSportsKickoffMs(o.sportsStartTimestamp)
  const received = o.sportsLiveUpdatedTime
  if (
    !event ||
    !isMoneylineLeague(event.league) ||
    (!isMajorLeague(event.league) && !o.sportsCompetitionPhase) ||
    'entrantIds' in event ||
    event.league !== o.sportsLeagueKey ||
    event.league !== c.sportsLeagueKey ||
    c.sportsCompetitionPhase !== o.sportsCompetitionPhase ||
    !o.sportsHomeTeam ||
    !o.sportsAwayTeam ||
    event.suffix ||
    !SPORTS_CALENDAR.some(
      (phase) =>
        phase.bdlLeagueKey === event.league &&
        phase.competitionId === o.sportsCompetitionId &&
        (!o.sportsCompetitionPhase ||
          phase.phase === o.sportsCompetitionPhase) &&
        phase.autoResolve &&
        !phase.locked
    ) ||
    c.sportsFixture ||
    !Number.isFinite(start) ||
    !Number.isSafeInteger(received) ||
    received > Date.now() ||
    !MANIFOLD_SPORTS_USER_IDS.includes(c.creatorId) ||
    c.visibility !== 'public' ||
    c.token !== 'MANA' ||
    c.deleted ||
    !isMultiCpmm(c) ||
    c.outcomeType !== 'MULTIPLE_CHOICE' ||
    !c.shouldAnswersSumToOne ||
    c.addAnswersMode !== 'DISABLED' ||
    !isEqual(
      c.sportsFundedAnswerIds,
      c.answers.map((a) => a.id)
    ) ||
    !isMatch(c, pick(o, eventFields))
  )
    return
  const answers = majorAnswerIds(c, o)
  if (!answers) return
  if (o.sportsLiveStatus === 'CANCELLED')
    return { outcome: 'CANCEL', name: 'N/A' }
  const { sportsHomeScore: home, sportsAwayScore: away } = o
  if (
    o.sportsLiveStatus !== 'FINISHED' ||
    start > received ||
    !scoreIsValid(home) ||
    !scoreIsValid(away)
  )
    return
  if (home === away) {
    if (answers.draw)
      return { outcome: answers.draw, name: 'Draw', score: home + '–' + away }
    if (
      event.league !== 'nfl' ||
      !o.sportsCompetitionPhase ||
      !/regular season/i.test(o.sportsCompetitionPhase)
    )
      return
    return {
      outcome: 'CHOOSE_MULTIPLE',
      name: 'a tie',
      resolutions: { [answers.home]: 50, [answers.away]: 50 },
      score: home + '–' + away,
    }
  }
  return home > away
    ? {
        outcome: answers.home,
        name: o.sportsHomeTeam,
        score: home + '–' + away,
      }
    : {
        outcome: answers.away,
        name: o.sportsAwayTeam,
        score: away + '–' + home,
      }
}

export const sportsPayoutArgs = ({ outcome, resolutions }: SportsResult) =>
  outcome === 'CANCEL'
    ? { outcome }
    : { outcome, resolutions: resolutions ?? { [outcome]: 100 } }

export function sportsCorrectionTarget(
  c: FundedSportsContract,
  observed = c.sportsCorrectionObservation
) {
  if (
    !observed ||
    !c.sportsFinalObservation ||
    !isEqual(
      pick(observed, eventFields),
      pick(c.sportsFinalObservation, eventFields)
    )
  )
    return
  return sportsResultFrom(c, observed)
}

export function sportsRecordedResult(
  c: FundedSportsContract
): SportsResult | undefined {
  if (!c.isResolved || !isMultiCpmm(c)) return
  if (c.resolution === 'CANCEL') return { outcome: 'CANCEL', name: 'N/A' }
  const distributed =
    c.resolution === 'MKT' || c.resolution === 'CHOOSE_MULTIPLE'
  const winner = c.answers.find(
    (a) =>
      a.id === c.resolution ||
      (distributed && isEqual(c.resolutions, { [a.id]: 100 }))
  )
  if (!winner) {
    if (
      distributed &&
      c.resolutions &&
      c.answers.length === 2 &&
      c.answers.every(
        (a) =>
          typeof c.resolutions?.[a.id] === 'number' &&
          c.resolutions[a.id] > 0 &&
          c.resolutions[a.id] < 100
      ) &&
      Object.values(c.resolutions).reduce((n, p) => n + p, 0) === 100
    ) {
      const previous = sportsResultFrom(c, c.sportsFinalObservation)
      const recorded = {
        outcome: 'CHOOSE_MULTIPLE',
        name: 'a split result',
        resolutions: c.resolutions,
      }
      return previous && sameSportsOutcome(previous, recorded)
        ? previous
        : recorded
    }
    return
  }
  const prior = sportsResultFrom(c, c.sportsFinalObservation)
  return prior?.outcome === winner.id
    ? prior
    : { outcome: winner.id, name: winner.text }
}
