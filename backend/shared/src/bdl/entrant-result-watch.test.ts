import { pollFundedEntrants, unresolvedTooLong } from './entrant-result-watch'
import { updateSportsScore } from '../update-sports-score'
import { recordNbaResultCheck } from './nba-result-watch'
import type { EntrantObservation } from './entrant-markets'
import type { SupabaseDirectClient } from '../supabase/init'
import { BdlEntitlementError, BdlServerError } from '../balldontlie-client'
import { log as monitoringLog } from '../monitoring/log'
import { readUfcResults } from './ufc-winners'
jest.mock('../update-sports-score', () => ({ updateSportsScore: jest.fn() }))
jest.mock('../utils', () => ({ log: { error: jest.fn() } }))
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

it('counts a failed UFC results read once, and emails a refused key at once (Codex #12, #14)', async () => {
  const warn = jest.spyOn(monitoringLog, 'warn')
  const error = jest.spyOn(monitoringLog, 'error')
  const lines = (spy: jest.SpyInstance) =>
    spy.mock.calls.map((c) => String(c[0]))
  manyOrNone.mockResolvedValue([
    { ...market, id: 'ufc', eventId: 'bdl:mma:88:1-2', parentId: 88 },
  ])
  const down = {
    get: async () => {
      throw new BdlServerError(503)
    },
    getAll: async () => [],
  }
  await pollFundedEntrants(
    pg,
    'mma',
    (group) => readUfcResults(down as never, group as never),
    '',
    () => true
  )
  // One line, the watch's: the card reader counts nothing for a results read.
  expect(lines(warn)).toEqual([
    expect.stringMatching(
      /^\[sports-bdl\] participant results unavailable for mma 2026-88: .*HTTP 503/
    ),
  ])
  expect(error).not.toHaveBeenCalled()

  manyOrNone.mockResolvedValue([{ ...market, id: 'pga', parentId: 43 }])
  await pollFundedEntrants(
    pg,
    'pga',
    async () => {
      throw new BdlEntitlementError()
    },
    '',
    () => true
  )
  expect(lines(error)).toEqual([
    expect.stringMatching(
      /participant results unavailable for pga 2026-calendar: .*HTTP 401.*\(1 failure\)$/
    ),
  ])
  warn.mockRestore()
  error.mockRestore()
})
