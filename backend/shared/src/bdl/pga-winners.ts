import * as dayjs from 'dayjs'
import * as utc from 'dayjs/plugin/utc'
import * as timezone from 'dayjs/plugin/timezone'
import {
  BDL_FIELD_PRICED_RUNNER_CAP,
  BDL_MIN_CREATION_LEAD_MS,
  BDL_ODDS_MAX_AGE_MS,
} from 'common/bdl/constants'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import { MAX_CPMM_PROB, MIN_CPMM_PROB } from 'common/contract'
import { f1ListedPercents } from 'common/f1-markets'
import {
  americanOddsToProb,
  fitProbs,
  isValidAmericanOdds,
} from 'common/odds-markets'
import { parseSportsKickoffMs } from 'common/sports-kickoff-interface'
import { bdlEventId } from 'common/sports-ids'
import { DAY_MS } from 'common/util/time'
import type { createBdlClient } from '../balldontlie-client'
import type {
  EntrantOffer,
  EntrantObservation,
  FundedEntrants,
} from './entrant-markets'
import { officialPgaSchedules } from './official-pga'

dayjs.extend(utc)
dayjs.extend(timezone)
type Client = Pick<ReturnType<typeof createBdlClient>, 'getAll'>
type Row = Record<string, unknown>
const obj = (v: unknown): Row | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Row)
    : undefined
const id = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const time = (v: unknown) =>
  typeof v === 'string' ? parseSportsKickoffMs(v) : NaN

function entrants(rows: Row[], tournamentId: number) {
  const players = new Map<number, { name: string; competitor: number }>()
  const competitors = new Set<number>()
  const names = new Set<string>(['other'])
  for (const r of rows) {
    const player = obj(r.player)
    const name =
      typeof player?.display_name === 'string' ? player.display_name.trim() : ''
    if (
      r.tournament_id !== tournamentId ||
      r.type !== 'PLAYER' ||
      !id(r.id) ||
      !id(player?.id) ||
      !name ||
      /^(?:tbd|tba|unknown)$/i.test(name) ||
      names.has(name.toLowerCase()) ||
      competitors.has(r.id) ||
      players.has(player.id)
    )
      return
    competitors.add(r.id)
    names.add(name.toLowerCase())
    players.set(player.id, { name, competitor: r.id })
  }
  return players.size >= 2 ? players : undefined
}
type Players = NonNullable<ReturnType<typeof entrants>>

function firstTee(rows: Row[], tournamentId: number, players: Players) {
  const grouped = new Set<number>()
  let first = Infinity
  for (const r of rows) {
    const start = time(r.tee_time)
    if (
      r.tournament_id !== tournamentId ||
      r.round_number !== 1 ||
      !Number.isFinite(start) ||
      !Array.isArray(r.participants) ||
      !r.participants.length
    )
      return
    first = Math.min(first, start)
    for (const p of r.participants) {
      const player = obj(obj(p)?.player),
        competitor = obj(obj(p)?.competitor)
      if (
        !id(player?.id) ||
        !id(competitor?.id) ||
        competitor.type !== 'PLAYER' ||
        obj(competitor.player)?.id !== player.id ||
        players.get(player.id)?.competitor !== competitor.id ||
        grouped.has(player.id)
      )
        return
      grouped.add(player.id)
    }
  }
  return grouped.size === players.size ? first : undefined
}

// A single vendor must price the whole field. Two incomplete books cannot be devigged together.
function outright(
  rows: Row[],
  tournamentId: number,
  players: Players,
  now: number,
  vendor: string
) {
  const latest = new Map<number, { at: number; odds: unknown }>()
  for (const r of rows) {
    const pid = obj(r.player)?.id
    const at = time(r.updated_at)
    if (
      r.vendor !== vendor ||
      r.market_type !== 'tournament_winner' ||
      obj(r.tournament)?.id !== tournamentId ||
      !id(pid) ||
      !players.has(pid) ||
      !Number.isFinite(at) ||
      at > now
    )
      return
    const prior = latest.get(pid)
    if (prior && prior.at === at && prior.odds !== r.american_odds) return
    if (!prior || at >= prior.at) latest.set(pid, { at, odds: r.american_odds })
  }
  if (latest.size !== players.size) return
  const field = []
  for (const [pid, { at, odds }] of latest) {
    if (
      now - at > BDL_ODDS_MAX_AGE_MS ||
      typeof odds !== 'number' ||
      !Number.isSafeInteger(odds) ||
      !isValidAmericanOdds(odds)
    )
      return
    field.push({
      name: players.get(pid)!.name,
      implied: americanOddsToProb(odds),
      id: pid,
    })
  }
  field.sort((a, b) => b.implied - a.implied || a.id - b.id)
  const total = field.reduce((sum, p) => sum + p.implied, 0)
  if (!Number.isFinite(total) || total <= 0) return
  const named = field.slice(0, BDL_FIELD_PRICED_RUNNER_CAP)
  const namedShares = named.map((p) => (0.99 * p.implied) / total)
  const fitted = fitProbs(
    [...namedShares, 1 - namedShares.reduce((sum, p) => sum + p, 0)],
    MIN_CPMM_PROB,
    MAX_CPMM_PROB
  )
  // The native field contract computes Other as the remainder of the listed percentages.
  const listed = f1ListedPercents(fitted.slice(0, -1).map((p) => p * 100))
  return [
    ...named.map(({ id, name }, i) => ({
      id,
      name,
      probability: listed[i] / 100,
    })),
    {
      id: null,
      name: 'Other',
      probability: 1 - listed.reduce((sum, p) => sum + p, 0) / 100,
    },
  ]
}

