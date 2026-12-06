import { CPMMMultiContract } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { sportsCreator } from '../odds-markets'
import { resolveMarketHelper } from '../resolve-market-helpers'
import type {
  SupabaseDirectClient,
  SupabaseTransaction,
} from '../supabase/init'
import { getContract, log } from '../utils'
import { log as monitoringLog } from '../monitoring/log'
import {
  settleMajorGame,
  settleNbaGame,
  settlePendingNbaGames,
} from './settle-nba-game'

jest.mock('../odds-markets', () => ({ sportsCreator: jest.fn() }))
jest.mock('../resolve-market-helpers', () => ({
  resolveMarketHelper: jest.fn(),
}))
jest.mock('../utils', () => ({
  getContract: jest.fn(),
  log: { error: jest.fn(), warn: jest.fn() },
}))
const id = 'sixers-bucks'
const phase = 'Regular Season (BDL)'
const competition = 'nba-regular-2026-27'
const receipt = Date.parse('2026-11-21T20:46:05.674Z')
const facts = {
  sportsProvider: 'bdl',
  sportsLeagueKey: 'nba',
  sportsMarketType: 'moneyline',
  sportsStartKnown: true,
  sportsLiveStatus: 'FINISHED',
  sportsEventId: 'bdl:nba:21718156',
  sportsCompetitionId: competition,
  sportsStartTimestamp: '2026-11-21T18:00:00.000Z',
  sportsHomeTeamId: '23',
  sportsAwayTeamId: '17',
  sportsHomeTeam: 'Philadelphia 76ers',
  sportsAwayTeam: 'Milwaukee Bucks',
  sportsHomeScore: 132,
  sportsAwayScore: 129,
  sportsLiveUpdatedTime: receipt,
}
const away = {
  id: 'bucks-share',
  index: 0,
  text: facts.sportsAwayTeam,
  contractId: id,
}
const home = {
  id: 'sixers-share',
  index: 1,
  text: facts.sportsHomeTeam,
  contractId: id,
}
const original = {
  ...facts,
  sportsFinalObservation: facts,
  sportsFundedAnswerIds: [away.id, home.id],
  sportsEntrantIds: [17, 23],
  id,
  creatorId: MANIFOLD_SPORTS_USER_IDS[0],
  sportsProvider: 'bdl',
  sportsLeagueKey: 'nba',
  sportsStartKnown: true,
  sportsMarketType: 'moneyline',
  token: 'MANA',
  visibility: 'public',
  isResolved: false,
  closeTime: receipt - 1,
  sportsLiveStatus: 'FINISHED',
  mechanism: 'cpmm-multi-2',
  outcomeType: 'MULTIPLE_CHOICE',
  shouldAnswersSumToOne: true,
  addAnswersMode: 'DISABLED',
  answers: [away, home],
}
const fixture = (fields: Record<string, unknown> = {}) =>
  ({ ...original, ...fields } as unknown as CPMMMultiContract)
