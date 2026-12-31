// A market's chart asks for its trades
// (GET /v0/bet-points?contractId=…&filterRedemptions=true&limit=5000). The
// query sampled them by bet_id and checked shares and loan_amount. None of
// those is in an index with the odds, so it fetched every trade the market
// ever had from the table: over a minute on a market with 49,000 trades, whose
// chart then never loaded.
//
// It now samples by a hash of the trade's time and reads the index alone. The
// statements run here on an in-memory PostgreSQL, with that index as on prod.
import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))
// What the bet writers in this module use. None of it is under test.
jest.mock('shared/helpers/user-contract-metrics', () => ({
  bulkUpdateUserMetricsWithNewBetsOnly: jest.fn(),
}))
jest.mock('shared/websockets/helpers', () => ({ broadcastOrders: jest.fn() }))

import { APIParams } from 'common/api/schema'
import { getBetsWithFilterSql } from 'shared/supabase/bets'

jest.setTimeout(60_000)

const START = Date.parse('2023-01-01T00:00:00Z')
const MINUTE = 60_000
const BIG_TRADES = 20_000
const LIMIT = 2_000

// The statement before this change, for a whole market's chart.
const oldPointsSql = (
  contractId: string
) => `select contract_bets.created_time, contract_bets.prob_before, contract_bets.prob_after, contract_bets.answer_id
from contract_bets
where (contract_id = '${contractId}') and (is_redemption = false) and ((shares != 0 or is_redemption = false or loan_amount != 0))
order by contract_bets.bet_id
limit 5000`

type Row = {
  created_time: Date
  prob_before: string
  prob_after: string
  answer_id: string | null
}

let db: PGlite

const pointsSql = (options: APIParams<'bets'>) =>
  getBetsWithFilterSql({ filterRedemptions: true, ...options, points: true })

const points = async (options: APIParams<'bets'>) =>
  (await db.query<Row>(pointsSql(options))).rows

const plan = async (sql: string) => {
  const { rows } = await db.query<{ 'QUERY PLAN': string }>(`explain ${sql}`)
  return rows.map((row) => row['QUERY PLAN']).join('\n')
}

