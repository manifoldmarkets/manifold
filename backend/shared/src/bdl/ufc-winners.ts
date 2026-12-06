import { z } from 'zod'
import { BDL_MIN_CREATION_LEAD_MS } from 'common/bdl/constants'
import { BDL_LEAGUES } from 'common/bdl/leagues'
import { selectOpeningLine } from 'common/bdl/opening-line'
import { MIN_CPMM_PROB } from 'common/contract'
import { bdlHeadToHeadEventId, parseBdlEventId } from 'common/sports-ids'
import { parseSportsKickoffMs } from 'common/sports-kickoff-interface'
import type { ProviderOdds } from 'common/sports-provider'
import { DAY_MS, MINUTE_MS } from 'common/util/time'
import { createFailureTracker, isProviderAuthFailure } from '../ops-alerts'
import { headToHeadFinal } from './entrant-markets'
import type { createBdlClient } from '../balldontlie-client'
import type {
  EntrantOffer,
  EntrantObservation,
  FundedEntrants,
} from './entrant-markets'
type Row = Record<string, unknown>
type Client = Pick<ReturnType<typeof createBdlClient>, 'get' | 'getAll'>
type Fighter = { id: number; name: string }
const DRAW_SHARE = 0.02
export const UFC_NEUTRAL_ANSWER = 'Draw or no contest'
const row = (v: unknown): Row | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Row)
    : undefined
function time(v: unknown) {
  return typeof v === 'string'
    ? parseSportsKickoffMs(
        v.replace(/([.]\d{3})\d+(?=Z$|[+-]\d\d:\d\d$)/, '$1')
      )
    : NaN
}
const id = z.number().int().positive().safe()
const org = z
  .object({
    id: z.literal(1),
    name: z.string(),
    abbreviation: z.string().nullish(),
  })
  .refine((v) =>
    [v.name, v.abbreviation].some((n) =>
      /^(?:ufc|ultimate fighting championship)$/i.test(n ?? '')
    )
  )
const parent = z.object({ id, league: org })
const segment = z.enum(['early_prelims', 'prelims', 'main_card'])
const cardShape = parent.extend({
  name: z.string().trim().min(1),
  date: z.string(),
  status_state: z.string().nullish(),
  early_prelims_start_time: z.string().nullish(),
  prelims_start_time: z.string().nullish(),
  main_card_start_time: z.string().nullish(),
})
const fighter = z.object({ id, name: z.string().trim().min(1) })
const boutShape = z.object({
  id,
  event: parent,
  fighter1: fighter.nullish(),
  fighter2: fighter.nullish(),
  card_segment: z.string().nullish(),
  fight_order: z.number().int().positive().nullish(),
  scheduled_rounds: z.number().int().positive().nullish(),
  status_state: z.string().nullish(),
  status: z.string().nullish(),
  result_method: z.string().nullish(),
  result_method_detail: z.string().nullish(),
  result_round: z.number().nullish(),
  result_time: z.string().nullish(),
  winner: z.object({ id }).nullish(),
})
function quotesFor(
  boutId: number,
  a: Fighter,
  b: Fighter,
  rawOdds: Row[],
  now: number
) {
  const eventId = bdlHeadToHeadEventId('mma', boutId, a.id, b.id)
  const quotes: ProviderOdds[] = []
  for (const r of rawOdds) {
    if (r.fight_id !== boutId || typeof r.vendor !== 'string') continue
    const first = row(r.fighter1)?.id,
      second = row(r.fighter2)?.id
    // A withdrawn, missing or replacement price supersedes this vendor's earlier quote.
    const validPair =
      (first === a.id && second === b.id) || (first === b.id && second === a.id)
    quotes.push({
      eventId,
      vendor: r.vendor,
      updatedAtMs: time(r.updated_at),
      outcomes:
        validPair &&
        typeof r.fighter1_odds === 'number' &&
        typeof r.fighter2_odds === 'number'
          ? [
              {
                outcome: { entrantId: String(first) },
                americanOdds: r.fighter1_odds,
              },
              {
                outcome: { entrantId: String(second) },
                americanOdds: r.fighter2_odds,
              },
            ]
          : [],
    })
  }
  const selected = selectOpeningLine(
    quotes,
    { eventId, league: 'mma', entrantIds: [String(a.id), String(b.id)] },
    now
  )
  if (selected.source === 'none') return undefined
  const first = Math.max(
    MIN_CPMM_PROB,
    Math.min(
      1 - DRAW_SHARE - MIN_CPMM_PROB,
      selected.probs[0] * (1 - DRAW_SHARE)
    )
  )
  return { ...selected, probs: [first, 1 - DRAW_SHARE - first, DRAW_SHARE] }
}

