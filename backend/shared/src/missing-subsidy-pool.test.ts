// Markets made before `subsidyPool` existed have no such field in their data,
// and a write that added to a missing field stored JSON null there (the
// increment read the field as JSON, so the sum was null). Three readers of the
// field in SQL: the increment itself, the drizzle's query for markets with
// pending liquidity, and the mana supply's count of what the pools hold. The
// answers' subsidy_pool and total_liquidity columns are nullable too, and an
// add to a null one was lost the same way. Each runs here as the code writes
// it, against an in-memory PostgreSQL.
import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  // The update queries are built with the client library, as in production.
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getContractSupabase: jest.fn(),
  isProd: jest.fn(() => false),
  log: Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  }),
}))
// One attempt, on the in-memory database the client below stands for: the
// drizzle locks a market's rows in its transaction before it reads anything.
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(
        jest
          .requireMock<typeof import('shared/supabase/init')>(
            'shared/supabase/init'
          )
          .createSupabaseDirectClient()
      )
  ),
}))
// The drizzle reads a market's recent prices before its contract. A stand-in
// here, so the selection query alone decides which markets it goes on to.
jest.mock('shared/drizzle-price-snapshot', () => ({
  ...jest.requireActual<typeof import('shared/drizzle-price-snapshot')>(
    'shared/drizzle-price-snapshot'
  ),
  getDrizzlePriceSnapshot: jest.fn(),
}))
jest.mock('shared/supabase/answers', () => ({
  getAnswerForUpdate: jest.fn(),
  updateAnswer: jest.fn(),
  updateAnswers: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedAnswers: jest.fn(),
}))
jest.mock('shared/update-user-portfolio-histories-core', () => ({
  updateUserPortfolioHistoriesCore: jest.fn(),
}))
jest.mock('shared/supabase/liquidity', () => ({ insertLiquidity: jest.fn() }))

import { drizzleLiquidity } from 'scheduler/jobs/drizzle-liquidity'
import { addHouseSubsidyToAnswer } from 'shared/helpers/add-house-subsidy'
import { getManaSupply } from 'shared/mana-supply'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { FieldVal, updateDataQuery } from 'shared/supabase/utils'
import { getContract, getContractSupabase } from 'shared/utils'
import { CPMMContract } from 'common/contract'
import { LiquidityProvision } from 'common/liquidity-provision'
import {
  getAddLiquidityFields,
  getPendingBucketSplit,
} from 'common/liquidity-units'
import { getLiquidityWithdrawalPlan } from 'common/liquidity-withdrawal'
import { getLiquidityPoolPayouts } from 'common/payouts-fixed'
import { runTransactionWithRetries } from 'shared/transact-with-retries'

type Row = { [column: string]: unknown }
let db: PGlite

const rows = async (sql: string, params?: unknown) =>
  (await db.query<Row>(pgp.as.format(sql, params))).rows

// The parts of pg-promise these readers use; PGlite runs the formatted SQL.
const client = {
  one: async (sql: string, params?: unknown, map?: (row: Row) => unknown) => {
    const result = await rows(sql, params)
    if (result.length !== 1) throw new Error('One row was expected.')
    return map ? map(result[0]) : result[0]
  },
  oneOrNone: async (sql: string, params?: unknown) => {
    const result = await rows(sql, params)
    if (result.length > 1) throw new Error('One row or none was expected.')
    return result[0] ?? null
  },
  many: async (sql: string, params?: unknown) => {
    const result = await rows(sql, params)
    if (!result.length) throw new Error('No data returned from the query.')
    return result
  },
  manyOrNone: rows,
  map: async (sql: string, params: unknown, map: (row: Row) => unknown) =>
    (await rows(sql, params)).map((row) => map(row)),
  none: async (sql: string, params?: unknown) => {
    await rows(sql, params)
    return null
  },
  // With or without options (getManaSupply asks for a read-only snapshot).
  tx: async (...args: unknown[]) =>
    (args[args.length - 1] as (tx: unknown) => Promise<unknown>)(client),
}
const pg = client as unknown as ReturnType<typeof createSupabaseDirectClient>

const insertContract = (
  id: string,
  data: Record<string, unknown>,
  mechanism = 'cpmm-1'
) =>
  db.query(`insert into contracts (id, data, mechanism) values ($1, $2, $3)`, [
    id,
    JSON.stringify(data),
    mechanism,
  ])

