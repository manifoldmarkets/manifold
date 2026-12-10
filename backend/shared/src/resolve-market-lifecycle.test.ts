// Exercise the real helper's transaction/side-effect boundaries with an offline
// database adapter. Payout inputs are empty; no live database or network is used.
jest.mock('./supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  SERIAL_MODE: {},
}))
jest.mock('./utils', () => ({
  getContractAndMetricsAndLiquidities: jest.fn(),
  isProd: () => true,
  log: jest.fn(),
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
  updateDataQuery: () => 'update contracts',
}))
jest.mock('./txn/run-txn', () => ({ txnToRow: jest.fn() }))
jest.mock('./websockets/helpers', () => ({
  broadcastUpdatedContract: jest.fn(),
  broadcastUpdatedMetrics: jest.fn(),
}))

import { APIError } from 'common/api/utils'
import { MarketContract } from 'common/contract'
import { User } from 'common/user'
import {
  createSupabaseDirectClient,
  SupabaseTransaction,
} from './supabase/init'
import {
  getContractAndMetricsAndLiquidities,
  revalidateStaticProps,
} from './utils'
import { broadcastUpdatedContract } from './websockets/helpers'
import { createContractResolvedNotifications } from './create-notification'
import { resolveMarketHelper } from './resolve-market-helpers'
import { txnToRow } from './txn/run-txn'

const contract = {
  id: 'game',
  slug: 'game',
  creatorUsername: 'sports',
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
} as unknown as MarketContract
const user = { id: 'sports' } as User
const multi = jest.fn().mockResolvedValue([[], [], [], []])
// The market's row lock.
const lock = jest.fn().mockResolvedValue({})
const commit = jest.fn().mockResolvedValue(undefined)
const tx = jest.fn(
  async (
    _options: unknown,
    work: (task: SupabaseTransaction) => Promise<unknown>
  ) => {
    const result = await work({
      multi,
      oneOrNone: lock,
    } as unknown as SupabaseTransaction)
    await commit()
    return result
  }
)

beforeEach(() => {
  jest.clearAllMocks()
  commit.mockReset().mockResolvedValue(undefined)
  jest.mocked(revalidateStaticProps).mockReset().mockResolvedValue(undefined)
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue({ tx } as unknown as ReturnType<
      typeof createSupabaseDirectClient
    >)
  jest.mocked(getContractAndMetricsAndLiquidities).mockResolvedValue({
    contract,
    liquidities: [],
    contractMetrics: [],
  })
})

it('reports commit only after the transaction promise succeeds, before post-commit effects', async () => {
  let release!: () => void
  let entered!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const waiting = new Promise<void>((resolve) => {
    entered = resolve
  })
  commit.mockImplementationOnce(() => {
    entered()
    return pending
  })
  const observe = jest.fn()
  const result = resolveMarketHelper(
    contract,
    user,
    user,
    { outcome: 'YES' },
    observe
  )
  await waiting
  expect(multi).toHaveBeenCalledTimes(1)
  expect(observe.mock.calls).toEqual([['started']])
  expect(broadcastUpdatedContract).not.toHaveBeenCalled()
  release()
  await result
  expect(observe.mock.calls).toEqual([['started'], ['committed']])
  expect(observe.mock.invocationCallOrder[1]).toBeLessThan(
    jest.mocked(broadcastUpdatedContract).mock.invocationCallOrder[0]
  )
})

it('preserves the committed outcome when revalidation rejects', async () => {
  const error = new Error('revalidation failed')
  jest.mocked(revalidateStaticProps).mockRejectedValueOnce(error)
  const observe = jest.fn()
  await expect(
    resolveMarketHelper(contract, user, user, { outcome: 'YES' }, observe)
  ).rejects.toBe(error)
  expect(observe.mock.calls).toEqual([['started'], ['committed']])
  expect(commit).toHaveBeenCalledTimes(1)
})

it('does not report commit when the commit acknowledgement is lost', async () => {
  const error = new Error('Query read timeout')
  commit.mockRejectedValueOnce(error)
  const observe = jest.fn()
  await expect(
    resolveMarketHelper(contract, user, user, { outcome: 'YES' }, observe)
  ).rejects.toBe(error)
  expect(observe.mock.calls).toEqual([['started']])
  expect(broadcastUpdatedContract).not.toHaveBeenCalled()
})

it('reports no transaction work when connection acquisition fails', async () => {
  const error = new Error('connection acquisition failed')
  tx.mockRejectedValueOnce(error)
  const observe = jest.fn()
  await expect(
    resolveMarketHelper(contract, user, user, { outcome: 'YES' }, observe)
  ).rejects.toBe(error)
  expect(observe).not.toHaveBeenCalled()
  expect(multi).not.toHaveBeenCalled()
})

it('keeps the canonical APIError identity for an already-resolved contract', async () => {
  jest.mocked(getContractAndMetricsAndLiquidities).mockResolvedValueOnce({
    contract: { ...contract, isResolved: true },
    liquidities: [],
    contractMetrics: [],
  })
  const observe = jest.fn()
  await expect(
    resolveMarketHelper(contract, user, user, { outcome: 'YES' }, observe)
  ).rejects.toBeInstanceOf(APIError)
  expect(observe.mock.calls).toEqual([['started']])
  expect(multi).not.toHaveBeenCalled()
})

