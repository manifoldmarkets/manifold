import { readEsportsSeries } from 'common/bdl/esports-series'
import { DEFAULT_ESPORTS_TOURNAMENTS } from 'common/bdl/esports-tournaments'
import { RECORDED, providerRows } from 'common/esports/structure.fixtures'
import type { EsportsGame } from 'common/esports/types'
import type { BdlParams, createBdlClient } from '../balldontlie-client'
import {
  esportsOffer,
  esportsObservation,
  liveSeriesScore,
  readEsportsResults,
  readEsportsSlate,
} from './esports-winners'

const dota = {
  id: 194549,
  tournament: { id: 687, name: 'DreamLeague Season 28', tier: 's' },
  team1: { id: 12, name: 'Aurora Gaming' },
  team2: { id: 8, name: 'Xtreme Gaming' },
  winner: { id: 12, name: 'Aurora Gaming' },
  team1_score: 2,
  team2_score: 1,
  start_date: '2026-02-28T14:00:00.000Z',
  status: 'finished',
  status_state: 'final',
  bo_type: 3,
}
const cs = {
  id: 18041472,
  tournament: { id: 18615, name: 'PGL Masters Bucharest 2026', tier: 's' },
  team1: { id: 768, name: 'Liquid' },
  team2: { id: 5556, name: 'Legacy' },
  winner: { id: 768, name: 'Liquid' },
  start_time: '2026-10-26T14:10:00.000Z',
  status: 'finished',
  status_state: 'final',
  team1_score: 2,
  team2_score: 0,
  best_of: 3,
}
const queued = {
  winner: null,
  loser: null,
  team1_score: null,
  team2_score: null,
  status: 'upcoming',
  status_state: 'scheduled',
}
const hour = 3600000
type Row = Record<string, unknown>
function clientWith(rows: (path: string, params: BdlParams) => Row[]) {
  const getAll: ReturnType<typeof createBdlClient>['getAll'] = async <T>(
    path: string,
    params: BdlParams,
    filter: { matches: (row: T) => boolean }
  ) => {
    const result = rows(path, params) as T[]
    if (!result.every(filter.matches)) throw new Error('Ignored filter')
    return result
  }
  return { getAll }
}
const replay = (g: EsportsGame, r: Row) => readEsportsSeries(g, r)!
const funded = (game: EsportsGame, r: Row) => {
  const s = replay(game, r)
  return {
    eventId: 'bdl:' + game + ':' + s.id,
    season: new Date(s.startTimeMs!).getUTCFullYear(),
    parentId: s.tournament.id,
    entrantIds: [s.team1!.id, s.team2!.id],
    entrantNames: [s.team1!.name, s.team2!.name],
  }
}
it.each([
  ['dota', dota],
  ['cs', cs],
] as const)(
  'funds recorded %s entrants at 50/50 and settles by provider winner',
  async (game, row) => {
    const s = replay(game, { ...row, ...queued })
    const now = s.startTimeMs! - hour
    const offer = esportsOffer(s, DEFAULT_ESPORTS_TOURNAMENTS[game], now)!
    expect(offer).toMatchObject({
      eventId: 'bdl:' + game + ':' + row.id,
      entrants: [row.team1, row.team2],
      line: { source: 'none', bookCount: 0, probs: [0.5, 0.5], vendors: [] },
    })
    expect(
      esportsObservation(funded(game, row), replay(game, row))
    ).toMatchObject({ kind: 'winner', id: row.winner.id })
    const calls: string[] = []
    const client = clientWith((path, params) => {
      calls.push(path)
      if (path.endsWith('/tournaments'))
        return [{ ...row.tournament, status_state: 'in_progress' }]
      if (game === 'dota') {
        expect(params).toEqual({ tournament_ids: [dota.tournament.id] })
        return [{ ...row, ...queued }]
      }
      return (params.dates as string[]).includes(cs.start_time.slice(0, 10))
        ? [{ ...row, ...queued }]
        : []
    })
    expect(
      (
        await readEsportsSlate(
          client,
          game,
          DEFAULT_ESPORTS_TOURNAMENTS[game],
          now
        )
      ).map((x) => x.id)
    ).toEqual([row.id])
    expect(calls.some((p) => p.includes('odds'))).toBe(false)
  }
)
it('uses the declared winner on a forfeit and a Valorant final without best-of or loser', () => {
  const forfeit = providerRows(RECORDED.provingGrounds)[1]
  expect(
    esportsObservation(funded('cs', forfeit), replay('cs', forfeit))
  ).toMatchObject({ kind: 'winner', id: 5279 })
  const val = providerRows(RECORDED.vctEuropePlayoffs).find(
    (row) => row.winner
  )!
  const s = replay('valorant', { ...val, loser: null })
  expect(s.bestOf).toBeNull()
  expect(esportsObservation(funded('valorant', val), s)).toMatchObject({
    kind: 'winner',
    id: s.winnerId,
  })
})
it('skips BO2s, missing opponents, live series and excluded tournaments when funding', () => {
  const now = Date.parse(dota.start_date) - hour
  for (const fields of [
    { bo_type: 2 },
    { team2: null },
    { status_state: 'in_progress' },
    { tournament: { ...dota.tournament, tier: 'b' } },
  ]) {
    expect(
      esportsOffer(
        replay('dota', { ...dota, ...queued, ...fields }),
        DEFAULT_ESPORTS_TOURNAMENTS.dota,
        now
      )
    ).toBeUndefined()
  }
})
it('reads reschedules, cancellation, a missing loser and the reversed official result using the funded match ID', async () => {
  const f = funded('dota', dota)
  const corrected = {
    ...dota,
    winner: dota.team2,
    team1_score: 0,
    team2_score: 2,
  }
  for (const [row, expected] of [
    [
      {
        ...dota,
        status_state: 'postponed',
        start_date: '2027-01-03T09:00:00Z',
      },
      { kind: 'scheduled', start: Date.parse('2027-01-03T09:00:00Z') },
    ],
    [{ ...dota, status_state: 'withdrawn' }, { kind: 'cancel' }],
    [
      { ...dota, team2: null, loser: null },
      { kind: 'winner', id: 12 },
    ],
    [corrected, { kind: 'winner', id: 8, score: '2–0' }],
  ] as const) {
    const result = await readEsportsResults(
      clientWith((path, p) => {
        expect([path, p]).toEqual([
          '/dota/v1/matches',
          { tournament_ids: [687] },
        ])
        return [row]
      }),
      'dota',
      [f]
    )
    expect(result.get(f.eventId)).toMatchObject(expected)
  }
  for (const rows of [
    [],
    [{ ...dota, id: 9999 }],
    [dota, corrected],
    [
      {
        ...dota,
        team1: { ...dota.team1, name: dota.team2.name },
        team2: { ...dota.team2, name: dota.team1.name },
        winner: { ...dota.team1, name: dota.team2.name },
      },
    ],
  ]) {
    expect(
      await readEsportsResults(
        clientWith(() => rows),
        'dota',
        [f]
      )
    ).toEqual(new Map())
  }
  await expect(
    readEsportsResults(
      clientWith(() => [
        { ...dota, tournament: { ...dota.tournament, id: 1 } },
      ]),
      'dota',
      [f]
    )
  ).rejects.toThrow('Ignored filter')
})

