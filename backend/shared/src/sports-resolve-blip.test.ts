// football-data.org timeouts and 5xx answers (the message format thrown by
// shared/sports-markets.ts) are provider blips: a digest WARNING until the
// third failing run in a row. Anything else emails at once.
jest.mock('shared/sports-markets', () => ({
  TOURNAMENT_CONFIGS: [
    {
      footballDataCode: 'WC',
      manifoldSportsUserId: { dev: 'dev-user', prod: 'prod-user' },
    },
  ],
  resolveTournamentMarkets: jest.fn(),
}))

import { resolveSportsMarkets } from 'scheduler/jobs/sports-resolve'
import { log } from 'shared/monitoring/log'
import { resolveTournamentMarkets } from 'shared/sports-markets'

let warn: jest.SpyInstance
let error: jest.SpyInstance
beforeEach(() => {
  process.env.FOOTBALL_DATA_API_KEY = 'key'
  jest.spyOn(log, 'info').mockImplementation(() => undefined)
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  warn = jest.spyOn(log, 'warn').mockImplementation(() => undefined)
  error = jest.spyOn(log, 'error').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

it('WARNs on a 5xx answer and ERRORs on the third failing run in a row', async () => {
  jest
    .mocked(resolveTournamentMarkets)
    .mockRejectedValue(
      new Error(
        'football-data.org /competitions/WC/matches → 503 Service Unavailable'
      )
    )
  await resolveSportsMarkets()
  await resolveSportsMarkets()
  expect(warn).toHaveBeenCalledTimes(2)
  expect(error).not.toHaveBeenCalled()
  await resolveSportsMarkets()
  expect(error).toHaveBeenCalledTimes(1)
  // A good run ends the streak.
  jest
    .mocked(resolveTournamentMarkets)
    .mockResolvedValue({ resolved: 0, skipped: 0, errors: 0, log: [] })
  await resolveSportsMarkets()
})

it('emails any other error at once', async () => {
  jest
    .mocked(resolveTournamentMarkets)
    .mockRejectedValue(
      new Error('football-data.org /competitions/WC/matches → 403 Forbidden')
    )
  await resolveSportsMarkets()
  expect(error).toHaveBeenCalledTimes(1)
  expect(warn).not.toHaveBeenCalled()
})