type Bout = z.infer<typeof boutShape>
type Card = z.infer<typeof cardShape>
async function readCard(client: Client, cardId: number) {
  const detail = await client.get('/mma/v1/events/' + cardId)
  if (detail.status !== 200)
    throw Error('Could not read the requested UFC event')
  const card = cardShape.parse(row(detail.body)?.data)
  if (card.id !== cardId) throw Error('Unexpected UFC event')
  const raw = await client.getAll<unknown>(
    '/mma/v1/fights',
    { event_ids: [cardId] },
    { maxPages: 3, matches: (r) => row(row(r)?.event)?.id === cardId }
  )
  const bouts = raw.map((r) => boutShape.parse(r))
  if (new Set(bouts.map((b) => b.id)).size !== bouts.length)
    throw Error('Duplicate fight IDs on UFC card')
  return { card, bouts }
}
const cancelled = (s: unknown) =>
  s === 'canceled' ||
  s === 'cancelled' ||
  s === 'withdrawn' ||
  s === 'abandoned'
// A UFC card that keeps failing to read for the offers emails on the third
// failure in a row, a refused key or plan at once. A results read's failure
// is the participant watch's to count (entrant-result-watch.ts), once.
const cardReadFailures = createFailureTracker({
  label: '[sports-bdl] UFC card',
  afterFailures: 3,
})
async function readCards<T>(
  ids: Iterable<number>,
  read: (cardId: number) => Promise<T[]>,
  // Results must not look like a missing bout when a card couldn't be read.
  failOnError = false
): Promise<T[]> {
  const rows: T[] = []
  for (const cardId of ids) {
    try {
      rows.push(...(await read(cardId)))
      cardReadFailures.succeed(String(cardId))
    } catch (error) {
      if (failOnError) throw error
      cardReadFailures.fail(
        String(cardId),
        `[sports-bdl] UFC card ${cardId} unavailable: ${error}`,
        { props: { cardId }, escalate: isProviderAuthFailure(error) }
      )
    }
  }
  return rows
}
function timing(card: Card, bouts: Bout[], bout: Bout) {
  const seg = segment.safeParse(bout.card_segment)
  if (
    !seg.success ||
    !bout.fight_order ||
    (bout.scheduled_rounds !== 3 && bout.scheduled_rounds !== 5)
  )
    return
  const start = time(
    card[
      (seg.data + '_start_time') as
        | 'early_prelims_start_time'
        | 'prelims_start_time'
        | 'main_card_start_time'
    ]
  )
  const date = parseSportsKickoffMs(card.date.slice(0, 10) + 'T12:00:00Z')
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(date) ||
    Math.abs(start - date) > DAY_MS
  )
    return
  const peers = bouts.filter(
    (b) =>
      b.card_segment === seg.data &&
      (b.fight_order || !(cancelled(b.status) || cancelled(b.status_state)))
  )
  if (
    peers.some((b) => !b.fight_order || b.fight_order > peers.length) ||
    new Set(peers.map((b) => b.fight_order)).size !== peers.length
  )
    return
  return {
    start,
    close:
      start +
      ((peers.length - bout.fight_order) * 45 +
        bout.scheduled_rounds * 5 +
        bout.scheduled_rounds -
        1 +
        30) *
        MINUTE_MS,
  }
}
const placeholder = /^(tbd|tba|unknown|to be (determined|announced))$/i
export async function readUfcOffers(
  client: Client,
  now: number
): Promise<EntrantOffer[]> {
  const last = now + BDL_LEAGUES.mma.maxLeadDays * DAY_MS
  const offers: EntrantOffer[] = []
  for (const year of new Set([
    new Date(now).getUTCFullYear(),
    new Date(last).getUTCFullYear(),
  ])) {
    const events = await client.getAll<Row>(
      '/mma/v1/events',
      { year },
      {
        maxPages: 15,
        matches: (r) =>
          id.safeParse(row(r)?.id).success &&
          typeof r.date === 'string' &&
          r.date.startsWith(year + '-'),
      }
    )
    const eligible = events.flatMap((entry) => {
      const date = time(entry.date),
        promotion = parent.safeParse(entry)
      if (
        !promotion.success ||
        !Number.isFinite(date) ||
        date < now - DAY_MS ||
        date > last + DAY_MS ||
        events.filter((e) => e.id === entry.id).length !== 1
      )
        return []
      return [promotion.data.id]
    })
    offers.push(
      ...(await readCards(eligible, async (cardId) => {
        const { card, bouts } = await readCard(client, cardId)
        if (
          card.status_state &&
          !['in_progress', 'scheduled'].includes(card.status_state)
        )
          return []
        const pending = bouts.flatMap((b) => {
          const { fighter1: a, fighter2: z } = b
          if (
            !a ||
            !z ||
            a.id === z.id ||
            a.name.toLowerCase() === z.name.toLowerCase() ||
            [a, z].some((f) => placeholder.test(f.name)) ||
            b.status_state !== 'scheduled' ||
            b.status !== 'scheduled' ||
            [
              b.winner,
              b.result_method,
              b.result_method_detail,
              b.result_round,
              b.result_time,
            ].some((v) => v != null)
          )
            return []
          const times = timing(card, bouts, b)
          if (
            !times ||
            times.start <= now + BDL_MIN_CREATION_LEAD_MS ||
            times.start > last
          )
            return []
          return [{ b, a, z, times }]
        })
        if (!pending.length) return []
        const priced = await client.getAll<Row>(
          '/mma/v1/odds',
          { event_id: card.id },
          {
            maxPages: 12,
            matches: (r) => bouts.some((b) => b.id === row(r)?.fight_id),
          }
        )
        const markets: EntrantOffer[] = []
        for (const { b, a, z, times } of pending) {
          const line = quotesFor(b.id, a, z, priced, now)
          if (!line) continue
          markets.push({
            league: 'mma',
            eventId: bdlHeadToHeadEventId('mma', b.id, a.id, z.id),
            parentId: card.id,
            season: year,
            question: a.name + ' vs ' + z.name + ' — ' + card.name,
            ...times,
            entrants: [a, z, { id: null, name: UFC_NEUTRAL_ANSWER }],
            line,
          })
        }
        return markets
      }))
    )
  }
  return offers.sort((a, b) => a.start - b.start || a.close - b.close)
}

