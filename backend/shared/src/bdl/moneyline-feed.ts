import { groupBy } from 'lodash'
import {
  isCollegeMoneyline,
  isMajorLeague,
  type MoneylineLeague,
} from 'common/bdl/major-leagues'
import {
  SPORTS_CALENDAR,
  type SportsCalendarEntry,
} from 'common/sports-calendar'
import type { ProviderOdds } from 'common/sports-provider'
import { DAY_MS } from 'common/util/time'
import type { createBdlClient } from '../balldontlie-client'
import type { ClubMatch } from './club-soccer'
import { readClubOdds, readClubSlate } from './club-soccer-feed'
import {
  fetchCollegeMoneylineGames,
  fetchCollegeMoneylineOdds,
} from './college-moneyline'
import {
  dayMs,
  fetchMajorGames,
  fetchMajorOdds,
  matchesMajorStage,
  type MajorGame,
} from './major-games'

type Client = ReturnType<typeof createBdlClient>
export type MoneylineGame = MajorGame & { club?: ClubMatch }
const easternDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
})

export function matchesMoneylinePhase(
  league: MoneylineLeague,
  phase: Pick<SportsCalendarEntry, 'phase' | 'competitionId'>,
  game: MoneylineGame
) {
  if (isMajorLeague(league)) return matchesMajorStage(league, phase.phase, game)
  if (isCollegeMoneyline(league))
    return league === 'ncaaf'
      ? phase.phase === 'AP Top 25 Regular Season (BDL)' &&
          game.postseason === false &&
          game.season >= 2027
      : phase.phase === 'March Madness (BDL)' && game.postseason === true
  return (
    game.club?.competition?.id === phase.competitionId &&
    game.club.competition.phase + ' (BDL)' === phase.phase
  )
}

/** A club match enters the moneyline pipeline only with an identified phase,
 * verified participants, and (for a final) a published regulation score. */
export async function fetchMoneylineGames(
  client: Client,
  league: MoneylineLeague,
  from: string,
  to: string
): Promise<MoneylineGame[]> {
  if (isMajorLeague(league)) return fetchMajorGames(client, league, from, to)
  if (isCollegeMoneyline(league))
    return fetchCollegeMoneylineGames(client, league, from, to)
  const start = dayMs(from),
    end = dayMs(to)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end)
    throw new Error('Invalid club schedule dates')
  const dates = []
  for (let ms = start; ms <= end + DAY_MS; ms += DAY_MS) {
    const date = new Date(ms).toISOString().slice(0, 10)
    const phase = SPORTS_CALENDAR.find(
      (p) =>
        p.bdlLeagueKey === league && p.startDate <= date && date <= p.endDate
    )
    if (phase) dates.push({ date, season: Number(phase.startDate.slice(0, 4)) })
  }
  const games: MoneylineGame[] = []
  for (const days of Object.values(groupBy(dates, 'season'))) {
    const slate = await readClubSlate(client, {
      league,
      season: days[0].season,
      dates: days.map((d) => d.date),
      enabled: true,
    })
    if (!slate || slate.incomplete)
      throw new Error('Incomplete club match schedule')
    for (const club of slate.matches) {
      if (!club.home || !club.away || !club.startTime || !club.season) {
        // An incomplete scan must not admit a replacement provider ID.
        throw new Error('Unconfirmed club match identity')
      }
      const slateDate = easternDay.format(Date.parse(club.startTime))
      if (slateDate < from || slateDate > to) continue
      games.push({
        id: club.id,
        home: { id: Number(club.home.id), name: club.home.name },
        away: { id: Number(club.away.id), name: club.away.name },
        startTime: club.startTime,
        status: club.status,
        season: club.season,
        slateDate,
        homeScore: club.score?.home ?? null,
        awayScore: club.score?.away ?? null,
        eligible:
          !club.hold &&
          !!club.competition &&
          (club.status !== 'final' || !!club.regulationResult),
        club,
      })
    }
  }
  return games
}

export async function fetchMoneylineOdds(
  client: Client,
  league: MoneylineLeague,
  games: MoneylineGame[],
  now: () => number
) {
  if (isMajorLeague(league)) return fetchMajorOdds(client, league, games)
  if (isCollegeMoneyline(league))
    return fetchCollegeMoneylineOdds(client, league, games, now)
  return (
    (await readClubOdds(
      client,
      league,
      games.flatMap((g) => (g.club ? [g.club] : [])),
      true,
      now
    )) ?? new Map<number, ProviderOdds[]>()
  )
}