const oneOrNone = jest.fn()
const manyOrNone = jest.fn()
const pg = { manyOrNone } as unknown as SupabaseDirectClient
const tx = { oneOrNone } as unknown as SupabaseTransaction
const master = process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
let current: CPMMMultiContract
let paid: string[]
beforeEach(() => {
  jest.resetAllMocks()
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
  jest.spyOn(Date, 'now').mockReturnValue(receipt + 60_000)
  paid = []
  current = fixture()
  jest.mocked(getContract).mockResolvedValue(current)
  jest
    .mocked(sportsCreator)
    .mockResolvedValue({ id: original.creatorId } as Awaited<
      ReturnType<typeof sportsCreator>
    >)
  jest
    .mocked(resolveMarketHelper)
    .mockImplementation(
      async (_market, _user, _creator, args, _stage, guard) => {
        if (!guard) throw new Error('no transaction guard')
        await guard(current, tx)
        expect(args.resolutions).toEqual(
          args.outcome === 'CANCEL'
            ? undefined
            : args.outcome === 'CHOOSE_MULTIPLE'
            ? { [home.id]: 50, [away.id]: 50 }
            : { [args.outcome]: 100 }
        )
        paid.push(args.outcome)
        return { contract: current, userUpdates: [] }
      }
    )
})
afterEach(() => {
  jest.restoreAllMocks()
  if (master === undefined) delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
  else process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = master
})
it('pays the funded Philadelphia answer from the stored final after restart', async () => {
  await settleNbaGame(pg, id)
  expect(paid).toEqual([home.id])
  expect(oneOrNone).toHaveBeenCalledWith(
    expect.stringContaining('contract_edits'),
    [id]
  )
})
it('pays an issued game even after the league stops creating or admin records attention', async () => {
  current = fixture({ sportsAttentionReason: 'Check fixture' })
  jest.mocked(getContract).mockResolvedValue(current)
  await settleNbaGame(pg, id)
  expect(paid).toEqual([home.id])
  expect(oneOrNone).toHaveBeenCalledWith(
    expect.stringContaining('contract_edits'),
    [id]
  )
})
it('refunds a provider cancellation with no score and no winner', async () => {
  const cancellation = {
    ...facts,
    sportsLiveStatus: 'CANCELLED',
    sportsHomeScore: null,
    sportsAwayScore: null,
  }
  current = fixture({ ...cancellation, sportsFinalObservation: cancellation })
  jest.mocked(getContract).mockResolvedValue(current)
  await settleNbaGame(pg, id)
  expect(paid).toEqual(['CANCEL'])
})
it('stops a payout when the master turns off after the precheck', async () => {
  jest
    .mocked(resolveMarketHelper)
    .mockImplementationOnce(
      async (_market, _user, _creator, _args, _stage, guard) => {
        process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'false'
        await guard!(current, tx)
        throw new Error('payout ran with master disabled')
      }
    )
  await expect(settleNbaGame(pg, id)).rejects.toThrow(/disabled$/)
  await settlePendingNbaGames(pg)
  expect(manyOrNone).not.toHaveBeenCalled()
})
it('keeps the funded winner if the verified scoreboard listed the teams in reverse', async () => {
  const swapped = {
    ...facts,
    sportsHomeTeamId: '17',
    sportsAwayTeamId: '23',
    sportsHomeTeam: away.text,
    sportsAwayTeam: home.text,
    sportsHomeScore: 129,
    sportsAwayScore: 132,
  }
  current = fixture({ ...swapped, sportsFinalObservation: swapped })
  jest.mocked(getContract).mockResolvedValue(current)
  await settleNbaGame(pg, id)
  expect(paid).toEqual([home.id])
})
const invalid = [
  [
    'old FINISHED without an ordinary final',
    { sportsFinalObservation: undefined },
  ],
  ['missing funded answer IDs', { sportsFundedAnswerIds: undefined }],
  ['incomplete provider IDs', { sportsEntrantIds: [17, null] }],
  ['wrong native order', { sportsEntrantIds: [23, 17] }],
  [
    'replacement answer with the same label',
    { answers: [away, { ...home, id: 'new-id' }] },
  ],
  [
    'swapped answer labels',
    {
      answers: [
        { ...away, text: home.text },
        { ...home, text: away.text },
      ],
    },
  ],
  ['renamed answer', { answers: [away, { ...home, text: 'New name' }] }],
  ['duplicate labels', { answers: [away, { ...home, text: away.text }] }],
  ['unresolved source disagreement', { sportsHomeScore: 127 }],
  ['different game', { sportsEventId: 'bdl:nba:2' }],
  [
    'earlier date from another phase',
    { sportsStartTimestamp: '2025-11-21T18:00:00Z' },
  ],
  ['native close exactly at receipt', { closeTime: receipt }],
  ['another creator', { creatorId: 'another' }],
  ['fixture', { sportsFixture: true }],
  ['paid market', { isResolved: true }],
  ['resolved answer', { answers: [away, { ...home, resolution: 'NO' }] }],
  ['independent choices', { shouldAnswersSumToOne: false }],
  [
    'tie',
    {
      sportsHomeScore: 129,
      sportsFinalObservation: { ...facts, sportsHomeScore: 129 },
    },
  ],
] as const
it.each(invalid)(
  'holds %s at the precheck and on the transaction read',
  async (_name, fields) => {
    current = fixture(fields)
    jest.mocked(getContract).mockResolvedValueOnce(current)
    await settleNbaGame(pg, id)
    expect(resolveMarketHelper).not.toHaveBeenCalled()
    await expect(settleNbaGame(pg, id)).rejects.toThrow(/changed/)
    expect(paid).toEqual([])
  }
)
it('rotates a bounded page of holds and lets an unrelated funded market proceed on the next page', async () => {
  const held = Array.from({ length: 20 }, (_, i) => ({ id: 'hold-' + i }))
  manyOrNone.mockResolvedValueOnce(held).mockResolvedValueOnce([{ id }])
  const cursor = await settlePendingNbaGames(pg)
  expect(cursor).toBe('hold-19')
  expect(paid).toEqual([])
  expect(await settlePendingNbaGames(pg, cursor)).toBe('')
  expect(manyOrNone.mock.calls[1][1]).toEqual([
    MANIFOLD_SPORTS_USER_IDS,
    cursor,
    expect.any(String),
    ['nba'],
    expect.any(Number),
  ])
  expect(paid).toEqual([home.id])
})

