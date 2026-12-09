// A withdrawal lowers every pending balance it takes from in SQL, as the
// exact decimal it is kept as less what leaves it, or sets it to 0 where all
// of it goes, as branch A (#4391) wrote the market's. Written back from a
// double instead, Ṁ1e16 less Ṁ1 is Ṁ1e16 again (a credit with nothing
// taken off), and 0.3 less 0.1 is 0.19999999999999998. What such a
// decrement leaves can have more digits than a double holds
// (99.66666666666666667, read as 99.66666666666667), so whatever then
// writes the row from what it read (the next withdrawal, the drizzle, the
// reconciliation of an add) finds it as it read it, to within 1e-12 of it.
// The withdrawal and the drizzle run here as they do in production, against
// an in-memory PostgreSQL; only the credits, the provisions, the price
// check's query and the announcements are stood in for.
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
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
// The price check's query is replaced; what the drizzle does with its answer
// is the real code.
jest.mock('shared/drizzle-price-snapshot', () => ({
  ...jest.requireActual('shared/drizzle-price-snapshot'),
  getDrizzlePriceSnapshot: jest.fn(),
}))

import { Contract } from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import { drizzleLiquidity } from 'scheduler/jobs/drizzle-liquidity'
import { getDrizzlePriceSnapshot } from 'shared/drizzle-price-snapshot'
import {
  getNewAnswerLiquidityIssue,
  reconcileOwnPending,
  takeOffPending,
  takeOffRowPending,
} from 'shared/helpers/liquidity-shares'
import {
  readLiquidityWithdrawalPlan,
  removeContractLiquidityInTx,
} from 'shared/remove-contract-liquidity'
import {
  getCommittedLiquidityWithdrawalSwitches,
  toLiquidityWithdrawalPreview,
} from 'common/liquidity-withdrawal'
import {
  createSupabaseDirectClient,
  pgp,
  SupabaseTransaction,
} from 'shared/supabase/init'
import { insertLiquidity } from 'shared/supabase/liquidity'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { runTxnOutsideBetQueue } from 'shared/txn/run-txn'
import { updateAnswers } from 'shared/supabase/answers'
import { getContract, getUser, log } from 'shared/utils'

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
  none: async (sql: string, params?: unknown) => {
    await rows(sql, params)
    return null
  },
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
      mechanism text not null default 'cpmm-1',
      resolution text,
      resolution_time timestamptz,
      importance_score numeric
    );
    create table answers (
      id text primary key,
      contract_id text not null,
      subsidy_pool numeric,
      resolution text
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
    drop table if exists contract_bets;
    create table contract_bets (
      bet_id text primary key,
      contract_id text,
      answer_id text,
      created_time timestamptz,
      prob_before numeric,
      prob_after numeric
    );
    create or replace function millis_to_ts(millis bigint)
      returns timestamptz language sql immutable
      as $fn$ select to_timestamp(millis / 1000.0) $fn$;
  `)
  jest
    .mocked(getUser)
    .mockResolvedValue({ id: 'alice' } as Awaited<ReturnType<typeof getUser>>)
  // The market as stored, read back as the API reads it: its numbers as
  // doubles.
  jest
    .mocked(getContract)
    .mockImplementation(
      async (_tx, id) =>
        (await rows(`select data from contracts where id = $1`, [id]))[0]
          ?.data as Contract
    )
  jest.mocked(createSupabaseDirectClient).mockReturnValue(tx as never)
  jest
    .mocked(runTransactionWithRetries)
    .mockImplementation((async (fn: (t: unknown) => unknown) =>
      fn(tx)) as never)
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
  it("takes exactly the credit off Ṁ1e9 pending, the most a market may hold (the GPT reviewer's case)", async () => {
    // As a double, 1e9 less 1e-8 is 1e9 again: the credit would be paid
    // with nothing taken off. (The reviewer's Ṁ1e16 is past the limit now:
    // below.)
    expect(1e9 - 1e-8).toBe(1e9)
    await insertMarket(binary(1e9), [par('a', 'alice', 1e9 + 100)])
    await withdraw(1e-8)
    expect(credits).toEqual({ alice: 1e-8 })
    expect(await marketPending()).toBe('999999999.99999999')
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

  it('refuses a market past the magnitude limit, writing nothing (the GPT reviewer: 1e307 and two providers)', async () => {
    // Paid, the second provider's credit came to Ṁ60 more than the debit.
    // And 5e14 of 1e15, to three providers, a cent more.
    for (const [pending, amount] of [
      [1e307, 6e306],
      [1e16, 1],
      [1e15, 5e14],
    ]) {
      await db.exec(`delete from contracts; delete from contract_liquidity`)
      await insertMarket(binary(pending), [
        par('a', 'alice', pending),
        par('b', 'bob', 100),
      ])
      const result = await removeContractLiquidityInTx(tx, {
        contractId: 'm',
        userId: 'alice',
        request: { amount },
      })
      expect(result).toMatchObject({
        ok: false,
        code: 'too-large',
        mostWithdrawable: 0,
      })
      expect(credits).toEqual({})
      expect(Number(await marketPending())).toBe(pending)
    }
  })
})

describe('a row an exact decrement left with more digits than a double holds', () => {
  // Alice's 100 and Bob's 200, their own pending: Ṁ1 out takes a third off
  // Alice's row, which keeps 99.66666666666666667.
  const market = async () => {
    await insertMarket(binary(300), [
      { ...par('h', 'bob', 1000), shares: 100 },
      own('a', 'alice', 100),
      own('b', 'bob', 200),
    ])
    await withdraw(1)
    const stored = await rowPending('a')
    expect(stored).not.toBe(String(Number(stored)))
  }
  // The market's pending liquidity is what its rows own, to within 1e-12.
  const consistent = async () => {
    const [{ gap }] = await rows(
      `select abs((select (data->>'subsidyPool')::numeric from contracts)
        - (select sum((data->>'pending')::numeric) from contract_liquidity
           where data ? 'pending'))::float8 as gap`
    )
    expect(gap).toBeLessThanOrEqual(1e-12)
  }

  it('is withdrawn from again, and the rows stay what their bucket holds (the GPT reviewer)', async () => {
    await market()
    await withdraw(1)
    expect(credits.alice).toBeCloseTo(2 / 3, 12)
    expect(credits.bob).toBeCloseTo(4 / 3, 12)
    expect(Number(await marketPending())).toBeCloseTo(298, 12)
    await consistent()
  })

  it('is deployed from by the drizzle', async () => {
    await market()
    await db.query(
      `update contracts set data = data || '{"uniqueBettorCount": 10}'`
    )
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.5)
    const at = {
      probNow: 0.5,
      timeWeightedProb: 0.5,
      unbroken: true,
      referenceProbs: [0.5],
    }
    jest.mocked(getDrizzlePriceSnapshot).mockResolvedValue({
      market: at,
      answers: {},
      answerAddedInWindow: false,
    })
    await drizzleLiquidity()
    random.mockRestore()
    expect(log.error).not.toHaveBeenCalled()
    const [{ deploys }] = await rows(
      `select jsonb_array_length(data->'deploys') as deploys
      from contract_liquidity where liquidity_id = 'a'`
    )
    expect(deploys).toBe(1)
    await consistent()
  })

  it('is brought down to its bucket by the reconciliation of an add', async () => {
    await market()
    // An old scheduler drizzled half the bucket as if it were joint.
    await db.query(
      `update contracts set data = data || '{"subsidyPool": 149.5}'`
    )
    const changes = await reconcileOwnPending(tx, 'm')
    expect(changes.map((c) => c.id).sort()).toEqual(['a', 'b'])
    await consistent()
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

  it('refuses Ṁ1 of a provider’s own Ṁ1e16 pending, past the magnitude limit, writing nothing', async () => {
    await insertMarket(binary(1e16), [
      { ...par('h', 'bob', 100), shares: 100 },
      own('a', 'alice', 1e16),
    ])
    const result = await removeContractLiquidityInTx(tx, {
      contractId: 'm',
      userId: 'alice',
      request: { amount: 1 },
    })
    expect(result).toMatchObject({ ok: false, code: 'too-large' })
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

  it('takes exactly the credit off a provider’s own Ṁ999,999,999.3 pending', async () => {
    // Ṁ1e16 is past the magnitude limit (refused before anything is
    // written); here a double can't hold the balance less the credit
    // exactly either.
    await insertMarket(binary(999999999.3), [
      { ...par('h', 'bob', 100), shares: 100 },
      own('a', 'alice', 999999999.3),
    ])
    expect(999999999.3 - 0.1).not.toBe(999999999.2)
    await withdraw(0.1)
    expect(credits).toEqual({ alice: 0.1 })
    expect(await marketPending()).toBe('999999999.2')
    expect(await rowPending('a')).toBe('999999999.2')
  })
})

describe("a new answer's LP shares, against the bets in PostgreSQL", () => {
  // A linked market whose Other a bet took from 15% to 20% a minute ago,
  // and the new answer's split then took to 10%, writing a row of amount 0
  // at 10% for a position it converted.
  const answers = [
    { id: 'x', poolYes: 300, poolNo: 700, p: 0.5 },
    { id: 'o', poolYes: 900, poolNo: 100, p: 0.5 },
    { id: 'n', poolYes: 500, poolNo: 500, p: 0.5 },
  ].map((a) => ({
    ...a,
    contractId: 'm',
    prob: a.poolNo / (a.poolYes + a.poolNo),
    subsidyPool: 0,
    totalLiquidity: 100,
    createdTime: 1,
  }))
  const market = async () =>
    insertMarket(
      {
        ...binary(0),
        mechanism: 'cpmm-multi-2',
        outcomeType: 'MULTIPLE_CHOICE',
        shouldAnswersSumToOne: true,
        answers,
        pool: undefined,
        p: undefined,
      },
      [{ ...par('h', 'bob', 1000), shares: 1000 }]
    )
  const bet = (id: string, before: number, after: number, ago: number) =>
    db.query(`insert into contract_bets values ($1, 'm', 'o', $2, $3, $4)`, [
      id,
      new Date(Date.now() - ago).toISOString(),
      before,
      after,
    ])
  const issue = async () =>
    (await getNewAnswerLiquidityIssue(tx, 'm', 'alice', 100, 'n'))!.shares

  it('is priced the same whether or not the split wrote rows for the positions it converted (finding 10)', async () => {
    await market()
    await bet('b1', 0.15, 0.2, 60_000)
    const withoutRows = await issue()
    await bet('c1', 0.1, 0.1, 1_000)
    expect(await issue()).toBe(withoutRows)
  })

  it('is priced at the pools as they are where an earlier answer moved the prices since the last bet (finding 3)', async () => {
    await market()
    const noBets = await issue()
    // Other's last bet left it at 20%; it is at 10% now, moved by a split.
    await bet('b1', 0.15, 0.2, 60_000)
    expect(await issue()).toBe(noBets)
  })
})

describe('the preview of a withdrawal', () => {
  it('works it out as the withdrawal does, with the bound on the providers own positions (finding 10)', async () => {
    // A pool of 1,000 a side, 100 of Alice's own pending, and a position of
    // 2e10 shares: the settlement bound, which only the server reads,
    // refuses it, and the preview says so with the same most.
    await insertMarket({ ...binary(100), pool: { YES: 1000, NO: 1000 } }, [
      { ...par('h', 'alice', 1000), shares: 1000 },
      own('a', 'alice', 100),
    ])
    await db.query(
      `insert into user_contract_metrics
        (contract_id, user_id, total_shares_yes, total_shares_no, loan, margin_loan, data)
        values ('m', 'alice', 2e10, 0, 0, 0, '{}')`
    )
    const read = await readLiquidityWithdrawalPlan(tx, {
      contractId: 'm',
      userId: 'alice',
      request: { amount: 50 },
      switches: getCommittedLiquidityWithdrawalSwitches(),
    })
    if (!read.ok) throw new Error(read.message)
    const preview = toLiquidityWithdrawalPreview(read.plan)
    expect(preview).toMatchObject({
      ok: false,
      code: 'settlement',
      mostWithdrawable: 0,
    })
    const withdrawal = await removeContractLiquidityInTx(tx, {
      contractId: 'm',
      userId: 'alice',
      request: { amount: 50 },
    })
    expect(withdrawal).toMatchObject({
      ok: false,
      code: 'settlement',
      mostWithdrawable: 0,
    })
    // Without the position, both agree on a withdrawal and its parts.
    await db.exec(`delete from user_contract_metrics`)
    const again = await readLiquidityWithdrawalPlan(tx, {
      contractId: 'm',
      userId: 'alice',
      request: { amount: 50 },
      switches: getCommittedLiquidityWithdrawalSwitches(),
    })
    if (!again.ok) throw new Error(again.message)
    expect(toLiquidityWithdrawalPreview(again.plan)).toMatchObject({
      ok: true,
      amountPlanned: 50,
      providers: [{ userId: 'alice', credit: 50, ownPending: 50 }],
      after: { subsidyPool: 50 },
    })
  })
})

describe("a run of the drizzle, as PostgreSQL stores it (the GPT reviewer's binary case)", () => {
  it('takes off pending exactly what goes into the pools, so the run is off by no more than the pools round', async () => {
    // Sides of 600,000,000.0000002 and Ṁ850,001,390.46958 joint pending:
    // a part of 12.000000655651093 went in, and pending came down by
    // 12.0000005, the balance rounded on its own: Ṁ3e-7 made.
    const side = 600000000.0000002
    const pending = 850001390.46958
    await insertMarket({ ...binary(pending), pool: { YES: side, NO: side } }, [
      { ...par('h', 'bob', 1e9), shares: 1e9 },
    ])
    const random = jest
      .spyOn(Math, 'random')
      .mockReturnValue(12.000000655651093 / (pending * 0.3))
    const at = {
      probNow: 0.5,
      timeWeightedProb: 0.5,
      unbroken: true,
      referenceProbs: [0.5],
    }
    jest.mocked(getDrizzlePriceSnapshot).mockResolvedValue({
      market: at,
      answers: {},
      answerAddedInWindow: false,
    })
    await drizzleLiquidity()
    random.mockRestore()
    expect(log.error).not.toHaveBeenCalled()
    const [moved] = await rows(
      `select (data->'pool'->>'YES')::numeric - $1::numeric as yes,
        (data->'pool'->>'NO')::numeric - $1::numeric as no,
        $2::numeric - (data->>'subsidyPool')::numeric as debit
      from contracts`,
      [side, pending]
    )
    const { yes, no, debit } = moved as {
      yes: number
      no: number
      debit: number
    }
    expect(debit).toBeCloseTo(12.000000655651093, 9)
    // Every outcome is paid what came off pending, to within an ulp of the
    // sides there (2^-22 at most below the limit).
    expect(Math.abs(yes - debit)).toBeLessThanOrEqual(2 ** -22)
    expect(Math.abs(no - debit)).toBeLessThanOrEqual(2 ** -22)
  })
})

describe('a run of the drizzle that leaves a little in its buckets, as PostgreSQL stores it', () => {
  it('takes off each bucket only what goes in (the GPT reviewer: three emptied, Ṁ0.09375 off, 0.09374999720604 in)', async () => {
    // Two answers at Ṁ100 a side. The market's bucket and each answer's
    // hold Ṁ0.03125, for the last part of an add of 2^21 (524,287.984375
    // left of it) and an add of 0.015625: the rows say 2^24 times what the
    // bucket holds. The larger row's part is all of the bucket but 2^-30;
    // the smaller's, 2^-30, is dust, and stays.
    const answer = (id: string) => ({
      id,
      contractId: 'm',
      text: id,
      poolYes: 100,
      poolNo: 100,
      p: 0.5,
      prob: 0.5,
      subsidyPool: 0.03125,
    })
    const contract = {
      ...binary(0.03125),
      mechanism: 'cpmm-multi-2',
      outcomeType: 'MULTIPLE_CHOICE',
      shouldAnswersSumToOne: true,
      answers: [answer('a'), answer('b')],
    }
    const left = 2 ** 19 - 2 ** -6
    const inBucket = (answerId: string | undefined) =>
      answerId === undefined ? {} : { answerId }
    await insertMarket(
      contract,
      [
        { ...par('h', 'bob', 200), shares: 200 },
        ...[undefined, 'a', 'b'].flatMap((answerId, i) => [
          {
            ...own('big' + i, 'alice', left),
            amount: 2 ** 21,
            ...inBucket(answerId),
          },
          own('small' + i, 'alice', 0.015625, answerId),
        ]),
      ],
      { a: 0.03125, b: 0.03125 }
    )
    const at = {
      probNow: 0.5,
      timeWeightedProb: 0.5,
      unbroken: true,
      referenceProbs: [0.5],
    }
    jest.mocked(getDrizzlePriceSnapshot).mockResolvedValue({
      answers: { a: at, b: at },
      answerAddedInWindow: false,
    })
    await drizzleLiquidity()
    expect(log.error).not.toHaveBeenCalled()
    expect(updateAnswers).toHaveBeenCalledTimes(1)
    const pools = Object.fromEntries(
      jest
        .mocked(updateAnswers)
        .mock.calls[0][2].map((u) => [u.id, { YES: u.poolYes, NO: u.poolNo }])
    )
    // Each bucket keeps its 2^-30: 0.03125 less the 0.031249999068677425
    // that went in, as the decimals they are kept as.
    const kept = 9.31322575e-10
    expect(Number(await marketPending())).toBe(kept)
    expect(Number(await answerPending('a'))).toBe(kept)
    expect(Number(await answerPending('b'))).toBe(kept)
    const [moved] = await rows(
      `select 0.09375 - (select (data->>'subsidyPool')::numeric from contracts)
          - (select sum(subsidy_pool) from answers) as debit,
        $1::numeric - 100 + $2::numeric - 100 as a,
        $3::numeric - 100 + $4::numeric - 100 as b`,
      [pools.a.YES, pools.b.NO, pools.b.YES, pools.a.NO]
    )
    const { debit, a, b } = moved as { debit: number; a: number; b: number }
    expect(debit).toBeCloseTo(0.09375 - 3 * 2 ** -30, 15)
    // Either answer winning pays what came off pending, to within the
    // bound on these pools (Ṁ1e-9).
    expect(Math.abs(a - debit)).toBeLessThanOrEqual(1e-9)
    expect(Math.abs(b - debit)).toBeLessThanOrEqual(1e-9)
  })
})

describe('a run of the drizzle on a bucket that holds less than its rows say, as PostgreSQL stores it', () => {
  it('writes the rows down to their part of it, so the dust it clears stays joint (the GPT reviewer: Bob was paid Ṁ1)', async () => {
    // 25 answers with sides of Ṁ9M. One, at 0.5%, outside the band, holds
    // Ṁ1 against Alice's 128 rows of 0.015625 and Bob's of 65,534, 2^16
    // times that. Alice's are backed by 2^-22 each, dust on these pools.
    const prob = (i: number) => (i === 0 ? 0.005 : 0.995 / 24)
    const answers = Array.from({ length: 25 }, (_, i) => ({
      id: 'a' + i,
      contractId: 'm',
      text: 'a' + i,
      poolYes: 9e6,
      poolNo: 9e6,
      p: prob(i),
      prob: prob(i),
      subsidyPool: i === 0 ? 1 : 0,
    }))
    await insertMarket(
      {
        ...binary(0),
        mechanism: 'cpmm-multi-2',
        outcomeType: 'MULTIPLE_CHOICE',
        shouldAnswersSumToOne: true,
        answers,
      },
      [
        { ...par('h', 'house', 9e6), shares: 9e6 },
        ...Array.from({ length: 128 }, (_, i) =>
          own('alice' + i, 'alice', 0.015625, 'a0')
        ),
        own('b1', 'bob', 65534, 'a0'),
      ],
      Object.fromEntries(answers.map((a) => [a.id, a.subsidyPool]))
    )
    const at = (p: number) => ({
      probNow: p,
      timeWeightedProb: p,
      unbroken: true,
      referenceProbs: [p],
    })
    jest.mocked(getDrizzlePriceSnapshot).mockResolvedValue({
      answers: Object.fromEntries(answers.map((a) => [a.id, at(a.prob)])),
      answerAddedInWindow: false,
    })
    await drizzleLiquidity()
    expect(log.error).not.toHaveBeenCalled()
    // Bob's row says what the bucket holds for it; Alice's are cleared; the
    // bucket keeps its Ṁ1, of which 2^-15 is now joint.
    expect(Number(await rowPending('b1'))).toBe(0.999969482421875)
    for (let i = 0; i < 128; i++)
      expect(Number(await rowPending('alice' + i))).toBe(0)
    expect(Number(await answerPending('a0'))).toBe(1)
    expect(updateAnswers).not.toHaveBeenCalled()
  })
})

describe('a pending balance taken down by what was read of it', () => {
  const at = {
    probNow: 0.5,
    timeWeightedProb: 0.5,
    unbroken: true,
    referenceProbs: [0.5],
  }

  it('is never written below 0 (the GPT reviewer: a drizzle from Ṁ1.04 and an add of Ṁ0.01 left it at -0.00000000000000002)', async () => {
    // Ṁ1.04 joint and Bob's add of Ṁ0.01. A run puts in 0.14 of the joint
    // part and Bob's 0.01, 0.15000000000000002 as a double, which leaves
    // 0.89999999999999998, read as 0.9.
    await insertMarket({ ...binary(1.05), pool: { YES: 1000, NO: 1000 } }, [
      { ...par('h', 'alice', 1000), shares: 1000 },
      own('b1', 'bob', 0.01),
    ])
    jest.mocked(getDrizzlePriceSnapshot).mockResolvedValue({
      market: at,
      answers: {},
      answerAddedInWindow: false,
    })
    const random = jest
      .spyOn(Math, 'random')
      .mockReturnValue(0.4487179487179488)
    await drizzleLiquidity()
    expect(await marketPending()).toBe('0.89999999999999998')
    // Bob adds Ṁ0.01 more.
    await db.query(
      `update contracts set data = data || jsonb_build_object('subsidyPool',
        (data->>'subsidyPool')::numeric + 0.01)`
    )
    await db.query(
      `insert into contract_liquidity (contract_id, liquidity_id, data)
      values ('m', 'b2', $1)`,
      [JSON.stringify(own('b2', 'bob', 0.01))]
    )
    // All of it goes in: 0.9 of joint and Bob's 0.01, which as a double is
    // the 0.91 read, a rounding more than the 0.90999999999999998 stored.
    // Taken off as it is, that left -0.00000000000000002.
    await drizzleLiquidity()
    random.mockRestore()
    expect(log.error).not.toHaveBeenCalled()
    expect(await marketPending()).toBe('0')
    expect(Number(await rowPending('b2'))).toBe(0)
    // And a withdrawal of Ṁ1 still reads the market as it is: Alice and
    // Bob, who now holds shares too, are paid it between them.
    await withdraw(1)
    expect(credits.alice + credits.bob).toBeCloseTo(1, 9)
  })

  it('keeps a balance stored a rounding under what was read at 0, refuses one further under, and leaves it as it was', async () => {
    // Ṁ9,550,000.01 read from a decimal 9e-10 under it, all taken off.
    const read = 9550000.01
    await insertMarket(
      { ...binary(read), pool: { YES: 9.55e6, NO: 9.55e6 } },
      [{ ...par('h', 'alice', 1e7), shares: 1e7 }],
      { a1: read }
    )
    const stored = `${read} - 0.0000000009`
    await db.query(
      `update contracts set data = jsonb_set(data, '{subsidyPool}',
        to_jsonb(${stored}::numeric))`
    )
    await db.query(`update answers set subsidy_pool = ${stored}`)
    expect(Number(await marketPending())).toBe(read)
    const taken = { taken: read, read, all: false }
    expect(await takeOffPending(tx, 'm', undefined, taken)).toBe(0)
    expect(await takeOffPending(tx, 'm', 'a1', taken)).toBe(0)
    expect(await marketPending()).toBe('0')
    expect(await answerPending('a1')).toBe('0')
    // A later withdrawal of Ṁ1 goes through.
    await withdraw(1)
    expect(credits.alice).toBeCloseTo(1, 9)
    // Further under than a rounding, the balance isn't what was read:
    // nothing is written.
    await db.query(
      `update contracts set data = jsonb_set(data, '{subsidyPool}',
        to_jsonb(5::numeric))`
    )
    await expect(
      takeOffPending(tx, 'm', undefined, {
        taken: 5.000001,
        read: 5,
        all: false,
      })
    ).rejects.toThrow('is not what was read')
    expect(await marketPending()).toBe('5')
  })
  it("takes a row's own pending down the same way", async () => {
    // A row stored as 0.89999999999999998, read as 0.9, all of that taken.
    await insertMarket(binary(0), [own('r1', 'alice', 5)])
    const seed = (stored: string) =>
      db.query(
        `update contract_liquidity set data = jsonb_set(data, '{pending}',
          to_jsonb(${stored}::numeric))`
      )
    await seed('0.89999999999999998')
    expect(
      await takeOffRowPending(tx, 'm', 'r1', {
        taken: 0.9,
        read: 0.9,
        all: false,
      })
    ).toBe(true)
    expect(await rowPending('r1')).toBe('0')
    // Further under than a rounding, or not what was read: nothing written.
    await seed('5')
    for (const taken of [
      { taken: 5.000001, read: 5, all: false },
      { taken: 1, read: 6, all: false },
    ])
      expect(await takeOffRowPending(tx, 'm', 'r1', taken)).toBe(false)
    expect(await rowPending('r1')).toBe('5')
  })
  it('refuses a full debit of more than a rounding over what is stored (the GPT reviewer: Ṁ5.01 off Ṁ5 stored 0)', async () => {
    await insertMarket(binary(5), [own('r1', 'alice', 5)], { a1: 5 })
    const over = { taken: 5.01, read: 5, all: true }
    await expect(takeOffPending(tx, 'm', undefined, over)).rejects.toThrow(
      'is not what was read'
    )
    await expect(takeOffPending(tx, 'm', 'a1', over)).rejects.toThrow(
      'is not what was read'
    )
    expect(await takeOffRowPending(tx, 'm', 'r1', over)).toBe(false)
    expect(await marketPending()).toBe('5')
    expect(await answerPending('a1')).toBe('5')
    expect(await rowPending('r1')).toBe('5')
    // All of it, to within a rounding: 0.
    const all = { taken: 5, read: 5, all: true }
    expect(await takeOffPending(tx, 'm', undefined, all)).toBe(0)
    expect(await takeOffPending(tx, 'm', 'a1', all)).toBe(0)
    expect(await takeOffRowPending(tx, 'm', 'r1', all)).toBe(true)
    expect(await rowPending('r1')).toBe('0')
  })

  it('never sets a balance stored below 0 to 0 without taking off what covers it (the GPT reviewer: a -2e-10 residue cleared)', async () => {
    // A market without LP shares, its pending a residue of -2e-10 that an
    // older write left: read as none.
    await insertMarket({ ...binary(0), pool: { YES: 1000, NO: 1000 } }, [
      par('a', 'alice', 1000),
    ])
    await db.query(
      `update contracts set data = jsonb_set(data, '{subsidyPool}',
        to_jsonb(-0.0000000002::numeric))`
    )
    await expect(
      takeOffPending(tx, 'm', undefined, { taken: 0, read: 0, all: true })
    ).rejects.toThrow('is not what was read')
    // A withdrawal of Ṁ1 from the pools takes none of it, and leaves it.
    await withdraw(1)
    expect(credits).toEqual({ alice: 1 })
    expect(Number(await marketPending())).toBe(-2e-10)
  })
})
