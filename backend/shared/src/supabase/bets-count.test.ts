// The market page asks how many trades a market has
// (GET /v0/bets?contractId=…&count=true&filterRedemptions=true). The count read
// every one of the market's bets from the table: `count(contract_bets.*)` and
// a filter on shares and loan_amount both need the row, not just the index.
// On markets with millions of bot limit orders it ran for a minute and timed
// out, and the page failed with it.
//
// The count now reads the index alone where it can, and stops at
// BET_COUNT_CAP. The statements run here on an in-memory PostgreSQL, with the
// index the count uses on prod.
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
import { BET_COUNT_CAP } from 'common/bet-count'
import { getBetsWithFilterSql } from 'shared/supabase/bets'

jest.setTimeout(60_000)

const OVER_CAP = BET_COUNT_CAP + 50
// The statement before this change, for a market's trade count.
const OLD_COUNT_SQL = `select count(contract_bets.*)
from contract_bets
where (contract_id = 'small') and (is_redemption = false) and ((shares != 0 or is_redemption = false or loan_amount != 0))`

let db: PGlite

const count = async (options: APIParams<'bets'>) => {
  const { rows } = await db.query<{ count: number }>(
    getBetsWithFilterSql({ ...options, count: true })
  )
  expect(rows).toHaveLength(1)
  return Number(rows[0].count)
}

const plan = async (sql: string) => {
  const { rows } = await db.query<{ 'QUERY PLAN': string }>(`explain ${sql}`)
  return rows.map((row) => row['QUERY PLAN']).join('\n')
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contract_bets (
      bet_id text primary key,
      contract_id text not null,
      user_id text not null default 'user',
      answer_id text,
      created_time timestamptz not null default now(),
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

    -- Seven trades and three redemptions, one of which moved nothing.
    insert into contract_bets (bet_id, contract_id, is_redemption, shares, loan_amount)
    select 'small-' || n, 'small', false, 10, 0 from generate_series(1, 7) n;
    insert into contract_bets (bet_id, contract_id, is_redemption, shares, loan_amount)
    values
      ('small-r1', 'small', true, -5, 0),
      ('small-r2', 'small', true, 0, 3),
      ('small-r3', 'small', true, 0, 0);

    -- More trades than the count reports.
    insert into contract_bets (bet_id, contract_id, is_redemption, shares, loan_amount)
    select 'big-' || n, 'big', false, 1, 0 from generate_series(1, ${OVER_CAP}) n;
    insert into contract_bets (bet_id, contract_id, is_redemption, shares, loan_amount)
    select 'big-r' || n, 'big', true, 1, 0 from generate_series(1, 500) n;

    analyze contract_bets;
  `)
})

afterAll(async () => {
  await db.close()
})

describe('a market trade count', () => {
  test('counts the trades, without redemptions', async () => {
    expect(await count({ contractId: 'small', filterRedemptions: true })).toBe(
      7
    )
  })

  test('is what the statement before this change counted', async () => {
    const { rows } = await db.query<{ count: number }>(OLD_COUNT_SQL)
    expect(await count({ contractId: 'small', filterRedemptions: true })).toBe(
      Number(rows[0].count)
    )
  })

  test('stops at the cap on a market with more trades', async () => {
    expect(await count({ contractId: 'big', filterRedemptions: true })).toBe(
      BET_COUNT_CAP
    )
  })

  test('is not cut short by the page size of the request', async () => {
    expect(
      await count({ contractId: 'small', filterRedemptions: true, limit: 5 })
    ).toBe(7)
  })

  test('count takes precedence over points', async () => {
    const options = {
      contractId: 'small',
      filterRedemptions: true,
      count: true,
    }
    const both = { ...options, points: true }
    expect(getBetsWithFilterSql(both)).toBe(getBetsWithFilterSql(options))
    expect(await count(both)).toBe(7)
  })

  test('can use an Index Only Scan under the limit', async () => {
    await db.exec('set enable_seqscan = off; set enable_bitmapscan = off;')
    try {
      const newPlan = await plan(
        getBetsWithFilterSql({
          contractId: 'big',
          filterRedemptions: true,
          count: true,
        })
      )
      expect(newPlan).toContain(
        'Index Only Scan using contract_bets_historical_probs_non_redemption'
      )
      expect(newPlan).toContain('Limit')

      const oldPlan = await plan(OLD_COUNT_SQL)
      expect(oldPlan).not.toContain('Index Only Scan')
    } finally {
      await db.exec('reset enable_seqscan; reset enable_bitmapscan;')
    }
  })
})

describe('other counts keep their rows', () => {
  test('with redemptions, the ones that moved nothing are still left out', async () => {
    expect(await count({ contractId: 'small' })).toBe(9)
  })

  test('unless they are asked for', async () => {
    expect(
      await count({ contractId: 'small', includeZeroShareRedemptions: true })
    ).toBe(10)
  })
})

describe('statements that are not a count are unchanged', () => {
  test('a page of trades', () => {
    expect(
      getBetsWithFilterSql({
        contractId: 'small',
        filterRedemptions: true,
        limit: 50,
      })
    ).toBe(`select contract_bets.*
from contract_bets
where (contract_id = 'small') and (is_redemption = false) and ((shares != 0 or is_redemption = false or loan_amount != 0))
order by contract_bets.created_time desc
limit 50`)
  })

  test('chart points', () => {
    expect(
      getBetsWithFilterSql({
        contractId: 'small',
        filterRedemptions: true,
        points: true,
        limit: 5000,
      })
    )
      .toBe(`select contract_bets.created_time, contract_bets.prob_before, contract_bets.prob_after, contract_bets.answer_id
from contract_bets
where (contract_id = 'small') and (is_redemption = false) and ((shares != 0 or is_redemption = false or loan_amount != 0))
order by contract_bets.bet_id
limit 5000`)
  })
})
