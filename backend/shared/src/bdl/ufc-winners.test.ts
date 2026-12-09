jest.mock('../utils', () => ({ log: { error: jest.fn() } }))
import { readFileSync } from 'fs'
import { join } from 'path'
import { bdlHeadToHeadEventId } from 'common/sports-ids'
import type { createBdlClient } from '../balldontlie-client'
import {
  readUfcOffers,
  readUfcResults,
  UFC_NEUTRAL_ANSWER,
} from './ufc-winners'
type Row = Record<string, unknown>
type Fighter = { id: number; name: string }
const fixture = JSON.parse(
  readFileSync(
    join(__dirname, '../../test/fixtures/bdl/mma/official-fight-final.json'),
    'utf8'
  )
) as {
  card: Row & { id: number; date: string }
  fight: Row & {
    id: number
    fighter1: Fighter
    fighter2: Fighter
    winner: Fighter
  }
}
const { card, fight } = fixture
const now = Date.parse('2026-11-21T13:00:00Z')
const eventId = bdlHeadToHeadEventId(
  'mma',
  fight.id,
  fight.fighter1.id,
  fight.fighter2.id
)
const funded = {
  eventId,
  parentId: card.id,
  season: 2026,
  entrantIds: [fight.fighter1.id, fight.fighter2.id, null],
}
const upcoming = { ...card, status_state: 'scheduled' }
const bout = {
  ...fight,
  fight_order: 1,
  status: 'scheduled',
  status_state: 'scheduled',
  result_method: null,
  result_method_detail: null,
  winner: null,
  result_round: null,
  result_time: null,
}
const price = {
  fight_id: fight.id,
  vendor: 'draftkings',
  fighter1: fight.fighter2,
  fighter2: fight.fighter1,
  fighter1_odds: -160,
  fighter2_odds: 140,
  updated_at: new Date(now).toISOString(),
}
function source(event: Row, fights: Row[], prices: Row[] = []) {
  const get = jest.fn(async () => ({ status: 200, body: { data: event } }))
  const getAll = jest.fn(
    async (
      path: string,
      params: Row,
      options: { matches: (r: Row) => boolean }
    ) => {
      const rows = path.endsWith('/odds')
        ? prices
        : path.endsWith('/fights')
        ? fights
        : [event]
      if (!rows.every(options.matches))
        throw Error('unexpected provider filter')
      return rows
    }
  )
  return {
    client: { get, getAll } as unknown as Pick<
      ReturnType<typeof createBdlClient>,
      'get' | 'getAll'
    >,
    getAll,
  }
}
it('binds fighters and draw, prices the whole card once, and uses segment timing', async () => {
  const { client, getAll } = source(upcoming, [bout], [price])
  const [offer] = await readUfcOffers(client, now)
  expect(offer).toMatchObject({
    eventId,
    parentId: card.id,
    start: Date.parse('2026-11-21T15:00:00Z'),
    entrants: [
      fight.fighter1,
      fight.fighter2,
      { id: null, name: UFC_NEUTRAL_ANSWER },
    ],
  })
  expect(offer.line.probs[2]).toBe(0.02)
  expect(offer.line.probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1)
  expect(
    getAll.mock.calls.filter(([path]) => path.endsWith('/odds'))
  ).toHaveLength(1)
})
it('skips a missing price, unknown fighter, invalid segment order, or a fight already underway', async () => {
  expect(await readUfcOffers(source(upcoming, [bout]).client, now)).toEqual([])
  for (const changes of [
    { fighter1: null },
    { fight_order: 9 },
    { status_state: 'in_progress' },
  ])
    expect(
      await readUfcOffers(
        source(upcoming, [{ ...bout, ...changes }], [price]).client,
        now
      )
    ).toEqual([])
})
it('returns the recorded official winner and reads an amended winner or no contest, cancellation and changed pairing', async () => {
  const observe = async (b: Row) =>
    (await readUfcResults(source(card, [b]).client, [funded])).get(eventId)
  expect(await observe(fight)).toEqual({ kind: 'winner', id: fight.winner.id })
  expect(
    await observe({ ...fight, winner: fight.fighter1, fighter2: null })
  ).toEqual({ kind: 'winner', id: fight.fighter1.id })
  expect(
    await observe({ ...fight, winner: null, result_method: 'No Contest' })
  ).toEqual({ kind: 'winner', id: 'draw' })
  expect(await observe({ ...fight, status_state: 'canceled' })).toEqual({
    kind: 'cancel',
  })
  expect(
    await observe({ ...fight, fighter1: { id: 432, name: 'Replacement' } })
  ).toEqual({ kind: 'cancel' })
  expect(await observe({ ...fight, winner: null })).toBeUndefined()
  // Recorded encoding (Road to UFC S5, fight 20426096).
  expect(
    await observe({
      ...fight,
      winner: null,
      result_method: 'Decision',
      result_method_detail: 'Decision - Split (Draw)',
    })
  ).toEqual({ kind: 'winner', id: 'draw' })
  expect(
    await observe({ ...fight, winner: null, result_method: 'Withdrawal' })
  ).toBeUndefined()
  expect(await observe({ ...fight, status_state: 'abandoned' })).toEqual({
    kind: 'cancel',
  })
})

it('prioritizes the funded bout, including a single known replacement or an official no contest with a retained winner', async () => {
  const get = async (row: Row) =>
    (await readUfcResults(source(card, [row]).client, [funded])).get(eventId)
  expect(
    await get({
      ...fight,
      fighter1: { id: 432, name: 'Replacement' },
      fighter2: null,
    })
  ).toEqual({ kind: 'cancel' })
  expect(await get({ ...fight, result_method: 'No Contest' })).toEqual({
    kind: 'winner',
    id: 'draw',
  })
  const cancelled = { ...card, status_state: 'canceled' }
  expect(
    (await readUfcResults(source(cancelled, [fight]).client, [funded])).get(
      eventId
    )
  ).toEqual({ kind: 'winner', id: fight.winner.id })
  expect(
    (await readUfcResults(source(cancelled, []).client, [funded])).get(eventId)
  ).toEqual({ kind: 'cancel' })
  expect(
    (
      await readUfcResults(source(cancelled, []).client, [
        { ...funded, hasOfficialResult: true },
      ])
    ).has(eventId)
  ).toBe(false)
})
it('admits the active bout when a removed preliminary slot is unnumbered, reads each card on its own, and fails an unavailable card instead of reporting its bouts missing', async () => {
  const inactive = {
    ...bout,
    id: 777,
    status_state: 'withdrawn',
    fight_order: null,
  }
  expect(
    (
      await readUfcOffers(
        source(upcoming, [inactive, bout], [price]).client,
        now
      )
    ).map((o) => o.eventId)
  ).toEqual([eventId])
  const { client } = source(card, [fight])
  const partial = {
    ...client,
    get: async (path: string) =>
      path.endsWith('/77')
        ? { status: 404, body: {} }
        : { status: 200, body: { data: card } },
  } as unknown as typeof client
  // The watcher reads one card per call. A card that can't be read must fail,
  // so its funded bouts are never mistaken for bouts dropped from the card.
  expect((await readUfcResults(partial, [funded])).get(eventId)).toEqual({
    kind: 'winner',
    id: fight.winner.id,
  })
  await expect(
    readUfcResults(partial, [
      { ...funded, eventId: 'bdl:mma:88:1-2', parentId: 77 },
    ])
  ).rejects.toThrow()
})
