import { sortBy } from 'lodash'
import type { Answer } from './answer'
import { BDL_LEAGUES, BdlLeagueKey } from './bdl/leagues'
import { Contract, isMultiCpmm, isSportsContract } from './contract'
import {
  officialBdlLeagueKey,
  sportsNavigationLeague,
} from './sports-league-label'
import { recordedTeamCode } from './bdl/team-codes'
import { parseBdlEventId } from './sports-ids'
import { providerOf } from './sports-provider'
import { scheduleScoreFields, ScheduleScoreFields } from './sports-scoreboard'
import {
  gameStatus,
  isDrawAnswer,
  parseSportsStart,
  ScheduleGame,
  ScheduleTeam,
  sportForMarket,
  SportsIndex,
  SportsLiveScore,
  splitFlag,
} from './sports-schedule'
import { teamCodeForLeague } from './sports-team-codes'
import { HOUR_MS } from './util/time'

// A game market is multiple choice: home, away, and Draw for soccer (or
// "Draw or no contest" for a UFC fight). Team games, esports series and
// one-on-one matches (UFC, ATP) get a row. Binary game markets from an early
// build (dev only) don't.
const GAME_ARCHETYPES = ['team-2way', 'team-3way', 'series', 'h2h']
const isNoContestAnswer = (text: string) =>
  text.trim().toLowerCase() === 'draw or no contest'
export function toOfficialGame(
  c: Contract,
  answers: Answer[],
  groupIds: string[],
  index: SportsIndex | undefined,
  now: number,
  bdlEnabled = true
): ScheduleGame | null {
  if (!isSportsContract(c) || !c.sportsEventId || !isMultiCpmm(c)) return null
  const d = c as typeof c & Partial<SportsLiveScore>
  const sportsEventId = d.sportsEventId
  const leagueKey = bdlEnabled ? officialBdlLeagueKey(c) : undefined
  const navigationLeagueKey = bdlEnabled ? sportsNavigationLeague(c) : undefined
  const provider = providerOf(c)
  if (bdlEnabled && (d.sportsFixture || provider === 'fixture')) return null
  const league = leagueKey ? BDL_LEAGUES[leagueKey] : undefined
  if (
    bdlEnabled &&
    (provider === 'bdl' || parseBdlEventId(sportsEventId)) &&
    (!league ||
      !GAME_ARCHETYPES.includes(league.archetype) ||
      d.sportsMarketType !== 'moneyline')
  )
    return null
  const isResolved = !!c.resolution
  const isCanceled = bdlEnabled && c.resolution === 'CANCEL'
  const label = league?.shortLabel || d.sportsLeague || ''
  const reportedFinal =
    bdlEnabled && /^(FINAL|FINISHED|AWARDED)$/i.test(d.sportsLiveStatus ?? '')
  const details: ScheduleScoreFields | undefined = isCanceled
    ? { gameState: 'canceled' as const }
    : league
    ? scheduleScoreFields(d, isResolved)
    : reportedFinal
    ? { gameState: isResolved ? 'final' : 'settling' }
    : undefined

  const ordered = sortBy(answers, 'index')
  const noContest =
    league?.tieRule === 'draw-or-no-contest-answer'
      ? ordered.find((a) => isNoContestAnswer(a.text))
      : undefined
  const drawAnswer = noContest ?? ordered.find((a) => isDrawAnswer(a.text))
  const teams = ordered.filter((a) => a !== drawAnswer)
  if (teams.length !== 2) return null
  const [homeAnswer, awayAnswer] = homeAndAway(
    teams,
    d.sportsHomeTeam,
    d.sportsAwayTeam,
    !!league
  )
  const home = toTeam(homeAnswer, label, leagueKey, d.sportsHomeTeamId)
  const away = toTeam(awayAnswer, label, leagueKey, d.sportsAwayTeamId)
  const draw = drawAnswer
    ? {
        answerId: drawAnswer.id,
        prob: drawAnswer.prob,
        ...(noContest && { label: 'Draw/NC' }),
      }
    : null
  const winnerAnswerId =
    isResolved && !isCanceled
      ? ordered.find((a) => a.id === c.resolution)?.id ??
        ordered.find((a) => a.resolution === 'YES')?.id ??
        null
      : null

  const kickoff =
    bdlEnabled && d.sportsStartKnown === false
      ? null
      : parseSportsStart(d.sportsStartTimestamp)
  // Without a parseable kickoff the close time is the only deadline we have
  // (the row then says "Closes").
  const closeTime = c.closeTime ?? (kickoff ?? now) + 3 * HOUR_MS
  const startTime = kickoff ?? closeTime
  const liveStatus: string | null = d.sportsLiveStatus ?? null
  const liveUpdatedTime: number | null = d.sportsLiveUpdatedTime ?? null
  const status = gameStatus({
    startTime,
    closeTime,
    isResolved,
    gameState: details?.gameState,
    kickoffKnown: bdlEnabled ? kickoff != null : undefined,
    liveStatus,
    liveUpdatedTime,
    now,
  })

  const homeScore = bdlEnabled
    ? validScore(d.sportsHomeScore)
    : d.sportsHomeScore ?? null
  const awayScore = bdlEnabled
    ? validScore(d.sportsAwayScore)
    : d.sportsAwayScore ?? null
  const terminalScore = !league || reportedFinal
  const liveScore =
    (status === 'live' ||
      details?.gameState === 'settling' ||
      details?.gameState === 'suspended') &&
    liveStatus
      ? {
          home: homeScore,
          away: awayScore,
          minute: d.sportsLiveMinute ?? null,
          ...(details?.period != null && { period: details.period }),
          ...(details?.clock != null && { clock: details.clock }),
          status: liveStatus,
        }
      : null
  const finalScore =
    league?.archetype === 'series'
      ? isResolved && !isCanceled
        ? seriesFinalScore(
            c,
            winnerAnswerId === homeAnswer.id
              ? 'home'
              : winnerAnswerId === awayAnswer.id
              ? 'away'
              : null
          )
        : null
      : !isCanceled &&
        terminalScore &&
        (isResolved || details?.gameState === 'settling') &&
        homeScore != null &&
        awayScore != null
      ? { home: homeScore, away: awayScore }
      : null

  return {
    id: c.id,
    slug: c.slug,
    creatorUsername: c.creatorUsername,
    question: c.question,
    sport:
      league?.sportKey ??
      sportForMarket({ sportsLeague: label, groupIds }, index),
    groupSlugs: c.groupSlugs ?? [],
    league: label,
    ...(leagueKey && { sportsLeagueKey: leagueKey }),
    ...(navigationLeagueKey && { navigationLeagueKey }),
    ...(reportedFinal && {
      reportedFinal: true as const,
    }),
    ...details,
    sportsEventId,
    startTime,
    kickoffKnown: kickoff != null,
    closeTime,
    status,
    isResolved,
    ...(isCanceled && { isCanceled: true as const }),
    winnerAnswerId,
    resolutionTime: c.resolutionTime ?? null,
    home,
    away,
    draw,
    volume: c.volume ?? 0,
    uniqueBettorCount: c.uniqueBettorCount ?? 0,
    liveScore,
    liveUpdatedTime: isCanceled ? null : liveUpdatedTime,
    scoreUpdatedTime: isCanceled ? null : d.sportsScoreUpdatedTime ?? null,
    finalScore,
    related: [],
    relatedCount: 0,
  }
}