const subsidyPoolOf = async (id: string) => {
  const [row] = await rows(
    `select data->'subsidyPool' as value, jsonb_typeof(data->'subsidyPool') as kind
    from contracts where id = $1`,
    [id]
  )
  return row
}

beforeAll(async () => {
  db = new PGlite({ parsers: { 1700: parseFloat, 20: Number } })
  ;(createSupabaseDirectClient as jest.Mock).mockReturnValue(pg)
})

beforeEach(async () => {
  jest.clearAllMocks()
  ;(createSupabaseDirectClient as jest.Mock).mockReturnValue(pg)
  await db.exec(`
    drop table if exists contracts, answers, users, user_portfolio_history_latest,
      contract_liquidity, pending_answers;
    create table pending_answers (
      contract_id text, status text, amount numeric, expires_time timestamptz
    );
    create table contracts (
      id text primary key,
      data jsonb not null,
      mechanism text,
      resolution text,
      resolution_time timestamptz,
      token text not null default 'MANA',
      deleted boolean
    );
    create table contract_liquidity (
      contract_id text not null,
      liquidity_id text not null,
      data jsonb not null
    );
    create table answers (
      id text primary key,
      contract_id text not null,
      prob numeric,
      pool_yes numeric,
      pool_no numeric,
      subsidy_pool numeric,
      resolution text,
      total_liquidity numeric,
      resolution_time timestamptz
    );
    create table users (
      id text primary key,
      balance numeric not null,
      spice_balance numeric not null,
      cash_balance numeric not null
    );
    create table user_portfolio_history_latest (
      user_id text primary key,
      investment_value numeric not null,
      cash_investment_value numeric not null,
      loan_total numeric not null
    );
  `)
})

describe('FieldVal.incrementFromZero, for pending subsidy', () => {
  const add = async (id: string, n: number) =>
    db.exec(
      updateDataQuery('contracts', 'id', {
        id,
        subsidyPool: FieldVal.incrementFromZero(n),
      })
    )

  it('adds to the field', async () => {
    await insertContract('a', { subsidyPool: 10 })
    await add('a', 5)
    expect(await subsidyPoolOf('a')).toEqual({ value: 15, kind: 'number' })
    await add('a', -2.5)
    expect(await subsidyPoolOf('a')).toEqual({ value: 12.5, kind: 'number' })
  })

  it('counts a missing field as 0, where it used to store null and lose the amount', async () => {
    await insertContract('a', { totalLiquidity: 100 })
    await add('a', 50)
    expect(await subsidyPoolOf('a')).toEqual({ value: 50, kind: 'number' })
  })

  it('counts a JSON null as 0, where it used to fail the write', async () => {
    await insertContract('a', { subsidyPool: null })
    await add('a', 50)
    expect(await subsidyPoolOf('a')).toEqual({ value: 50, kind: 'number' })
  })

  it("leaves the row's other fields alone", async () => {
    await insertContract('a', { totalLiquidity: 100, slug: 's' })
    await add('a', 1)
    const [row] = await rows(`select data from contracts where id = 'a'`)
    expect(row.data).toEqual({ totalLiquidity: 100, slug: 's', subsidyPool: 1 })
  })
})

describe('FieldVal.increment, for a counter of money', () => {
  const add = async (id: string, n: number) =>
    db.exec(
      updateDataQuery('contracts', 'id', {
        id,
        totalLiquidity: FieldVal.increment(n),
      })
    )
  const dataOf = async (id: string) =>
    (await rows(`select data from contracts where id = $1`, [id]))[0].data

  it('adds to the field', async () => {
    await insertContract('a', { totalLiquidity: 100 })
    await add('a', 25)
    expect(await dataOf('a')).toEqual({ totalLiquidity: 125 })
  })

  it('fails on a missing field and leaves the row as it was, where it used to store null', async () => {
    await insertContract('a', { subsidyPool: 5 })
    await expect(add('a', 25)).rejects.toThrow(/jsonb null/)
    expect(await dataOf('a')).toEqual({ subsidyPool: 5 })
  })

  it('fails on a JSON null and leaves the row as it was', async () => {
    await insertContract('a', { totalLiquidity: null })
    await expect(add('a', -20)).rejects.toThrow(/jsonb null/)
    expect(await dataOf('a')).toEqual({ totalLiquidity: null })
  })
})

