// Through the real resolveMarketHelper, with an in-memory stand-in for the
// database that applies the helper's writes and an in-process PGlite for the
// bets: a market resolved N/A that nobody but its creator traded is unlisted,
// and no other resolution changes a market's listing. No live database or
// network is used.
jest.mock('./supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  SERIAL_MODE: {},
}))
jest.mock('./utils', () => ({
  getContractAndMetricsAndLiquidities: jest.fn(),
  isProd: () => true,
  log: Object.assign(jest.fn(), { warn: jest.fn() }),
  revalidateStaticProps: jest.fn(),
}))
jest.mock('./helpers/user-contract-loans', () => ({
  getLoanTrackingForContract: jest.fn().mockResolvedValue([]),
}))
jest.mock('./analytics', () => ({ trackPublicEvent: jest.fn() }))
jest.mock('./record-contract-edit', () => ({ recordContractEdit: jest.fn() }))
jest.mock('./create-notification', () => ({
  createContractResolvedNotifications: jest.fn(),
}))
jest.mock('./helpers/user-contract-metrics', () => ({
  bulkUpdateContractMetricsQuery: () => 'select 1',
}))
jest.mock('./supabase/answers', () => ({
  updateAnswer: jest.fn(),
  updateAnswers: jest.fn(),
}))
jest.mock('./supabase/users', () => ({
  bulkIncrementBalancesQuery: () => 'select 1',
}))
jest.mock('./supabase/utils', () => ({
  bulkInsertQuery: () => 'select 1',
  updateDataQuery: jest.fn(),
}))
jest.mock('./txn/run-txn', () => ({
  txnToRow: jest.fn(),
  runTxnOutsideBetQueueIgnoringBalance: jest.fn(),
}))
jest.mock('./websockets/helpers', () => ({
  broadcastUpdatedContract: jest.fn(),
  broadcastUpdatedMetrics: jest.fn(),
}))

import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import { Answer } from 'common/answer'
import { MarketContract } from 'common/contract'
import { User } from 'common/user'
import { recordContractEdit } from './record-contract-edit'
import { updateAnswer } from './supabase/answers'
import {
  createSupabaseDirectClient,
  SupabaseTransaction,
} from './supabase/init'
import { updateDataQuery } from './supabase/utils'
import { getContractAndMetricsAndLiquidities } from './utils'
import { broadcastUpdatedContract } from './websockets/helpers'
import {
  isUnlistableResolution,
  ResolutionParams,
  resolveMarketHelper,
} from './resolve-market-helpers'

const CREATOR = 'creator'
const creator = { id: CREATOR } as User
const mod = { id: 'mod' } as User

const binary = (extra: Partial<MarketContract> = {}) =>
  ({
    id: 'market',
    slug: 'market',
    creatorId: CREATOR,
    creatorUsername: 'creator',
    visibility: 'public',
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    token: 'MANA',
    prob: 0.5,
    pool: { YES: 100, NO: 100 },
    p: 0.5,
    subsidyPool: 0,
    uniqueBettorCount: 0,
    isResolved: false,
    ...extra,
  } as unknown as MarketContract)

const answer = (index: number): Answer => ({
  id: `answer-${index}`,
  index,
  contractId: 'market',
  userId: CREATOR,
  text: `${index}`,
  createdTime: index,
  poolYes: 100,
  poolNo: 100,
  p: 0.5,
  prob: 0.5,
  totalLiquidity: 100,
  subsidyPool: 0,
  volume: 0,
  probChanges: { day: 0, week: 0, month: 0 },
})

const multipleChoice = (shouldAnswersSumToOne: boolean) =>
  ({
    id: 'market',
    slug: 'market',
    creatorId: CREATOR,
    creatorUsername: 'creator',
    visibility: 'public',
    mechanism: 'cpmm-multi-2',
    outcomeType: 'MULTIPLE_CHOICE',
    shouldAnswersSumToOne,
    token: 'MANA',
    subsidyPool: 0,
    totalLiquidity: 200,
    uniqueBettorCount: 0,
    isResolved: false,
    answers: [answer(0), answer(1)],
  } as unknown as MarketContract)

