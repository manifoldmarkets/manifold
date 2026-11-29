import { createScheduledEntrantMarkets } from './entrant-scheduler'
import { readAtpOffers } from './atp-winners'
import { readLeagueAutomation } from './league-automation'
import { fundEntrantOffer } from './fund-entrant-offer'
import type { EntrantOffer } from './entrant-markets'
jest.mock('./atp-winners', () => ({ readAtpOffers: jest.fn() }))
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
const control = (enabled: boolean) => ({
  scope: 'atp',
  enabled,
  baseAnte: 100,
  cap: null,
})
it('automatically funds each eligible ATP match even after a separate offer fails', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue([control(true)])
  jest
    .mocked(readAtpOffers)
    .mockResolvedValue([
      { eventId: 'bdl:atp:984:2-5' },
      { eventId: 'bdl:atp:985:7-9' },
      { eventId: 'bdl:atp:986:9-14' },
    ] as EntrantOffer[])
  jest
    .mocked(fundEntrantOffer)
    .mockRejectedValueOnce(new Error('issue unavailable'))
    .mockResolvedValue({ status: 'created', contractId: 'c' })
  expect(await createScheduledEntrantMarkets()).toEqual({
    created: 2,
    skipped: 0,
    errors: 1,
  })
  expect(readLeagueAutomation).toHaveBeenCalledWith(expect.anything(), ['atp'])
  expect(fundEntrantOffer).toHaveBeenCalledTimes(3)
})
it('does not read prices or issue a market when the ATP league switch is off', async () => {
  jest.mocked(readLeagueAutomation).mockResolvedValue([control(false)])
  expect(await createScheduledEntrantMarkets()).toEqual({
    created: 0,
    skipped: 0,
    errors: 0,
  })
  expect(readAtpOffers).not.toHaveBeenCalled()
  expect(fundEntrantOffer).not.toHaveBeenCalled()
})
it('turning off master suppresses all provider and database work', async () => {
  delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  expect(await createScheduledEntrantMarkets()).toEqual({
    created: 0,
    skipped: 0,
    errors: 0,
  })
  expect(readLeagueAutomation).not.toHaveBeenCalled()
})
