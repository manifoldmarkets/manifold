// The home page's net worth against Postgres (PGlite): the real job reading
// real rows, and the same sum the endpoint takes of what it returns
// (get-daily-changed-metrics-and-contracts). Only the perp replay is a
// stand-in.
//
// For a market the trader bet on in the last day, the job rebuilds the
// position from its bets. It left the redemption rows of multiple choice
// markets out, so the rebuilt position still held every share that had been
// redeemed, and the home page showed a net worth above the profile page's by
// M1 per redeemed pair.
jest.mock('shared/supabase/init', () => {
  const actual = jest.requireActual('shared/supabase/init')
  return { ...actual, createSupabaseDirectClient: jest.fn() }
})
// Outside prod: no Firebase app to ask, and users go ten to a chunk.
jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  isProd: () => false,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
}))
jest.mock('./perps/user-contract-metric-periods', () => ({
  calculatePerpPeriodMetricUpdates: jest.fn(async () => []),
}))

import { PGlite } from '@electric-sql/pglite'
import { ContractMetric } from 'common/contract-metric'
import { DAY_MS } from 'common/util/time'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { getUnresolvedStatsForToken } from './update-user-portfolio-histories-core'
import { updateUserMetricPeriods } from './update-user-metric-periods'

const USER = 'trader'
const PROB = 0.6

type Row = Record<string, unknown>

// Rows as the API's database client returns them (shared/supabase/init).
const parsers = {
  20: (value: string) => parseInt(value, 10),
  1700: parseFloat,
  1114: (value: string) => value,
  1184: (value: string) => value,
}
let db: PGlite

const exec = async (sql: string, values?: unknown) =>
  db.exec(values === undefined ? sql : pgp.as.format(sql, values))
const rows = async (sql: string, values?: unknown) => {
  const results = await exec(sql, values)
  return (results[results.length - 1]?.rows ?? []) as Row[]
}
// The parts of pg-promise the job uses. pg-promise formats the placeholders
// as it does in production; PGlite executes the result.
const client = {
  map: async <T>(sql: string, values: unknown, map: (row: Row) => T) =>
    (await rows(sql, values)).map(map),
  multi: async (sql: string, values?: unknown) =>
    (await exec(sql, values)).map((result) => result.rows),
}

beforeAll(async () => {
  db = new PGlite({ parsers })
  // The columns the job reads. Production fills the bet columns from `data`
  // with a trigger; here they are generated from it.
  await db.exec(`
    create table contracts (
      id text primary key, data jsonb not null,
      mechanism text generated always as (data->>'mechanism') stored,
      resolution_time timestamptz,
      importance_score numeric default 0,
      home_page_score_adjustment numeric,
      home_page_score_adjustment_expires_at timestamptz,
      freshness_score numeric default 0, conversion_score numeric default 0,
      view_count bigint default 0, token text not null default 'MANA',
      boosted boolean default false, daily_score numeric default 0
    );
    create table answers (
      id text primary key, contract_id text, index integer, text text,
      user_id text, created_time timestamptz default now(), color text,
      is_other boolean default false not null,
      pool_yes numeric, pool_no numeric, p numeric default 0.5 not null,
      prob numeric, total_liquidity numeric default 0,
      subsidy_pool numeric default 0,
      resolution text, resolution_time timestamptz,
      resolution_probability numeric, resolver_id text,
      prob_change_day numeric default 0, prob_change_week numeric default 0,
      prob_change_month numeric default 0,
      image_url text, short_text text, midpoint numeric,
      volume numeric default 0
    );
    create table contract_bets (
      bet_id text primary key, contract_id text not null,
      user_id text not null, data jsonb not null,
      created_time timestamptz not null default now(),
      answer_id text generated always as (data->>'answerId') stored,
      outcome text generated always as (data->>'outcome') stored,
      shares numeric generated always as ((data->>'shares')::numeric) stored,
      amount numeric generated always as ((data->>'amount')::numeric) stored,
      loan_amount numeric generated always as ((data->>'loanAmount')::numeric) stored,
      is_redemption boolean generated always as ((data->>'isRedemption')::boolean) stored
    );
    create table user_contract_metrics (
      id bigserial primary key, user_id text not null,
      contract_id text not null, answer_id text, data jsonb not null,
      has_shares boolean, loan numeric default 0, margin_loan numeric default 0
    );
    create table contract_perp_events (
      contract_id text, user_id text, applied_ts timestamptz
    );
  `)
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})

