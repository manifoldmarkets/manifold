import { PGlite } from '@electric-sql/pglite'
import { uniqBy } from 'lodash'
import * as pgPromise from 'pg-promise'
import { getDailyChangedMetricsAndContracts } from 'api/get-daily-changed-metrics-and-contracts'
import { getDefaultMetric } from 'common/calculate-metrics'
import { ContractMetric } from 'common/contract-metric'
import { createSupabaseDirectClient } from 'shared/supabase/init'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  isProd: () => false,
  log: jest.fn(),
}))

// The columns the daily profit reads.
const SCHEMA = `
create table contracts (
  id text primary key, data jsonb not null, mechanism text,
  token text default 'MANA', resolution_time timestamptz,
  importance_score numeric, home_page_score_adjustment numeric,
  home_page_score_adjustment_expires_at timestamptz, freshness_score numeric,
  conversion_score numeric, view_count bigint, boosted boolean,
  daily_score numeric
);
create table answers (
  id text primary key, contract_id text, index int, prob numeric,
  prob_change_day numeric, prob_change_week numeric, prob_change_month numeric,
  resolution text, resolution_time timestamptz, created_time timestamptz,
  p numeric, is_other boolean default false
);
create table user_contract_metrics (
  id bigint primary key generated always as identity, user_id text,
  contract_id text, answer_id text, data jsonb not null, has_shares boolean,
  loan numeric default 0, margin_loan numeric default 0
);
create table contract_bets (
  bet_id text primary key, contract_id text, user_id text, answer_id text,
  amount numeric, shares numeric, outcome text, loan_amount numeric,
  is_redemption boolean, created_time timestamptz
);
create table contract_perp_events (
  contract_id text, user_id text, applied_ts timestamptz
);
`

const pgp = pgPromise()
// PGlite gives numerics as text, the app's own client as numbers.
const parsers = { 1700: Number, 20: Number }
let db: PGlite
const query = async (sql: string, params: unknown) =>
  db.exec(pgp.as.format(sql, params), { parsers })
const client = {
  map: async (sql: string, params: unknown, cb: (row: never) => unknown) =>
    (await query(sql, params))[0].rows.map(cb as never),
  multi: async (sql: string, params: unknown) =>
    (await query(sql, params)).map((r) => r.rows),
} as unknown as ReturnType<typeof createSupabaseDirectClient>

const insert = (table: string, row: Record<string, unknown>) =>
  query(
    `insert into ${table} (${Object.keys(row).join(', ')}) values ($1:csv)`,
    [Object.values(row)]
  )

const HOUR = 60 * 60 * 1000
const hoursAgo = (hours: number) =>
  new Date(Date.now() - hours * HOUR).toISOString()

// `answers` maps an answer to [chance now, change since yesterday].
const addMultiMarket = async (
  id: string,
  answers: Record<string, [number, number]>,
  resolved?: boolean
) => {
  const resolution_time = resolved ? hoursAgo(2) : null
  const data = { id, mechanism: 'cpmm-multi-1', token: 'MANA', answers: [] }
  await insert('contracts', {
    id,
    mechanism: data.mechanism,
    resolution_time,
    data: { ...data, isResolved: !!resolved },
  })
  for (const [name, [prob, change]] of Object.entries(answers))
    await insert('answers', {
      id: `${id}-${name}`,
      contract_id: id,
      prob,
      prob_change_day: change,
      prob_change_week: 0,
      prob_change_month: 0,
      resolution: resolved ? (prob ? 'YES' : 'NO') : null,
      resolution_time,
    })
}

const addBinaryMarket = (id: string, prob: number, change: number) =>
  insert('contracts', {
    id,
    mechanism: 'cpmm-1',
    data: {
      id,
      mechanism: 'cpmm-1',
      token: 'MANA',
      prob,
      probChanges: { day: change, week: 0, month: 0 },
    },
  })

