import type { User } from 'common/user'
import { createBdlClient } from '../balldontlie-client'
import {
  createScheduledEntrantMarkets,
  runParticipantLeague,
} from './entrant-scheduler'
import { readAtpOffers } from './atp-winners'
import { readPgaOffers } from './pga-winners'
import { readUfcOffers } from './ufc-winners'
import { readLeagueAutomation } from './league-automation'
import { fundEntrantOffer } from './fund-entrant-offer'
import type { EntrantOffer } from './entrant-markets'

// Written when the BALLDONTLIE code was off unless switched on. Tests that
// need it on set NEXT_PUBLIC_SPORTS_BDL_ENABLED to 'true' themselves.
beforeEach(() => {
  if (process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED === undefined)
    process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
})
jest.mock('./atp-winners', () => ({ readAtpOffers: jest.fn() }))
jest.mock('./pga-winners', () => ({ readPgaOffers: jest.fn() }))
jest.mock('./ufc-winners', () => ({ readUfcOffers: jest.fn() }))
jest.mock('./league-automation', () => ({ readLeagueAutomation: jest.fn() }))
jest.mock('./fund-entrant-offer', () => ({ fundEntrantOffer: jest.fn() }))
jest.mock('../balldontlie-client', () => ({
  bdlClock: jest.fn(),
  createBdlClient: jest.fn(),
}))
jest.mock('../supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => ({})),
}))
jest.mock('../odds-markets', () => ({
  sportsCreator: jest.fn(async () => ({ id: 'house' })),
}))
jest.mock('../utils', () => ({
  isProd: () => false,
  log: { error: jest.fn() },
}))
const old = process.env
beforeEach(() => {
  jest.clearAllMocks()
  process.env = { ...old, NEXT_PUBLIC_SPORTS_BDL_ENABLED: 'true' }
  delete process.env.BDL_FIXTURE_DIR
})
afterEach(() => {
  process.env = old
})
it('discovers every eligible winner automatically, isolates a failed league, and never reads a switched-off card', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue(
    ['atp', 'pga', 'mma'].map((scope) => ({
      scope,
      enabled: scope !== 'mma',
      baseAnte: 100,
      cap: null,
      kickoffKeepAmount: null,
    }))
  )
  jest.mocked(readAtpOffers).mockRejectedValue(new Error('feed unavailable'))
  jest
    .mocked(readPgaOffers)
    .mockResolvedValue([
      { eventId: 'bdl:pga:6904' },
      { eventId: 'bdl:pga:7' },
    ] as EntrantOffer[])
  jest
    .mocked(fundEntrantOffer)
    .mockResolvedValue({ status: 'created', contractId: 'c', ante: 100 })
  expect(await createScheduledEntrantMarkets()).toEqual({
    created: 2,
    skipped: 0,
    errors: 1,
  })
  expect(fundEntrantOffer).toHaveBeenCalledTimes(2)
  expect(readUfcOffers).not.toHaveBeenCalled()
  // The hourly job funds for real, against the switch, on its own budget.
  for (const call of jest.mocked(fundEntrantOffer).mock.calls)
    expect(call[5]).toEqual({ manual: undefined, preview: undefined })
  const clients = jest.mocked(createBdlClient).mock.calls.map((c) => c[0]!)
  expect(clients.map((c) => c.role)).toEqual(['dev', 'dev'])
  jest.mocked(readLeagueAutomation).mockResolvedValue([
    {
      scope: 'pga',
      enabled: false,
      baseAnte: 100,
      cap: null,
      kickoffKeepAmount: null,
    },
  ])
  expect(await clients[1].isLeagueEnabled!('pga')).toBe(false)
})
it('turning off master suppresses all provider and database work', async () => {
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
  expect(await createScheduledEntrantMarkets()).toEqual({
    created: 0,
    skipped: 0,
    errors: 0,
  })
  expect(readLeagueAutomation).not.toHaveBeenCalled()
})
it('never reads or funds a switched-off league in the hourly job', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue(
    ['atp', 'pga', 'mma'].map((scope) => ({
      scope,
      enabled: false,
      baseAnte: 100,
      cap: null,
      kickoffKeepAmount: null,
    }))
  )
  expect(await createScheduledEntrantMarkets()).toEqual({
    created: 0,
    skipped: 0,
    errors: 0,
  })
  expect(createBdlClient).not.toHaveBeenCalled()
  expect(readPgaOffers).not.toHaveBeenCalled()
  expect(fundEntrantOffer).not.toHaveBeenCalled()
})
it('previews a switched-off league through the same reader and funding, counting earlier antes against the caps', async () => {
  const offers = [
    { eventId: 'bdl:pga:6904', question: 'Open', start: 1, line: {} },
    { eventId: 'bdl:pga:7', question: 'Classic', start: 2, line: {} },
  ] as EntrantOffer[]
  jest.mocked(readPgaOffers).mockResolvedValue(offers)
  jest
    .mocked(fundEntrantOffer)
    .mockResolvedValueOnce({ status: 'dry-run', ante: 250 })
    .mockResolvedValueOnce({
      status: 'skipped',
      reason: 'BDL creation budget: league-daily-cap',
      ante: 250,
      capped: true,
    })
  const rows = await runParticipantLeague(
    {} as Parameters<typeof runParticipantLeague>[0],
    'pga',
    { manual: true, dryRun: true, role: 'api' },
    async () => ({ id: 'house' } as User)
  )
  expect(rows).toEqual([
    {
      eventId: 'bdl:pga:6904',
      question: 'Open',
      status: 'dry-run',
      reason: null,
      startTime: 1,
      ante: 250,
    },
    {
      eventId: 'bdl:pga:7',
      question: 'Classic',
      status: 'skipped',
      reason: 'BDL creation budget: league-daily-cap',
      startTime: 2,
      ante: 250,
      capped: true,
    },
  ])
  const options = jest.mocked(fundEntrantOffer).mock.calls.map((c) => c[5])
  expect(options).toEqual([
    { manual: true, preview: { plannedAnte: 0 } },
    { manual: true, preview: { plannedAnte: 250 } },
  ])
  // A preview of a league that is off may still ask the provider, on the API budget.
  const client = jest.mocked(createBdlClient).mock.calls[0][0]!
  expect(client.role).toBe('api')
  expect(await client.isLeagueEnabled!('pga')).toBe(true)
  expect(await client.isLeagueEnabled!('atp')).toBe(false)
  expect(readLeagueAutomation).not.toHaveBeenCalled()
})
it('creates only the selected events and reports a selected event the provider no longer lists', async () => {
  jest.mocked(readUfcOffers).mockResolvedValue([
    { eventId: 'bdl:mma:1:2-3', question: 'A vs B', start: 5 },
    { eventId: 'bdl:mma:4:5-6', question: 'C vs D', start: 6 },
  ] as EntrantOffer[])
  jest
    .mocked(fundEntrantOffer)
    .mockResolvedValue({ status: 'created', contractId: 'c1', ante: 100 })
  const rows = await runParticipantLeague(
    {} as Parameters<typeof runParticipantLeague>[0],
    'mma',
    { manual: true, keys: ['bdl:mma:1:2-3', 'bdl:mma:9:1-2'], maxAnte: 100 },
    async () => ({ id: 'house' } as User)
  )
  expect(rows).toEqual([
    expect.objectContaining({
      eventId: 'bdl:mma:9:1-2',
      status: 'skipped',
      reason: 'selected event missing from current slate',
    }),
    expect.objectContaining({
      eventId: 'bdl:mma:1:2-3',
      status: 'created',
      contractId: 'c1',
      ante: 100,
    }),
  ])
  expect(fundEntrantOffer).toHaveBeenCalledTimes(1)
  expect(jest.mocked(fundEntrantOffer).mock.calls[0][5]).toEqual({
    manual: true,
    preview: undefined,
    maxAnte: 100,
  })
  await expect(
    runParticipantLeague(
      {} as Parameters<typeof runParticipantLeague>[0],
      'mma',
      { manual: true }
    )
  ).rejects.toThrow('only selected')
})
it('stops the whole hourly job when the master switch goes off mid-slate', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue(
    ['atp', 'pga', 'mma'].map((scope) => ({
      scope,
      enabled: true,
      baseAnte: 100,
      cap: null,
      kickoffKeepAmount: null,
    }))
  )
  jest
    .mocked(readAtpOffers)
    .mockResolvedValue([
      { eventId: 'bdl:atp:1:2-3' },
      { eventId: 'bdl:atp:4:5-6' },
    ] as EntrantOffer[])
  jest.mocked(fundEntrantOffer).mockImplementation(async () => {
    process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
    return { status: 'created', contractId: 'c', ante: 100 }
  })
  expect(await createScheduledEntrantMarkets()).toEqual({
    created: 1,
    skipped: 0,
    errors: 0,
  })
  expect(fundEntrantOffer).toHaveBeenCalledTimes(1)
  expect(readPgaOffers).not.toHaveBeenCalled()
  expect(readUfcOffers).not.toHaveBeenCalled()
})
