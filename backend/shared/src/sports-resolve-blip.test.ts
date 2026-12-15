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

it('emails each finished market that fails to settle, and a run with one is not clean', async () => {
  jest.mocked(resolveTournamentMarkets).mockResolvedValue({
    resolved: 1,
    skipped: 0,
    errors: 2,
    log: [
      {
        contractId: 'm1',
        question: 'A vs B',
        result: 'A',
        status: 'resolved',
      },
      {
        contractId: 'm2',
        question: 'C vs D',
        result: 'could not serialize access',
        status: 'error',
      },
      {
        contractId: 'm3',
        question: 'E vs F',
        result: 'No answer matching "Draw"',
        status: 'error',
      },
    ],
  })
  await resolveSportsMarkets()
  expect(error.mock.calls.map((c) => String(c[0]))).toEqual([
    expect.stringMatching(
      /^\[sports-resolve\] WC: m2 \("C vs D"\) finished but didn't settle: could not serialize access \(/
    ),
    expect.stringMatching(
      /^\[sports-resolve\] WC: m3 \("E vs F"\) finished but didn't settle: No answer matching "Draw" \(/
    ),
  ])
  expect(error.mock.calls[0][1]).toMatchObject({ contractId: 'm2' })
})

it('keeps a provider streak going through a run with a settlement error', async () => {
  const blip = new Error(
    'football-data.org /competitions/WC/matches → 502 Bad Gateway'
  )
  jest.mocked(resolveTournamentMarkets).mockRejectedValueOnce(blip)
  await resolveSportsMarkets()
  jest.mocked(resolveTournamentMarkets).mockResolvedValueOnce({
    resolved: 0,
    skipped: 0,
    errors: 1,
    log: [
      {
        contractId: 'm9',
        question: 'G vs H',
        result: 'deadlock detected',
        status: 'error',
      },
    ],
  })
  await resolveSportsMarkets()
  jest.mocked(resolveTournamentMarkets).mockRejectedValueOnce(blip)
  await resolveSportsMarkets()
  expect(
    error.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('502'))
  ).toEqual([])
  jest.mocked(resolveTournamentMarkets).mockRejectedValueOnce(blip)
  await resolveSportsMarkets()
  // The third provider failure of the streak: the unclean run didn't end it.
  expect(
    error.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('502'))
  ).toHaveLength(1)
})
