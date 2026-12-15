import type { MultiContract, Sports } from 'common/contract'
import { BDL_LEAGUES } from 'common/bdl/leagues'

/** Native answer IDs for the two verified provider entrants, at funding or on reread. */
export function majorAnswerIds(
  contract: MultiContract & Partial<Sports>,
  teams: Pick<
    Sports,
    | 'sportsLeagueKey'
    | 'sportsHomeTeam'
    | 'sportsAwayTeam'
    | 'sportsHomeTeamId'
    | 'sportsAwayTeamId'
  > = contract
) {
  const paid = contract.isResolved && contract.resolution != null
  const entrants = contract.sportsEntrantIds
  const threeWay =
    teams.sportsLeagueKey && BDL_LEAGUES[teams.sportsLeagueKey]?.threeWay
  const count = threeWay ? 3 : 2
  if (
    !Array.isArray(entrants) ||
    entrants.length !== count ||
    contract.answers.length !== count ||
    !teams.sportsHomeTeam ||
    !teams.sportsAwayTeam ||
    teams.sportsHomeTeam === teams.sportsAwayTeam
  )
    return
  const answer = (teamId: string | undefined, name: string) => {
    const index = entrants.findIndex(
      (id) =>
        typeof id === 'number' &&
        Number.isSafeInteger(id) &&
        id > 0 &&
        String(id) === teamId
    )
    const a = contract.answers[index]
    return a &&
      a.index === index &&
      a.contractId === contract.id &&
      a.text === name &&
      !a.isOther &&
      (paid || (a.resolution == null && a.resolutionTime == null))
      ? a.id
      : undefined
  }
  const home = answer(teams.sportsHomeTeamId, teams.sportsHomeTeam)
  const away = answer(teams.sportsAwayTeamId, teams.sportsAwayTeam)
  if (!home || !away || home === away) return
  if (!threeWay) return { home, away }
  const draw = contract.answers[2]
  if (
    entrants[2] !== null ||
    draw.index !== 2 ||
    draw.contractId !== contract.id ||
    draw.text !== 'Draw' ||
    draw.isOther ||
    (!paid && (draw.resolution != null || draw.resolutionTime != null)) ||
    !draw.id ||
    draw.id === home ||
    draw.id === away ||
    contract.answers[0].id !== home ||
    contract.answers[1].id !== away
  )
    return
  return { home, away, draw: draw.id }
}
