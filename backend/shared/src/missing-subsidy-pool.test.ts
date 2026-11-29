// Markets made before `subsidyPool` existed have no such field in their data,
// and a write that added to a missing field stored JSON null there (the
// increment read the field as JSON, so the sum was null). Three readers of the
// field in SQL: the increment itself, the drizzle's query for markets with
// pending liquidity, and the mana supply's count of what the pools hold. Each
// runs here as the code writes it, against an in-memory PostgreSQL.
import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  // The update queries are built with the client library, as in production.
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  log: Object.assign(jest.fn(), {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  }),
}))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(
    async (fn: (tx: unknown) => Promise<unknown>) => fn({})
  ),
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

import { drizzleLiquidity } from 'scheduler/jobs/drizzle-liquidity'
import { getManaSupply } from 'shared/mana-supply'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { FieldVal, updateDataQuery } from 'shared/supabase/utils'
import { getContract } from 'shared/utils'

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
  many: async (sql: string, params?: unknown) => {
    const result = await rows(sql, params)
    if (!result.length) throw new Error('No data returned from the query.')
    return result
  },
  manyOrNone: rows,
  map: async (sql: string, params: unknown, map: (row: Row) => unknown) =>
    (await rows(sql, params)).map((row) => map(row)),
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
    drop table if exists contracts, answers, users, user_portfolio_history_latest;
    create table contracts (
      id text primary key,
      data jsonb not null,
      mechanism text,
      resolution text,
      token text not null default 'MANA'
    );
    create table answers (
      id text primary key,
      contract_id text not null,
      prob numeric,
      pool_yes numeric,
      pool_no numeric,
      subsidy_pool numeric,
      resolution text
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

describe('FieldVal.increment', () => {
  const increment = async (id: string, n: number) =>
    db.exec(
      updateDataQuery('contracts', 'id', {
        id,
        subsidyPool: FieldVal.increment(n),
      })
    )

  it('adds to the field', async () => {
    await insertContract('a', { subsidyPool: 10 })
    await increment('a', 5)
    expect(await subsidyPoolOf('a')).toEqual({ value: 15, kind: 'number' })
    await increment('a', -2.5)
    expect(await subsidyPoolOf('a')).toEqual({ value: 12.5, kind: 'number' })
  })

  it('counts a missing field as 0, where it used to store null and lose the amount', async () => {
    await insertContract('a', { totalLiquidity: 100 })
    await increment('a', 50)
    expect(await subsidyPoolOf('a')).toEqual({ value: 50, kind: 'number' })
  })

  it('counts a JSON null as 0, where it used to fail the write', async () => {
    await insertContract('a', { subsidyPool: null })
    await increment('a', 50)
    expect(await subsidyPoolOf('a')).toEqual({ value: 50, kind: 'number' })
  })

  it("leaves the row's other fields alone", async () => {
    await insertContract('a', { totalLiquidity: 100, slug: 's' })
    await increment('a', 1)
    const [row] = await rows(`select data from contracts where id = 'a'`)
    expect(row.data).toEqual({ totalLiquidity: 100, slug: 's', subsidyPool: 1 })
  })
})

describe('the drizzle', () => {
  it('drizzles only the markets with pending liquidity, and a JSON null or missing pool stops nothing', async () => {
    await insertContract('pending', { subsidyPool: 20 })
    await insertContract('missing', {})
    await insertContract('json-null', { subsidyPool: null })
    await insertContract('none', { subsidyPool: 0 })
    await insertContract('dust', { subsidyPool: 1e-8 })
    // The contract reads are stand-ins (each market is then skipped), so the
    // query alone decides which markets are drizzled.
    ;(getContract as jest.Mock).mockResolvedValue(undefined)
    await drizzleLiquidity()
    expect((getContract as jest.Mock).mock.calls.map(([, id]) => id)).toEqual([
      'pending',
    ])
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
    // = 70 with no pending on record. 144 in all.
    await insertContract('m', {}, 'cpmm-multi-1')
    await db.exec(`
      insert into answers values ('m1', 'm', 0.6, 50, 100, 4, null);
      insert into answers values ('m2', 'm', 0.4, 100, 50, null, null);
    `)
    const supply = await getManaSupply(pg)
    expect(supply.ammManaLiquidity).toBeCloseTo(344, 9)
    expect(supply.totalManaValue).toBeCloseTo(1344, 9)
  })
})
