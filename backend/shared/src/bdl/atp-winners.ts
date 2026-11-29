import { BDL_MIN_CREATION_LEAD_MS } from 'common/bdl/constants'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import { selectOpeningLine } from 'common/bdl/opening-line'
import { tennisMatchTitle, type TennisMatch } from 'common/bdl/tennis'
import { parseSportsKickoffMs } from 'common/sports-kickoff-interface'
import { parseBdlEventId } from 'common/sports-ids'
import type { ProviderOdds } from 'common/sports-provider'
import { DAY_MS } from 'common/util/time'
import type { createBdlClient } from '../balldontlie-client'
import type {
  EntrantOffer,
  EntrantObservation,
  FundedEntrants,
} from './entrant-markets'
import { headToHeadFinal } from './entrant-markets'
import { parseTennisMatch } from './tennis-matches'

type Client = Pick<ReturnType<typeof createBdlClient>, 'getAll'>
type Row = Record<string, unknown>
const record = (value: unknown): Row | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : undefined
const id = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const placeholder =
  /^(?:tbd|tba|unknown|bye|qualifier(?:\s*\d+)?|lucky loser(?:\s*\d+)?|to be (?:determined|announced)|(?:winner|loser) of\b.*)$/i

function openingLine(match: TennisMatch, rows: Row[], now: number) {
  const entrantIds: [string, string] = [
    String(match.sides[0].id),
    String(match.sides[1].id),
  ]
  const quotes: ProviderOdds[] = []
  for (const row of rows) {
    if (row.match_id !== match.id) continue
    const updated =
      typeof row.updated_at === 'string'
        ? parseSportsKickoffMs(
            row.updated_at.replace(/([.]\d{3})\d+(?=Z$|[+-]\d\d:\d\d$)/, '$1')
          )
        : NaN
    if (
      typeof row.vendor !== 'string' ||
      !row.vendor.trim() ||
      !Number.isFinite(updated) ||
      updated > now
    )
      continue
    const first = record(row.player1)?.id,
      second = record(row.player2)?.id
    const priced =
      id(first) &&
      id(second) &&
      first !== second &&
      [first, second].every((n) => entrantIds.includes(String(n)))
    quotes.push({
      eventId: match.eventId,
      vendor: row.vendor,
      updatedAtMs: updated,
      outcomes:
        priced &&
        typeof row.player1_odds === 'number' &&
        typeof row.player2_odds === 'number'
          ? [
              {
                outcome: { entrantId: String(first) },
                americanOdds: row.player1_odds,
              },
              {
                outcome: { entrantId: String(second) },
                americanOdds: row.player2_odds,
              },
            ]
          : [],
    })
  }
  const line = selectOpeningLine(
    quotes,
    { league: 'atp', eventId: match.eventId, entrantIds },
    now
  )
  return line.source === 'none' ? undefined : line
}