export function ufcObservation(
  funded: FundedEntrants,
  card: Card,
  bouts: Bout[]
): EntrantObservation | undefined {
  const event = parseBdlEventId(funded.eventId)
  if (!event || event.league !== 'mma' || funded.parentId !== card.id) return
  const b = bouts.find((raw) => raw.id === event.id && raw.event.id === card.id)
  const cardCancelled = cancelled(card.status_state)
  // A removed line on a cancelled card refunds pending entrants. A published bout final takes precedence over a partial card cancellation.
  if (!b)
    return cardCancelled && !funded.hasOfficialResult
      ? { kind: 'cancel' }
      : undefined
  const state = b.status_state
  const methods = [b.result_method, b.result_method_detail].map(
    (s) => s?.trim() ?? ''
  )
  // An exact draw or no-contest method overrides a stale winner. A draw named
  // inside a decision ("Decision - Split (Draw)") counts only without a winner.
  const neutral =
    methods.some((s) =>
      /^(?:(?:majority|split|unanimous|technical) )?draw$|^no[ -]contest$|^nc$/i.test(
        s
      )
    ) ||
    (!b.winner?.id &&
      methods.some((s) => /\bdraw\b|\bno[ -]?contest\b/i.test(s)))
  const outcome = headToHeadFinal(funded, [b.fighter1?.id, b.fighter2?.id], {
    cancelled: cancelled(state) || cancelled(b.status),
    final: state === 'final',
    winner: neutral ? 'draw' : b.winner?.id,
  })
  if (outcome) return outcome
  if (cardCancelled && !funded.hasOfficialResult) return { kind: 'cancel' }
  if (state === 'in_progress') return { kind: 'live' }
  const times = timing(card, bouts, b)
  if ((state === 'scheduled' || state === 'postponed') && times)
    return { kind: 'scheduled', ...times }
  return undefined
}
export async function readUfcResults(client: Client, funded: FundedEntrants[]) {
  const values = await readCards(
    new Set(funded.map((m) => m.parentId)),
    async (cardId) => {
      const { card, bouts } = await readCard(client, cardId)
      return funded
        .filter((m) => m.parentId === cardId)
        .flatMap((m) => {
          const result = ufcObservation(m, card, bouts)
          return result ? [[m.eventId, result] as const] : []
        })
    },
    true
  )
  return new Map(values)
}
