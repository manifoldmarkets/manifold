// A withdrawal lowers every pending balance it takes from in SQL, as the
// exact decimal it is kept as less what leaves it, or sets it to 0 where all
// of it goes, as branch A (#4391) wrote the market's. Written back from a
// double instead, Ṁ1e16 less Ṁ1 is Ṁ1e16 again (a credit with nothing
// taken off), and 0.3 less 0.1 is 0.19999999999999998. The withdrawal runs
// here as it does in production, against an in-memory PostgreSQL; only the
// credits, the provisions and the announcements are stood in for.
import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  // The update queries are built with the client library, as in production.
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getUser: jest.fn(),
  log: Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  }),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnOutsideBetQueue: jest.fn() }))
jest.mock('shared/supabase/liquidity', () => ({ insertLiquidity: jest.fn() }))
jest.mock('shared/supabase/answers', () => ({ updateAnswers: jest.fn() }))
jest.mock('shared/supabase/users', () => ({ broadcastUserUpdates: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewSubsidy: jest.fn(),
  broadcastUpdatedAnswers: jest.fn(),
  broadcastUpdatedContract: jest.fn(),
}))
jest.mock(
  'shared/notifications/create-liquidity-returned-notifications',
  () => ({ createLiquidityReturnedNotifications: jest.fn() })
)

import { Contract } from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import { removeContractLiquidityInTx } from 'shared/remove-contract-liquidity'
import { pgp, SupabaseTransaction } from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { getContract, getUser } from 'shared/utils'

type Row = { [column: string]: unknown }
let db: PGlite

const rows = async (sql: string, params?: unknown) =>
  (await db.query<Row>(pgp.as.format(sql, params))).rows

// The parts of pg-promise the withdrawal uses; PGlite runs the formatted SQL.
const tx = {
  one: async (sql: string, params?: unknown, map?: (row: Row) => unknown) => {
    const result = await rows(sql, params)
    if (result.length !== 1) throw new Error('One row was expected.')
    return map ? map(result[0]) : result[0]
  },
  oneOrNone: async (sql: string, params?: unknown) =>
    (await rows(sql, params))[0] ?? null,
  manyOrNone: rows,
  map: async (sql: string, params: unknown, map: (row: Row) => unknown) =>
    (await rows(sql, params)).map((row) => map(row)),
} as unknown as SupabaseTransaction

// What each provider was credited.
let credits: { [userId: string]: number }

const insertMarket = async (
  contract: Record<string, unknown>,
  liquidities: LiquidityProvision[],
  answerPending: { [answerId: string]: number } = {}
) => {
  await db.query(`insert into contracts (id, data) values ($1, $2)`, [
    contract.id,
    JSON.stringify(contract),
  ])
  for (const [id, pending] of Object.entries(answerPending))
    await db.query(
      `insert into answers (id, contract_id, subsidy_pool) values ($1, $2, $3)`,
      [id, contract.id, pending]
    )
  for (const l of liquidities)
    await db.query(
      `insert into contract_liquidity (contract_id, liquidity_id, data)
      values ($1, $2, $3)`,
      [contract.id, l.id, JSON.stringify(l)]
    )
  jest.mocked(getContract).mockResolvedValue(contract as unknown as Contract)
}

// Pending balances as they are stored, to the digit.
const marketPending = async () =>
  (await rows(`select data->>'subsidyPool' as v from contracts`))[0].v
const answerPending = async (id: string) =>
  (
    await rows(`select subsidy_pool::text as v from answers where id = $1`, [
      id,
    ])
  )[0].v
const rowPending = async (id: string) =>
  (
    await rows(
      `select data->>'pending' as v from contract_liquidity
      where liquidity_id = $1`,
      [id]
    )
  )[0].v

const withdraw = async (amount: number) => {
  const result = await removeContractLiquidityInTx(tx, {
    contractId: 'm',
    userId: 'alice',
    request: { amount },
  })
  if (!result.ok) throw new Error(`refused: ${result.code}: ${result.message}`)
  return result
}

const binary = (subsidyPool: number) => ({
  id: 'm',
  slug: 'm',
  creatorId: 'alice',
  mechanism: 'cpmm-1',
  outcomeType: 'BINARY',
  token: 'MANA',
  visibility: 'public',
  isResolved: false,
  pool: { YES: 100, NO: 100 },
  p: 0.5,
  subsidyPool,
  totalLiquidity: subsidyPool + 100,
})
const par = (id: string, userId: string, amount: number) =>
  ({
    id,
    userId,
    amount,
    contractId: 'm',
    createdTime: 1,
  } as LiquidityProvision)
// An add that is its provider's own pending liquidity, on a market that
// keeps LP shares.
const own = (id: string, userId: string, pending: number, answerId?: string) =>
  ({
    ...par(id, userId, pending),
    createdTime: 2,
    shares: 0,
    pending,
    ...(answerId ? { answerId } : {}),
  } as LiquidityProvision)

beforeAll(async () => {
  db = new PGlite({ parsers: { 1700: parseFloat, 20: Number } })
})

