// Runs the real job's reads against an in-memory PostgreSQL and checks which
// bets reach the calculation. The job reads them a few hundred positions at a
// time; the answer must be what one plain query over the same users and
// contracts returns.
import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import { calculateMetricsByContractAndAnswer } from 'common/calculate-metrics'
import { DAY_MS } from 'common/util/time'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log } from 'shared/utils'
import { updateUserMetricPeriods } from './update-user-metric-periods'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('shared/utils', () => ({
  contractColumnsToSelect: 'data',
  isProd: () => false,
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))
jest.mock('./perps/user-contract-metric-periods', () => ({
  calculatePerpPeriodMetricUpdates: jest.fn(async () => []),
}))
jest.mock('common/calculate-metrics', () => ({
  ...jest.requireActual('common/calculate-metrics'),
  calculateMetricsByContractAndAnswer: jest.fn(() => []),
  calculateMetricsFromProbabilityChanges: jest.fn(() => []),
}))

jest.setTimeout(60_000)

const pgp = pgPromise()
const NOW = Date.now()
const ago = (days: number) => new Date(NOW - days * DAY_MS).toISOString()

let db: PGlite
let betQueries: number

const client = {
  map: async (
    sql: string,
    params: unknown[],
    convert: (row: unknown) => unknown
  ) => {
    if (sql.includes('from contract_bets as cb')) betQueries++
    return (await db.query(pgp.as.format(sql, params))).rows.map(convert)
  },
  multi: async (sql: string, params: unknown[]) =>
    (await db.exec(pgp.as.format(sql, params))).map((result) => result.rows),
}

const insert = async (table: string, rows: Record<string, unknown>[]) => {
  if (rows.length === 0) return
  const columns = Object.keys(rows[0])
  const set = new pgp.helpers.ColumnSet(columns, { table })
  await db.exec(pgp.helpers.insert(rows, set))
}

let betCount = 0
const bet = (
  user_id: string,
  contract_id: string,
  days: number,
  extra: Record<string, unknown> = {}
) => ({
  bet_id: `bet-${betCount++}`,
  user_id,
  contract_id,
  answer_id: null,
  created_time: ago(days),
  amount: 10,
  shares: 20 + betCount, // tells the bets apart
  outcome: 'YES',
  loan_amount: 0,
  is_redemption: false,
  ...extra,
})
type BetRow = ReturnType<typeof bet>

const contract = (id: string, mechanism = 'cpmm-1', resolvedDays?: number) => ({
  id,
  mechanism,
  resolution_time: resolvedDays === undefined ? null : ago(resolvedDays),
  data: JSON.stringify({ id, mechanism }),
  importance_score: 0,
})

const storePositionsOf = async (bets: BetRow[]) => {
  const keys = new Set(bets.map((b) => `${b.user_id} ${b.contract_id}`))
  await insert(
    'user_contract_metrics',
    [...keys].map((key) => {
      const [user_id, contract_id] = key.split(' ')
      return { user_id, contract_id, answer_id: null, data: '{}' }
    })
  )
}

// The shares of each bet that reached the calculation, per user.
const sharesRead = () =>
  Object.fromEntries(
    jest
      .mocked(calculateMetricsByContractAndAnswer)
      .mock.calls.map(([betsByContract, _contracts, userId]) => [
        userId,
        Object.values(betsByContract)
          .flat()
          .map((b) => Number(b.shares)) // numeric columns arrive as text here
          .sort((a, b) => a - b),
      ])
  )

beforeEach(async () => {
  jest.clearAllMocks()
  betQueries = 0
  db = new PGlite()
  await db.exec(`
    create table contracts (
      id text primary key, mechanism text, resolution_time timestamptz,
      data jsonb, importance_score numeric
    );
    create table answers (
      id text primary key, contract_id text, resolution_time timestamptz
    );
    create table contract_bets (
      bet_id text primary key, user_id text, contract_id text, answer_id text,
      created_time timestamptz, amount numeric, shares numeric, outcome text,
      loan_amount numeric, is_redemption boolean
    );
    create table contract_perp_events (
      user_id text, contract_id text, applied_ts timestamptz
    );
    create table user_contract_metrics (
      id bigint generated always as identity, user_id text, contract_id text,
      answer_id text, has_shares boolean default false, data jsonb,
      loan numeric default 0, margin_loan numeric default 0
    );
  `)
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})
afterEach(() => db.close())

it('reads the whole history of each active market, and only what counts', async () => {
  await insert('contracts', [
    contract('open'),
    contract('quiet'),
    contract('just-resolved', 'cpmm-1', 2),
    contract('long-resolved', 'cpmm-1', 30),
    contract('multi', 'cpmm-multi-1'),
  ])
  await insert('answers', [
    { id: 'live', contract_id: 'multi', resolution_time: null },
    { id: 'old', contract_id: 'multi', resolution_time: ago(30) },
  ])
  const read = {
    // ann bet recently, so all of ann's bets count, and so do bob's here.
    ann: [
      bet('ann', 'open', 1),
      bet('ann', 'open', 400),
      bet('ann', 'open', 400, { is_redemption: true }),
      bet('ann', 'just-resolved', 3),
      bet('ann', 'multi', 1, { answer_id: 'live' }),
      bet('ann', 'open', 5, { amount: null }),
    ],
    bob: [bet('bob', 'open', 200)],
  }
  const skipped = [
    bet('ann', 'quiet', 100), // nobody bet there lately
    bet('ann', 'long-resolved', 1),
    bet('ann', 'open', 1, { amount: 0, shares: 0 }), // never filled
    bet('ann', 'multi', 1, { answer_id: 'live', is_redemption: true }),
    bet('ann', 'multi', 1, { answer_id: 'old' }),
    bet('eve', 'open', 1), // not one of the users asked for
  ]
  const bets = [...read.ann, ...read.bob, ...skipped]
  await insert('contract_bets', bets)
  await storePositionsOf(bets)

  await updateUserMetricPeriods(['ann', 'bob'], undefined, true)

  const shares = (rows: BetRow[]) =>
    rows.map((b) => b.shares).sort((a, b) => a - b)
  expect(sharesRead()).toEqual({
    ann: shares(read.ann),
    bob: shares(read.bob),
  })
})

it('still reads a recent bet whose position was never stored', async () => {
  await insert('contracts', [contract('open')])
  const recent = bet('ann', 'open', 1)
  await insert('contract_bets', [recent])

  await updateUserMetricPeriods(['ann'], undefined, true)

  expect(sharesRead()).toEqual({ ann: [recent.shares] })
})

it('splits many positions over several queries and reads each bet once', async () => {
  const contracts = Array.from({ length: 260 }, (_, i) => contract(`c${i}`))
  const users = ['bot', 'ann', 'bob']
  const bets = contracts.flatMap(({ id }, i) => [
    bet('bot', id, 1),
    bet('bot', id, 50, i % 2 ? { amount: 0, shares: 0 } : {}),
    bet('ann', id, 90),
    ...(i % 3 ? [] : [bet('bob', id, 20)]),
  ])
  await insert('contracts', contracts)
  await insert('contract_bets', bets)
  await storePositionsOf(bets)

  await updateUserMetricPeriods(users, undefined, true)

  // 260 + 260 + 87 positions, 500 to a query.
  expect(betQueries).toBe(2)
  const { rows } = await db.query<{ user_id: string; shares: string[] }>(`
    select user_id, array_agg(shares order by shares) as shares
    from contract_bets where amount <> 0 or shares <> 0 group by user_id`)
  expect(sharesRead()).toEqual(
    Object.fromEntries(rows.map((r) => [r.user_id, r.shares.map(Number)]))
  )
  expect(log.error).not.toHaveBeenCalled()
})
