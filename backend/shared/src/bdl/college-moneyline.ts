import { chunk, isEqual } from 'lodash'
import {
  collegeApRanks,
  collegeDay,
  collegeGame,
  collegeId,
  collegeObject,
  collegeTime,
  type CollegeGame,
} from 'common/bdl/college-games'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import type { CollegeMoneylineLeague } from 'common/bdl/major-leagues'
import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { SPORTS_CALENDAR } from 'common/sports-calendar'
import { normalizeBdlStatus, type ProviderOdds } from 'common/sports-provider'
import { DAY_MS } from 'common/util/time'
import { BdlHttpError, type createBdlClient } from '../balldontlie-client'
import { fetchMajorOdds, type MajorGame } from './major-games'

type Client = Pick<ReturnType<typeof createBdlClient>, 'get' | 'getAll'>
type Row = Record<string, unknown>
const basketball = (league: CollegeMoneylineLeague) => league !== 'ncaaf'
const seasonForDay = (league: CollegeMoneylineLeague, day: string) =>
  Number(day.slice(0, 4)) -
  (basketball(league) && Number(day.slice(5, 7)) < 7 ? 1 : 0)

/** Calendar dates bound discovery. Only a matching entry in the NCAA bracket
 * can identify a basketball tournament game; other postseason events share the dates. */
function supportedDay(league: CollegeMoneylineLeague, day: string) {
  const season = seasonForDay(league, day)
  if (league === 'ncaaf' && season < 2027) return false
  return SPORTS_CALENDAR.some(
    (phase) =>
      phase.bdlLeagueKey === league &&
      phase.provider === 'bdl' &&
      !phase.locked &&
      phase.startDate <= day &&
      phase.endDate >= day &&
      (basketball(league)
        ? /march madness/i.test(phase.phase)
        : /regular season/i.test(phase.phase))
  )
}

export type CollegeEntrants = { homeId: number; awayId: number }

// A funded game's identity survives schedule, rankings and bracket changes.
export async function fetchFundedCollegeGame(
  client: Client,
  league: CollegeMoneylineLeague,
  id: number,
  entrants: CollegeEntrants
): Promise<MajorGame | null> {
  if (!isSportsBdlEnabled() || !collegeId(id)) return null
  let row: Row
  try {
    const { body } = await client.get(
      BDL_LEAGUES[league].apiBase + '/games/' + id
    )
    row = collegeObject(collegeObject(body).data)
  } catch (error) {
    if (
      error instanceof BdlHttpError &&
      (error.status === 404 || error.status === 410)
    )
      return null
    throw error
  }
  if (row.id !== id) return null
  const game = collegeGame(league, row)
  const { home, away, startTime, slateDate } = game
  if (
    !home ||
    !away ||
    !slateDate ||
    !(
      (home.id === entrants.homeId && away.id === entrants.awayId) ||
      (home.id === entrants.awayId && away.id === entrants.homeId)
    )
  )
    return null
  return {
    id,
    home,
    away,
    startTime,
    slateDate,
    season: game.season,
    status:
      row.status_state === 'withdrawn' || row.status_state === 'cancelled'
        ? 'canceled'
        : game.status,
    homeScore: game.homeScore,
    awayScore: game.awayScore,
    postseason: game.postseason ?? undefined,
    eligible: true,
  }
}

/** Enforce unique game IDs, bracket positions and teams per round, without
 * relying on how many teams played the opening round in an earlier season. */
function tournamentGames(rows: unknown[]) {
  const claims = new Map<string, Set<number>>()
  const byId = new Map<number, Row[]>()
  for (const raw of rows) {
    const row = collegeObject(raw)
    const id = collegeId(row.game_id)
    const round = row.round
    if (typeof round !== 'number' || !Number.isSafeInteger(round) || round < 0)
      continue
    const keys = [
      `slot:${row.bracket_location}`,
      ...['home_team', 'away_team'].flatMap((side) => {
        const team = collegeId(collegeObject(row[side]).id)
        return team ? ['team:' + team] : []
      }),
    ]
    for (const k of keys) {
      const key = round + ':' + k
      if (!claims.has(key)) claims.set(key, new Set())
      claims.get(key)!.add(id ?? -1)
    }
    if (!id || !collegeId(row.bracket_location)) continue
    byId.set(id, [...(byId.get(id) ?? []), row])
  }
  return (game: CollegeGame) => {
    const rows = byId.get(game.gameId)
    if (!rows || !game.home || !game.away) return false
    const [row] = rows
    if (rows.some((r) => !isEqual(row, r))) return false
    // Neutral-site brackets can list the teams in reverse game order.
    // Associate each published score and winner flag with its own team ID.
    const sides = [collegeObject(row.home_team), collegeObject(row.away_team)]
    const home = sides.find((side) => collegeId(side.id) === game.home?.id)
    const away = sides.find((side) => collegeId(side.id) === game.away?.id)
    if (
      ![
        'slot:' + row.bracket_location,
        'team:' + game.home.id,
        'team:' + game.away.id,
      ].every((k) => claims.get(row.round + ':' + k)?.size === 1) ||
      !home ||
      !away ||
      collegeTime(row.date) !== game.startTime ||
      normalizeBdlStatus(row.status_state) !== game.status
    )
      return false
    return (
      game.status === 'scheduled' &&
      row.status === 'pre' &&
      (home.winner == null || home.winner === false) &&
      (away.winner == null || away.winner === false)
    )
  }
}

