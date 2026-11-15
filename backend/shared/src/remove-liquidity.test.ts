import { Request } from 'express'
import { removeLiquidity } from 'api/remove-liquidity'
import { AuthedUser } from 'api/helpers/endpoint'
import {
  DEV_HOUSE_LIQUIDITY_PROVIDER_ID,
  HOUSE_LIQUIDITY_PROVIDER_ID,
} from 'common/antes'
import { CPMMContract } from 'common/contract'
import * as contractFlags from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import {
  getLiquidityPoolPayouts,
  getMultiLiquidityPoolPayouts,
} from 'common/payouts-fixed'
import { Answer } from 'common/answer'
import { Row } from 'common/supabase/utils'
import { User } from 'common/user'
import { createLiquidityReturnedNotifications } from 'shared/notifications/create-liquidity-returned-notifications'
import { updateContract } from 'shared/supabase/contracts'
import { SupabaseTransaction } from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { broadcastUserUpdates, UserUpdate } from 'shared/supabase/users'
import { getContract, getUser } from 'shared/utils'
import {
  broadcastNewSubsidy,
  broadcastUpdatedAnswers,
  broadcastUpdatedContract,
} from 'shared/websockets/helpers'
import { updateAnswers } from 'shared/supabase/answers'
import { getCpmmProbability } from 'common/calculate-cpmm'

jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  getContract: jest.fn(),
  log: jest.fn(),
}))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/supabase/liquidity', () => ({ insertLiquidity: jest.fn() }))
jest.mock('shared/supabase/utils', () => ({
  FieldVal: { increment: (delta: number) => () => String(delta) },
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/supabase/users', () => ({ broadcastUserUpdates: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewSubsidy: jest.fn(),
  broadcastUpdatedAnswers: jest.fn(),
  broadcastUpdatedContract: jest.fn(),
}))
jest.mock('shared/supabase/answers', () => ({ updateAnswers: jest.fn() }))
jest.mock(
  'shared/notifications/create-liquidity-returned-notifications',
  () => ({
    createLiquidityReturnedNotifications: jest.fn(),
  })
)

// Exercise the real handler and payout math. Only persistence/auth/side effects
// are replaced. This in-memory adapter makes no claim about PostgreSQL locking.
const lp = (
  userId: string,
  amount: number,
  id: string
): LiquidityProvision => ({
  id,
  userId,
  amount,
  contractId: 'market',
  createdTime: 0,
})
const row = (provision: LiquidityProvision): Row<'contract_liquidity'> => ({
  liquidity_id: provision.id,
  contract_id: provision.contractId,
  created_time: new Date(provision.createdTime).toISOString(),
  user_id: provision.userId,
  data: provision,
})

let contract: CPMMContract
let liquidities: LiquidityProvision[]
let payments: Parameters<typeof runTxnOutsideBetQueue>[1][]
let inserted: LiquidityProvision[]
// The users the handler finds when it locks the providers' rows.
let existingUsers: (ids: string[]) => string[]
const transaction = {
  oneOrNone: jest.fn(async () => ({})),
  map: jest.fn(
    async (
      sql: string,
      values: [string[]],
      cb: (row: { id: string }) => string
    ) =>
      sql.includes('from users')
        ? existingUsers(values[0]).map((id) => cb({ id }))
        : liquidities.map((provision) => ({ ...provision }))
  ),
} as unknown as SupabaseTransaction

const invoke = async (amount: number, uid = 'alice') => {
  const response = await removeLiquidity(
    { contractId: 'market', amount },
    { uid } as AuthedUser,
    {} as Request
  )
  if (!('result' in response)) throw new Error('Missing continuation response')
  return response
}

const payouts = (outcome: 'YES' | 'NO') =>
  Object.fromEntries(
    getLiquidityPoolPayouts(contract, outcome, liquidities).map((payout) => [
      payout.userId,
      payout.payout,
    ])
  )