it('keeps the original competitor through a provider rename and voids an actual replacement', () => {
  // Recorded CS2 CROSSFIRE 20127785: the losing team's name changed to NZ.
  const match = {
    ...cs,
    id: 20127785,
    tournament: { id: 537129, name: 'CROSSFIRE Season 7', tier: 'c' },
    team1: { id: 82021, name: 'North Forge' },
    team2: { id: 40138, name: 'NZ Gaming' },
    winner: { id: 82021, name: 'North Forge' },
    start_time: '2026-11-24T01:00:00Z',
  }
  const settled = (f: ReturnType<typeof funded>, row: Row) =>
    esportsObservation(f, replay('cs', row))
  const f = funded('cs', match)
  const renamed = { ...match.team2, name: 'NZ' }
  expect(settled(f, { ...match, team2: renamed })).toEqual({
    kind: 'winner',
    id: 82021,
    score: '2–0',
  })
  // A later official final can also name the renamed team as winner.
  expect(settled(f, { ...match, team2: renamed, winner: renamed })).toEqual({
    kind: 'winner',
    id: 40138,
  })
  // Recorded CS2 CCT 20166880 changed both opponent ID and name before kickoff.
  const original = {
    ...cs,
    ...queued,
    id: 20166880,
    tournament: {
      id: 447761,
      name: 'CCT Europe 2026 Contenders 11',
      tier: 'c',
    },
    team1: { id: 282052, name: 'ENCELADE' },
    team2: { id: 282056, name: 'AXE' },
  }
  expect(
    settled(funded('cs', original), {
      ...original,
      team1: { id: 105812, name: 'TTG Esports' },
    })
  ).toEqual({ kind: 'cancel' })
})

