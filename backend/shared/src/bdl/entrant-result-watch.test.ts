import { isMatch, omit } from 'lodash'
import {
  esportsLiveDisplay,
  pollFundedEntrants,
  unresolvedTooLong,
} from './entrant-result-watch'
import { publishSportsLiveScore } from '../publish-sports-live-score'
import { updateSportsScore } from '../update-sports-score'
import { recordNbaResultCheck } from './nba-result-watch'
import type { EntrantObservation } from './entrant-markets'
import type { SupabaseDirectClient } from '../supabase/init'
jest.mock('../update-sports-score', () => ({ updateSportsScore: jest.fn() }))
jest.mock('../utils', () => ({ log: { error: jest.fn() } }))
jest.mock('../publish-sports-live-score', () => ({
  publishSportsLiveScore: jest.fn(),
}))
jest.mock('./nba-result-watch', () => ({
  nbaFirstResolution: 'immutable_native_resolution_receipt',
  NBA_CORRECTION_WINDOW_MS: 259200000,
  recordNbaResultCheck: jest.fn(),
}))
const market = {
  id: 'native',
  eventId: 'bdl:pga:42',
  parentId: 42,
  season: 2026,
  competition: 'pga-2026',
  start: '2026-10-01T13:00:00Z',
  close: Date.now() + 20000,
  nativeIds: ['native1', 'native2', 'other'],
  entrantIds: [3, 5, null],
  firstPaid: null,
}
const manyOrNone = jest.fn()
const pg = { manyOrNone } as unknown as SupabaseDirectClient
const response = (r: EntrantObservation) =>
  jest.fn(async () => new Map([[market.eventId, r]]))
beforeEach(() => jest.clearAllMocks())
it('closes trading on an unknown match winner and keeps reading until the official winner binds', async () => {
  manyOrNone.mockResolvedValue([market])
  await pollFundedEntrants(
    pg,
    'mma',
    response({ kind: 'winner', id: 923 }),
    '',
    () => true
  )
  const invalid = jest.mocked(updateSportsScore).mock.calls[0]
  expect(invalid[2].sportsLiveStatus).toBe('PAUSED')
  expect(invalid[2]).not.toHaveProperty('sportsFinalObservation')
  expect(invalid[3]?.closeOnFinal).toEqual({ closeTime: market.close })
  await pollFundedEntrants(
    pg,
    'mma',
    response({ kind: 'winner', id: 5 }),
    '',
    () => true
  )
  expect(jest.mocked(updateSportsScore).mock.calls[1][2]).toMatchObject({
    sportsFinalObservation: { sportsOfficialWinner: { kind: 'winner', id: 5 } },
  })
})
it('continues at the first unread market when a short page exceeds the per-league read budget', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    ...market,
    id: String(i + 1),
    parentId: i + 1,
    eventId: 'match-' + i,
  }))
  manyOrNone.mockImplementation(async (_sql: string, [after]: string[]) =>
    rows.filter((m) => m.id > after)
  )
  let elapsed = 0
  const read = jest.fn(async () => {
    elapsed += 50
    return new Map<string, EntrantObservation>()
  })
  const cursor = await pollFundedEntrants(
    pg,
    'atp',
    read,
    '',
    () => true,
    () => elapsed < 180
  )
  expect(read).toHaveBeenCalledTimes(4)
  expect(cursor).toBe('4')
  elapsed = 0
  expect(
    await pollFundedEntrants(
      pg,
      'atp',
      read,
      cursor,
      () => true,
      () => elapsed < 180
    )
  ).toBe('')
  expect(read).toHaveBeenCalledTimes(5)
  expect(read).toHaveBeenLastCalledWith([expect.objectContaining({ id: '5' })])
})
it('closes trading and binds the official terminal result to the three funded native answers before payout', async () => {
  manyOrNone.mockResolvedValue([market])
  const read = response({ kind: 'winner', id: 14 })
  await pollFundedEntrants(pg, 'pga', read, '', () => true)
  expect(read).toHaveBeenCalledTimes(1)
  expect(updateSportsScore).toHaveBeenCalledWith(
    pg,
    'native',
    expect.objectContaining({
      sportsLiveStatus: 'FINISHED',
      sportsFinalObservation: expect.objectContaining({
        sportsOfficialWinner: { kind: 'winner', id: 14 },
        sportsEntrantIds: [3, 5, null],
        sportsFundedAnswerIds: market.nativeIds,
      }),
    }),
    expect.objectContaining({ closeOnFinal: { closeTime: market.close } })
  )
  expect(recordNbaResultCheck).not.toHaveBeenCalled()
})
it('watches paid results under the original 72-hour cutoff, and ignores missing results', async () => {
  const firstPaid = Date.now() - 3600000
  manyOrNone.mockResolvedValue([{ ...market, firstPaid }])
  await pollFundedEntrants(
    pg,
    'pga',
    async () => new Map(),
    'cursor',
    () => true
  )
  expect(recordNbaResultCheck).not.toHaveBeenCalled()
  await pollFundedEntrants(
    pg,
    'pga',
    response({ kind: 'winner', id: 5 }),
    'cursor',
    () => true
  )
  expect(manyOrNone).toHaveBeenCalledWith(
    expect.stringContaining('immutable_native_resolution_receipt'),
    expect.arrayContaining(['cursor', 259200000])
  )
  expect(recordNbaResultCheck).toHaveBeenCalledWith(
    pg,
    'native',
    expect.objectContaining({
      sportsEntrantEvent: { parentId: 42, season: 2026 },
    }),
    expect.objectContaining({
      sportsOfficialWinner: { kind: 'winner', id: 5 },
    }),
    expect.any(Number),
    { sportsEntrantIds: [3, 5, null], sportsFundedAnswerIds: market.nativeIds },
    firstPaid
  )
  await pollFundedEntrants(
    pg,
    'pga',
    response({ kind: 'scheduled', start: Date.now(), close: market.close }),
    '',
    () => true
  )
  expect(recordNbaResultCheck).toHaveBeenCalledTimes(1)
  expect(updateSportsScore).not.toHaveBeenCalled()
})
it('does not write or query after the master stops, including while the provider is answering', async () => {
  let enabled = false
  await pollFundedEntrants(
    pg,
    'pga',
    response({ kind: 'winner', id: 5 }),
    '',
    () => enabled
  )
  expect(manyOrNone).not.toHaveBeenCalled()
  enabled = true
  manyOrNone.mockResolvedValue([market])
  await pollFundedEntrants(
    pg,
    'pga',
    async () => {
      enabled = false
      return new Map([[market.eventId, { kind: 'cancel' } as const]])
    },
    '',
    () => enabled
  )
  expect(updateSportsScore).not.toHaveBeenCalled()
})