describe('a payout that loses a serialization race or deadlock', () => {
  const lost = (code: string) =>
    Object.assign(new Error('could not serialize access'), { code })
  const settlementLines = (spy: jest.SpyInstance) =>
    spy.mock.calls.filter((c) =>
      String(c[0]).startsWith('[sports-bdl-major] settlement failed for')
    )
  beforeEach(() => {
    // The shortest wait between tries: 100 ms.
    jest.spyOn(Math, 'random').mockReturnValue(0)
    manyOrNone.mockResolvedValue([{ id, pendingNotice: false }])
  })

  it.each(['40001', '40P01'])(
    'runs again in the same run: %s twice, then paid with no ERROR',
    async (code) => {
      const error = jest.spyOn(monitoringLog, 'error')
      const warn = jest.spyOn(monitoringLog, 'warn')
      jest
        .mocked(resolveMarketHelper)
        .mockRejectedValueOnce(lost(code))
        .mockRejectedValueOnce(lost(code))
      await settlePendingNbaGames(pg)
      expect(resolveMarketHelper).toHaveBeenCalledTimes(3)
      expect(paid).toEqual([home.id])
      expect(log.error).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
      expect(settlementLines(warn)).toEqual([])
      // Each retry is a digest WARN (Codex #15).
      expect(jest.mocked(log.warn).mock.calls).toEqual([
        [
          expect.stringMatching(
            /sixers-bucks: serialization failure\. Trying again \(try 2 of 3\)/
          ),
          { digest: true },
        ],
        [
          expect.stringMatching(/Trying again \(try 3 of 3\)/),
          { digest: true },
        ],
      ])
    }
  )

  it('after three tries WARNs for the digest, and ERRORs once it has failed for 15 minutes', async () => {
    const error = jest.spyOn(monitoringLog, 'error')
    const warn = jest.spyOn(monitoringLog, 'warn')
    const info = jest.spyOn(monitoringLog, 'info')
    for (let i = 0; i < 6; i++)
      jest.mocked(resolveMarketHelper).mockRejectedValueOnce(lost('40001'))

    await settlePendingNbaGames(pg)
    expect(resolveMarketHelper).toHaveBeenCalledTimes(3)
    expect(settlementLines(warn)).toEqual([
      [
        `[sports-bdl-major] settlement failed for ${id} after 3 tries: Error: could not serialize access`,
        expect.objectContaining({ digest: true, failures: 1 }),
      ],
    ])
    expect(error).not.toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()

    jest.spyOn(Date, 'now').mockReturnValue(receipt + 60_000 + 16 * 60_000)
    await settlePendingNbaGames(pg)
    expect(resolveMarketHelper).toHaveBeenCalledTimes(6)
    expect(settlementLines(error)).toEqual([
      [
        expect.stringMatching(
          /after 3 tries: .* \(2 failures in a row over 16m\)$/
        ),
        expect.objectContaining({ alertKey: id, failures: 2 }),
      ],
    ])
    expect(log.error).not.toHaveBeenCalled()

    // Paid on the next run: the streak ends with one INFO line.
    await settlePendingNbaGames(pg)
    expect(paid).toEqual([home.id])
    expect(info).toHaveBeenCalledWith(
      `[sports-bdl-major] settlement of ${id} recovered after 2 failures in a row over 16m`
    )
  })

  it('never retries once the payout committed, and emails the failure at once', async () => {
    const warn = jest.spyOn(monitoringLog, 'warn')
    jest
      .mocked(resolveMarketHelper)
      .mockImplementationOnce(
        async (_market, _user, _creator, _args, observe) => {
          observe?.('started')
          observe?.('committed')
          throw lost('40P01')
        }
      )
    await settlePendingNbaGames(pg)
    expect(resolveMarketHelper).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(
      `[sports-bdl-major] settlement failed for ${id}: Error: could not serialize access`
    )
    expect(settlementLines(warn)).toEqual([])
  })

  it('logs any other failure as an ERROR at once', async () => {
    jest
      .mocked(resolveMarketHelper)
      .mockRejectedValueOnce(
        Object.assign(new Error('lock timeout'), { code: '55P03' })
      )
    await settlePendingNbaGames(pg)
    expect(resolveMarketHelper).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(
      `[sports-bdl-major] settlement failed for ${id}: Error: lock timeout`
    )
  })
})

