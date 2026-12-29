// The win rate on a user's Trading Analytics page: the share of their resolved
// markets that made a profit. A market resolved N/A refunds everyone, so it is
// neither won nor lost, but it counted as a market that wasn't won.
//
// The real endpoint runs here on an in-memory PostgreSQL.
import { PGlite } from '@electric-sql/pglite'

jest.mock('api/helpers/endpoint', () => ({}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))

import { getUserCalibration } from 'api/get-user-calibration'
import { createSupabaseDirectClient } from 'shared/supabase/init'

let db: PGlite

const trade = async (
  resolution: string | null,
  profit: number,
  count: number
) => {
  for (let i = 0; i < count; i++) {
    const id = `${resolution}${profit}-${i}`
    await db.query(`insert into contracts values ($1, 'BINARY', $2)`, [
      id,
      resolution,
    ])
    await db.query(
      `insert into user_contract_metrics values ('user', $1, null, $2)`,
      [id, profit]
    )
  }
}

const performance = async () => {
  const result = await getUserCalibration(
    { userId: 'user' },
    undefined,
    undefined as never
  )
  return (result as Extract<typeof result, { performanceStats: unknown }>)
    .performanceStats
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table users (id text, balance numeric);
    create table contracts (id text, outcome_type text, resolution text);
    create table user_contract_metrics (
      user_id text, contract_id text, answer_id text, profit float8
    );
    create table contract_bets (
      user_id text, contract_id text, amount numeric, shares numeric,
      outcome text, prob_after numeric, is_redemption boolean,
      created_time timestamptz
    );
    create table contract_perp_events (
      user_id text, contract_id text, event_type text, data jsonb,
      original_cost_basis_delta numeric
    );
    create table group_contracts (contract_id text, group_id text);
    create table user_portfolio_history (
      user_id text, ts timestamptz, balance numeric, investment_value numeric,
      total_deposits numeric, spice_balance numeric
    );
    insert into users values ('user', 0);
  `)
  const read = async (sql: string, values: unknown[]) =>
    (await db.query(sql, values)).rows
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    manyOrNone: read,
    oneOrNone: async (sql: string, values: unknown[]) =>
      (await read(sql, values))[0] ?? null,
  } as never)
}, 30_000)

beforeEach(() => db.exec(`truncate contracts, user_contract_metrics`))
afterAll(() => db.close())

it('counts wins among the markets that were won or lost', async () => {
  await trade('YES', 50, 6)
  await trade('NO', -20, 2)
  await trade('CANCEL', 0, 4)
  await trade(null, 10, 3)
  expect(await performance()).toMatchObject({
    winRate: 75,
    resolvedMarkets: 8,
    totalMarkets: 15,
  })
})

it('does not count a cancelled market as won either', async () => {
  // A profit can be left on one from before it was cancelled.
  await trade('NO', -20, 1)
  await trade('CANCEL', 30, 1)
  expect((await performance()).winRate).toBe(0)
})