function closeTime(t: Row) {
  const zone = officialPgaSchedules[Number(t.season)]?.[Number(t.id)]?.zone
  const end =
    typeof t.end_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.end_date)
      ? parseSportsKickoffMs(t.end_date + 'T00:00:00Z')
      : NaN
  if (!zone || !Number.isFinite(end)) return
  const nextDay = new Date(end + DAY_MS).toISOString().slice(0, 10)
  return dayjs.tz(nextDay + 'T06:00:00', zone).valueOf()
}
const tournaments = (client: Client, season: number) =>
  client.getAll<Row>(
    '/pga/v2/tournaments',
    { season, include_format: 'true' },
    { maxPages: 8, matches: (r) => id(obj(r)?.id) && r.season === season }
  )
export async function readPgaOffers(
  client: Client,
  now: number
): Promise<EntrantOffer[]> {
  const offers: EntrantOffer[] = []
  const last = now + BDL_LEAGUES.pga.maxLeadDays * DAY_MS
  const vendors = ['draftkings', 'fanduel']
  for (const season of new Set([
    new Date(now).getUTCFullYear(),
    new Date(last).getUTCFullYear(),
  ])) {
    const schedule = officialPgaSchedules[season]
    if (!schedule) continue
    const calendar = await tournaments(client, season)
    for (const t of calendar) {
      const tid = t.id
      if (
        !id(tid) ||
        calendar.filter((row) => row.id === tid).length !== 1 ||
        schedule[tid]?.name !== t.name ||
        typeof t.name !== 'string' ||
        t.format_type !== 'STROKE_PLAY' ||
        t.status_state !== 'scheduled' ||
        !['SCHEDULED', 'NOT_STARTED'].includes(String(t.status)) ||
        (Array.isArray(t.rounds) &&
          !t.rounds.every((r) => obj(r)?.status_state === 'scheduled'))
      )
        continue
      const date =
          typeof t.start_date === 'string'
            ? parseSportsKickoffMs(t.start_date + 'T00:00:00Z')
            : NaN,
        close = closeTime(t)
      if (
        !Number.isFinite(date) ||
        date > last + DAY_MS ||
        date < now - DAY_MS ||
        !close
      )
        continue
      const players = entrants(
        await client.getAll<Row>(
          '/pga/v2/tournament_competitors',
          { tournament_id: tid },
          { maxPages: 8, matches: (r) => obj(r)?.tournament_id === tid }
        ),
        tid
      )
      if (!players) continue
      const teeTimes = await client.getAll<Row>(
        '/pga/v2/tee_times',
        { tournament_id: tid, round_number: 1 },
        {
          maxPages: 8,
          matches: (r) => obj(r)?.tournament_id === tid && r.round_number === 1,
        }
      )
      const start = firstTee(teeTimes, tid, players)
      if (
        !start ||
        start <= now + BDL_MIN_CREATION_LEAD_MS ||
        start > last ||
        close <= start
      )
        continue
      const prices = await client.getAll<Row>(
        '/pga/v1/futures',
        { tournament_ids: [tid], market_types: ['tournament_winner'], vendors },
        {
          maxPages: 16,
          matches: (r) =>
            obj(obj(r)?.tournament)?.id === tid &&
            r.market_type === 'tournament_winner' &&
            vendors.includes(String(r.vendor)),
        }
      )
      for (const vendor of vendors) {
        const field = outright(
          prices.filter((r) => r.vendor === vendor),
          tid,
          players,
          now,
          vendor
        )
        if (!field) continue
        offers.push({
          league: 'pga',
          eventId: bdlEventId('pga', tid),
          parentId: tid,
          season,
          question: 'Who will win ' + t.name + '?',
          start,
          close,
          entrants: field.map(({ id, name }) => ({ id, name })),
          line: {
            source: 'books',
            sampledTime: now,
            bookCount: 1,
            vendors: [vendor],
            probs: field.map((r) => r.probability),
          },
        })
        break
      }
    }
  }
  return offers
}

export function pgaObservation(
  market: FundedEntrants,
  t: Row
): EntrantObservation | undefined {
  if (
    t.id !== market.parentId ||
    t.season !== market.season ||
    market.eventId !== bdlEventId('pga', market.parentId)
  )
    return
  const state = String(t.status_state).toLowerCase(),
    status = String(t.status).toLowerCase()
  if (
    [state, status].some((s) =>
      ['withdrawn', 'canceled', 'cancelled'].includes(s)
    )
  )
    return { kind: 'cancel' }
  if (state === 'final') {
    const winner = obj(t.champion)?.id
    if (id(winner)) return { kind: 'winner', id: winner }
  }
  if (state === 'in_progress') return { kind: 'live' }
  return undefined
}

export async function readPgaResults(client: Client, funded: FundedEntrants[]) {
  const observations = new Map<string, EntrantObservation>()
  for (const season of new Set(funded.map((m) => m.season))) {
    const calendar = await tournaments(client, season)
    for (const market of funded.filter((m) => m.season === season)) {
      const matches = calendar.filter((t) => t.id === market.parentId)
      if (matches.length !== 1) continue
      const t = matches[0]
      let result = pgaObservation(market, t)
      if (
        !result &&
        ['scheduled', 'postponed'].includes(String(t.status_state))
      ) {
        const close = closeTime(t)
        if (close) {
          const teeTimes = await client.getAll<Row>(
            '/pga/v2/tee_times',
            { tournament_id: market.parentId, round_number: 1 },
            {
              maxPages: 8,
              matches: (r) =>
                obj(r)?.tournament_id === market.parentId &&
                r.round_number === 1,
            }
          )
          const times = teeTimes.map((r) => time(r.tee_time))
          const start = Math.min(...times)
          if (Number.isFinite(start) && start < close)
            result = { kind: 'scheduled', start, close }
        }
      }
      if (result) observations.set(market.eventId, result)
    }
  }
  return observations
}