it('reads a live series as games won per funded team and the game in play, matched by team ID', async () => {
  const f = funded('dota', dota)
  const live = {
    ...dota,
    winner: null,
    status: 'current',
    status_state: 'in_progress',
  }
  const read = async (row: Row, reversed = false) =>
    (
      await readEsportsResults(
        clientWith(() => [row]),
        'dota',
        [
          reversed
            ? {
                ...f,
                entrantIds: [...f.entrantIds].reverse(),
                entrantNames: [...f.entrantNames].reverse(),
              }
            : f,
        ]
      )
    ).get(f.eventId)
  // One game decided, the second in play (or next up).
  expect(await read({ ...live, team1_score: 1, team2_score: 0 })).toEqual({
    kind: 'live',
    series: { won: [1, 0], game: 2 },
  })
  expect(await read({ ...live, team1_score: 0, team2_score: 0 })).toEqual({
    kind: 'live',
    series: { won: [0, 0], game: 1 },
  })
  // Funded order, not the provider's team1/team2 order.
  expect(await read({ ...live, team1_score: 1, team2_score: 0 }, true)).toEqual(
    { kind: 'live', series: { won: [0, 1], game: 2 } }
  )
  expect(await read({ ...live, team1_score: 1, team2_score: 1 })).toEqual({
    kind: 'live',
    series: { won: [1, 1], game: 3 },
  })
  // No usable score: still live, nothing to show.
  for (const row of [
    { ...live, team1_score: null, team2_score: null },
    { ...live, team1_score: 2, team2_score: 0 },
    { ...live, bo_type: null, team1_score: 1, team2_score: 0 },
  ])
    expect(await read(row)).toEqual({ kind: 'live' })
})

it('leaves the game unnamed when the format is unknown, and checks every funded side', () => {
  const series = replay('valorant', {
    id: 77,
    tournament: { id: 9, name: 'VCT Masters', tier: 's' },
    team1: { id: 1, name: 'Sentinels' },
    team2: { id: 2, name: 'Fnatic' },
    team1_score: 1,
    team2_score: 0,
    start_at: '2026-06-01T10:00:00Z',
    status: 'current',
    status_state: 'in_progress',
    best_of: null,
  })
  expect(liveSeriesScore([2, 1], series)).toEqual({ won: [0, 1], game: null })
  expect(liveSeriesScore([1, 3], series)).toBeUndefined()
  expect(liveSeriesScore([1, null], series)).toBeUndefined()
  expect(liveSeriesScore([1, 1], series)).toBeUndefined()
  expect(liveSeriesScore([1, 2, 3], series)).toBeUndefined()
})
