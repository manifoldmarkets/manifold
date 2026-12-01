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
import { removeContractLiquidityInTx } from 'shared/remove-contract-liquidity'
import {
  getCpmmLiquidityPoolWeights,
  getCpmmPoolValue,
  getCpmmProbability,
  getNewLiquidityShares,
} from 'common/calculate-cpmm'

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
  FieldVal: {
    increment: (delta: number) => () => String(delta),
  },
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
// The largest trading position and loans of the providers on the market.
let largestPosition = 0
// The add rows a withdrawal lowered the pending liquidity of, as written.
let pendingWrites: { id: string; after: number; before: number }[]
// A pending balance less what is taken off it, as the SQL writes it: never
// below 0, 0 within a rounding where all of it goes, and nothing written
// (undefined) more than a rounding below 0.
const takenOff = (
  stored: number,
  taken: number,
  all: boolean,
  slack: number
) => {
  const left = stored - taken
  if (left < -slack) return undefined
  return all && left <= slack ? 0 : Math.max(0, left)
}
const transaction = {
  // The market's lock, the check for a caller's key, and each add row's
  // pending liquidity lowered from what it was read as.
  oneOrNone: jest.fn(async (sql: string, values: unknown[]) => {
    if (/kickoffActionKey/.test(sql))
      return liquidities.some(
        (l) => l.kickoffActionKey === (values as string[])[1]
      )
        ? {}
        : null
    if (/update contract_liquidity/.test(sql)) {
      // Lowered by what comes off it (takeOffRowPending).
      const [, id, taken, before, all, slack] = values as [
        string,
        string,
        number,
        number,
        boolean,
        number
      ]
      const l = liquidities.find((x) => x.id === id)
      if (!l || l.pending !== before) return null
      const after = takenOff(before, taken, all, slack)
      if (after === undefined) return null
      l.pending = after
      pendingWrites.push({ id, after: l.pending, before })
      return { liquidity_id: id }
    }
    // The market's own pending liquidity, and an answer's, lowered the same
    // way (takeOffPending).
    if (/update contracts/.test(sql)) {
      const [, taken, all, slack] = values as [string, number, boolean, number]
      const after = takenOff(contract.subsidyPool ?? 0, taken, all, slack)
      if (after === undefined) return null
      contract.subsidyPool = after
      return { subsidy_pool: contract.subsidyPool }
    }
    if (/update answers/.test(sql)) {
      const [id, taken, all, slack] = values as [
        string,
        number,
        boolean,
        number
      ]
      const answer = (
        contract as unknown as { answers: Answer[] }
      ).answers.find((a) => a.id === id)!
      const after = takenOff(answer.subsidyPool ?? 0, taken, all, slack)
      if (after === undefined) return null
      answer.subsidyPool = after
      return { subsidy_pool: answer.subsidyPool }
    }
    return {}
  }),
  // The answers' locks.
  manyOrNone: jest.fn(async () => []),
  // The providers' largest position.
  one: jest.fn(
    async (
      _sql: string,
      _values: unknown[],
      cb?: (row: { scale: number }) => number
    ) => cb!({ scale: largestPosition })
  ),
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

// The switches, set per test and put back as committed after: LP shares
// (off, and no row carrying them: as branch A withdrew), and the pool path
// of linked markets.
const flags = contractFlags as {
  LINKED_MULTI_POOL_WITHDRAWAL_ENABLED: boolean
  LP_UNITS_ENABLED: boolean
}
const committedPoolSwitch = flags.LINKED_MULTI_POOL_WITHDRAWAL_ENABLED
const committedUnits = flags.LP_UNITS_ENABLED
const setPoolSwitch = (on: boolean) => {
  flags.LINKED_MULTI_POOL_WITHDRAWAL_ENABLED = on
}
const setUnits = (on: boolean) => {
  flags.LP_UNITS_ENABLED = on
}
afterAll(() => {
  setPoolSwitch(committedPoolSwitch)
  setUnits(committedUnits)
})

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
  setUnits(false)
  pendingWrites = []
  largestPosition = 0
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
      return { id: `txn-${payments.length}` } as Awaited<
        ReturnType<typeof runTxnOutsideBetQueue>
      >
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

it('counts a rounding residue in pending liquidity as none, leaves it as it is, and empties pending outright when it takes it all', async () => {
  // What taking a float's worth out of an exact decimal could leave. The
  // withdrawal takes none of it, so nothing is written to it: no balance
  // below 0 is set to 0 unless what is taken off covers it.
  contract.subsidyPool = -3.3e-15
  await invoke(300)
  expect(contract.subsidyPool).toBe(-3.3e-15)
  expect(contract.pool.YES + contract.pool.NO).toBeLessThan(900 + 2100)
  contract.subsidyPool = 99.66666666666667
  await invoke(99.66666666666667)
  // Set to 0 outright, not lowered by what it was read as.
  const marketWrites = (
    transaction.oneOrNone as unknown as jest.Mock
  ).mock.calls.filter(([sql]) => /update contracts/.test(sql))
  expect(marketWrites.at(-1)?.[1].slice(0, 3)).toEqual([
    'market',
    99.66666666666667,
    true,
  ])
  expect(contract.subsidyPool).toBe(0)
})

it('refuses, writing nothing, when pending liquidity is negative by more than rounding', async () => {
  contract.subsidyPool = -1
  await expect(invoke(300)).rejects.toMatchObject({ code: 500 })
  expect(updateContract).not.toHaveBeenCalled()
  expect(payments).toHaveLength(0)
})

it('lets all but a hair of the providers money out of pools worth more, burning the same fraction of every share', async () => {
  // About 41% / 59% of Ṁ6,201 between two providers, out of pools worth
  // Ṁ20,000: everyone's shares fall by 6,201 / 20,000, so a share keeps its
  // value and nobody's share of what is left moves.
  setUnits(true)
  contract.pool = { YES: 20000, NO: 20000 }
  contract.subsidyPool = 0
  liquidities = [lp('alice', 2560.4, 'a'), lp('bob', 3640.6, 'b')]
  const before = getCpmmLiquidityPoolWeights(liquidities)
  await invoke(6200.999999999998)
  const fraction = 6200.999999999998 / 20000
  expect(inserted.find((r) => r.userId === 'alice')?.shares).toBeCloseTo(
    -2560.4 * fraction,
    9
  )
  expect(inserted.find((r) => r.userId === 'bob')?.shares).toBeCloseTo(
    -3640.6 * fraction,
    9
  )
  const after = getCpmmLiquidityPoolWeights(liquidities)
  expect(after.alice).toBeCloseTo(before.alice, 12)
  expect(after.bob).toBeCloseTo(before.bob, 12)
})

it('refuses, writing nothing, a withdrawal of all but a hair of what the pools are worth, naming how much can be', async () => {
  // Ṁ100,000,000 pending on a pool at its floor, worth Ṁ100 more: taking all
  // of the pending liquidity burns all but a millionth of every share, and
  // rounding what is left would move the providers' shares by more than
  // the bound allows at these payouts.
  setUnits(true)
  contract.pool = { YES: 100, NO: 100 }
  contract.subsidyPool = 1e8
  contract.totalLiquidity = 1e8 + 100
  liquidities = [lp('alice', 41000041.3, 'a'), lp('bob', 59000058.7, 'b')]
  const refusal = invoke(1e8)
  await expect(refusal).rejects.toMatchObject({ code: 403 })
  await expect(refusal).rejects.toThrow(
    /too close to everything.*at most \D*[\d,.]+ can be withdrawn/
  )
  expect(payments).toHaveLength(0)
  expect(updateContract).not.toHaveBeenCalled()
  // The amount it names goes through.
  const message = await refusal.catch((e: Error) => e.message)
  const most = Number(
    (message as string).match(/at most \D*([\d,.]+) can/)![1].replace(/,/g, '')
  )
  expect(most).toBeGreaterThan(9.9e7)
  expect(most).toBeLessThan(1e8)
  await invoke(most)
  expect(payments.length).toBeGreaterThan(0)
})

it('names, on refusing more than the pool can give, an amount that goes through (the second reviewer)', async () => {
  // One provider's Ṁ1,000 in a pool of 1,000 a side, nothing pending: their
  // net is Ṁ1,000, but the pool keeps 100 a side, so Ṁ900 is the most.
  setUnits(true)
  contract.pool = { YES: 1000, NO: 1000 }
  contract.subsidyPool = 0
  contract.totalLiquidity = 1000
  liquidities = [lp('alice', 1000, 'a')]
  const refusal = invoke(1001)
  await expect(refusal).rejects.toThrow(
    /Remaining liquidity too low: at most \D*900(\.00)? can be withdrawn/
  )
  expect(payments).toHaveLength(0)
  await invoke(900)
  expect(payments.length).toBeGreaterThan(0)
})

it('pays no provider back more than they put in: each is held at their net, and keeps the LP shares they were not paid for', async () => {
  // Pools worth far more than the Ṁ6,201 put in: the providers' shares are
  // worth more than that, but a cancellation refunds each one's net, so no
  // withdrawal may take a net below 0.
  setUnits(true)
  contract.pool = { YES: 20000, NO: 20000 }
  contract.subsidyPool = 0
  liquidities = [lp('alice', 2560.4, 'a'), lp('bob', 3640.6, 'b')]
  const before = getCpmmLiquidityPoolWeights(liquidities)
  await invoke(10000)
  // Each is paid back exactly what they put in, out of the pool, which
  // gives up that and no more: it ends deeper than asked.
  expect(Object.fromEntries(payments.map((p) => [p.toId, p.amount]))).toEqual({
    alice: 2560.4,
    bob: 3640.6,
  })
  expect(contract.pool.YES).toBeCloseTo(20000 - 6201, 9)
  expect(contract.pool.NO).toBeCloseTo(20000 - 6201, 9)
  for (const id of ['alice', 'bob'])
    expect(
      liquidities
        .filter((l) => l.userId === id)
        .reduce((t, l) => t + l.amount, 0)
    ).toBeCloseTo(0, 9)
  // They burned the shares what they were paid is worth, Ṁ20,000 / 6,201
  // a share, so their shares of what is left stay as they were.
  const after = getCpmmLiquidityPoolWeights(liquidities)
  expect(after.alice).toBeCloseTo(before.alice, 12)
  expect(inserted.find((r) => r.userId === 'alice')?.shares).toBeCloseTo(
    (-2560.4 * 6201) / 20000,
    9
  )
})

it('refuses, writing nothing, all that the providers have put in, before LP shares', async () => {
  // As branch A: strictly less than the providers' net total.
  contract.pool = { YES: 20000, NO: 20000 }
  contract.subsidyPool = 0
  liquidities = [lp('alice', 2560.4, 'a'), lp('bob', 3640.6, 'b')]
  const refusal = invoke(6201)
  await expect(refusal).rejects.toMatchObject({ code: 403 })
  await expect(refusal).rejects.toThrow(/so less than that can be withdrawn/)
  expect(payments).toHaveLength(0)
  expect(updateContract).not.toHaveBeenCalled()
  await invoke(6200.99)
  expect(inserted.every((r) => r.shares === undefined)).toBe(true)
})

it('lets all but a hair out of providers whose rows come to the same, leaving them the same shares whatever order the rows are read in', async () => {
  // Rows of 1,000 and 0.1 each. Added up one by one, the remainders of a
  // withdrawal of all but a hair came out 50/50 in one order and about
  // 44/56 in another; added up as the decimals they are kept as, each is
  // exactly 1e-13 in every order.
  contract.pool = { YES: 20000, NO: 20000 }
  contract.subsidyPool = 0
  const rows = [
    lp('alice', 1000, 'a1'),
    lp('bob', 1000, 'b1'),
    lp('alice', 0.1, 'a2'),
    lp('bob', 0.1, 'b2'),
  ]
  liquidities = [...rows]
  await invoke(2000.1999999999998)
  for (const order of [liquidities, [...liquidities].reverse()])
    expect(getCpmmLiquidityPoolWeights(order)).toEqual({ alice: 0.5, bob: 0.5 })
})

it('keeps every payout of a binary market whose side is nearly empty, the pending liquidity taken', async () => {
  // YES pays the pools 0.0005 shares and the pending 1: taking the 1 left a
  // final pool under the 0.001 below which resolution paid nobody (the
  // first reviewer case).
  contract.pool = { YES: 0.0005, NO: 20000000 }
  contract.subsidyPool = 1
  contract.totalLiquidity = 1000
  liquidities = [lp('alice', 1000, 'a')]
  const before = payouts('YES')
  expect(before.alice).toBeCloseTo(1.0005, 12)
  await invoke(1)
  const back = payments.find((p) => p.toId === 'alice')!.amount
  expect(Math.abs(payouts('YES').alice + back - before.alice)).toBeLessThan(
    1e-12
  )
})

it("keeps every payout beside a provider whose rows nearly cancel, in any order they're read", async () => {
  // Bob's rows come to about 2.3e-9, which added up one by one is 0 in the
  // order the withdrawal read them and more in another: he was left out of
  // the withdrawal and resolution then paid him Ṁ11.64 of Alice's (the
  // first reviewer's). Added up exactly he gets his sliver back and keeps
  // his share.
  contract.pool = { YES: 1e8, NO: 1e8 }
  contract.subsidyPool = 0
  liquidities = [
    lp('alice', 100, 'a'),
    lp('bob', 1e6, 'b0'),
    ...Array.from({ length: 100 }, (_, i) => lp('bob', 0.1, 'b' + (i + 1))),
    lp('bob', -1000009.9999999977, 'bw'),
  ]
  const before = { YES: payouts('YES'), NO: payouts('NO') }
  expect(before.YES.bob).toBeGreaterThan(0.002)
  await invoke(99.98)
  expect(payments.map((p) => p.toId).sort()).toEqual(['alice', 'bob'])
  const back = (id: string) => payments.find((p) => p.toId === id)!.amount
  for (const order of [[...liquidities], [...liquidities].reverse()]) {
    liquidities = order
    for (const outcome of ['YES', 'NO'] as const)
      for (const id of ['alice', 'bob'])
        expect(
          Math.abs(payouts(outcome)[id] + back(id) - before[outcome][id])
        ).toBeLessThan(1e-4)
  }
})

it('lets fresh funding out after a withdrawal of nearly everything', async () => {
  // Alice and Bob put in 1,000 each, worth what they put in, and 1,899.60
  // comes out; then Bob adds 1,000, which the old rule on each provider's
  // lifetime rows held in (the first reviewer's). The add is issued shares
  // at what the pools are worth then, as the add endpoint does.
  contract.pool = { YES: 100, NO: 100 }
  contract.subsidyPool = 1900
  contract.totalLiquidity = 2000
  liquidities = [lp('alice', 1000, 'a'), lp('bob', 1000, 'b')]
  await invoke(1899.6)
  const value = getCpmmPoolValue(
    contract.pool,
    contract.p,
    contract.subsidyPool
  )
  liquidities.push({
    ...lp('bob', 1000, 'b2'),
    shares: getNewLiquidityShares(liquidities, 1000, value),
  })
  contract.subsidyPool += 1000
  await invoke(1)
  await invoke(999)
  expect(contract.subsidyPool).toBeCloseTo(0.4, 9)
  // Bob holds 95% of the shares after his add, so he got 95% of the 1,000
  // back; Alice's share is worth the 50 she left in.
  const bobBack = payments
    .slice(-4)
    .filter((p) => p.toId === 'bob')
    .reduce((t, p) => t + p.amount, 0)
  const bobShares = liquidities
    .filter((l) => l.userId === 'bob')
    .reduce((t, l) => t + (l.shares ?? l.amount), 0)
  const allShares = liquidities.reduce((t, l) => t + (l.shares ?? l.amount), 0)
  expect(bobBack).toBeCloseTo((1000 * bobShares) / allShares, 6)
  expect(bobBack).toBeGreaterThan(950)
})

it('lets a market withdraw beside a provider whose old rows left them a little', async () => {
  // A's 1,000 and -999.9 leave 0.1, under the ten-thousandth of their rows
  // the old rule wanted kept, so nothing could come out (the second
  // reviewer's).
  contract.subsidyPool = 1000
  liquidities = [
    lp('a', 1000, 'a1'),
    lp('a', -999.9, 'a2'),
    lp('alice', 1000, 'b'),
  ]
  await invoke(1)
  expect(payments.map((p) => p.toId).sort()).toEqual(['a', 'alice'])
})

it('refuses, writing nothing, where a provider holds so large a position that their payout could round away the bound', async () => {
  // A provider with 1e13 winning shares: their liquidity payout and their
  // trading payout are credited as one amount, an ulp of which is Ṁ0.002
  // (the second reviewer case). Resolution can't keep Ṁ0.0001 there. (On
  // a market that keeps no LP shares a withdrawal is as branch A's, which
  // had no such bound.)
  setUnits(true)
  largestPosition = 1e13
  const refused = invoke(300)
  await expect(refused).rejects.toMatchObject({ code: 403 })
  // The refusal says how much can be withdrawn: nothing.
  await expect(refused).rejects.toThrow(/at most \D*0\.00 can be withdrawn/)
  expect(payments).toHaveLength(0)
  expect(updateContract).not.toHaveBeenCalled()
  expect(jest.mocked(transaction.one).mock.calls[0][1]).toEqual([
    'market',
    expect.arrayContaining(['alice', 'bob', 'carol']),
    expect.any(Number),
  ])
  // A position of a million shares is far inside it.
  largestPosition = 1e6
  await invoke(300)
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

describe('a linked cpmm-multi-2 market', () => {
  const answers = [
    {
      id: 'a',
      poolYes: 400,
      poolNo: 900,
      p: 0.4,
      subsidyPool: 30,
      totalLiquidity: 130,
    },
    {
      id: 'b',
      poolYes: 700,
      poolNo: 500,
      p: 0.3,
      subsidyPool: 20,
      totalLiquidity: 120,
    },
    {
      id: 'c',
      poolYes: 1000,
      poolNo: 300,
      p: 0.2,
      subsidyPool: 0,
      totalLiquidity: 100,
    },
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

  it('takes all pending liquidity and then the pools, holding every price, and changes nothing any provider ends with', async () => {
    setUnits(true)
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
      // Every answer's pending liquidity came out first, with the market's.
      expect(a.subsidyPool).toBe(0)
      expect(a.totalLiquidity).toBe(
        answers[i].totalLiquidity - answers[i].subsidyPool
      )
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
    // 450 pending (the market's 400 and the answers' 50), and 800 from
    // these pools before c's NO side reaches 100.
    setUnits(true)
    const refusal = invoke(1251)
    await expect(refusal).rejects.toMatchObject({ code: 403 })
    await expect(refusal).rejects.toThrow(
      /at most \D*1250\.00 can be withdrawn/
    )
    expect(payments).toHaveLength(0)
    expect(updateAnswers).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
    // The amount named goes through, taking c's NO side to the floor.
    await invoke(1250)
    expect(linked().answers.find((a) => a.id === 'c')!.poolNo).toBeCloseTo(
      100,
      6
    )
  })

  it('keeps a provider with a sliver whole: resolution pays their share however small', async () => {
    // A provider with a sliver of the market: once half of it is given back,
    // what is left of their payout is under Ṁ0.001, which resolution used to
    // leave out.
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
    const back = (id: string) => payments.find((p) => p.toId === id)!.amount
    expect(back('dust')).toBeCloseTo(0.0005, 12)
    expect(after.dust).toBeCloseTo(0.0005, 12)
    // Everyone ends exactly as before.
    for (const id of ['alice', 'dust'])
      expect(Math.abs(after[id] + back(id) - before[id])).toBeLessThan(1e-12)
  })

  it('keeps a sliver of Ṁ0.001 against Ṁ2,000 whole', async () => {
    // The first reviewer's case.
    setUnits(true)
    Object.assign(contract, {
      subsidyPool: 0,
      answers: [
        { id: 'a', poolYes: 1000, poolNo: 1000, p: 0.5, subsidyPool: 0 },
        { id: 'b', poolYes: 1000, poolNo: 1000, p: 0.5, subsidyPool: 0 },
      ],
    })
    liquidities = [lp('alice', 1999.999, 'a'), lp('bob', 0.001, 'b')]
    const before = [payoutsFor({ a: 1 }), payoutsFor({ b: 1 })]
    await invoke(1000)
    const back = (id: string) => payments.find((p) => p.toId === id)!.amount
    const after = [payoutsFor({ a: 1 }), payoutsFor({ b: 1 })]
    after.forEach((payouts, i) => {
      for (const id of ['alice', 'bob'])
        expect(Math.abs(payouts[id] + back(id) - before[i][id])).toBeLessThan(
          1e-4
        )
    })
  })

  it('refuses, writing nothing, a market whose payouts are too large to keep each share exact', async () => {
    // Two answers of 1.8e10 shares a side: the share move and the pools'
    // rounding came to Ṁ0.000102 together (the first reviewer's).
    Object.assign(contract, {
      subsidyPool: 0,
      answers: [
        {
          id: 'a',
          poolYes: 17846815636.847168,
          poolNo: 17846815636.847168,
          p: 0.5,
          subsidyPool: 0,
        },
        {
          id: 'b',
          poolYes: 17846815636.847168,
          poolNo: 17846815636.847168,
          p: 0.5,
          subsidyPool: 0,
        },
      ],
    })
    liquidities = [
      lp('alice', 17.65649068634957, 'a'),
      lp('bob', 47.280566431581974, 'b'),
    ]
    await expect(invoke(64.65)).rejects.toMatchObject({ code: 403 })
    expect(payments).toHaveLength(0)
    expect(updateAnswers).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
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

// The shared core, called as the kickoff job calls it: in the caller's
// transaction, with an amount or an intent, a caller key and switches.
describe('removeContractLiquidityInTx on a market that keeps LP shares', () => {
  // Alice's 1,000 at par in a pool of 1,000 a side; Bob's 200 still his own
  // pending; and 100 pending from before rows carried it, joint.
  const setUp = () => {
    setUnits(true)
    contract.pool = { YES: 1000, NO: 1000 }
    contract.subsidyPool = 300
    contract.totalLiquidity = 1300
    liquidities = [
      lp('alice', 1000, 'a'),
      { ...lp('bob', 200, 'b'), shares: 0, pending: 200 },
    ]
  }
  const withdraw = (
    request: Parameters<typeof removeContractLiquidityInTx>[1]['request'],
    extra: Partial<Parameters<typeof removeContractLiquidityInTx>[1]> = {}
  ) =>
    removeContractLiquidityInTx(transaction, {
      contractId: 'market',
      userId: 'alice',
      request,
      ...extra,
    })

  it("returns every provider's own pending whole, lowers their rows, and pays the joint pending and the pools by shares", async () => {
    setUp()
    const result = await withdraw({ amount: 500 })
    if (!result.ok) throw new Error(result.message)
    // V = the pool at 50% and the joint 100: 1,100 for Alice's 1,000
    // shares. The 300 by shares burns 300 / 1.1 of them.
    expect(result.providers).toEqual([
      {
        userId: 'alice',
        credit: 300,
        ownPending: 0,
        sharesBurned: expect.closeTo(300 / 1.1, 9),
        provisionId: expect.any(String),
        txnId: expect.any(String),
      },
      {
        userId: 'bob',
        credit: 200,
        ownPending: 200,
        sharesBurned: 0,
        provisionId: expect.any(String),
        txnId: expect.any(String),
      },
    ])
    expect(result.pendingRows).toEqual([
      { id: 'b', userId: 'bob', before: 200, after: 0 },
    ])
    expect(pendingWrites).toEqual([{ id: 'b', before: 200, after: 0 }])
    // The add row is lowered in place and keeps its amount; one new row per
    // provider paid.
    expect(liquidities.find((l) => l.id === 'b')).toMatchObject({
      amount: 200,
      shares: 0,
      pending: 0,
    })
    expect(
      inserted.map(({ userId, amount, shares, withdrawnBy }) => ({
        userId,
        amount,
        shares,
        withdrawnBy,
      }))
    ).toEqual([
      {
        userId: 'alice',
        amount: -300,
        shares: expect.closeTo(-300 / 1.1, 9),
        withdrawnBy: undefined,
      },
      { userId: 'bob', amount: -200, shares: 0, withdrawnBy: 'alice' },
    ])
    expect(result.provisions.map((p) => p.id)).toEqual(
      result.providers.map((p) => p.provisionId)
    )
    expect(contract.subsidyPool).toBe(0)
    expect(contract.pool).toEqual({ YES: 800, NO: 800 })
    expect(contract.totalLiquidity).toBe(800)
    // Nothing announced until the caller runs it, after its commit.
    expect(broadcastNewSubsidy).not.toHaveBeenCalled()
    await result.postCommit()
    expect(broadcastNewSubsidy).toHaveBeenCalledWith('market', 'public', -500)
    expect(createLiquidityReturnedNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'market' }),
      expect.objectContaining({ id: 'alice' }),
      [expect.objectContaining({ userId: 'bob', amount: -200 })]
    )
  })

  it('takes the lock as its first statement, then the answers, before reading anything', async () => {
    setUp()
    await withdraw({ amount: 100 })
    const oneOrNone = jest.mocked(transaction.oneOrNone)
    expect(oneOrNone.mock.calls[0][0]).toMatch(
      /^select 1 from contracts where id = \$1 for update$/
    )
    const lock = oneOrNone.mock.invocationCallOrder[0]
    const answersLock = jest.mocked(transaction.manyOrNone).mock
      .invocationCallOrder[0]
    expect(jest.mocked(transaction.manyOrNone).mock.calls[0][0]).toMatch(
      /from answers where contract_id = \$1 order by id for update/
    )
    expect(lock).toBeLessThan(answersLock)
    expect(answersLock).toBeLessThan(
      jest.mocked(getContract).mock.invocationCallOrder[0]
    )
    expect(answersLock).toBeLessThan(
      jest.mocked(getUser).mock.invocationCallOrder[0]
    )
  })

  it("stamps the caller's key on the provisions and txns it writes, not on the add rows, and refuses a second run", async () => {
    setUp()
    const key = 'kickoff:market:withdraw:1:0'
    const result = await withdraw(
      { amount: 500 },
      { provisionData: { kickoffActionKey: key } }
    )
    if (!result.ok) throw new Error(result.message)
    expect(inserted.map((r) => r.kickoffActionKey)).toEqual([key, key])
    expect(payments.map((p) => p.data)).toEqual([
      { kickoffActionKey: key },
      { kickoffActionKey: key },
    ])
    expect(liquidities.find((l) => l.id === 'b')!.kickoffActionKey).toBe(
      undefined
    )
    // A second run with the key: refused under the lock, nothing written.
    jest.clearAllMocks()
    payments = []
    const again = await withdraw(
      { amount: 1 },
      { provisionData: { kickoffActionKey: key } }
    )
    expect(again).toMatchObject({
      ok: false,
      code: 'already-withdrawn',
      status: 409,
    })
    expect(payments).toHaveLength(0)
    expect(updateContract).not.toHaveBeenCalled()
    expect(getContract).not.toHaveBeenCalled()
  })

  it('returns a refusal as data, naming the most that passes, and writes nothing', async () => {
    setUp()
    const over = await withdraw({ amount: 1201 })
    expect(over).toMatchObject({ ok: false, code: 'floor', status: 403 })
    if (over.ok) throw new Error('accepted')
    expect(over.mostWithdrawable).toBe(1200)
    const notCreator = await withdraw({ amount: 10 }, { userId: 'bob' })
    expect(notCreator).toMatchObject({ ok: false, code: 'not-permitted' })
    expect(payments).toHaveLength(0)
    expect(inserted).toHaveLength(0)
    expect(pendingWrites).toHaveLength(0)
    expect(updateContract).not.toHaveBeenCalled()
  })

  it('pays nothing if an add row changed since it was read', async () => {
    setUp()
    // Something wrote the row outside the market's lock.
    jest
      .mocked(transaction.map)
      .mockImplementationOnce(
        async () =>
          liquidities.map((l) =>
            l.id === 'b' ? { ...l, pending: 150 } : { ...l }
          ) as never
      )
    await expect(withdraw({ amount: 500 })).rejects.toMatchObject({
      code: 500,
    })
    expect(payments).toHaveLength(0)
    expect(inserted).toHaveLength(0)
  })

  it('takes all pending and the pools down to a worst-case payout when asked to', async () => {
    setUp()
    const result = await withdraw({ allPendingThenPoolsDownTo: 600 })
    if (!result.ok) throw new Error(result.message)
    expect(result.plan.amountAsked).toBeCloseTo(300 + 400, 9)
    expect(contract.subsidyPool).toBe(0)
    expect(contract.pool).toEqual({ YES: 600, NO: 600 })
    expect(
      Object.fromEntries(result.providers.map((p) => [p.userId, p.credit]))
    ).toEqual({ alice: expect.closeTo(500, 9), bob: 200 })
  })

  it('evaluates with the switches it is given, whatever is committed', async () => {
    // Rows from before LP shares, both switches committed off: as branch A,
    // a linked market gives back only its pending liquidity...
    setUnits(false)
    Object.assign(contract, {
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: true,
      subsidyPool: 0,
      answers: [
        { id: 'x', poolYes: 1000, poolNo: 1000, p: 0.5, subsidyPool: 0 },
        { id: 'y', poolYes: 1000, poolNo: 1000, p: 0.5, subsidyPool: 0 },
      ],
    })
    liquidities = [lp('alice', 2000, 'a')]
    expect(await withdraw({ amount: 500 })).toMatchObject({
      ok: false,
      code: 'linked-pools',
    })
    // ...and with both on, as a dry run evaluates it, the pools give too.
    const dry = await withdraw(
      { amount: 500 },
      { switches: { lpUnitsEnabled: true, linkedPoolWithdrawalEnabled: true } }
    )
    expect(dry).toMatchObject({ ok: true })
    expect(payments).toEqual([
      expect.objectContaining({ toId: 'alice', amount: 500 }),
    ])
  })
})

it('withdraws as branch A did from a market that keeps no LP shares, as large as the magnitude limit', async () => {
  // A 1e9 pool and one provider at par (#4391): no settlement bound. (Past
  // the limit, as branch A's 1e10 was, a withdrawal is refused.)
  contract.pool = { YES: 1e9, NO: 1e9 }
  contract.subsidyPool = 0
  contract.totalLiquidity = 1e9
  liquidities = [lp('alice', 1e9, 'a')]
  await invoke(1)
  expect(contract.pool).toEqual({ YES: 1e9 - 1, NO: 1e9 - 1 })
  expect(payments).toEqual([
    expect.objectContaining({ toId: 'alice', amount: 1 }),
  ])
})