beforeEach(() => {
  jest.clearAllMocks()
  existingUsers = (ids) => ids
  contract = {
    id: 'market',
    slug: 'market',
    creatorId: 'alice',
    mechanism: 'cpmm-1',
    outcomeType: 'BINARY',
    token: 'M$',
    visibility: 'public',
    pool: { YES: 900, NO: 2100 },
    p: 0.5,
    subsidyPool: 400,
    totalLiquidity: 5800,
  } as unknown as CPMMContract
  liquidities = [
    lp('alice', 1000, 'a'),
    lp('bob', 3000, 'b'),
    lp('carol', 2100, 'c'),
    lp('carol', -100, 'cw'),
    lp('zero', 300, 'z'),
    lp('zero', -300, 'zw'),
    lp('negative', 100, 'n'),
    lp('negative', -300, 'nw'),
  ]
  payments = []
  inserted = []
  jest.mocked(getUser).mockResolvedValue({ id: 'alice' } as User)
  jest.mocked(getContract).mockImplementation(async () => ({ ...contract }))
  jest
    .mocked(runTransactionWithRetries)
    .mockImplementation((fn) => fn(transaction))
  jest.mocked(updateContract).mockImplementation(async (_pg, id, update) => {
    expect(id).toBe(contract.id)
    const binaryUpdate = update as {
      pool?: CPMMContract['pool']
      p?: number
      subsidyPool?: (field: string) => string
      totalLiquidity?: (field: string) => string
    }
    for (const field of ['subsidyPool', 'totalLiquidity'] as const) {
      const change = binaryUpdate[field] as
        | ((field: string) => string)
        | number
        | undefined
      if (typeof change === 'function') {
        const delta = Number(change(field))
        expect(Number.isFinite(delta)).toBe(true)
        contract[field] += delta
      } else if (typeof change === 'number') {
        contract[field] = change
      }
    }
    if (binaryUpdate.pool) contract.pool = binaryUpdate.pool
    if (typeof binaryUpdate.p === 'number') contract.p = binaryUpdate.p
    return contract
  })
  jest
    .mocked(runTxnOutsideBetQueue)
    .mockImplementation(async (_pg, payment, _profit, onUserUpdates) => {
      payments.push(payment)
      onUserUpdates?.([
        { id: payment.toId, balance: payment.amount } as UserUpdate,
      ])
      return {} as Awaited<ReturnType<typeof runTxnOutsideBetQueue>>
    })
  jest
    .mocked(updateAnswers)
    .mockImplementation(async (_pg, contractId, updates, options) => {
      expect(contractId).toBe(contract.id)
      expect(options).toEqual({ broadcast: false })
      const answers = (contract as unknown as { answers: Answer[] }).answers
      for (const update of updates) {
        const answer = answers.find((a) => a.id === update.id)!
        Object.assign(answer, update)
      }
    })
  jest.mocked(insertLiquidity).mockImplementation(async (_pg, provision) => {
    const saved = { ...provision, id: `returned-${inserted.length}` }
    inserted.push(saved)
    liquidities.push(saved)
    return row(saved)
  })
})