it("runs the caller's check on the transaction's read and writes nothing when it refuses", async () => {
  const fresh = { ...contract, question: 'read inside the transaction' }
  jest.mocked(getContractAndMetricsAndLiquidities).mockResolvedValueOnce({
    contract: fresh,
    liquidities: [],
    contractMetrics: [],
  })
  const refusal = new Error('another answer was resolved meanwhile')
  const check = jest.fn(() => {
    throw refusal
  })
  await expect(
    resolveMarketHelper(
      contract,
      user,
      user,
      { outcome: 'YES' },
      undefined,
      check
    )
  ).rejects.toBe(refusal)
  // The check gets the resolution's own transaction (the sports correction
  // reads through it); the mock carries whatever methods the merge needs.
  expect(check).toHaveBeenCalledWith(fresh, expect.objectContaining({ multi }))
  expect(multi).not.toHaveBeenCalled()
  expect(commit).not.toHaveBeenCalled()
  expect(broadcastUpdatedContract).not.toHaveBeenCalled()
})

it('awaits an asynchronous refusal on the native transaction before any payout write', async () => {
  let refuse!: (reason: Error) => void
  let entered!: () => void
  const ready = new Promise<void>((resolve) => {
    entered = resolve
  })
  const decision = new Promise<void>((_, reject) => {
    refuse = reject
  })
  const result = resolveMarketHelper(
    contract,
    user,
    user,
    { outcome: 'YES' },
    undefined,
    async (current, transaction) => {
      expect(current).toBe(contract)
      expect(transaction.multi).toBe(multi)
      entered()
      await decision
    }
  )
  await ready
  expect(multi).not.toHaveBeenCalled()
  const error = new Error('phase disabled')
  const rejected = expect(result).rejects.toBe(error)
  refuse(error)
  await rejected
  expect(multi).not.toHaveBeenCalled()
  expect(commit).not.toHaveBeenCalled()
  expect(broadcastUpdatedContract).not.toHaveBeenCalled()
})

it("locks the market's row as the first statement of its transaction, before it reads or writes anything", async () => {
  await resolveMarketHelper(contract, user, user, { outcome: 'YES' })
  expect(lock).toHaveBeenCalledTimes(1)
  expect(lock.mock.calls[0]).toEqual([
    'select 1 from contracts where id = $1 for update',
    ['game'],
  ])
  const locked = lock.mock.invocationCallOrder[0]
  expect(locked).toBeLessThan(
    jest.mocked(getContractAndMetricsAndLiquidities).mock.invocationCallOrder[0]
  )
  expect(locked).toBeLessThan(multi.mock.invocationCallOrder[0])
})

it('tells a provider of their liquidity payout only where it is Ṁ0.001 or more, on a binary market too', async () => {
  // The house and a provider of a millionth: on YES, the pool's 100 pays
  // the house 99.9999 and the other Ṁ0.0001, which is paid but not told of.
  jest.mocked(getContractAndMetricsAndLiquidities).mockResolvedValueOnce({
    contract,
    liquidities: [
      {
        id: 'h',
        userId: 'house',
        amount: 999999,
        contractId: 'game',
        createdTime: 1,
      },
      {
        id: 't',
        userId: 'tiny',
        amount: 1,
        contractId: 'game',
        createdTime: 2,
      },
    ],
    contractMetrics: [],
  })
  await resolveMarketHelper(contract, user, user, { outcome: 'YES' })
  const [[, , , , , , , data]] = jest.mocked(
    createContractResolvedNotifications
  ).mock.calls
  expect(Object.keys(data.userPayouts)).toEqual(['house'])
  expect(data.userPayouts.house).toBeCloseTo(99.9999, 9)
})

it.each(['cpmm-multi-1', 'cpmm-multi-2'])(
  'pays a liquidity payout under Ṁ0.001 on an answer of an independent %s market, and tells its provider nothing',
  async (mechanism) => {
    // Answer A pays out its pools' 0.15 YES shares. The provider of 1 of the
    // 200 put into it holds 0.5%: Ṁ0.00075, paid but not told of. The
    // provider of the rest is paid and told of Ṁ0.14925.
    const answer = (id: string, index: number, poolYes: number) => ({
      id,
      index,
      contractId: 'indie',
      userId: 'creator',
      text: id,
      createdTime: 1,
      poolYes,
      poolNo: poolYes,
      p: 0.5,
      prob: 0.5,
      totalLiquidity: 100,
      subsidyPool: 0,
      volume: 0,
      probChanges: { day: 0, week: 0, month: 0 },
    })
    const indie = {
      id: 'indie',
      slug: 'indie',
      creatorUsername: 'creator',
      visibility: 'public',
      mechanism,
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: false,
      token: 'MANA',
      subsidyPool: 0,
      uniqueBettorCount: 0,
      isResolved: false,
      answers: [answer('A', 0, 0.15), answer('B', 1, 100)],
    } as unknown as MarketContract
    jest.mocked(getContractAndMetricsAndLiquidities).mockResolvedValueOnce({
      contract: indie,
      liquidities: [
        {
          id: 'b',
          userId: 'big',
          amount: 199,
          contractId: 'indie',
          answerId: 'A',
          createdTime: 1,
        },
        {
          id: 't',
          userId: 'tiny',
          amount: 1,
          contractId: 'indie',
          answerId: 'A',
          createdTime: 2,
        },
      ],
      contractMetrics: [],
    })
    await resolveMarketHelper(indie, user, user, {
      outcome: 'YES',
      answerId: 'A',
    })
    const paid = jest
      .mocked(txnToRow)
      .mock.calls.map(([txn]) => txn)
      .filter((txn) => txn.category === 'CONTRACT_RESOLUTION_PAYOUT')
    expect(paid.map((txn) => txn.toId).sort()).toEqual(['big', 'tiny'])
    expect(paid.find((txn) => txn.toId === 'tiny')?.amount).toBeCloseTo(
      0.00075,
      15
    )
    const [[, , , , , , , data]] = jest.mocked(
      createContractResolvedNotifications
    ).mock.calls
    expect(Object.keys(data.userPayouts)).toEqual(['big'])
    expect(data.userPayouts.big).toBeCloseTo(0.14925, 15)
  }
)