/** Discover only scoped singles with two confirmed players, a first serve, and a current two-sided quote. */
export async function readAtpOffers(
  client: Client,
  now: number
): Promise<EntrantOffer[]> {
  const last = now + BDL_LEAGUES.atp.maxLeadDays * DAY_MS
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  const offers: EntrantOffer[] = []
  for (const season of new Set([
    new Date(now).getUTCFullYear(),
    new Date(last).getUTCFullYear(),
  ])) {
    const parents = await client.getAll<Row>(
      '/atp/v1/tournaments',
      { season },
      { maxPages: 8, matches: (r) => id(record(r)?.id) && r.season === season }
    )
    const seenParents = new Set<number>()
    for (const parent of parents) {
      if (
        !id(parent.id) ||
        seenParents.has(parent.id) ||
        !['Masters 1000', 'Grand Slam'].includes(String(parent.category)) ||
        typeof parent.start_date !== 'string' ||
        typeof parent.end_date !== 'string' ||
        parent.start_date > day(last + DAY_MS) ||
        parent.end_date < day(now - DAY_MS)
      )
        continue
      seenParents.add(parent.id)
      const matches = await client.getAll<Row>(
        '/atp/v1/matches',
        { tournament_ids: [parent.id], season },
        {
          maxPages: 8,
          matches: (r) =>
            id(record(r)?.id) &&
            record(r.tournament)?.id === parent.id &&
            r.season === season,
        }
      )
      const ids = new Set<number>(),
        repeated = new Set<number>()
      const candidates: TennisMatch[] = []
      for (const row of matches) {
        const matchId = Number(row.id)
        if (ids.has(matchId)) repeated.add(matchId)
        ids.add(matchId)
        const match = parseTennisMatch('atp', row),
          parentFromDraw = record(row.tournament)
        if (
          !match ||
          !parentFromDraw ||
          parentFromDraw.category !== parent.category ||
          !match.eligibleRound ||
          match.status !== 'scheduled' ||
          match.attention ||
          !match.timing?.startKnown ||
          match.timing.earliestStart <= now + BDL_MIN_CREATION_LEAD_MS ||
          match.timing.earliestStart > last ||
          match.sides.some((p) => placeholder.test(p.name))
        )
          continue
        candidates.push(match)
      }
      const scoped = candidates.filter((m) => !repeated.has(m.id))
      if (!scoped.length) continue
      const matchIds = scoped.map((m) => m.id)
      const prices = await client.getAll<Row>(
        '/atp/v1/odds',
        { match_ids: matchIds },
        {
          maxPages: 32,
          matches: (r) =>
            id(record(r)?.id) &&
            id(r.match_id) &&
            matchIds.includes(r.match_id),
        }
      )
      for (const match of scoped) {
        const line = openingLine(match, prices, now)
        if (!line) continue
        offers.push({
          league: 'atp',
          eventId: match.eventId,
          parentId: parent.id,
          season,
          question: tennisMatchTitle(match),
          start: match.timing!.earliestStart,
          close: match.timing!.safetyClose,
          entrants: match.sides.map(({ id, name }) => ({ id, name })),
          line,
        })
      }
    }
  }
  return offers.sort(
    (a, b) => a.start - b.start || a.eventId.localeCompare(b.eventId)
  )
}

/** The funded tournament and match identify the result. An explicit terminal winner needs no set scores or loser. */
export function atpObservation(
  funded: FundedEntrants,
  row: Row
): EntrantObservation | undefined {
  const event = parseBdlEventId(funded.eventId)
  if (
    !event ||
    event.league !== 'atp' ||
    row.id !== event.id ||
    row.season !== funded.season ||
    record(row.tournament)?.id !== funded.parentId
  )
    return
  const state = row.status_state,
    status = row.match_status,
    winner = record(row.winner)?.id
  const final =
    state === 'final' ||
    ['walkover', 'retired', 'defaulted', 'forfeit'].includes(String(status))
  const cancelled =
    [state, status].some(
      (value) => value === 'canceled' || value === 'cancelled'
    ) ||
    state === 'withdrawn' ||
    (status === 'withdrawn' && !(final && id(winner))) ||
    ([state, status].includes('abandoned') && !(final && id(winner)))
  const outcome = headToHeadFinal(
    funded,
    [record(row.player1)?.id, record(row.player2)?.id],
    { cancelled, final, winner }
  )
  if (outcome) return outcome
  if (state === 'in_progress') return { kind: 'live' }
  if (state === 'scheduled' || state === 'postponed') {
    const match = parseTennisMatch('atp', row)
    const timing = match?.timing
    if (timing?.startKnown)
      return {
        kind: 'scheduled',
        start: timing.earliestStart,
        close: timing.safetyClose,
      }
  }
  return undefined
}

/** The same match list serves outstanding and recently settled games, including late corrections. */
export async function readAtpResults(client: Client, funded: FundedEntrants[]) {
  const observations = new Map<string, EntrantObservation>()
  const parents = new Map<string, FundedEntrants[]>()
  for (const market of funded) {
    const key = market.season + '-' + market.parentId
    const group = parents.get(key)
    if (group) group.push(market)
    else parents.set(key, [market])
  }
  for (const group of parents.values()) {
    const { season, parentId } = group[0]
    const matches = await client.getAll<Row>(
      '/atp/v1/matches',
      { tournament_ids: [parentId], season },
      {
        maxPages: 8,
        matches: (r) =>
          id(record(r)?.id) &&
          record(r.tournament)?.id === parentId &&
          r.season === season,
      }
    )
    for (const market of group) {
      const event = parseBdlEventId(market.eventId)
      const rows = matches.filter((m) => m.id === event?.id)
      const result = rows.length === 1 && atpObservation(market, rows[0])
      if (result) observations.set(market.eventId, result)
    }
  }
  return observations
}