it.each([300, 1100])(
  'conserves every provider payout in both outcomes through the actual handler (%s)',
  async (amount) => {
    const before = { YES: payouts('YES'), NO: payouts('NO') }
    const initialTotal = contract.totalLiquidity
    const response = await invoke(amount)
    expect(response.result.userId).toBe('alice')
    expect(response.result.amount).toBeCloseTo(-amount / 6, 10)
    expect(inserted.map((provision) => provision.userId).sort()).toEqual([
      'alice',
      'bob',
      'carol',
    ])
    expect(payments).toHaveLength(3)
    expect(
      payments.reduce((total, payment) => total + payment.amount, 0)
    ).toBeCloseTo(amount, 10)
    for (const provision of inserted) {
      expect(payments).toContainEqual({
        fromType: 'CONTRACT',
        fromId: 'market',
        toType: 'USER',
        toId: provision.userId,
        amount: -provision.amount,
        category: 'REMOVE_SUBSIDY',
        token: 'M$',
      })
      expect(provision.withdrawnBy).toBe(
        provision.userId === 'alice' ? undefined : 'alice'
      )
      for (const outcome of ['YES', 'NO'] as const) {
        expect(
          payouts(outcome)[provision.userId] - provision.amount
        ).toBeCloseTo(before[outcome][provision.userId], 8)
      }
    }
    expect(contract.totalLiquidity).toBe(initialTotal - amount)
    expect(contract.subsidyPool).toBe(amount === 300 ? 100 : 0)
    expect(contract.pool).toEqual(
      amount === 300 ? { YES: 900, NO: 2100 } : { YES: 200, NO: 1400 }
    )
    expect(broadcastNewSubsidy).not.toHaveBeenCalled()
    expect(createLiquidityReturnedNotifications).not.toHaveBeenCalled()
    await response.continue?.()
    expect(broadcastNewSubsidy).toHaveBeenCalledWith(
      'market',
      'public',
      -amount
    )
    expect(createLiquidityReturnedNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'market' }),
      expect.objectContaining({ id: 'alice' }),
      inserted.filter((provision) => provision.userId !== 'alice')
    )
  }
)

it('preserves outcome payouts over repeated withdrawals, excluding zero/negative contributors', async () => {
  contract.pool = { YES: 4900, NO: 6100 }
  const before = { YES: payouts('YES'), NO: payouts('NO') }
  for (let i = 0; i < 4; i++) await invoke(600)
  for (const userId of ['alice', 'bob', 'carol']) {
    const paid = payments
      .filter((payment) => payment.toId === userId)
      .reduce((total, payment) => total + payment.amount, 0)
    for (const outcome of ['YES', 'NO'] as const)
      expect(payouts(outcome)[userId] + paid).toBeCloseTo(
        before[outcome][userId],
        8
      )
  }
  expect(payments).toHaveLength(12)
  expect(
    payments.every(
      (payment) => Number.isFinite(payment.amount) && payment.amount > 0
    )
  ).toBe(true)
})

it.each([HOUSE_LIQUIDITY_PROVIDER_ID, DEV_HOUSE_LIQUIDITY_PROVIDER_ID])(
  'pays CASH providers and returns only the house caller provision (%s)',
  async (houseId) => {
    contract.token = 'CASH'
    liquidities = [lp('bob', 900, 'b'), lp(houseId, 100, 'h')]
    jest.mocked(getUser).mockResolvedValue({ id: houseId } as User)
    const { result } = await invoke(200, houseId)
    expect(result).toMatchObject({ userId: houseId, amount: -20 })
    expect(result.withdrawnBy).toBeUndefined()
    expect(
      payments.map(({ toId, amount, token }) => ({ toId, amount, token }))
    ).toEqual(
      expect.arrayContaining([
        { toId: 'bob', amount: 180, token: 'CASH' },
        { toId: houseId, amount: 20, token: 'CASH' },
      ])
    )
    expect(payments).toHaveLength(2)
    expect(inserted.find((p) => p.userId === 'bob')).toMatchObject({
      userId: 'bob',
      amount: -180,
      withdrawnBy: houseId,
    })
  }
)