const addPosition = (
  userId: string,
  contractId: string,
  answer: string | null,
  yesShares: number,
  storedDayProfit = 0
) => {
  const answerId = answer && `${contractId}-${answer}`
  const day = {
    profit: storedDayProfit,
    profitPercent: 0,
    invested: 0,
    prevValue: 0,
    value: 0,
  }
  return insert('user_contract_metrics', {
    user_id: userId,
    contract_id: contractId,
    answer_id: answerId,
    has_shares: true,
    data: {
      ...getDefaultMetric(userId, contractId, answerId),
      totalShares: { YES: yesShares, NO: 0 },
      hasShares: true,
      from: { day, week: day, month: day },
    },
  })
}

const load = async (userId: string) => {
  const { manaMetrics, manaProfit } = await (
    getDailyChangedMetricsAndContracts as unknown as (
      props: { userId: string; limit: number; balance: number },
      auth: { uid: string }
    ) => Promise<{ manaMetrics: ContractMetric[]; manaProfit: number }>
  )({ userId, limit: 24, balance: 0 }, { uid: userId })
  const rows = manaMetrics.map((m) => [
    m.contractId,
    Math.round(m.from?.day.profit ?? 0),
  ])
  expect(uniqBy(manaMetrics, 'contractId')).toHaveLength(manaMetrics.length)
  return { rows: Object.fromEntries(rows), total: Math.round(manaProfit) }
}

beforeAll(async () => {
  db = await PGlite.create()
  await db.exec(SCHEMA)
  jest.mocked(createSupabaseDirectClient).mockReturnValue(client)
}, 30_000)
afterAll(() => db.close())

it('shows what a multi-answer market made, not one of its answers', async () => {
  await addMultiMarket('race', { A: [0.3, -0.1], B: [0.4, 0.05] })
  await addPosition('ann', 'race', 'A', 1000)
  await addPosition('ann', 'race', 'B', 100)
  // The stored whole-market row still has an older day's result.
  await addPosition('ann', 'race', null, 1100, 40)
  await addBinaryMarket('rain', 0.6, 0.2)
  await addPosition('ann', 'rain', null, 50)

  expect(await load('ann')).toEqual({
    rows: { race: -95, rain: 10 },
    total: -85,
  })
})

it('adds up the answers after a trade today too', async () => {
  await addMultiMarket('cup', { A: [0.3, -0.1], B: [0.5, 0.05] })
  await addPosition('bob', 'cup', 'A', 1000)
  await addPosition('bob', 'cup', 'B', 100)
  await addPosition('bob', 'cup', null, 1100)
  for (const [answer_id, amount, shares, hours] of [
    ['cup-A', 400, 1000, 100],
    ['cup-B', 30, 60, 100],
    ['cup-B', 18, 40, 3],
  ] as const)
    await insert('contract_bets', {
      bet_id: `${answer_id}-${hours}`,
      contract_id: 'cup',
      user_id: 'bob',
      answer_id,
      amount,
      shares,
      outcome: 'YES',
      is_redemption: false,
      created_time: hoursAgo(hours),
    })

  // A lost 100; B made 3 on the 60 shares from before and 2 on today's 40.
  expect(await load('bob')).toEqual({ rows: { cup: -95 }, total: -95 })
})

it('keeps other markets when one market has many answers', async () => {
  const names = Array.from({ length: 30 }, (_, i) => `a${i}`)
  await addMultiMarket(
    'many',
    Object.fromEntries(
      names.map((name, i) => [name, [0.5, i % 2 ? 0.1 : -0.2]])
    )
  )
  for (const name of names) await addPosition('cat', 'many', name, 100)
  await addPosition('cat', 'many', null, 3000)
  await addBinaryMarket('snow', 0.5, 0.05)
  await addPosition('cat', 'snow', null, 100)

  expect(await load('cat')).toEqual({
    rows: { many: -150, snow: 5 },
    total: -145,
  })
})

it('counts a multi-answer market that resolved today once', async () => {
  await addMultiMarket('vote', { A: [0, -0.5], B: [1, 0.2] }, true)
  await addPosition('dan', 'vote', 'A', 100)
  await addPosition('dan', 'vote', 'B', 100)
  await addPosition('dan', 'vote', null, 200, -30)

  expect(await load('dan')).toEqual({ rows: { vote: -30 }, total: -30 })
})