it('pays a row-locked close committed after the provider receipt and before the payout', async () => {
  current = fixture({
    closeTime: receipt + 999,
    sportsFinalCutoffTime: receipt + 999,
  })
  jest.mocked(getContract).mockResolvedValue(current)
  await settleNbaGame(pg, id)
  expect(paid).toEqual([home.id])
})
it.each([
  ['later than the committed native cutoff', receipt + 500],
  ['still open at native equality', receipt + 60000],
] as const)(
  'does not issue a payout when the close is %s',
  async (_label, closeTime) => {
    current = fixture({ closeTime, sportsFinalCutoffTime: receipt + 60000 })
    jest.mocked(getContract).mockResolvedValue(current)
    await settleNbaGame(pg, id)
    expect(paid).toEqual([])
  }
)
it('does not issue an initial payout after a moderator has undone an earlier native payout', async () => {
  oneOrNone.mockResolvedValueOnce({ exists: true })
  await expect(settleNbaGame(pg, id)).rejects.toThrow(/changed/)
  expect(paid).toEqual([])
  manyOrNone.mockResolvedValue([])
  await settlePendingNbaGames(pg)
  expect(manyOrNone.mock.calls[0][0]).toContain('undone:')
})
it.each([
  ['nhl', 'nhl-2026-27', phase, '2026-11-20', 5, 1],
  ['wnba', 'wnba-2027', 'Season (BDL)', '2027-08-14', 79, 81],
  ['mlb', 'mlb-2027', phase, '2027-08-14', 7, 0],
  ['nfl', 'nfl-regular-2027', phase, '2027-11-22', 24, 24],
] as const)(
  'pays the %s funded native answers from the published final with its creation switch off',
  async (league, comp, fundedPhase, day, homeScore, awayScore) => {
    const start = day + 'T18:00:00.000Z'
    const at = Date.parse(start) + 4 * 3600_000
    jest.spyOn(Date, 'now').mockReturnValue(at + 1)
    const observation = {
      ...facts,
      sportsLeagueKey: league,
      sportsCompetitionId: comp,
      sportsCompetitionPhase: fundedPhase,
      sportsEventId: `bdl:${league}:101`,
      sportsStartTimestamp: start,
      sportsLiveUpdatedTime: at,
      sportsHomeScore: homeScore,
      sportsAwayScore: awayScore,
    }
    current = fixture({
      ...observation,
      sportsFinalObservation: observation,
      closeTime: at - 1,
    })
    jest.mocked(getContract).mockResolvedValue(current)
    await settleMajorGame(pg, id)
    const winner = homeScore > awayScore ? home.id : away.id
    expect(jest.mocked(resolveMarketHelper).mock.calls[0][3]).toEqual(
      homeScore === awayScore
        ? {
            outcome: 'CHOOSE_MULTIPLE',
            resolutions: { [home.id]: 50, [away.id]: 50 },
          }
        : { outcome: winner, resolutions: { [winner]: 100 } }
    )
    expect(oneOrNone).toHaveBeenCalledTimes(1)
  }
)