it.each([
  'resolved',
  'deleted',
  'other mechanism',
  'non-creator',
  'cash creator',
  'zero caller',
  'negative caller',
  'whole contribution',
  'above contribution',
  'pool floor',
])('rejects %s without recording a payment or provision', async (scenario) => {
  let uid = 'alice'
  let amount = 300
  if (scenario === 'resolved') contract.isResolved = true
  if (scenario === 'deleted') contract.deleted = true
  if (scenario === 'other mechanism')
    Object.assign(contract, { mechanism: 'cpmm-multi-2' })
  if (scenario === 'non-creator') uid = 'bob'
  if (scenario === 'cash creator') contract.token = 'CASH'
  if (scenario === 'zero caller') liquidities.push(lp('alice', -1000, 'aw'))
  if (scenario === 'negative caller') liquidities.push(lp('alice', -1100, 'aw'))
  if (scenario === 'whole contribution') amount = 6000
  if (scenario === 'above contribution') amount = 6001
  if (scenario === 'pool floor') amount = 1201
  await expect(invoke(amount, uid)).rejects.toMatchObject({ code: 403 })
  expect(payments).toHaveLength(0)
  expect(inserted).toHaveLength(0)
  expect(updateContract).not.toHaveBeenCalled()
  expect(createLiquidityReturnedNotifications).not.toHaveBeenCalled()
})

it('announces balances only once the withdrawal has committed, from the attempt that did', async () => {
  let calls = 0
  jest.mocked(runTransactionWithRetries).mockImplementation(async (fn) => {
    const snapshot = { ...contract }
    const savedLiquidities = [...liquidities]
    await expect(fn(transaction)).rejects.toThrow('serialization failure')
    // What PostgreSQL's rollback of the failed attempt does.
    Object.assign(contract, snapshot)
    liquidities = savedLiquidities
    inserted = []
    payments = []
    expect(broadcastUserUpdates).not.toHaveBeenCalled()
    return fn(transaction)
  })
  jest
    .mocked(runTxnOutsideBetQueue)
    .mockImplementation(async (_pg, payment, _profit, onUserUpdates) => {
      calls++
      payments.push(payment)
      onUserUpdates?.([
        {
          id: payment.toId,
          balance: calls <= 2 ? -1 : payment.amount,
        } as UserUpdate,
      ])
      if (calls === 2) throw new Error('serialization failure')
      return {} as Awaited<ReturnType<typeof runTxnOutsideBetQueue>>
    })
  const response = await invoke(300)
  expect(broadcastUserUpdates).not.toHaveBeenCalled()
  await response.continue?.()
  expect(broadcastUserUpdates).toHaveBeenCalledTimes(1)
  expect(jest.mocked(broadcastUserUpdates).mock.calls[0][0]).toEqual([
    { id: 'alice', balance: 50 },
    { id: 'bob', balance: 150 },
    { id: 'carol', balance: 100 },
  ])
})

it('announces nothing when a credit fails', async () => {
  jest.mocked(runTxnOutsideBetQueue).mockRejectedValue(new Error('failed'))
  await expect(invoke(300)).rejects.toThrow('failed')
  expect(broadcastUserUpdates).not.toHaveBeenCalled()
  expect(broadcastNewSubsidy).not.toHaveBeenCalled()
})

it('refuses the whole withdrawal, before writing anything, if a provider account is missing', async () => {
  existingUsers = (ids) => ids.filter((id) => id !== 'bob')
  await expect(invoke(300)).rejects.toMatchObject({ code: 500 })
  expect(updateContract).not.toHaveBeenCalled()
  expect(payments).toHaveLength(0)
  expect(inserted).toHaveLength(0)
  expect(broadcastUserUpdates).not.toHaveBeenCalled()
})

it('counts a rounding residue in pending liquidity as none, and empties it outright when it takes it all', async () => {
  // What taking a float's worth out of an exact decimal can leave.
  contract.subsidyPool = -3.3e-15
  await invoke(300)
  expect(contract.subsidyPool).toBe(0)
  expect(contract.pool.YES + contract.pool.NO).toBeLessThan(900 + 2100)
  contract.subsidyPool = 99.66666666666667
  await invoke(99.66666666666667)
  expect(jest.mocked(updateContract).mock.calls.at(-1)?.[2]).toMatchObject({
    subsidyPool: 0,
  })
  expect(contract.subsidyPool).toBe(0)
})

