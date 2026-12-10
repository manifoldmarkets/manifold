import { BDL_MIN_CREATION_LEAD_MS } from 'common/bdl/constants'
import { esportsEventId, readEsportsSeries } from 'common/bdl/esports-series'
import { admitsEsportsTournament } from 'common/bdl/esports-tournaments'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import type { EsportsGame, EsportsSeriesFacts } from 'common/esports/types'
import { parseBdlEventId } from 'common/sports-ids'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import type { createBdlClient, BdlParams } from '../balldontlie-client'
import type {
  EntrantOffer,
  EntrantObservation,
  FundedEntrants,
  LiveSeriesScore,
} from './entrant-markets'

type Client = Pick<ReturnType<typeof createBdlClient>, 'getAll'>
type Row = Record<string, unknown>
const record = (v: unknown): Row | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Row)
    : undefined
const positiveId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const matchDate = (game: EsportsGame, row: Row) => {
  const date = game === 'cs' ? row.start_time : row.start_at
  return typeof date === 'string' ? date.slice(0, 10) : undefined
}
function closeTime(series: EsportsSeriesFacts) {
  const league = BDL_LEAGUES[series.game],
    bo = series.bestOf
  const hours =
    bo === 1 || bo === 3 || bo === 5
      ? league.closeHoursByBestOf?.[bo]
      : bo === null && series.game === 'valorant'
      ? league.closeBufferHours
      : null
  return hours && series.startTimeMs
    ? series.startTimeMs + hours * HOUR_MS
    : undefined
}

export function esportsOffer(
  series: EsportsSeriesFacts,
  families: readonly string[],
  now: number
): EntrantOffer | undefined {
  const { team1, team2, startTimeMs: start, game } = series
  const close = closeTime(series)
  if (
    series.status !== 'scheduled' ||
    series.review ||
    !team1 ||
    !team2 ||
    !start ||
    !close ||
    start - now < BDL_MIN_CREATION_LEAD_MS ||
    start - now > BDL_LEAGUES[game].maxLeadDays * DAY_MS ||
    !admitsEsportsTournament(series, families)
  )
    return
  return {
    league: game,
    eventId: esportsEventId(series),
    parentId: series.tournament.id,
    season: new Date(start).getUTCFullYear(),
    question:
      team1.name +
      ' vs. ' +
      team2.name +
      ' · ' +
      series.tournament.name +
      ', ' +
      utcDay(start),
    start,
    close,
    entrants: [team1, team2].map(({ id, name }) => ({ id, name })),
    line: {
      source: 'none',
      probs: [0.5, 0.5],
      vendors: [],
      bookCount: 0,
      sampledTime: now,
    },
  }
}

function tournamentMatches(
  client: Client,
  game: EsportsGame,
  parentId: number
) {
  // Every game filters on tournament_ids[]. The singular tournament_id is
  // ignored and returns other tournaments' matches (checked live, 29 Nov 2026).
  const params: BdlParams = { tournament_ids: [parentId] }
  return client.getAll<Row>('/' + game + '/v1/matches', params, {
    maxPages: 32,
    matches: (row) =>
      positiveId(record(row)?.id) && record(row.tournament)?.id === parentId,
  })
}

// CS2 and Valorant accept date lists. LoL and Dota are read one tournament at a time.
// Discover their eligible tournaments before asking for matches in each one.
export async function readEsportsSlate(
  client: Client,
  game: EsportsGame,
  families: readonly string[],
  now: number
) {
  const end = now + BDL_LEAGUES[game].maxLeadDays * DAY_MS
  const rows: Row[] = []
  if (!families.length) return []
  if (game === 'cs' || game === 'valorant') {
    for (let at = now; at <= end; at += 3 * DAY_MS) {
      const dates = [at, at + DAY_MS, at + 2 * DAY_MS]
        .filter((t) => t <= end)
        .map(utcDay)
      rows.push(
        ...(await client.getAll<Row>(
          '/' + game + '/v1/matches',
          { dates },
          {
            maxPages: 32,
            matches: (row) =>
              positiveId(record(row)?.id) &&
              dates.includes(matchDate(game, row) ?? ''),
          }
        ))
      )
    }
  } else {
    const parents = await client.getAll<Row>(
      '/' + game + '/v1/tournaments',
      {},
      { maxPages: 256, matches: (r) => positiveId(record(r)?.id) }
    )
    const seen = new Set<number>()
    for (const raw of parents) {
      const { id, name, tier } = raw
      if (
        !positiveId(id) ||
        typeof name !== 'string' ||
        seen.has(id) ||
        !['scheduled', 'in_progress'].includes(String(raw.status_state))
      )
        continue
      const first =
        typeof raw.start_date === 'string' ? Date.parse(raw.start_date) : NaN
      const last =
        typeof raw.end_date === 'string' ? Date.parse(raw.end_date) : NaN
      if (
        first > end ||
        last + DAY_MS < now ||
        !admitsEsportsTournament(
          {
            game,
            tournament: {
              id,
              name,
              tier: typeof tier === 'string' ? tier.toLowerCase() : null,
            },
            stage: null,
            round: null,
          },
          families
        )
      )
        continue
      seen.add(id)
      rows.push(...(await tournamentMatches(client, game, id)))
    }
  }
  const singles = new Map<number, EsportsSeriesFacts | null>()
  for (const row of rows) {
    const series = readEsportsSeries(game, row, now)
    if (series) singles.set(series.id, singles.has(series.id) ? null : series)
  }
  return [...singles.values()]
    .filter(
      (s): s is EsportsSeriesFacts => !!s && !!esportsOffer(s, families, now)
    )
    .sort((a, b) => a.startTimeMs! - b.startTimeMs! || a.id - b.id)
}

