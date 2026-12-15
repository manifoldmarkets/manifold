import { readFileSync } from 'fs'
import { join } from 'path'
import { atpObservation, readAtpOffers, readAtpResults } from './atp-winners'
import type { createBdlClient } from '../balldontlie-client'

type Fixture = {
  id: number
  season: number
  round: string
  player1: { id: number; full_name: string }
  player2: { id: number; full_name: string }
  tournament: {
    id: number
    name: string
    season: number
    category: string
    start_date: string
    end_date: string
  }
  [key: string]: unknown
}
const final: Fixture = JSON.parse(
  readFileSync(
    join(__dirname, '../../test/fixtures/bdl/atp/matches__completed.json'),
    'utf8'
  )
)
const start = '2025-11-02T15:00:00.000Z',
  now = Date.parse('2025-11-01T18:00:00.000Z')
const market = {
  eventId: 'bdl:atp:15451:2-5',
  parentId: final.tournament.id,
  season: final.season,
  entrantIds: [2, 5],
}
const scheduled = {
  ...final,
  scheduled_time: start,
  status_state: 'scheduled',
  match_status: 'scheduled',
  set_scores: [],
  winner: null,
}
// The recorded match had no pre-start quote. The following price is synthetic.
const price = {
  id: 1,
  match_id: final.id,
  player1: final.player2,
  player2: final.player1,
  vendor: 'draftkings',
  updated_at: new Date(now).toISOString(),
  player1_odds: 150,
  player2_odds: -180,
}
type Row = Record<string, unknown>
function source(
  matches: Row[],
  prices: Row[] = [price],
  parent: Row = final.tournament
) {
  const getAll = jest.fn(
    async (
      path: string,
      params: unknown,
      opts: { matches: (row: Row) => boolean }
    ) => {
      const rows = path.endsWith('/odds')
        ? prices
        : path.endsWith('/matches')
        ? matches
        : [parent]
      if (!rows.every(opts.matches)) throw new Error('provider ignored filter')
      return rows
    }
  )
  const client = { getAll } as unknown as Pick<
    ReturnType<typeof createBdlClient>,
    'getAll'
  >
  return { client, getAll }
}
it('builds an offer bound to the recorded player IDs, independent of the quoting order', async () => {
  const { client } = source([scheduled])
  const [offer] = await readAtpOffers(client, now)
  expect(offer).toMatchObject({
    eventId: market.eventId,
    parentId: 325,
    season: 2025,
    start: Date.parse(start),
    entrants: [
      { id: 2, name: 'Jannik Sinner' },
      { id: 5, name: 'Felix Auger-Aliassime' },
    ],
  })
  expect(offer.line.probs[0]).toBeGreaterThan(offer.line.probs[1])
})
it.each([
  [{ scheduled_time: null }],
  [{ round: 'Round of 16' }],
  [{ winner: final.player1 }],
  [{ player2: { id: 99, full_name: 'Qualifier' } }],
])('skips ineligible matches before requesting odds (%p)', async (override) => {
  const { client, getAll } = source([{ ...scheduled, ...override }])
  expect(await readAtpOffers(client, now)).toEqual([])
  expect(getAll.mock.calls.map((c) => c[0])).not.toContain('/atp/v1/odds')
})
it('skips missing, stale or withdrawn prices and duplicate draw slots', async () => {
  for (const prices of [
    [],
    [{ ...price, updated_at: '2025-11-01T10:00:00Z' }],
    [{ ...price, player1_odds: null }],
  ])
    expect(
      await readAtpOffers(source([scheduled], prices).client, now)
    ).toEqual([])
  expect(
    await readAtpOffers(source([scheduled, scheduled]).client, now)
  ).toEqual([])
})
it('reads a recorded final followed by a corrected forfeit, missing loser, cancellation, postponement and replacement', async () => {
  expect(
    (await readAtpResults(source([final]).client, [market])).get(market.eventId)
  ).toEqual({ kind: 'winner', id: 2 })
  expect(
    atpObservation(market, {
      ...final,
      match_status: 'walkover',
      winner: final.player2,
      player1: null,
    })
  ).toEqual({ kind: 'winner', id: 5 })
  expect(
    atpObservation(market, { ...final, status_state: 'canceled' })
  ).toEqual({ kind: 'cancel' })
  expect(
    atpObservation(market, { ...scheduled, status_state: 'postponed' })
  ).toMatchObject({ kind: 'scheduled', start: Date.parse(start) })
  expect(
    atpObservation(market, {
      ...scheduled,
      player2: { id: 198, full_name: 'Replacement' },
    })
  ).toEqual({ kind: 'cancel' })
  expect(atpObservation(market, { ...final, winner: null })).toBeUndefined()
  expect(atpObservation({ ...market, parentId: 12 }, final)).toBeUndefined()
})

it('uses the match disposition, keeps a winner after a player withdrawal and refunds an identified replacement', () => {
  const won = { ...final, player1: null, winner: { id: 5 } }
  expect(atpObservation(market, { ...won, match_status: 'withdrawn' })).toEqual(
    { kind: 'winner', id: 5 }
  )
  expect(
    atpObservation(market, {
      ...won,
      status_state: 'scheduled',
      match_status: 'walkover',
    })
  ).toEqual({ kind: 'winner', id: 5 })
  expect(atpObservation(market, { ...won, status_state: 'withdrawn' })).toEqual(
    { kind: 'cancel' }
  )
  expect(
    atpObservation(market, {
      ...won,
      player2: { id: 198 },
      winner: { id: 198 },
    })
  ).toEqual({ kind: 'cancel' })
})
it('selects the valid two-sided quote when a second price is ahead of the clock and tournament wording changed', async () => {
  const { client } = source(
    [scheduled],
    [
      price,
      {
        ...price,
        id: 7,
        vendor: 'fanduel',
        updated_at: new Date(now + 1000).toISOString(),
      },
    ],
    { ...final.tournament, name: final.tournament.name + ' ' }
  )
  const [offer] = await readAtpOffers(client, now)
  expect(offer.eventId).toBe(market.eventId)
  expect(offer.line.vendors).toEqual(['draftkings'])
})
