import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import {
  isCollegeMoneyline,
  type CollegeMoneylineLeague,
  type RegulationSoccerLeague,
} from 'common/bdl/major-leagues'
import type { createBdlClient } from '../balldontlie-client'
import { clubRow, decodeClubSlate } from './club-soccer'
import { fetchFundedCollegeGame } from './college-moneyline'
import type { MajorGame } from './major-games'

type Client = Pick<ReturnType<typeof createBdlClient>, 'get' | 'getAll'>
export type FundedTeamGame = {
  id: number
  competitionId: string
  home: { id: number; name: string }
  away: { id: number; name: string }
}

/**
 * A college game has its own endpoint. Club soccer supports season/team filters,
 * so follow the funded match ID through the team's fixtures even if its date moves.
 */
export async function fetchFundedTeamGame(
  client: Client,
  league: CollegeMoneylineLeague | RegulationSoccerLeague,
  funded: FundedTeamGame
): Promise<MajorGame | null> {
  if (!isSportsBdlEnabled()) return null
  const { id, competitionId, home, away } = funded
  if (
    ![id, home.id, away.id].every((v) => Number.isSafeInteger(v) && v > 0) ||
    home.id === away.id ||
    !home.name ||
    !away.name
  )
    return null
  if (isCollegeMoneyline(league)) {
    return fetchFundedCollegeGame(client, league, id, {
      homeId: home.id,
      awayId: away.id,
    })
  }
  const season = Number(competitionId.split('-')[1])
  if (
    !Number.isSafeInteger(season) ||
    season < 1000 ||
    season > 9999 ||
    competitionId !== league + '-' + season + '-' + String(season + 1).slice(-2)
  )
    return null
  const rows = await client.getAll<unknown>(
    BDL_LEAGUES[league].apiBase + '/matches',
    { season, team_ids: [home.id] },
    {
      maxPages: 50,
      matches: (raw) => {
        const row = clubRow(raw)
        return (
          row.season === season &&
          (row.home_team_id === home.id || row.away_team_id === home.id)
        )
      },
    }
  )
  const matches = rows.filter((row) => clubRow(row).id === id)
  if (!matches.length) return null
  const slate = decodeClubSlate(
    league,
    season,
    [home, away],
    matches.map((raw) => {
      const row = clubRow(raw)
      // A withdrawn official result on this exact fixture is an N/A.
      // Missing fixtures and returns to ordinary live play have no such meaning.
      if (row.status_state === 'withdrawn' || row.status_state === 'cancelled')
        return { ...row, status_state: 'canceled', status: 'STATUS_CANCELED' }
      return row
    }),
    undefined,
    { id, competitionId }
  )
  const game = slate.matches[0]
  if (
    !game ||
    game.hold ||
    !game.startTime ||
    !game.home ||
    !game.away ||
    (game.status === 'final' && !game.regulationResult)
  )
    return null
  return {
    id,
    season,
    startTime: game.startTime,
    slateDate: game.startTime.slice(0, 10),
    home: { id: Number(game.home.id), name: game.home.name },
    away: { id: Number(game.away.id), name: game.away.name },
    status: game.status,
    homeScore: game.score?.home ?? null,
    awayScore: game.score?.away ?? null,
    eligible: true,
  }
}