afterAll(async () => {
  await db.close()
})

beforeEach(async () => {
  await db.exec(`
    truncate contracts; truncate answers; truncate contract_bets;
    truncate user_contract_metrics;
  `)
})

// A market at 60% that the trader bought 100 YES and then 40 NO in, a minute
// ago. The 40 pairs were redeemed for M40, which leaves 60 YES, worth M36.
const seedMarket = async (id: string, mechanism: string) => {
  const answerId = mechanism === 'cpmm-1' ? undefined : `${id}-answer`
  await rows(`insert into contracts (id, data) values ($1, $2)`, [
    id,
    {
      id,
      mechanism,
      outcomeType: answerId ? 'MULTIPLE_CHOICE' : 'BINARY',
      shouldAnswersSumToOne: false,
      prob: PROB,
      probChanges: { day: 0, week: 0, month: 0 },
      p: 0.5,
      pool: { YES: 100, NO: 150 },
      createdTime: Date.now() - 7 * DAY_MS,
    },
  ])
  if (answerId)
    await rows(
      `insert into answers (id, contract_id, index, text, prob, pool_yes, pool_no)
       values ($1, $2, 0, 'answer', $3, 100, 150)`,
      [answerId, id, PROB]
    )
  const bets = [
    { outcome: 'YES', shares: 100, amount: 60, isRedemption: false },
    { outcome: 'NO', shares: 40, amount: 16, isRedemption: false },
    { outcome: 'YES', shares: -40, amount: -24, isRedemption: true },
    { outcome: 'NO', shares: -40, amount: -16, isRedemption: true },
  ]
  for (const [i, bet] of bets.entries())
    await rows(
      `insert into contract_bets (bet_id, contract_id, user_id, data, created_time)
       values ($1, $2, $3, $4, now() - interval '1 minute' + $5 * interval '1 second')`,
      [
        `${id}-bet-${i}`,
        id,
        USER,
        {
          ...bet,
          answerId,
          loanAmount: 0,
          probBefore: PROB,
          probAfter: PROB,
        },
        i,
      ]
    )
  // What the trade path stored: the position after the redemption.
  const stored = {
    userId: USER,
    contractId: id,
    totalShares: { YES: 60, NO: 0 },
    hasShares: true,
    invested: 36,
    payout: 36,
    profit: 0,
    profitPercent: 0,
  }
  const metricRows = answerId
    ? [
        { ...stored, answerId },
        { ...stored, answerId: null },
      ]
    : [{ ...stored, answerId: null }]
  for (const metric of metricRows)
    await rows(
      `insert into user_contract_metrics
         (user_id, contract_id, answer_id, data, has_shares)
       values ($1, $2, $3, $4, true)`,
      [USER, id, metric.answerId, metric]
    )
  return answerId ?? null
}

// What the home page adds to the balance, as the endpoint computes it.
const homeInvestmentValue = async () => {
  const { metricsByUser, contractsById } = await updateUserMetricPeriods(
    [USER],
    Date.now() - DAY_MS,
    true
  )
  const metrics = metricsByUser[USER] ?? []
  const { value } = getUnresolvedStatsForToken('MANA', metrics, contractsById)
  return { value, metrics }
}

const sharesOf = (
  metrics: ContractMetric[],
  contractId: string,
  answerId: string | null
) =>
  metrics.find((m) => m.contractId === contractId && m.answerId === answerId)
    ?.totalShares

it.each(['cpmm-1', 'cpmm-multi-1', 'cpmm-multi-2'])(
  'values a %s position after its redemption, not before it',
  async (mechanism) => {
    const answerId = await seedMarket('market', mechanism)

    const { value, metrics } = await homeInvestmentValue()

    const shares = sharesOf(metrics, 'market', answerId)
    expect(shares?.YES).toBeCloseTo(60)
    expect(shares?.NO).toBeCloseTo(0)
    // 60 YES at 60%. Counting the 40 redeemed pairs as well gave M76.
    expect(value).toBeCloseTo(36)
  }
)

it('adds up to the same net worth whatever mix of markets was traded', async () => {
  await seedMarket('binary', 'cpmm-1')
  await seedMarket('pinned', 'cpmm-multi-1')
  await seedMarket('balanced', 'cpmm-multi-2')

  const { value } = await homeInvestmentValue()

  expect(value).toBeCloseTo(3 * 36)
})
