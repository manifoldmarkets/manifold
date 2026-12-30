// "Profit (1Y)", Sharpe, volatility and drawdown on the trading analytics page
// for people who weren't active every day of the year. Real SQL on in-memory
// PostgreSQL.
import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))

import { getUserCalibration } from 'api/get-user-calibration'
import { DAY_MS } from 'common/util/time'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const pgp = pgPromise()
let db: PGlite

beforeAll(async () => {
  db = new PGlite({ parsers: { 1700: parseFloat, 20: Number } })
  await db.exec(`
    create table users (id text, balance numeric);
    insert into users values ('trader', 0);
    create table contracts (id text, outcome_type text, resolution text);
    create table contract_bets (user_id text, contract_id text, outcome text,
      shares numeric, amount numeric, prob_after numeric,
      is_redemption boolean, created_time timestamptz);
    create table contract_perp_events (user_id text, contract_id text,
      event_type text, original_cost_basis_delta numeric, data jsonb);
    create table user_contract_metrics (user_id text, contract_id text,
      answer_id text, profit numeric);
    create table group_contracts (contract_id text, group_id text);
    create table user_portfolio_history (user_id text, ts timestamp,
      balance numeric, investment_value numeric, total_deposits numeric,
      spice_balance numeric default 0)`)
  const query = async (sql: string, params: unknown) =>
    (await db.query<any>(pgp.as.format(sql, params))).rows
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    manyOrNone: query,
    oneOrNone: async (sql: string, params: unknown) =>
      (await query(sql, params))[0] ?? null,
  } as any)
}, 30_000)

afterAll(() => db.close())
beforeEach(() => db.exec('truncate user_portfolio_history'))

// Everyone put in 1000, so a balance of 1200 is a profit of 200.
const save = (snapshots: { daysAgo: number; profit: number }[]) =>
  db.query(
    `insert into user_portfolio_history
      (user_id, ts, balance, investment_value, total_deposits)
     select 'trader', * , 0, 1000
     from unnest($1::timestamp[], $2::numeric[])`,
    [
      snapshots.map((s) =>
        new Date(Date.now() - s.daysAgo * DAY_MS).toISOString()
      ),
      snapshots.map((s) => 1000 + s.profit),
    ]
  )

const getStats = async () => {
  const result: any = await getUserCalibration(
    { userId: 'trader' },
    undefined as any,
    undefined as any
  )
  return { ...result.performanceStats, history: result.portfolioHistory }
}

it('leaves out what happened more than a year ago', async () => {
  await save([
    { daysAgo: 1200, profit: 0 },
    { daysAgo: 1199, profit: 8000 },
    { daysAgo: 1198, profit: 5000 },
    { daysAgo: 500, profit: 5000 },
    { daysAgo: 499, profit: 5100 },
    { daysAgo: 11, profit: 5150 },
    { daysAgo: 10, profit: 5200 },
  ])
  const stats = await getStats()
  expect(stats.totalProfit).toBe(5200)
  // From how it stood when the year began, not from the first snapshot in it.
  expect(stats.profit365).toBe(100)
  // The fall from 8000 to 5000 was years ago.
  expect(stats.maxDrawdown).toBe(0)
  // One day's change in the year, so nothing to vary.
  expect(stats.volatility).toBe(0)
  // The chart still shows the whole history.
  expect(stats.history).toHaveLength(7)
})

it('shows zeros for a year without changes', async () => {
  await save([
    { daysAgo: 800, profit: 0 },
    { daysAgo: 799, profit: 900 },
    { daysAgo: 798, profit: 700 },
  ])
  expect(await getStats()).toMatchObject({
    totalProfit: 700,
    profit365: 0,
    volatility: 0,
    sharpeRatio: 0,
    maxDrawdown: 0,
  })
})

it('covers the whole year for someone active every day', async () => {
  await save(
    Array.from({ length: 500 }, (_, i) => ({ daysAgo: 499 - i, profit: i }))
  )
  const { profit365, history } = await getStats()
  expect(history).toHaveLength(367)
  // Times are rounded to the second, so the start can be a day further back.
  expect([365, 366]).toContain(profit365)
})

it('counts a newer account from its first snapshot', async () => {
  await save([
    { daysAgo: 90, profit: 0 },
    { daysAgo: 89, profit: 300 },
    { daysAgo: 88, profit: 240 },
  ])
  const stats = await getStats()
  expect(stats.profit365).toBe(240)
  expect(stats.maxDrawdown).toBeCloseTo(4.62)
})
