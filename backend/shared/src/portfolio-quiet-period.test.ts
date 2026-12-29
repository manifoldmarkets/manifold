// Profit over a period in which someone's portfolio didn't change, so that no
// snapshot was saved in it. Real SQL on in-memory PostgreSQL.
import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'

const user = {
  id: 'reader',
  balance: 1500,
  cashBalance: 0,
  spiceBalance: 0,
  totalDeposits: 1000,
  totalCashDeposits: 0,
}
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  getUser: async () => user,
  log: jest.fn(),
}))
jest.mock('./update-user-portfolio-histories-core', () => ({
  ...jest.requireActual('./update-user-portfolio-histories-core'),
  getUnresolvedContractMetricsContractsAnswers: async () => ({
    metrics: [],
    contracts: [],
    answers: [],
  }),
}))

import { getUserPortfolioHistory } from 'api/get-user-portfolio-history'
import { getCutoff, Period } from 'common/period'
import { DAY_MS, HOUR_MS } from 'common/util/time'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getUserPortfolioInternal } from './get-user-portfolio-internal'

const pgp = pgPromise()
let db: PGlite

beforeAll(async () => {
  db = new PGlite({ parsers: { 1700: parseFloat, 1114: (ts) => ts } })
  const columns = `(user_id text, ts timestamp, balance numeric,
    spice_balance numeric default 0, investment_value numeric,
    total_deposits numeric)`
  await db.exec(`create table user_portfolio_history ${columns};
    create table user_portfolio_history_latest ${columns}`)
  const format = pgp.as.format
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    map: async (sql: string, params: unknown, fn: (row: any) => unknown) =>
      (await db.query<any>(format(sql, params))).rows.map(fn),
    multi: async (sql: string, params: unknown) =>
      (await db.exec(format(sql, params))).map((result) => result.rows),
  } as any)
}, 30_000)

afterAll(() => db.close())
beforeEach(() =>
  db.exec('truncate user_portfolio_history, user_portfolio_history_latest')
)

const insert = (table: string, ts: number, balance: number) =>
  db.query(
    `insert into ${table}
      (user_id, ts, balance, investment_value, total_deposits)
     values ('reader', $1, $2, 0, 1000)`,
    [new Date(ts).toISOString(), balance]
  )
// Oldest first. The latest one is kept in a table of its own as well.
const save = async (ts: number, balance: number) => {
  await insert('user_portfolio_history', ts, balance)
  await db.exec('truncate user_portfolio_history_latest')
  await insert('user_portfolio_history_latest', ts, balance)
}

const history = async (period: Period) =>
  (
    (await getUserPortfolioHistory(
      { userId: 'reader', period },
      undefined as any,
      undefined as any
    )) as any[]
  ).map((p) => [p.timestamp, p.balance])

it('starts a quiet period from the portfolio as it stood', async () => {
  await save(Date.now() - 90 * DAY_MS, 1200)
  await save(Date.now() - 60 * DAY_MS, 1500)
  expect(await history('monthly')).toEqual([[getCutoff('monthly'), 1500]])
  expect((await getUserPortfolioInternal('reader')).dailyProfit).toBe(0)
})

it('counts the first change of the period', async () => {
  const change = Date.now() - 2 * HOUR_MS
  await save(Date.now() - 10 * DAY_MS, 1100)
  await save(change, 1500)
  expect(await history('weekly')).toEqual([
    [getCutoff('weekly'), 1100],
    [change, 1500],
  ])
  expect((await getUserPortfolioInternal('reader')).dailyProfit).toBe(400)
})

it('does not start from the averages kept of older days', async () => {
  // The portfolio was at 1500 that evening, up from 500 in the morning.
  const averaged = Date.now() - 40 * DAY_MS
  await insert('user_portfolio_history', averaged, 1000)
  await insert('user_portfolio_history_latest', averaged + HOUR_MS, 1500)
  expect(await history('weekly')).toEqual([[getCutoff('weekly'), 1500]])
  expect((await getUserPortfolioInternal('reader')).dailyProfit).toBe(0)

  // Back after 40 days.
  const change = Date.now() - 2 * HOUR_MS
  await save(change, 1480)
  expect(await history('weekly')).toEqual([[change, 1480]])
  expect((await getUserPortfolioInternal('reader')).dailyProfit).toBe(20)
})

it('starts a newer account from its first snapshot', async () => {
  const first = Date.now() - 5 * HOUR_MS
  await save(first, 1000)
  expect(await history('weekly')).toEqual([[first, 1000]])
  expect((await getUserPortfolioInternal('reader')).dailyProfit).toBe(500)
})

it('leaves the whole history as it is', async () => {
  const first = Date.now() - 90 * DAY_MS
  await save(first, 1200)
  expect(await history('allTime')).toEqual([[first, 1200]])
})