it('refuses, writing nothing, when pending liquidity is negative by more than rounding', async () => {
  contract.subsidyPool = -1
  await expect(invoke(300)).rejects.toMatchObject({ code: 500 })
  expect(updateContract).not.toHaveBeenCalled()
  expect(payments).toHaveLength(0)
})

it('refuses, writing nothing, a withdrawal so close to everything the providers put in that rounding would move their shares', async () => {
  // About 41% / 59% of Ṁ6,201 between two providers, and pools worth far
  // more after trading: withdrawing all but a hair of it would leave each
  // remainder a rounding error, and resolution would split the pools by
  // those.
  contract.pool = { YES: 20000, NO: 20000 }
  contract.subsidyPool = 0
  liquidities = [lp('alice', 2560.4, 'a'), lp('bob', 3640.6, 'b')]
  await expect(invoke(6200.999999999998)).rejects.toMatchObject({ code: 403 })
  await expect(invoke(6200.999999999998)).rejects.toThrow(
    /keep each one's share exact/
  )
  expect(payments).toHaveLength(0)
  expect(updateContract).not.toHaveBeenCalled()
  // Leaving Ṁ2 (each keeps more than a ten-thousandth of what is on their
  // rows) keeps the shares exact.
  await invoke(6199)
  const remaining = (id: string) =>
    liquidities.filter((l) => l.userId === id).reduce((t, l) => t + l.amount, 0)
  expect(
    remaining('alice') / (remaining('alice') + remaining('bob'))
  ).toBeCloseTo(2560.4 / 6201, 9)
})

it('refuses all but a hair of the providers money whatever order their rows come in, writing nothing', async () => {
  // Rows of 1,000 and 0.1 each: summed in one order the remainders give
  // 50/50, in another about 44/56, a swing of most of the pools.
  contract.pool = { YES: 20000, NO: 20000 }
  contract.subsidyPool = 0
  const rows = [
    lp('alice', 1000, 'a1'),
    lp('bob', 1000, 'b1'),
    lp('alice', 0.1, 'a2'),
    lp('bob', 0.1, 'b2'),
  ]
  for (const order of [rows, [...rows].reverse()]) {
    liquidities = [...order]
    await expect(invoke(2000.1999999999998)).rejects.toMatchObject({
      code: 403,
    })
  }
  expect(payments).toHaveLength(0)
  expect(updateContract).not.toHaveBeenCalled()
})

it('announces the market, balances and pools only once it has committed', async () => {
  const response = await invoke(1100)
  // Every write held its announcement.
  for (const call of jest.mocked(updateContract).mock.calls)
    expect(call[3]).toEqual({ broadcast: false })
  expect(broadcastUpdatedContract).not.toHaveBeenCalled()
  await response.continue?.()
  expect(broadcastUpdatedContract).toHaveBeenCalledTimes(1)
  expect(jest.mocked(broadcastUpdatedContract).mock.calls[0]).toEqual([
    'public',
    expect.objectContaining({
      id: 'market',
      subsidyPool: 0,
      totalLiquidity: 5800 - 1100,
      pool: { YES: 200, NO: 1400 },
    }),
  ])
})

it('locks the market row before reading it', async () => {
  await invoke(300)
  const lock = jest.mocked(transaction.oneOrNone).mock.invocationCallOrder[0]
  const read = jest.mocked(getContract).mock.invocationCallOrder[0]
  expect(jest.mocked(transaction.oneOrNone).mock.calls[0][0]).toMatch(
    /from contracts where id = \$1 for update/
  )
  expect(lock).toBeLessThan(read)
})

// The pool path's switch, set per test and put back as committed after.
const flags = contractFlags as { LINKED_MULTI_POOL_WITHDRAWAL_ENABLED: boolean }
const committedPoolSwitch = flags.LINKED_MULTI_POOL_WITHDRAWAL_ENABLED
const setPoolSwitch = (on: boolean) => {
  flags.LINKED_MULTI_POOL_WITHDRAWAL_ENABLED = on
}
afterAll(() => setPoolSwitch(committedPoolSwitch))