describe('the drizzle', () => {
  it('drizzles only the markets with pending liquidity, and a JSON null or missing pool stops nothing', async () => {
    await insertContract('pending', { subsidyPool: 20 })
    await insertContract('missing', {})
    await insertContract('json-null', { subsidyPool: null })
    await insertContract('none', { subsidyPool: 0 })
    await insertContract('dust', { subsidyPool: 1e-8 })
    // A row's own pending however little, on a market that keeps LP
    // shares: selected. One with nothing pending: not.
    await insertContract('own-dust', { subsidyPool: 5e-8 })
    await insertContract('own-none', { subsidyPool: 5e-8 })
    await db.query(
      `insert into contract_liquidity (contract_id, liquidity_id, data) values
        ('own-dust', 'l1', '{"shares": 0, "pending": 5e-8}'),
        ('own-none', 'l2', '{"shares": 0, "pending": 0}')`
    )
    // The contract reads are stand-ins (each market is then skipped), so the
    // query alone decides which markets are drizzled. Each market's
    // transaction runs on the database, which takes its locks.
    ;(runTransactionWithRetries as jest.Mock).mockImplementation(
      async (fn: (tx: unknown) => Promise<unknown>) => fn(client)
    )
    ;(getContract as jest.Mock).mockResolvedValue(undefined)
    await drizzleLiquidity()
    expect(
      (getContract as jest.Mock).mock.calls.map(([, id]) => id).sort()
    ).toEqual(['own-dust', 'pending'])
  })
})

describe("the house's subsidy to one answer", () => {
  it('adds to a null pending pool and a null total liquidity instead of losing the amount', async () => {
    await insertContract('m', { subsidyPool: 0 }, 'cpmm-multi-2')
    await db.exec(`
      insert into answers (id, contract_id, prob, pool_yes, pool_no, subsidy_pool)
        values ('a', 'm', 0.5, 100, 100, null);
    `)
    const market = {
      id: 'm',
      mechanism: 'cpmm-multi-2',
      shouldAnswersSumToOne: true,
      answers: [],
    }
    ;(getContractSupabase as jest.Mock).mockResolvedValue(market)
    ;(getContract as jest.Mock).mockResolvedValue(market)
    await addHouseSubsidyToAnswer('m', 'a', 40)
    const [row] = await rows(
      `select subsidy_pool, total_liquidity from answers where id = 'a'`
    )
    expect(row).toEqual({ subsidy_pool: 40, total_liquidity: 40 })
  })
})