it('tracks a postponed kickoff and its trading deadline under the same guarded write', async () => {
  manyOrNone.mockResolvedValue([{ ...market, scheduledClose: market.close }])
  const start = Date.now() + 3600000,
    close = start + 14400000
  await pollFundedEntrants(
    pg,
    'pga',
    response({ kind: 'scheduled', start, close, resumptionTime: start }),
    '',
    () => true
  )
  expect(updateSportsScore).toHaveBeenCalledWith(
    pg,
    'native',
    expect.objectContaining({
      sportsStartTimestamp: new Date(start).toISOString(),
      sportsScheduledCloseTime: close,
      sportsResumptionTime: start,
    }),
    expect.objectContaining({ rescheduledClose: close })
  )
})

it('resolves N/A a day after close without a usable result, but never after a payout or before a rescheduled close', () => {
  const day = 86_400_000
  const closed = {
    firstPaid: null,
    close: 1_000_000_000_000,
    scheduledClose: null,
    entrantIds: [3, 5],
  }
  const at = closed.close + day
  expect(unresolvedTooLong('atp', closed, undefined, at - 1)).toBe(false)
  expect(unresolvedTooLong('atp', closed, undefined, at)).toBe(true)
  // Still in progress (a suspended match, a delayed golf finish): three days.
  expect(unresolvedTooLong('atp', closed, { kind: 'live' }, at)).toBe(false)
  expect(
    unresolvedTooLong('atp', closed, { kind: 'live' }, closed.close + 3 * day)
  ).toBe(true)
  // A reschedule after trading closed is remembered in the scheduled close.
  expect(
    unresolvedTooLong(
      'atp',
      { ...closed, scheduledClose: closed.close + day },
      undefined,
      at
    )
  ).toBe(false)
  expect(unresolvedTooLong('atp', closed, { kind: 'winner', id: 9 }, at)).toBe(
    true
  )
  expect(unresolvedTooLong('atp', closed, { kind: 'winner', id: 5 }, at)).toBe(
    false
  )
  expect(unresolvedTooLong('atp', closed, { kind: 'cancel' }, at)).toBe(false)
  expect(
    unresolvedTooLong(
      'atp',
      closed,
      { kind: 'scheduled', start: at, close: at + 3_600_000 },
      at
    )
  ).toBe(false)
  expect(
    unresolvedTooLong(
      'atp',
      { ...closed, firstPaid: closed.close },
      undefined,
      at
    )
  ).toBe(false)
})

