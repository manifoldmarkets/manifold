import { CPMMMultiContract } from 'common/contract'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import { sportsCreator } from '../odds-markets'
import { resolveMarketHelper } from '../resolve-market-helpers'
import type {
  SupabaseDirectClient,
  SupabaseTransaction,
} from '../supabase/init'
import { getContract } from '../utils'
import { settleNbaGame, settlePendingNbaGames } from './settle-nba-game'

jest.mock('../odds-markets', () => ({ sportsCreator: jest.fn() }))
jest.mock('../resolve-market-helpers', () => ({
  resolveMarketHelper: jest.fn(),
}))
jest.mock('../utils', () => ({
  getContract: jest.fn(),
  log: { error: jest.fn() },
}))
const id = 'sixers-bucks'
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
          args.outcome === 'CANCEL' ? undefined : { [args.outcome]: 100 }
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
        delete process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED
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
  ])
  expect(paid).toEqual([home.id])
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
