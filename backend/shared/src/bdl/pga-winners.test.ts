import { readFileSync } from 'fs'
import { join } from 'path'
import { getAnswerProbsError } from 'common/new-contract'
import type { createBdlClient } from '../balldontlie-client'
import { readPgaOffers, readPgaResults } from './pga-winners'
const now = Date.parse('2026-11-17T16:00:00Z')
const tournament = {
  id: 6904,
  name: 'The RSM Classic',
  season: 2026,
  format_type: 'STROKE_PLAY',
  status_state: 'scheduled',
  status: 'NOT_STARTED',
  rounds: [],
  start_date: '2026-11-19',
  end_date: '2026-11-22',
}
const field = Array.from({ length: 32 }, (_, i) => ({
  id: 400 + i,
  type: 'PLAYER',
  tournament_id: 6904,
  player: { id: 900 + i, display_name: 'Player ' + i },
}))
const tees = [
  {
    id: 12,
    tournament_id: 6904,
    round_number: 1,
    tee_time: '2026-11-19T12:30:00Z',
    participants: field.map((c) => ({ competitor: c, player: c.player })),
  },
]
const prices = field.map((f, i) => ({
  id: i + 40,
  tournament: { id: 6904 },
  player: f.player,
  market_type: 'tournament_winner',
  vendor: 'fanduel',
  updated_at: '2026-11-17T15:58:00Z',
  american_odds: 600 + i * 120,
}))

type Row = Record<string, unknown>
function source(overrides: Record<string, Row[]> = {}) {
  const pages: Record<string, Row[]> = {
    tournaments: [tournament],
    tournament_competitors: field,
    tee_times: tees,
    futures: prices,
    ...overrides,
  }
  const getAll = jest.fn(
    async (
      path: string,
      params: unknown,
      opts: { matches: (r: Row) => boolean }
    ) => {
      const rows = pages[path.split('/').pop()!]
      if (!rows.every(opts.matches)) throw new Error('wrong filter')
      return rows
    }
  )
  return {
    client: { getAll } as unknown as Pick<
      ReturnType<typeof createBdlClient>,
      'getAll'
    >,
    getAll,
  }
}
it('prices a complete official stroke-play field, reserves Other and closes six hours past the venue final day', async () => {
  const [offer] = await readPgaOffers(source().client, now)
  expect(offer).toMatchObject({
    eventId: 'bdl:pga:6904',
    start: Date.parse(tees[0].tee_time),
    close: Date.parse('2026-11-23T11:00:00Z'),
  })
  expect(offer.entrants).toHaveLength(31)
  expect(offer.entrants.at(-1)).toEqual({ id: null, name: 'Other' })
  expect(offer.line.probs.at(-1)).toBeGreaterThan(0.01)
  expect(offer.line.probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1)
})
it('skips unofficial, team, duplicate or unpriced fields and incomplete tee groups', async () => {
  const cases: Record<string, Row[]>[] = [
    { tournaments: [{ ...tournament, id: 1234 }] },
    { tournaments: [{ ...tournament, format_type: 'TEAM_STROKE' }] },
    { tournaments: [tournament, tournament] },
    { futures: prices.slice(1) },
    {
      futures: prices.map((p) => ({
        ...p,
        updated_at: '2026-11-16T10:00:00Z',
      })),
    },
    {
      tee_times: [{ ...tees[0], participants: tees[0].participants.slice(1) }],
    },
  ]
  for (const overrides of cases) {
    expect(await readPgaOffers(source(overrides).client, now)).toEqual([])
  }
})
it('follows the recorded tournament champion, a corrected winner outside named answers, cancellation, and a changed first tee', async () => {
  const final = JSON.parse(
    readFileSync(
      join(__dirname, '../../test/fixtures/bdl/pga/rsm-2026-final.json'),
      'utf8'
    )
  ) as Row
  const market = {
    eventId: 'bdl:pga:6904',
    parentId: 6904,
    season: 2026,
    entrantIds: [164, 123, null],
  }
  const get = async (row: Row) =>
    (await readPgaResults(source({ tournaments: [row] }).client, [market])).get(
      market.eventId
    )
  expect(await get(final)).toEqual({ kind: 'winner', id: 164 })
  expect(await get({ ...final, champion: { id: 981 }, rounds: [] })).toEqual({
    kind: 'winner',
    id: 981,
  })
  expect(await get({ ...final, status_state: 'withdrawn' })).toEqual({
    kind: 'cancel',
  })
  expect(await get({ ...final, champion: null })).toBeUndefined()
  expect(await get({ ...tournament, status_state: 'postponed' })).toMatchObject(
    { kind: 'scheduled', start: Date.parse(tees[0].tee_time) }
  )
})

it('ignores a withdrawn golfer while requiring a current price for every golfer in the verified field', async () => {
  const withdrawn = {
    ...prices[0],
    player: { id: 899, display_name: 'Withdrawn golfer' },
    updated_at: '2026-11-16T15:58:00Z',
  }
  const offers = await readPgaOffers(source().client, now)
  expect(offers).toHaveLength(1)
  expect(
    await readPgaOffers(source({ futures: [...prices, withdrawn] }).client, now)
  ).toEqual(offers)
  expect(
    await readPgaOffers(
      source({ futures: [...prices.slice(1), withdrawn] }).client,
      now
    )
  ).toEqual([])
})

it('changes the scheduled start only when round-one tee times cover the entire current field', async () => {
  const market = {
    eventId: 'bdl:pga:6904',
    parentId: 6904,
    season: 2026,
    entrantIds: [900, 901, null],
  }
  const morning = {
    ...tees[0],
    participants: tees[0].participants.slice(0, 16),
  }
  const afternoon = {
    ...tees[0],
    id: 13,
    tee_time: '2026-11-19T17:30:00Z',
    participants: tees[0].participants.slice(16),
  }
  const get = async (groups: typeof tees) =>
    (await readPgaResults(source({ tee_times: groups }).client, [market])).get(
      market.eventId
    )
  expect(await get([afternoon])).toBeUndefined()
  expect(await get([afternoon, morning])).toMatchObject({
    kind: 'scheduled',
    start: Date.parse(morning.tee_time),
  })
  const rescheduled = { ...morning, tee_time: '2026-11-19T15:30:00Z' }
  expect(await get([afternoon, rescheduled])).toMatchObject({
    kind: 'scheduled',
    start: Date.parse(rescheduled.tee_time),
  })
})

it('fits longshot prices into native trading bounds and preserves the complete priced field', async () => {
  const [offer] = await readPgaOffers(
    source({
      futures: prices.map((p, i) => ({
        ...p,
        american_odds: i === 0 ? 100 : 100000,
      })),
    }).client,
    now
  )
  expect(offer.entrants).toHaveLength(31)
  expect(offer.line.probs.slice(1, -1).every((p) => p >= 0.01)).toBe(true)
  expect(
    getAnswerProbsError({
      answerProbs: offer.line.probs.slice(0, -1).map((p) => p * 100),
      numAnswers: 30,
      shouldAnswersSumToOne: true,
      hasOtherAnswer: true,
    })
  ).toBeUndefined()
})