/**
 * A finished series' games won, from the official result it was paid on
 * (`sportsOfficialWinner`, score written winner first: "2–1"). The final
 * write keeps the market's own scores null, because settlement matches the
 * market against that observation. An accepted correction replaces the result,
 * so the score follows it. Null unless the result's winner is the side paid.
 */
function seriesFinalScore(
  c: Contract,
  paid: 'home' | 'away' | null
): { home: number; away: number } | null {
  const d = c as Contract & {
    sportsOfficialWinner?: unknown
    sportsHomeTeamId?: string
    sportsAwayTeamId?: string
  }
  const result = d.sportsOfficialWinner as
    | { kind?: unknown; id?: unknown; score?: unknown }
    | null
    | undefined
  if (!paid || !result || result.kind !== 'winner') return null
  const games =
    typeof result.score === 'string'
      ? /^(\d{1,2})–(\d{1,2})$/.exec(result.score)
      : null
  const id = typeof result.id === 'number' ? String(result.id) : null
  const side =
    id && id === d.sportsHomeTeamId
      ? 'home'
      : id && id === d.sportsAwayTeamId
      ? 'away'
      : null
  if (!games || side !== paid) return null
  const won = Number(games[1])
  const lost = Number(games[2])
  if (won <= lost) return null
  return side === 'home' ? { home: won, away: lost } : { home: lost, away: won }
}

function validScore(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null
}

/**
 * A game market's two team answers as [home, away]. Versus markets list away
 * first and soccer lists home first, so the stored team names decide; markets
 * without them (or whose answers were renamed) were created home first.
 */
export function homeAndAway(
  teams: Answer[],
  homeTeam: string | undefined,
  awayTeam: string | undefined,
  awayFirst = false
): [Answer, Answer] {
  const norm = (s: string) => splitFlag(s).name.trim().toLowerCase()
  const byName = (name: string | undefined) =>
    name ? teams.find((a) => norm(a.text) === norm(name)) : undefined
  const home = byName(homeTeam)
  const away = byName(awayTeam)
  if (home && home !== teams[0] && away !== home) return [teams[1], teams[0]]
  if (!home && away === teams[0]) return [teams[1], teams[0]]
  if (!home && !away && awayFirst) return [teams[1], teams[0]]
  return [teams[0], teams[1]]
}

// Markets made before every league had team codes fall back to the code for
// the market's league.
function toTeam(
  answer: Answer,
  league: string,
  leagueKey?: BdlLeagueKey,
  entrantId?: string
): ScheduleTeam {
  const { flag, name } = splitFlag(answer.text)
  const short =
    (leagueKey && recordedTeamCode(leagueKey, entrantId)) ??
    (answer.shortText
      ? splitFlag(answer.shortText).name
      : teamCodeForLeague(league, name))
  return {
    answerId: answer.id,
    ...(leagueKey && entrantId && { entrantId }),
    name,
    shortName: short || name,
    flag,
    imageUrl: answer.imageUrl ?? null,
    color: answer.color ?? null,
    prob: answer.prob,
  }
}