export async function fetchCollegeMoneylineGames(
  client: Client,
  league: CollegeMoneylineLeague,
  from: string,
  to: string,
  funded?: ReadonlyMap<number, CollegeEntrants>
): Promise<MajorGame[]> {
  if (!isSportsBdlEnabled()) return []
  if (!collegeDay(from) || !collegeDay(to) || from > to)
    throw new Error('Invalid college schedule dates')
  if (funded) {
    const games: MajorGame[] = []
    for (const [id, entrants] of funded) {
      const game = await fetchFundedCollegeGame(client, league, id, entrants)
      if (game) games.push(game)
    }
    return games
  }
  const windows = new Map<number, Set<string>>()
  for (let ms = Date.parse(from); ms <= Date.parse(to); ms += DAY_MS) {
    const day = new Date(ms).toISOString().slice(0, 10)
    if (!supportedDay(league, day)) continue
    const season = seasonForDay(league, day)
    const utcDays = windows.get(season) ?? new Set<string>()
    utcDays.add(day)
    utcDays.add(new Date(ms + DAY_MS).toISOString().slice(0, 10))
    windows.set(season, utcDays)
  }
  const api = BDL_LEAGUES[league].apiBase
  const result: MajorGame[] = []
  for (const [season, utcDays] of windows) {
    const games = new Map<
      number,
      { game: CollegeGame; ordinary: boolean } | null
    >()
    for (const dates of chunk([...utcDays], 7)) {
      const rows = await client.getAll<unknown>(
        api + '/games',
        { dates, seasons: [season] },
        {
          matches: (raw) => {
            const row = collegeObject(raw)
            const utc =
              collegeTime(row.date)?.slice(0, 10) ?? collegeDay(row.date)
            return row.season === season && utc !== null && dates.includes(utc)
          },
          maxPages: 20,
        }
      )
      for (const raw of rows) {
        const row = collegeObject(raw)
        const game = collegeGame(league, raw)
        const observation = {
          game,
          ordinary: game.status === 'scheduled' && row.status === 'pre',
        }
        const prior = games.get(game.gameId)
        games.set(
          game.gameId,
          prior === undefined || isEqual(prior, observation)
            ? observation
            : null
        )
      }
    }
    const withinWindow = [...games.values()].flatMap((g) =>
      g &&
      g.game.slateDate &&
      from <= g.game.slateDate &&
      g.game.slateDate <= to &&
      supportedDay(league, g.game.slateDate)
        ? [g]
        : []
    )
    if (!withinWindow.length) continue
    const inTournament = basketball(league)
      ? tournamentGames(
          await client.getAll(
            api + '/bracket',
            { season },
            {
              matches: (raw) => collegeObject(raw).season === season,
              maxPages: 4,
            }
          )
        )
      : undefined
    const polls = new Map<number, ReadonlyMap<number, number>>()
    for (const { game, ordinary } of withinWindow) {
      const { home, away, startTime, slateDate, week } = game
      if (!home || !away || home.name === away.name || !startTime || !slateDate)
        continue
      let eligible = false
      if (inTournament) eligible = inTournament(game)
      else if (week && game.postseason !== true) {
        // AP rank is an admission criterion only. A funded game still settles
        // when an operator changes the poll or the next issue arrives.
        if (game.status === 'scheduled' && !polls.has(week)) {
          const body = collegeObject(
            (await client.get(api + '/rankings', { season, week })).body
          )
          if (
            !Array.isArray(body.data) ||
            collegeObject(body.meta).next_cursor != null ||
            !body.data.every(
              (raw) =>
                collegeObject(raw).season === season &&
                collegeObject(raw).week === week
            )
          )
            throw new Error('Unexpected or incomplete college football AP poll')
          const { ranks } = collegeApRanks(league, season, week, body.data)
          // AP ties share a position and skip the next ordinal (e.g. 2, 2, 4).
          // Tied teams at #25 can give a complete issue more than 25 schools.
          const positions = [...ranks.values()].sort((a, b) => a - b)
          polls.set(
            week,
            positions.length >= 25 &&
              positions.every(
                (rank, i) =>
                  rank === i + 1 || (i > 0 && rank === positions[i - 1])
              )
              ? ranks
              : new Map()
          )
        }
        eligible = !!(
          polls.get(week)?.has(home.id) || polls.get(week)?.has(away.id)
        )
      }
      result.push({
        id: game.gameId,
        home,
        away,
        startTime,
        slateDate,
        season,
        status: game.status,
        homeScore: game.homeScore,
        awayScore: game.awayScore,
        postseason: !!inTournament && eligible,
        eligible: ordinary && eligible,
      })
    }
  }
  return result
}

export async function fetchCollegeMoneylineOdds(
  client: Client,
  league: CollegeMoneylineLeague,
  games: readonly MajorGame[],
  now: () => number
) {
  if (!isSportsBdlEnabled()) return new Map<number, ProviderOdds[]>()
  const before = now()
  if (!Number.isFinite(before)) return new Map<number, ProviderOdds[]>()
  const candidates = games.filter(
    (g) =>
      g.eligible &&
      g.status === 'scheduled' &&
      g.startTime &&
      Date.parse(g.startTime) > before
  )
  const quotes = await fetchMajorOdds(client, league, candidates)
  const after = now()
  for (const game of candidates) {
    if (
      !Number.isFinite(after) ||
      after < before ||
      after >= Date.parse(game.startTime!)
    )
      quotes.set(game.id, [])
  }
  return quotes
}