export function esportsObservation(
  funded: FundedEntrants,
  series: EsportsSeriesFacts
): EntrantObservation | undefined {
  if (
    esportsEventId(series) !== funded.eventId ||
    series.tournament.id !== funded.parentId ||
    funded.entrantIds.length !== 2
  )
    return
  if (series.status === 'canceled') return { kind: 'cancel' }
  const participants = [series.team1, series.team2]
  if (series.review === 'entrants') return
  const key = (s: string) =>
    s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
  const fundedNames = funded.entrantNames?.map((name) => name && key(name))
  for (const team of participants) {
    if (!team) continue
    const byId = funded.entrantIds.indexOf(team.id)
    const byName = fundedNames?.indexOf(key(team.name)) ?? -1
    // A team can rename itself. A known ID labelled as the other funded team
    // contradicts the pairing, even if the response also names a winner.
    if (byId >= 0 && byName >= 0 && byId !== byName) return
  }
  if (participants.some((t) => t && !funded.entrantIds.includes(t.id))) {
    if (series.team1 && series.team2 && series.team1.id !== series.team2.id)
      return { kind: 'cancel' }
    return
  }
  if (
    series.status === 'final' &&
    series.winnerId &&
    funded.entrantIds.includes(series.winnerId)
  ) {
    const win =
      series.winnerId === series.team1?.id
        ? series.score?.team1
        : series.score?.team2
    const lost =
      series.winnerId === series.team1?.id
        ? series.score?.team2
        : series.score?.team1
    // Walkovers can be published 0-0. Only display games won when they support the declared winner.
    const score =
      win !== undefined && lost !== undefined && win > lost
        ? win + '–' + lost
        : undefined
    return { kind: 'winner', id: series.winnerId, ...(score && { score }) }
  }
  if (series.status === 'in_progress') {
    const live = liveSeriesScore(funded.entrantIds, series)
    return { kind: 'live', ...(live && { series: live }) }
  }
  const close = closeTime(series)
  if (
    (series.status === 'scheduled' || series.status === 'postponed') &&
    series.startTimeMs &&
    close
  )
    return { kind: 'scheduled', start: series.startTimeMs, close }
  return undefined
}

/**
 * Games won so far by each funded entrant, and the game in play: one more than
 * the games already decided, so between games it names the next one. The
 * provider updates the series score live; per-game kills and rounds only
 * arrive once a game ends, so they aren't shown. Nothing is returned for a
 * series the reader holds for review, or once a side has already won.
 */
export function liveSeriesScore(
  entrantIds: readonly (number | null)[],
  series: EsportsSeriesFacts
): LiveSeriesScore | undefined {
  const { score, team1, team2, bestOf } = series
  if (series.review || !score || !team1 || !team2 || entrantIds.length !== 2)
    return
  const [a, b] = entrantIds.map((id) =>
    id === null
      ? undefined
      : id === team1.id
      ? score.team1
      : id === team2.id
      ? score.team2
      : undefined
  )
  if (a === undefined || b === undefined || entrantIds[0] === entrantIds[1])
    return
  if (bestOf !== null && Math.max(a, b) >= Math.floor(bestOf / 2) + 1) return
  const played = a + b
  return {
    won: [a, b],
    game: bestOf !== null && played < bestOf ? played + 1 : null,
  }
}

// All four feeds have a scoped matches list. LoL, Dota and Valorant have no
// documented match-by-ID route. A missing stored match remains on the watch.
export async function readEsportsResults(
  client: Client,
  game: EsportsGame,
  funded: FundedEntrants[]
) {
  const results = new Map<string, EntrantObservation>()
  for (const parentId of new Set(funded.map((f) => f.parentId))) {
    const rows = await tournamentMatches(client, game, parentId)
    for (const market of funded.filter((f) => f.parentId === parentId)) {
      const event = parseBdlEventId(market.eventId)
      if (event?.league !== game) continue
      const candidates = rows.filter((r) => r.id === event.id)
      const series =
        candidates.length === 1 && readEsportsSeries(game, candidates[0])
      const observation = series && esportsObservation(market, series)
      if (observation) results.set(market.eventId, observation)
    }
  }
  return results
}