describe('a linked cpmm-multi-2 market', () => {
  const answers = [
    { id: 'a', poolYes: 400, poolNo: 900, p: 0.4, subsidyPool: 30 },
    { id: 'b', poolYes: 700, poolNo: 500, p: 0.3, subsidyPool: 20 },
    { id: 'c', poolYes: 1000, poolNo: 300, p: 0.2, subsidyPool: 0 },
  ] as Answer[]
  const linked = () => contract as unknown as { answers: Answer[] }
  beforeEach(() => {
    Object.assign(contract, {
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: true,
      answers: structuredClone(answers),
    })
    // A subsidy to one answer counts toward the market's weights too.
    liquidities[1].answerId = 'b'
    setPoolSwitch(true)
  })
  const payoutsFor = (resolutions: { [answerId: string]: number }) =>
    Object.fromEntries(
      getMultiLiquidityPoolPayouts(
        linked().answers,
        resolutions,
        liquidities,
        contract.subsidyPool
      ).map(({ userId, payout }) => [userId, payout])
    )
  const scenarios: { [answerId: string]: number }[] = [
    { a: 1 },
    { b: 1 },
    { c: 1 },
    { a: 0.2, b: 0.3, c: 0.5 },
  ]

  it('returns pending liquidity in proportion and leaves what every provider ends with, whichever way it resolves', async () => {
    const before = scenarios.map(payoutsFor)
    const oldAnswers = structuredClone(linked().answers)
    const response = await invoke(300)
    expect(response.result).toMatchObject({ userId: 'alice', amount: -50 })
    expect(contract.subsidyPool).toBe(100)
    expect(contract.totalLiquidity).toBe(5500)
    // The answers' pools and their own pending subsidy are untouched.
    expect(linked().answers).toEqual(oldAnswers)
    expect(
      payments.reduce((total, payment) => total + payment.amount, 0)
    ).toBeCloseTo(300, 10)
    scenarios.forEach((resolutions, i) => {
      const after = payoutsFor(resolutions)
      for (const { toId, amount } of payments)
        expect(after[toId] + amount).toBeCloseTo(before[i][toId], 8)
    })
  })

  it('does the same over repeated withdrawals, down to no pending liquidity', async () => {
    const before = scenarios.map(payoutsFor)
    await invoke(100)
    await invoke(300)
    expect(contract.subsidyPool).toBe(0)
    scenarios.forEach((resolutions, i) => {
      const after = payoutsFor(resolutions)
      for (const userId of ['alice', 'bob', 'carol']) {
        const credited = payments
          .filter((p) => p.toId === userId)
          .reduce((s, p) => s + p.amount, 0)
        expect(after[userId] + credited).toBeCloseTo(before[i][userId], 8)
      }
    })
  })

  it('takes what is beyond the pending liquidity out of the pools, holding every price, and changes nothing any provider ends with', async () => {
    const before = scenarios.map(payoutsFor)
    const probsBefore = linked().answers.map((a) =>
      getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
    )
    const response = await invoke(1000)
    expect(response.result).toMatchObject({
      userId: 'alice',
      amount: expect.closeTo(-1000 / 6, 10),
    })
    expect(contract.subsidyPool).toBe(0)
    expect(contract.totalLiquidity).toBe(4800)
    linked().answers.forEach((a, i) => {
      expect(
        getCpmmProbability({ YES: a.poolYes, NO: a.poolNo }, a.p)
      ).toBeCloseTo(probsBefore[i], 9)
      expect(a.prob).toBeCloseTo(probsBefore[i], 9)
      // Their own pending subsidy is untouched.
      expect(a.subsidyPool).toBe(answers[i].subsidyPool)
    })
    scenarios.forEach((resolutions, i) => {
      const after = payoutsFor(resolutions)
      for (const { toId, amount } of payments)
        expect(after[toId] + amount).toBeCloseTo(before[i][toId], 8)
    })
    // The new pools are announced once it has committed.
    expect(broadcastUpdatedAnswers).not.toHaveBeenCalled()
    await response.continue?.()
    expect(broadcastUpdatedAnswers).toHaveBeenCalledWith(
      'market',
      expect.arrayContaining(
        answers.map(({ id }) =>
          expect.objectContaining({ id, poolYes: expect.any(Number) })
        )
      )
    )
  })

  it('with the switch off, refuses what is beyond the pending liquidity and writes nothing', async () => {
    setPoolSwitch(false)
    const refusal = invoke(401)
    await expect(refusal).rejects.toMatchObject({ code: 403 })
    await expect(refusal).rejects.toThrow(/Only liquidity still waiting/)
    expect(payments).toHaveLength(0)
    expect(updateAnswers).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
    // What is pending still comes out.
    await invoke(400)
    expect(contract.subsidyPool).toBe(0)
    expect(updateAnswers).not.toHaveBeenCalled()
  })

  it('refuses more than the pools can give, saying how much can be', async () => {
    // 400 pending, and 800 from these pools before c's NO side reaches 100.
    const refusal = invoke(1201)
    await expect(refusal).rejects.toMatchObject({ code: 403 })
    await expect(refusal).rejects.toThrow(
      /at most \D*1200\.00 can be withdrawn/
    )
    expect(payments).toHaveLength(0)
    expect(updateAnswers).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
    // The amount named goes through, taking c's NO side to the floor.
    await invoke(1200)
    expect(linked().answers.find((a) => a.id === 'c')!.poolNo).toBeCloseTo(
      100,
      6
    )
  })

  it('loses a provider at most the Ṁ0.001 that resolution leaves out of any payout', async () => {
    // A provider with a sliver of the market: once half of it is given back,
    // what is left of their payout is under the cut-off.
    Object.assign(contract, {
      subsidyPool: 100,
      answers: [
        { id: 'a', poolYes: 50, poolNo: 50, p: 0.5, subsidyPool: 0 },
        { id: 'b', poolYes: 50, poolNo: 50, p: 0.5, subsidyPool: 0 },
      ],
    })
    liquidities = [lp('alice', 199.999, 'a'), lp('dust', 0.001, 'd')]
    const before = payoutsFor({ a: 1 })
    expect(before.dust).toBeCloseTo(0.001, 12)
    await invoke(100)
    const after = payoutsFor({ a: 1 })
    const back = payments.find((p) => p.toId === 'dust')!.amount
    expect(back).toBeCloseTo(0.0005, 12)
    expect(after.dust).toBeUndefined()
    expect(before.dust - back).toBeLessThanOrEqual(0.001)
    // Everyone else ends exactly as before.
    const aliceBack = payments.find((p) => p.toId === 'alice')!.amount
    expect(after.alice + aliceBack).toBeCloseTo(before.alice, 9)
  })

  it.each([
    ['a resolved answer', 100, { resolvedAnswer: true }],
    ['answers that need not sum to one', 100, { shouldAnswersSumToOne: false }],
    ['cpmm-multi-1', 100, { mechanism: 'cpmm-multi-1' }],
    ['a numeric market', 100, { outcomeType: 'NUMBER' }],
  ])(
    'refuses %s without recording a payment or provision',
    async (_label, amount, change: Record<string, unknown>) => {
      const { resolvedAnswer, ...rest } = change
      Object.assign(contract, rest)
      if (resolvedAnswer) linked().answers[0].resolution = 'NO'
      await expect(invoke(amount)).rejects.toMatchObject({ code: 403 })
      expect(payments).toHaveLength(0)
      expect(inserted).toHaveLength(0)
      expect(updateContract).not.toHaveBeenCalled()
    }
  )
})
