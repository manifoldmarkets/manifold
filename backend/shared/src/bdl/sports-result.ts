import { isEqual, isMatch, pick } from 'lodash'
import { Contract, isMultiCpmm, Sports } from 'common/contract'
import { SPORTS_CALENDAR } from 'common/sports-calendar'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { parseBdlEventId } from 'common/sports-ids'
import { parseSportsKickoffMs } from 'common/sports-kickoff-interface'
import type { SportsLiveScore } from 'common/sports-schedule'
import { nbaAnswerIds } from './nba-answers'

export const fundedNba = {
  sportsProvider: 'bdl',
  sportsLeagueKey: 'nba',
  sportsMarketType: 'moneyline',
  sportsStartKnown: true,
} as const

export type NbaObservation = SportsLiveScore &
  typeof fundedNba &
  Required<
    Pick<
      Sports,
      | 'sportsCompetitionId'
      | 'sportsStartTimestamp'
      | 'sportsEventId'
      | 'sportsHomeTeamId'
      | 'sportsAwayTeamId'
      | 'sportsHomeTeam'
      | 'sportsAwayTeam'
    >
  >
export type SportsResult = { outcome: string; name: string; score?: string }
export type FundedNbaContract = Contract &
  Partial<Sports> & {
    sportsFinalCutoffTime?: number
    sportsFinalObservation?: NbaObservation
  }

const scoreIsValid = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function nbaResultFrom(
  c: FundedNbaContract,
  o: NbaObservation | undefined
): SportsResult | undefined {
  if (!o || !isMatch(o, fundedNba) || !isMatch(c, fundedNba)) return
  const event =
    typeof o.sportsEventId === 'string' && parseBdlEventId(o.sportsEventId)
  const start = parseSportsKickoffMs(o.sportsStartTimestamp)
  const received = o.sportsLiveUpdatedTime
  if (
    !event ||
    event.league !== 'nba' ||
    event.suffix ||
    !SPORTS_CALENDAR.some(
      (phase) =>
        phase.bdlLeagueKey === 'nba' &&
        phase.competitionId === o.sportsCompetitionId &&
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
    c.answers.length !== 2 ||
    !isEqual(
      c.sportsFundedAnswerIds,
      c.answers.map((a) => a.id)
    ) ||
    !isMatch(
      c,
      pick(o, [
        'sportsEventId',
        'sportsCompetitionId',
        'sportsStartTimestamp',
        'sportsHomeTeamId',
        'sportsAwayTeamId',
        'sportsHomeTeam',
        'sportsAwayTeam',
      ])
    )
  )
    return
  const answers = nbaAnswerIds(c, o)
  if (!answers) return
  if (o.sportsLiveStatus === 'CANCELLED')
    return { outcome: 'CANCEL', name: 'N/A' }
  const { sportsHomeScore: home, sportsAwayScore: away } = o
  if (
    o.sportsLiveStatus !== 'FINISHED' ||
    start > received ||
    !scoreIsValid(home) ||
    !scoreIsValid(away) ||
    home === away
  )
    return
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

export const sportsPayoutArgs = ({ outcome }: SportsResult) =>
  outcome === 'CANCEL'
    ? { outcome }
    : { outcome, resolutions: { [outcome]: 100 } }