let contract: MarketContract
// The bets live in a real database, so the helper's own query decides who
// traded. pg-promise formats it as in production; PGlite runs it.
const pgp = pgPromise()
let db: PGlite
const one = jest.fn(async (sql: string, params?: unknown) => {
  const { rows } = await db.query(pgp.as.format(sql, params))
  if (rows.length !== 1) throw new Error('No data returned from the query.')
  return rows[0]
})
const multi = jest.fn().mockResolvedValue([[], [], [], []])
// The creator's unique bettor bonuses, which N/A takes back: none.
const map = jest.fn().mockResolvedValue([])

// A filled bet, or with amount 0 a limit order nothing has filled.
const bet = (userId: string, amount = 10, contractId = 'market') =>
  db.query(
    `insert into contract_bets (contract_id, user_id, amount) values ($1, $2, $3)`,
    [contractId, userId, amount]
  )

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contract_bets (
      contract_id text not null, user_id text not null, amount numeric
    );
  `)
})

afterAll(async () => {
  await db.close()
})

beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec('truncate contract_bets')
  contract = binary()
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    tx: async (
      _options: unknown,
      work: (task: SupabaseTransaction) => Promise<unknown>
    ) => work({ one, multi, map } as unknown as SupabaseTransaction),
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
  // Each resolution reads the market as the last one's writes left it.
  jest
    .mocked(getContractAndMetricsAndLiquidities)
    .mockImplementation(async () => ({
      contract: structuredClone(contract),
      liquidities: [],
      contractMetrics: [],
    }))
  jest.mocked(updateDataQuery).mockImplementation(((
    _table: string,
    _idField: string,
    update: Partial<MarketContract>
  ) => {
    // The answers are written by updateAnswer; the copy on the contract is
    // for the metrics calculation.
    const { answers: _answers, ...rest } = update as { answers?: unknown }
    contract = { ...contract, ...rest } as MarketContract
    return 'update contracts'
  }) as unknown as typeof updateDataQuery)
  jest.mocked(updateAnswer).mockImplementation((async (
    _tx: unknown,
    answerId: string,
    update: Partial<Answer>
  ) => {
    if (!('answers' in contract)) throw new Error('Not a multi market')
    contract = {
      ...contract,
      answers: contract.answers.map((a) =>
        a.id === answerId ? { ...a, ...update } : a
      ),
    } as MarketContract
  }) as unknown as typeof updateAnswer)
})

const resolve = (resolver: User, params: ResolutionParams) =>
  resolveMarketHelper(contract, resolver, creator, params)

const listing = () => ({
  visibility: contract.visibility,
  unlistedById: contract.unlistedById,
})

describe('a market resolved N/A', () => {
  it('is unlisted, by its resolver, when nobody but its creator traded it', async () => {
    await bet(CREATOR)
    await bet(CREATOR, 0)
    // Someone else's bet, on another market.
    await bet('alice', 10, 'other')

    const { contract: resolved } = await resolve(creator, {
      outcome: 'CANCEL',
    })

    expect(listing()).toEqual({ visibility: 'unlisted', unlistedById: CREATOR })
    expect(resolved.visibility).toBe('unlisted')
    // Asked of the bets, with the creator's own left out.
    expect(one).toHaveBeenCalledTimes(1)
    expect(one.mock.calls[0][0]).toContain('contract_bets')
    expect(one.mock.calls[0][1]).toEqual(['market', CREATOR])
    // Recorded with the resolution, as one of the fields it changed.
    expect(jest.mocked(recordContractEdit).mock.calls[0][2]).toEqual(
      expect.arrayContaining(['visibility', 'unlistedById'])
    )
    // Pages showing it among listed markets hear that it was unlisted.
    expect(broadcastUpdatedContract).toHaveBeenCalledWith(
      'public',
      expect.objectContaining({
        isResolved: true,
        resolution: 'CANCEL',
        visibility: 'unlisted',
      })
    )
  })

  it('names a mod who resolved it as the one who unlisted it', async () => {
    await resolve(mod, { outcome: 'CANCEL' })

    expect(listing()).toEqual({ visibility: 'unlisted', unlistedById: 'mod' })
  })

  it('is unlisted when nobody ever bet on it', async () => {
    await resolve(creator, { outcome: 'CANCEL' })

    expect(listing()).toEqual({ visibility: 'unlisted', unlistedById: CREATOR })
  })

  it.each([
    ['bet on it', 10],
    ['placed a limit order nothing filled', 0],
  ])('stays listed when anyone else %s', async (_label, amount) => {
    await bet(CREATOR)
    await bet('alice', amount)

    await resolve(creator, { outcome: 'CANCEL' })

    expect(contract.resolution).toBe('CANCEL')
    expect(listing()).toEqual({ visibility: 'public', unlistedById: undefined })
    expect(jest.mocked(recordContractEdit).mock.calls[0][2]).not.toContain(
      'visibility'
    )
    expect(broadcastUpdatedContract).toHaveBeenCalledWith(
      'public',
      expect.not.objectContaining({ visibility: expect.anything() })
    )
  })

  it('keeps an unlisted market as it is, without asking about its bets', async () => {
    contract = binary({ visibility: 'unlisted', unlistedById: 'someone' })

    await resolve(creator, { outcome: 'CANCEL' })

    expect(listing()).toEqual({
      visibility: 'unlisted',
      unlistedById: 'someone',
    })
    expect(one).not.toHaveBeenCalled()
  })

  it('leaves the listing of a sweepcash market and its mana twin alone', async () => {
    contract = binary({ siblingContractId: 'twin' })

    await resolve(creator, { outcome: 'CANCEL' })

    expect(listing().visibility).toBe('public')
    expect(one).not.toHaveBeenCalled()
  })
})

it.each([
  ['YES', { outcome: 'YES' }],
  ['NO', { outcome: 'NO' }],
  ['to a probability', { outcome: 'MKT', probabilityInt: 30 }],
] as const)(
  'a market nobody traded keeps its listing when resolved %s',
  async (_label, params) => {
    await resolve(creator, params)

    expect(contract.isResolved).toBe(true)
    expect(listing().visibility).toBe('public')
    expect(one).not.toHaveBeenCalled()
  }
)

describe('a multiple choice market nobody traded', () => {
  it('is unlisted when resolved N/A as a whole', async () => {
    contract = multipleChoice(true)

    await resolve(creator, { outcome: 'CANCEL' })

    expect(contract.resolution).toBe('CANCEL')
    expect(listing()).toEqual({ visibility: 'unlisted', unlistedById: CREATOR })
  })

  it('is unlisted once its last answer is resolved N/A, and not before', async () => {
    contract = multipleChoice(false)

    await resolve(creator, { outcome: 'CANCEL', answerId: 'answer-0' })
    expect(contract.isResolved).toBe(false)
    expect(listing().visibility).toBe('public')
    expect(one).not.toHaveBeenCalled()

    await resolve(mod, { outcome: 'CANCEL', answerId: 'answer-1' })
    expect(contract.resolution).toBe('CANCEL')
    expect(listing()).toEqual({ visibility: 'unlisted', unlistedById: 'mod' })
  })

  it('stays listed when one of its answers was resolved otherwise', async () => {
    contract = multipleChoice(false)

    await resolve(creator, { outcome: 'NO', answerId: 'answer-0' })
    await resolve(creator, { outcome: 'CANCEL', answerId: 'answer-1' })

    expect(contract.resolution).toBe('MKT')
    expect(listing().visibility).toBe('public')
    expect(one).not.toHaveBeenCalled()
  })
})

describe('isUnlistableResolution', () => {
  const resolved = {
    isResolved: true,
    resolution: 'CANCEL',
    visibility: 'public',
  } as const

  it('holds for a listed market resolved N/A as a whole', () => {
    expect(isUnlistableResolution(resolved)).toBe(true)
  })

  it.each([
    ['not resolved as a whole', { isResolved: false }],
    ['resolved to an answer', { resolution: 'MKT' }],
    ['resolved YES', { resolution: 'YES' }],
    ['already unlisted', { visibility: 'unlisted' }],
    ['with a sweepcash twin', { siblingContractId: 'twin' }],
  ] as const)('fails for a market %s', (_label, change) => {
    expect(isUnlistableResolution({ ...resolved, ...change })).toBe(false)
  })
})
