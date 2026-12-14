import { bdlEventId } from '../sports-ids'
import { parseSportsKickoffMs } from '../sports-kickoff-interface'
import { normalizeBdlStatus, type ProviderGameStatus } from '../sports-provider'

export type CollegeLeague = 'ncaaf' | 'ncaab' | 'ncaaw' | 'cbb'
export type CollegeBasketballLeague = 'ncaab' | 'ncaaw'
export type CollegeTeam = {
  id: number
  name: string
  abbreviation: string | null
  conferenceId: string | null
}
export type CollegeGame = {
  league: CollegeLeague
  eventId: string
  gameId: number
  season: number
  week: number | null
  startTime: string | null
  slateDate: string | null
  status: ProviderGameStatus
  home: CollegeTeam | null
  away: CollegeTeam | null
  unnamedTeamIds?: number[]
  homeScore: number | null
  awayScore: number | null
  postseason: boolean | null
}

export const collegeObject = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}
export const collegeText = (v: unknown) =>
  typeof v === 'string' && v.trim() ? v.trim() : null
export function collegeId(v: unknown) {
  const n = typeof v === 'string' && /^[1-9][0-9]*$/.test(v) ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}
export const collegeScore = (v: unknown) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
export function collegeTime(v: unknown) {
  if (typeof v !== 'string') return null
  const stamp = v
    .toUpperCase()
    .replace(/(T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/, '$1:00$2')
    .replace(/(\.\d{3})\d+(?=Z$|[+-]\d{2}:\d{2}$)/, '$1')
  const ms = parseSportsKickoffMs(stamp)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}
export function collegeDay(v: unknown) {
  return typeof v === 'string' &&
    /^\d{4}-\d\d-\d\d$/.test(v) &&
    collegeTime(v + 'T00:00:00Z')
    ? v
    : null
}
const easternDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
export function collegeTeam(raw: unknown): CollegeTeam | null {
  const v = collegeObject(raw),
    id = collegeId(v.id),
    name = collegeText(v.full_name)
  if (
    !id ||
    !name ||
    /^(?:tbd|tba|to be (?:announced|determined))$/i.test(name)
  )
    return null
  const conference = v.conference_id ?? v.conference
  return {
    id,
    name,
    abbreviation: collegeText(v.abbreviation),
    conferenceId:
      collegeText(conference) ??
      (collegeId(conference) ? String(conference) : null),
  }
}
export function collegeGame(league: CollegeLeague, raw: unknown): CollegeGame {
  const v = collegeObject(raw),
    gameId = collegeId(v.id),
    season = collegeId(v.season)
  if (!gameId || !season || season < 1000 || season > 9999)
    throw new Error('Invalid college game ID or season')
  const startTime = collegeTime(v.date),
    home = collegeTeam(v.home_team),
    away = collegeTeam(v.visitor_team)
  if (home && home.id === away?.id) throw new Error('Duplicate college team ID')
  const unnamedTeamIds = [
    home ? null : collegeId(collegeObject(v.home_team).id),
    away ? null : collegeId(collegeObject(v.visitor_team).id),
  ].filter((id): id is number => id !== null)
  const status = normalizeBdlStatus(v.status_state)
  // Providers can send two numeric zeroes before play. They are not observed scores.
  const hasScore =
    status === 'final' || status === 'in_progress' || status === 'suspended'
  return {
    league,
    eventId: bdlEventId(league, gameId),
    gameId,
    season,
    week: collegeId(v.week),
    startTime,
    slateDate: startTime
      ? easternDay.format(new Date(startTime))
      : collegeDay(v.date),
    status,
    home,
    away,
    ...(unnamedTeamIds.length ? { unnamedTeamIds } : {}),
    homeScore: hasScore ? collegeScore(v.home_score) : null,
    awayScore: hasScore ? collegeScore(v.away_score) : null,
    postseason: typeof v.postseason === 'boolean' ? v.postseason : null,
  }
}

export type CollegeApPoll = {
  league: CollegeLeague
  season: number
  week: number
  ranks: ReadonlyMap<number, number>
}
export function collegeApRanks(
  league: CollegeLeague,
  season: number,
  week: number,
  rows: readonly unknown[]
) {
  const ranks = new Map<number, number>()
  for (const raw of rows) {
    const v = collegeObject(raw),
      team = collegeId(collegeObject(v.team).id),
      rank = collegeId(v.rank)
    const poll = collegeText(v.poll) ?? collegeText(v.poll_id)
    // The football endpoint is AP-only and its recorded rows have no poll discriminator.
    if (
      league === 'cbb' ||
      v.season !== season ||
      v.week !== week ||
      !team ||
      !rank ||
      !(poll?.toLowerCase() === 'ap' || (league === 'ncaaf' && poll === null))
    )
      continue
    if (ranks.has(team) && ranks.get(team) !== rank)
      throw new Error('Conflicting AP ranking for college team')
    ranks.set(team, rank)
  }
  for (const [team, rank] of ranks) if (rank > 25) ranks.delete(team)
  return { league, season, week, ranks } satisfies CollegeApPoll
}