it('writes the N/A observation for a funded event that never reports a result', async () => {
  const stale = { ...market, close: Date.now() - 86_400_001 }
  manyOrNone.mockResolvedValue([stale])
  await pollFundedEntrants(
    pg,
    'pga',
    jest.fn(async () => new Map()),
    '',
    () => true
  )
  expect(updateSportsScore).toHaveBeenCalledWith(
    pg,
    'native',
    expect.objectContaining({
      sportsLiveStatus: 'CANCELLED',
      sportsOfficialWinner: { kind: 'cancel' },
      sportsFinalObservation: expect.objectContaining({
        sportsLiveStatus: 'CANCELLED',
      }),
    }),
    expect.objectContaining({ closeOnFinal: { closeTime: stale.close } })
  )
})

const series = {
  ...market,
  id: 'series',
  eventId: 'bdl:dota:1131031',
  parentId: 228956,
  competition: 'dota-2026',
  nativeIds: ['navi', 'onewin'],
  // Funded away first: Natus Vincere (21) away, 1w Team (31) home.
  entrantIds: [21, 31],
  awayId: '21',
  homeId: '31',
}
const liveRead = (won: [number, number], game: number | null) => async () =>
  new Map([[series.eventId, { kind: 'live', series: { won, game } } as const]])
it('shows a live esports series as games won per side and the game in play, and pushes it to open pages', async () => {
  manyOrNone.mockResolvedValue([series])
  jest.mocked(updateSportsScore).mockResolvedValue(true)
  await pollFundedEntrants(pg, 'dota', liveRead([1, 0], 2), '', () => true)
  const live = {
    sportsLiveStatus: 'IN_PLAY',
    sportsAwayScore: 1,
    sportsHomeScore: 0,
    sportsLivePeriod: 2,
  }
  expect(updateSportsScore).toHaveBeenCalledWith(
    pg,
    'series',
    expect.objectContaining(live),
    expect.not.objectContaining({ closeOnFinal: expect.anything() })
  )
  // Read time is not a provider time, so the card's "Provider update" stays empty.
  expect(jest.mocked(updateSportsScore).mock.calls[0][2]).not.toHaveProperty(
    'sportsScoreUpdatedTime'
  )
  expect(publishSportsLiveScore).toHaveBeenCalledWith(
    'series',
    expect.objectContaining(live)
  )
})
it('pushes nothing when the live write is refused, and nothing for other sports', async () => {
  manyOrNone.mockResolvedValue([series])
  jest.mocked(updateSportsScore).mockResolvedValue(false)
  await pollFundedEntrants(pg, 'dota', liveRead([1, 1], 3), '', () => true)
  jest.mocked(updateSportsScore).mockResolvedValue(true)
  await pollFundedEntrants(pg, 'atp', liveRead([1, 1], 3), '', () => true)
  expect(publishSportsLiveScore).not.toHaveBeenCalled()
  // Tennis keeps its plain live write.
  expect(jest.mocked(updateSportsScore).mock.calls[1][2]).not.toHaveProperty(
    'sportsLivePeriod'
  )
})
it('pushes after every series is read, so a slow push never delays another final', async () => {
  const other = {
    ...series,
    id: 'other',
    eventId: 'bdl:dota:1131032',
    parentId: 228957,
  }
  manyOrNone.mockResolvedValue([series, other])
  jest.mocked(updateSportsScore).mockResolvedValue(true)
  await pollFundedEntrants(
    pg,
    'dota',
    async (funded) =>
      new Map<string, EntrantObservation>(
        funded[0].eventId === series.eventId
          ? [
              [
                series.eventId,
                { kind: 'live', series: { won: [1, 0], game: 2 } },
              ],
            ]
          : [[other.eventId, { kind: 'winner', id: 31, score: '2–0' }]]
      ),
    '',
    () => true
  )
  const writes = jest.mocked(updateSportsScore).mock.invocationCallOrder
  const [push] = jest.mocked(publishSportsLiveScore).mock.invocationCallOrder
  expect(writes).toHaveLength(2)
  expect(Math.max(...writes)).toBeLessThan(push)
})
it('sends the pushes together and returns the cursor without waiting for them', async () => {
  const other = { ...series, id: 'other', eventId: 'bdl:dota:1131032' }
  const live = { kind: 'live', series: { won: [1, 0], game: 2 } } as const
  manyOrNone.mockResolvedValue([series, other])
  jest.mocked(updateSportsScore).mockResolvedValue(true)
  const pending: (() => void)[] = []
  const slow = () => new Promise<void>((resolve) => pending.push(resolve))
  jest
    .mocked(publishSportsLiveScore)
    .mockImplementationOnce(slow)
    .mockImplementationOnce(slow)
  await pollFundedEntrants(
    pg,
    'dota',
    async () =>
      new Map<string, EntrantObservation>([
        [series.eventId, live],
        [other.eventId, live],
      ]),
    '',
    () => true
  )
  // The watch has finished while both pushes are still in flight.
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(2)
  expect(pending).toHaveLength(2)
  pending.forEach((resolve) => resolve())
})
it('leaves the final write as settlement matches it, after live scores were shown', async () => {
  manyOrNone.mockResolvedValue([series])
  jest.mocked(updateSportsScore).mockResolvedValue(true)
  await pollFundedEntrants(pg, 'dota', liveRead([1, 1], 3), '', () => true)
  const winner = { kind: 'winner', id: 31, score: '2–1' } as const
  await pollFundedEntrants(
    pg,
    'dota',
    async () => new Map([[series.eventId, winner]]),
    '',
    () => true
  )
  const [[, , livePatch], [, , finalPatch]] =
    jest.mocked(updateSportsScore).mock.calls
  expect(finalPatch).toEqual({
    sportsHomeScore: null,
    sportsAwayScore: null,
    sportsLiveMinute: null,
    sportsLiveStatus: 'FINISHED',
    sportsLiveUpdatedTime: expect.any(Number),
    sportsOfficialWinner: winner,
    sportsFinalObservation: expect.objectContaining({
      sportsHomeScore: null,
      sportsAwayScore: null,
      sportsOfficialWinner: winner,
    }),
  })
  // The market after funding, the live write and the final write, checked
  // as settle-nba-game's initialResult checks it before paying.
  const observation = finalPatch.sportsFinalObservation as Record<
    string,
    unknown
  >
  const funding = omit(observation, Object.keys(finalPatch))
  const stored = { ...funding, ...livePatch, ...finalPatch }
  expect(isMatch(stored, observation)).toBe(true)
  // A games-won score left on the market would block the payout.
  expect(isMatch({ ...stored, sportsHomeScore: 2 }, observation)).toBe(false)
  expect(publishSportsLiveScore).toHaveBeenCalledTimes(1)
  // A later check after payout carries no display fields either.
  manyOrNone.mockResolvedValue([{ ...series, firstPaid: Date.now() - 60000 }])
  await pollFundedEntrants(
    pg,
    'dota',
    async () => new Map([[series.eventId, winner]]),
    '',
    () => true
  )
  const checked = jest.mocked(recordNbaResultCheck).mock.calls[0][3]
  expect(checked).toMatchObject({
    sportsHomeScore: null,
    sportsAwayScore: null,
  })
  expect(checked).not.toHaveProperty('sportsLivePeriod')
  expect(checked).not.toHaveProperty('sportsScoreUpdatedTime')
})
it('maps games won to home and away by stored team ID, and shows nothing it cannot place', () => {
  const live = { won: [2, 1], game: null } as const
  expect(esportsLiveDisplay(series, live)).toEqual({
    sportsAwayScore: 2,
    sportsHomeScore: 1,
    sportsLivePeriod: null,
  })
  expect(
    esportsLiveDisplay({ ...series, homeId: '21', awayId: '31' }, live)
  ).toMatchObject({ sportsHomeScore: 2, sportsAwayScore: 1 })
  const cleared = { sportsLivePeriod: null }
  for (const m of [
    { ...series, homeId: null },
    { ...series, homeId: '99' },
    { ...series, homeId: '21' },
    { ...series, entrantIds: [21, 31, null], nativeIds: ['a', 'b', 'c'] },
  ])
    expect(esportsLiveDisplay(m, live)).toEqual(cleared)
  expect(esportsLiveDisplay(series, undefined)).toEqual(cleared)
})