const byTime = (rows: Row[]) =>
  [...rows].sort((a, b) => a.created_time.getTime() - b.created_time.getTime())

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contract_bets (
      bet_id text primary key,
      contract_id text not null,
      user_id text not null default 'user',
      answer_id text,
      created_time timestamptz not null,
      is_redemption boolean,
      shares numeric,
      loan_amount numeric,
      prob_before numeric,
      prob_after numeric,
      data jsonb not null default '{}'
    );
    -- As on prod.
    create index contract_bets_historical_probs_non_redemption
      on contract_bets (contract_id, answer_id, created_time desc)
      include (prob_before, prob_after)
      where not is_redemption;

    -- One trade a minute. Ids are in no order, as real ones are.
    insert into contract_bets
      (bet_id, contract_id, created_time, is_redemption, shares, loan_amount, prob_before, prob_after)
    select md5('big' || n), 'big', to_timestamp(${START / 1000} + n * 60),
      false, 1, 0, (n - 1) / 40000.0, n / 40000.0
    from generate_series(1, ${BIG_TRADES}) n;

    -- A small market: trades (one of no shares) and redemptions.
    insert into contract_bets
      (bet_id, contract_id, created_time, is_redemption, shares, loan_amount, prob_before, prob_after)
    select md5('small' || n), 'small', to_timestamp(${START / 1000} + n * 60),
      n % 4 = 0, case when n = 5 then 0 else 1 end, 0, 0.5, 0.5 + n / 1000.0
    from generate_series(1, 40) n;

    -- One order on four answers: four trades at the same time.
    insert into contract_bets
      (bet_id, contract_id, answer_id, created_time, is_redemption, shares, loan_amount, prob_before, prob_after)
    select md5('tied' || n), 'tied', 'answer-' || n, to_timestamp(${
      START / 1000
    }),
      false, 1, 0, 0.5, 0.5 + n / 100.0
    from generate_series(4, 1, -1) n;

    analyze contract_bets;
  `)
  // Marks the pages all-visible, as autovacuum does on prod.
  await db.exec('vacuum contract_bets')
})

afterAll(async () => {
  await db.close()
})

describe('chart points without redemptions', () => {
  test('are the points the old statement returned, under the limit', async () => {
    const { rows: before } = await db.query<Row>(oldPointsSql('small'))
    const after = await points({ contractId: 'small', limit: 5000 })
    expect(after).toHaveLength(30)
    expect(byTime(after)).toEqual(byTime(before))
  })

  // The chart takes a response shorter than the limit to be every trade.
  test('fill the limit when the market has more trades', async () => {
    expect(await points({ contractId: 'big', limit: LIMIT })).toHaveLength(
      LIMIT
    )
  })

  test('sample the whole history evenly', async () => {
    const rows = await points({ contractId: 'big', limit: LIMIT })
    const span = BIG_TRADES * MINUTE
    const perTenth = Array.from({ length: 10 }, () => 0)
    for (const { created_time } of rows) {
      const at = (created_time.getTime() - START) / span
      perTenth[Math.min(9, Math.floor(at * 10))]++
    }
    // 200 expected in each. Chance alone keeps a tenth within about 50.
    for (const n of perTenth) {
      expect(n).toBeGreaterThan(130)
      expect(n).toBeLessThan(270)
    }
    expect(new Set(rows.map((r) => r.created_time.getTime())).size).toBe(LIMIT)
  })

  test('are the same sample every time', async () => {
    const options = { contractId: 'big', limit: LIMIT }
    expect(await points(options)).toEqual(await points(options))
  })

  test('are the same sample however they are read, when trades share a time', async () => {
    const options = { contractId: 'tied', limit: 2 }
    const answers = async () => (await points(options)).map((r) => r.answer_id)
    // Set outright: PGlite starts with sequential scans off.
    const read = async (from: 'table' | 'index') => {
      const [table, index] = from === 'table' ? ['on', 'off'] : ['off', 'on']
      await db.exec(`
        set enable_seqscan = ${table};
        set enable_bitmapscan = off;
        set enable_indexscan = ${index};
        set enable_indexonlyscan = ${index};
      `)
      try {
        expect(await plan(pointsSql(options))).toContain(
          from === 'table' ? 'Seq Scan' : 'Index Only Scan'
        )
        return await answers()
      } finally {
        await db.exec(`
          reset enable_seqscan;
          reset enable_bitmapscan;
          reset enable_indexscan;
          reset enable_indexonlyscan;
        `)
      }
    }
    const fromTable = await read('table')
    const fromIndex = await read('index')
    expect(fromTable).toEqual(['answer-1', 'answer-2'])
    expect(fromIndex).toEqual(fromTable)
  })

  test('keep to the window', async () => {
    const rows = await points({
      contractId: 'big',
      afterTime: START + 100 * MINUTE,
      beforeTime: START + 111 * MINUTE,
      limit: LIMIT,
    })
    expect(byTime(rows).map((r) => r.created_time.getTime())).toEqual(
      Array.from({ length: 10 }, (_, i) => START + (101 + i) * MINUTE)
    )
  })

  test('are read from the index alone', async () => {
    const all = { contractId: 'big', limit: LIMIT }
    const window = { ...all, afterTime: START, beforeTime: Date.now() }
    await db.exec('set enable_seqscan = off; set enable_bitmapscan = off;')
    try {
      for (const options of [all, window, { ...window, answerId: 'a' }]) {
        expect(await plan(pointsSql(options))).toContain(
          'Index Only Scan using contract_bets_historical_probs_non_redemption'
        )
      }
      expect(await plan(oldPointsSql('big'))).not.toContain('Index Only Scan')
    } finally {
      await db.exec('reset enable_seqscan; reset enable_bitmapscan;')
    }
  })
})

// These need more than the index holds. Sampled by time they would have to read
// every row that matches, where by id a small request can stop early.
describe('points for anything but one market are still sampled by id', () => {
  const single: APIParams<'bets'> = { contractId: 'm', limit: 1 }
  const others: [string, APIParams<'bets'>][] = [
    ['every market', { limit: 1 }],
    ['every market, by an empty id', { contractId: '', limit: 1 }],
    ['several markets', { contractId: ['m', 'n'], limit: 1 }],
    ['one trader', { ...single, userId: 'user' }],
    ['a least amount', { ...single, minAmount: 1 }],
    ['no minimum, spelled out', { ...single, minAmount: 0 }],
    ['no API trades', { ...single, excludeApi: true }],
    ['open limit orders', { ...single, kinds: 'open-limit' }],
    ['comment replies', { ...single, commentRepliesOnly: true }],
  ]
  test.each(others)('%s', (_, options) => {
    const sql = pointsSql(options)
    expect(sql).toContain('order by contract_bets.bet_id\n')
    expect(sql).toContain('shares != 0')
    expect(sql).not.toContain('hashint8')
  })

  test('but one market is not', () => {
    expect(pointsSql(single)).toContain('hashint8')
  })
})

// The index has no redemptions, so there is nothing to gain for these.
describe('chart points with redemptions are unchanged', () => {
  test('with the ones that moved nothing left out', () => {
    expect(
      pointsSql({ contractId: 'm', filterRedemptions: false, limit: 5000 })
    )
      .toBe(`select contract_bets.created_time, contract_bets.prob_before, contract_bets.prob_after, contract_bets.answer_id
from contract_bets
where (contract_id = 'm') and ((shares != 0 or is_redemption = false or loan_amount != 0))
order by contract_bets.bet_id
limit 5000`)
  })

  test('with every one of them', () => {
    expect(
      pointsSql({
        contractId: 'm',
        filterRedemptions: false,
        includeZeroShareRedemptions: true,
        limit: 5000,
      })
    )
      .toBe(`select contract_bets.created_time, contract_bets.prob_before, contract_bets.prob_after, contract_bets.answer_id
from contract_bets
where (contract_id = 'm')
order by contract_bets.bet_id
limit 5000`)
  })
})
