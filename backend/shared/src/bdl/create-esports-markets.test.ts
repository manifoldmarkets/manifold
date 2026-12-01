import type { User } from 'common/user'
import {
  createEsportsMarkets,
  runEsportsLeague,
} from './create-esports-markets'
import { readLeagueAutomation } from './league-automation'
import { fundEntrantOffer } from './fund-entrant-offer'
import { readEsportsSlate } from './esports-winners'
import { createBdlClient } from '../balldontlie-client'
import { readEsportsSeries } from 'common/bdl/esports-series'
import { sportsCreator } from '../odds-markets'
jest.mock('./league-automation', () => ({ readLeagueAutomation: jest.fn() }))
jest.mock('./fund-entrant-offer', () => ({ fundEntrantOffer: jest.fn() }))
jest.mock('./esports-winners', () => ({
  ...jest.requireActual('./esports-winners'),
  readEsportsSlate: jest.fn(),
}))
jest.mock('../balldontlie-client', () => ({
  createBdlClient: jest.fn(() => ({})),
}))
jest.mock('../odds-markets', () => ({ sportsCreator: jest.fn() }))
jest.mock('../supabase/init', () => ({
  createSupabaseDirectClient: () => ({}),
}))
jest.mock('../utils', () => ({
  isProd: () => false,
  log: { error: jest.fn() },
}))
const clock = Date.parse('2026-10-26T12:00:00Z')
const original = {
  enabled: process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED,
  key: process.env.BALLDONTLIE_API_KEY,
  fixture: process.env.BDL_FIXTURE_DIR,
}
const cs = {
  scope: 'cs',
  enabled: true,
  cap: null,
  baseAnte: 100,
  kickoffKeepAmount: null,
  esportsTournaments: ['PGL'],
}
beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(Date, 'now').mockReturnValue(clock)
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
  process.env.BALLDONTLIE_API_KEY = 'offline-transport'
  delete process.env.BDL_FIXTURE_DIR
})
afterEach(() => {
  jest.restoreAllMocks()
  for (const [k, v] of Object.entries({
    NEXT_PUBLIC_SPORTS_BDL_ENABLED: original.enabled,
    BALLDONTLIE_API_KEY: original.key,
    BDL_FIXTURE_DIR: original.fixture,
  })) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})
it('does not instantiate a provider client or read the owner when the master or league is disabled', async () => {
  for (const key of ['false', 'true']) {
    process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = key
    jest
      .mocked(readLeagueAutomation)
      .mockResolvedValue([{ ...cs, enabled: false }])
    await createEsportsMarkets()
  }
  expect(createBdlClient).not.toHaveBeenCalled()
  expect(sportsCreator).not.toHaveBeenCalled()
})
it('uses the current family list under the funding lock and the existing neutral native offer', async () => {
  const scheduled = readEsportsSeries(
    'cs',
    {
      id: 18041472,
      tournament: { id: 18615, name: 'PGL Masters Bucharest 2026', tier: 's' },
      team1: { id: 768, name: 'Liquid' },
      team2: { id: 5556, name: 'Legacy' },
      start_time: '2026-10-26T14:10:00Z',
      status: 'upcoming',
      status_state: 'scheduled',
      best_of: 3,
    },
    clock
  )!
  jest.mocked(readLeagueAutomation).mockResolvedValue([cs])
  jest.mocked(readEsportsSlate).mockResolvedValue([scheduled])
  const admitted: boolean[] = []
  jest
    .mocked(fundEntrantOffer)
    .mockImplementation(async (_pg, _offer, _creator, _now, admit) => {
      const tx = {} as Parameters<NonNullable<typeof admit>>[0]
      admitted.push(await admit!(tx))
      jest
        .mocked(readLeagueAutomation)
        .mockResolvedValue([{ ...cs, esportsTournaments: [] }])
      admitted.push(await admit!(tx))
      return { status: 'skipped', reason: 'Settings changed' }
    })
  await createEsportsMarkets()
  expect(admitted).toEqual([true, false])
  expect(fundEntrantOffer).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      eventId: 'bdl:cs:18041472',
      line: {
        source: 'none',
        bookCount: 0,
        vendors: [],
        sampledTime: clock,
        probs: [0.5, 0.5],
      },
    }),
    undefined,
    expect.any(Function),
    expect.any(Function),
    { manual: undefined, preview: undefined }
  )
})
it('previews a switched-off title through the same slate and funding, and only the job honours the switch', async () => {
  const scheduled = readEsportsSeries(
    'cs',
    {
      id: 18041472,
      tournament: { id: 18615, name: 'PGL Masters Bucharest 2026', tier: 's' },
      team1: { id: 768, name: 'Liquid' },
      team2: { id: 5556, name: 'Legacy' },
      start_time: '2026-10-26T14:10:00Z',
      status: 'upcoming',
      status_state: 'scheduled',
      best_of: 3,
    },
    clock
  )!
  jest
    .mocked(readLeagueAutomation)
    .mockResolvedValue([{ ...cs, enabled: false }])
  jest.mocked(readEsportsSlate).mockResolvedValue([scheduled])
  const admitted: boolean[] = []
  jest
    .mocked(fundEntrantOffer)
    .mockImplementation(async (_pg, _offer, _creator, _now, admit) => {
      admitted.push(
        await admit!({} as Parameters<NonNullable<typeof admit>>[0])
      )
      return { status: 'dry-run', ante: 100 }
    })
  const pg = {} as Parameters<typeof runEsportsLeague>[0]
  const owner = async () => ({ id: 'house' } as User)
  const rows = await runEsportsLeague(
    pg,
    'cs',
    ['PGL'],
    { manual: true, dryRun: true, role: 'api' },
    owner
  )
  expect(rows).toEqual([
    {
      eventId: 'bdl:cs:18041472',
      question: expect.stringContaining('Liquid vs. Legacy'),
      status: 'dry-run',
      reason: null,
      startTime: Date.parse('2026-10-26T14:10:00Z'),
      ante: 100,
    },
  ])
  expect(jest.mocked(fundEntrantOffer).mock.calls[0][5]).toEqual({
    manual: true,
    preview: { plannedAnte: 0 },
  })
  const client = jest.mocked(createBdlClient).mock.calls[0][0]!
  expect(client.role).toBe('api')
  expect(await client.isLeagueEnabled!('cs')).toBe(true)
  // The hourly path for the same title refuses while it is off.
  await runEsportsLeague(pg, 'cs', ['PGL'], {}, owner)
  const scheduler = jest.mocked(createBdlClient).mock.calls[1][0]!
  expect(scheduler.role).toBe('dev')
  expect(await scheduler.isLeagueEnabled!('cs')).toBe(false)
  expect(admitted).toEqual([true, false])
  // An empty family list reads nothing and says why.
  jest.mocked(createBdlClient).mockClear()
  expect(
    await runEsportsLeague(pg, 'cs', [], { manual: true, dryRun: true }, owner)
  ).toEqual([
    expect.objectContaining({
      status: 'skipped',
      reason: 'no eligible tournament families',
    }),
  ])
  expect(createBdlClient).not.toHaveBeenCalled()
})