beforeEach(async () => {
  jest.clearAllMocks()
  credits = {}
  await db.exec(`
    drop table if exists contracts, answers, contract_liquidity, users,
      user_contract_metrics, user_contract_loans;
    create table contracts (
      id text primary key,
      data jsonb not null,
      importance_score numeric
    );
    create table answers (
      id text primary key,
      contract_id text not null,
      subsidy_pool numeric
    );
    create table contract_liquidity (
      contract_id text not null,
      liquidity_id text not null,
      data jsonb not null
    );
    create table users (id text primary key);
    insert into users (id) values ('alice'), ('bob');
    create table user_contract_metrics (
      contract_id text,
      user_id text,
      total_shares_yes numeric,
      total_shares_no numeric,
      loan numeric,
      margin_loan numeric,
      data jsonb
    );
    create table user_contract_loans (
      contract_id text,
      user_id text,
      loan_day_integral numeric
    );
  `)
  jest
    .mocked(getUser)
    .mockResolvedValue({ id: 'alice' } as Awaited<ReturnType<typeof getUser>>)
  jest
    .mocked(runTxnOutsideBetQueue)
    .mockImplementation(async (_tx, payment) => {
      credits[payment.toId] = (credits[payment.toId] ?? 0) + payment.amount
      return { id: `txn-${payment.toId}` } as Awaited<
        ReturnType<typeof runTxnOutsideBetQueue>
      >
    })
  jest.mocked(insertLiquidity).mockImplementation(async (_tx, provision) => ({
    liquidity_id: `w-${provision.userId}`,
    contract_id: 'm',
    created_time: new Date(0).toISOString(),
    user_id: provision.userId,
    data: provision,
    answer_id: null,
  }))
})

describe('a market that keeps no LP shares', () => {
  it("takes exactly the credit off Ṁ1e16 pending (the GPT reviewer's case)", async () => {
    await insertMarket(binary(1e16), [par('a', 'alice', 1e16 + 100)])
    await withdraw(1)
    expect(credits).toEqual({ alice: 1 })
    expect(await marketPending()).toBe('9999999999999999')
  })

  it('takes 0.1 off 0.3 pending, leaving 0.2', async () => {
    await insertMarket(binary(0.3), [par('a', 'alice', 1000)])
    await withdraw(0.1)
    expect(credits).toEqual({ alice: 0.1 })
    expect(await marketPending()).toBe('0.2')
  })

  it('empties it outright when all of it goes', async () => {
    await insertMarket(binary(0.3), [par('a', 'alice', 1000)])
    await withdraw(0.3)
    expect(await marketPending()).toBe('0')
  })
})

describe('a market that keeps LP shares', () => {
  it('takes 0.1 off a provider’s own 0.3 pending, in the market and in their row', async () => {
    await insertMarket(binary(0.3), [
      { ...par('h', 'bob', 100), shares: 100 },
      own('a', 'alice', 0.3),
    ])
    const result = await withdraw(0.1)
    expect(result.plan.snapshot.mode).toBe('units')
    expect(credits).toEqual({ alice: 0.1 })
    expect(await marketPending()).toBe('0.2')
    expect(await rowPending('a')).toBe('0.2')
  })

  it('takes 0.1 off an answer’s own 0.3 pending, in the answer and in the row', async () => {
    const answers = ['x', 'y'].map((id) => ({
      id,
      contractId: 'm',
      poolYes: 100,
      poolNo: 100,
      p: 0.5,
      prob: 0.5,
      subsidyPool: id === 'x' ? 0.3 : 0,
      totalLiquidity: 100,
    }))
    await insertMarket(
      {
        ...binary(0),
        mechanism: 'cpmm-multi-2',
        outcomeType: 'MULTIPLE_CHOICE',
        shouldAnswersSumToOne: true,
        answers,
        pool: undefined,
        p: undefined,
      },
      [{ ...par('h', 'bob', 200), shares: 200 }, own('a', 'alice', 0.3, 'x')],
      { x: 0.3, y: 0 }
    )
    const result = await withdraw(0.1)
    expect(result.plan.snapshot.mode).toBe('units')
    expect(credits).toEqual({ alice: 0.1 })
    expect(await answerPending('x')).toBe('0.2')
    expect(await answerPending('y')).toBe('0')
    expect(await rowPending('a')).toBe('0.2')
    expect(await marketPending()).toBe('0')
  })

  it('refuses Ṁ1 of a provider’s own Ṁ1e16 pending, past the settlement bound, writing nothing', async () => {
    await insertMarket(binary(1e16), [
      { ...par('h', 'bob', 100), shares: 100 },
      own('a', 'alice', 1e16),
    ])
    const result = await removeContractLiquidityInTx(tx, {
      contractId: 'm',
      userId: 'alice',
      request: { amount: 1 },
    })
    expect(result).toMatchObject({ ok: false, code: 'settlement' })
    expect(credits).toEqual({})
    expect(await marketPending()).toBe('10000000000000000')
    expect(await rowPending('a')).toBe('10000000000000000')
  })

  it('lowers a row by exactly what comes off it, where a double cannot hold the difference', async () => {
    // Ṁ1e9 less Ṁ5e-8 is Ṁ1e9 again as a double; the row comes down by
    // exactly what the market's pending liquidity it owns does.
    await insertMarket(binary(1e9), [
      { ...par('h', 'bob', 100), shares: 100 },
      own('a', 'alice', 1e9),
    ])
    expect(1e9 - 5e-8).toBe(1e9)
    await withdraw(5e-8)
    expect(credits.alice).toBeCloseTo(5e-8, 20)
    expect(await marketPending()).not.toBe('1000000000')
    expect(await rowPending('a')).toBe(await marketPending())
  })

  it('takes exactly the credit off a provider’s own Ṁ1e9 + 0.3 pending', async () => {
    // Ṁ1e16 is past the settlement bound of a market that keeps LP shares
    // (refused before anything is written); here a double can't hold the
    // balance less the credit exactly either.
    await insertMarket(binary(1e9 + 0.3), [
      { ...par('h', 'bob', 100), shares: 100 },
      own('a', 'alice', 1e9 + 0.3),
    ])
    expect(1e9 + 0.3 - 0.1).not.toBe(1e9 + 0.2)
    await withdraw(0.1)
    expect(credits).toEqual({ alice: 0.1 })
    expect(await marketPending()).toBe('1000000000.2')
    expect(await rowPending('a')).toBe('1000000000.2')
  })
})