describe('the mana supply', () => {
  it("counts a market's pools whether or not its pending pool is on record", async () => {
    await db.exec(`
      insert into users values ('u', 1000, 0, 0);
      insert into user_portfolio_history_latest values ('u', 0, 0, 0);
    `)
    // Binary: 0.5 × 100 + 0.5 × 100 + 20 = 120; 0.25 × 40 + 0.75 × 80 = 70;
    // 0.5 × 10 + 0.5 × 10 = 10. 200 in all.
    await insertContract('b-pending', {
      prob: 0.5,
      pool: { YES: 100, NO: 100 },
      subsidyPool: 20,
    })
    await insertContract('b-missing', { prob: 0.25, pool: { YES: 40, NO: 80 } })
    await insertContract('b-null', {
      prob: 0.5,
      pool: { YES: 10, NO: 10 },
      subsidyPool: null,
    })
    // Multiple choice: 0.6 × 50 + 0.4 × 100 + 4 = 74; 0.4 × 100 + 0.6 × 50
    // = 70 with no pending on record. 144 in all. A second market's own
    // pending, not yet in any answer's pool, counts too: 25 (and a JSON null
    // counts as none).
    await insertContract('m', {}, 'cpmm-multi-1')
    await insertContract('m2', { subsidyPool: 25 }, 'cpmm-multi-2')
    await insertContract('m3', { subsidyPool: null }, 'cpmm-multi-2')
    // Not counted: a deleted market holds nothing, and an independent market's
    // resolved answer has paid out. Its open answer counts: 0.5 × 10 + 0.5 × 10.
    await insertContract('del', {
      prob: 0.5,
      pool: { YES: 100, NO: 100 },
      subsidyPool: 30,
    })
    await db.exec(`update contracts set deleted = true where id = 'del'`)
    await insertContract('ind', { subsidyPool: 0 }, 'cpmm-multi-2')
    await db.exec(`
      insert into answers values ('m1', 'm', 0.6, 50, 100, 4, null);
      insert into answers values ('m2', 'm', 0.4, 100, 50, null, null);
      insert into answers values ('i1', 'ind', 1, 80, 20, 0, 'YES');
      insert into answers values ('i2', 'ind', 0.5, 10, 10, 0, null);
    `)
    const supply = await getManaSupply(pg)
    expect(supply.ammManaLiquidity).toBeCloseTo(379, 9)
    expect(supply.totalManaValue).toBeCloseTo(1379, 9)

    const check = async (liquidity: number) => {
      const current = await getManaSupply(pg)
      expect(current.ammManaLiquidity).toBeCloseTo(liquidity, 9)
      expect(current.totalManaValue).toBeCloseTo(1379, 9)
      expect(current.ammCashLiquidity).toBe(supply.ammCashLiquidity)
    }
    await db.exec(`
      update users set balance = 975;
      insert into pending_answers values ('ind', 'pending', 25, now() + interval '168 hours');
    `)
    await check(404)
    await db.exec(
      `update pending_answers set contract_id = 'del', expires_time = now() - interval '1 day'`
    )
    await check(404)
    await db.exec('update users set balance = 1000')
    for (const status of ['denied', 'withdrawn', 'expired', 'cancelled']) {
      await db.query('update pending_answers set status = $1', [status])
      await check(379)
    }
    await db.exec(`
      update users set balance = 975;
      update pending_answers set contract_id = 'ind', status = 'approved';
      insert into answers values ('new', 'ind', 0.5, 25, 25, 0, null);
    `)
    await check(404)
  })
})

describe('an add on a market that keeps LP shares, made before pending subsidy was on record', () => {
  it('keeps the deposit: the bucket holds it, the row owns it, and it comes back to its provider', async () => {
    // A binary market whose data has no subsidyPool, the house's 1,000 at par.
    await insertContract('m', {
      id: 'm',
      mechanism: 'cpmm-1',
      outcomeType: 'BINARY',
      creatorId: 'house',
      token: 'MANA',
      pool: { YES: 1000, NO: 1000 },
      p: 0.5,
      totalLiquidity: 1000,
    })
    // What the add writes to the market (backend/api/src/add-liquidity.ts),
    // and the row it records with the switch on.
    await db.exec(
      updateDataQuery('contracts', 'id', {
        id: 'm',
        subsidyPool: FieldVal.incrementFromZero(100),
        totalLiquidity: FieldVal.increment(100),
      })
    )
    const [{ data }] = await rows(`select data from contracts where id = 'm'`)
    const contract = data as unknown as CPMMContract
    expect(contract.subsidyPool).toBe(100)
    const liquidities: LiquidityProvision[] = [
      {
        id: 'h',
        userId: 'house',
        contractId: 'm',
        createdTime: 1,
        amount: 1000,
      },
      {
        id: 'b',
        userId: 'bob',
        contractId: 'm',
        createdTime: 2,
        amount: 100,
        ...getAddLiquidityFields(contract, 100, true),
      },
    ]
    expect(liquidities[1]).toMatchObject({ shares: 0, pending: 100 })
    // The bucket holds all of what the row owns.
    const [bucket] = getPendingBucketSplit(
      { market: contract.subsidyPool, answers: {} },
      liquidities
    )
    expect(bucket).toMatchObject({ total: 100, own: 100, joint: 0, scale: 1 })
    // Resolution pays it back whole, whichever way.
    for (const outcome of ['YES', 'NO'])
      expect(
        getLiquidityPoolPayouts(contract, outcome, liquidities).find(
          (p) => p.userId === 'bob'
        )?.payout
      ).toBe(100)
    // And so does a withdrawal of it.
    const plan = getLiquidityWithdrawalPlan(
      { contract, liquidities, userId: 'house' },
      { amount: 100 },
      { lpUnitsEnabled: true, linkedPoolWithdrawalEnabled: false }
    )
    if (!plan.ok) throw new Error(plan.message)
    expect(plan.providers).toEqual([
      expect.objectContaining({ userId: 'bob', credit: 100, ownPending: 100 }),
    ])
  })
})
