import { createScheduledEntrantMarkets } from './entrant-scheduler'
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
    .mockResolvedValue({ status: 'created', contractId: 'c' })
  expect(await createScheduledEntrantMarkets()).toEqual({
    created: 2,
    skipped: 0,
    errors: 1,
  })
  expect(fundEntrantOffer).toHaveBeenCalledTimes(2)
  expect(readUfcOffers).not.toHaveBeenCalled()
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
