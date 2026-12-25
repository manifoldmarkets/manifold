// GET /v0/markets lists public markets, newest first unless asked otherwise.
// It ordered by `created_time desc nulls last`, an order the index on
// created_time (desc, so nulls first) can't give: each page read and sorted
// every public market. The unfiltered newest-first listing now leaves nulls
// out and orders by `created_time desc`, which the index gives directly.
//
// The statements run here on an in-memory PostgreSQL with the prod index.
import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))

import { getMarkets, getMarketsSql } from 'api/markets'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  from,
  join,
  limit as lim,
  orderBy,
  renderSql,
  select,
  where,
} from 'shared/supabase/sql-builder'

type Args = Parameters<typeof getMarketsSql>[0]

// The statement before this change.
const oldMarketsSql = (args: Args) => {
  const { sortColumn, order, beforeVal, limit, userId, groupId } = args
  return renderSql(
    select('contracts.data'),
    from('contracts'),
    where(`visibility = 'public'`),
    groupId &&
      join('group_contracts on group_contracts.contract_id = contracts.id'),
    groupId && where('group_contracts.group_id = ${groupId}', { groupId }),
    userId && where('creator_id = ${userId}', { userId }),
    beforeVal !== undefined && where(`${sortColumn} < $1`, [beforeVal]),
    orderBy(`${sortColumn} ${order} nulls last`),
    limit && lim(limit)
  )
}

const newestFirst: Args = {
  sortColumn: 'created_time',
  order: 'desc',
  beforeVal: undefined,
  limit: 500,
  userId: undefined,
  groupId: undefined,
}

let db: PGlite

const ids = async (sql: string) => {
  const { rows } = await db.query<{ data: { id: string } }>(sql)
  return rows.map((row) => row.data.id)
}

const plan = async (sql: string) => {
  const { rows } = await db.query<{ 'QUERY PLAN': string }>(`explain ${sql}`)
  return rows.map((row) => row['QUERY PLAN']).join('\n')
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contracts (
      id text primary key,
      data jsonb not null,
      visibility text not null default 'public',
      creator_id text not null default 'creator',
      created_time timestamptz,
      last_updated_time timestamptz,
      last_bet_time timestamptz,
      last_comment_time timestamptz
    );
    create table group_contracts (
      group_id text not null, contract_id text not null,
      primary key (group_id, contract_id)
    );
    -- As on prod.
    create index contracts_created_time on contracts (created_time desc);
    create index contracts_last_updated_time
      on contracts (last_updated_time desc nulls last);

    -- Forty public markets a day apart. Every third has no trade yet, every
    -- fourth belongs to another creator, every fifth is in the topic.
    insert into contracts
      (id, data, creator_id, created_time, last_updated_time, last_bet_time)
    select
      'm' || n,
      jsonb_build_object('id', 'm' || n),
      case when n % 4 = 0 then 'other' else 'creator' end,
      timestamptz '2026-01-01' + n * interval '1 day',
      timestamptz '2026-06-01' - n * interval '1 hour',
      case when n % 3 = 0 then null
        else timestamptz '2026-03-01' + n * interval '1 minute' end
    from generate_series(1, 40) n;
    insert into contracts (id, data, visibility, created_time)
    values ('unlisted', '{"id": "unlisted"}', 'unlisted', '2026-05-01');
    insert into group_contracts
    select 'topic', 'm' || n from generate_series(5, 40, 5) n;
    analyze;
  `)
})

afterAll(async () => {
  await db.close()
})

describe('newest first', () => {
  const cases: [string, Partial<Args>][] = [
    ['the default page', {}],
    ['a short page', { limit: 7 }],
    ['a page before a cursor', { beforeVal: '2026-01-21T00:00:00.000Z' }],
    ['one creator', { userId: 'other' }],
    ['one topic', { groupId: 'topic' }],
    [
      'one topic, one creator, before a cursor',
      {
        groupId: 'topic',
        userId: 'other',
        beforeVal: '2026-02-05T00:00:00.000Z',
        limit: 3,
      },
    ],
    ['no limit', { limit: undefined }],
  ]

  it.each(cases)('lists what it listed before: %s', async (_name, args) => {
    const after = await ids(getMarketsSql({ ...newestFirst, ...args }))
    expect(after).toEqual(await ids(oldMarketsSql({ ...newestFirst, ...args })))
    expect(after.length).toBeGreaterThan(0)
    expect(after).not.toContain('unlisted')
  })

  it('reads the page from the index instead of sorting every market', async () => {
    await db.exec(`set enable_seqscan = off; set enable_bitmapscan = off;`)
    try {
      const after = await plan(getMarketsSql(newestFirst))
      expect(after).toContain('Index Scan using contracts_created_time')
      expect(after).not.toContain('Sort')

      // The old order: no index gives it, so the planner has to sort.
      expect(await plan(oldMarketsSql(newestFirst))).toContain('Sort')
    } finally {
      await db.exec(`reset enable_seqscan; reset enable_bitmapscan;`)
    }
  })

  it('never lists a market with no creation time first', async () => {
    await db.exec(`
      insert into contracts (id, data, created_time)
      values ('undated', '{"id": "undated"}', null);
    `)
    try {
      const listed = await ids(getMarketsSql({ ...newestFirst, limit: 3 }))
      expect(listed).toEqual(['m40', 'm39', 'm38'])
    } finally {
      await db.exec(`delete from contracts where id = 'undated'`)
    }
  })
})

describe('filtered listings and other orders', () => {
  const others: Partial<Args>[] = [
    { groupId: 'topic' },
    { userId: 'other' },
    { groupId: 'topic', userId: 'other' },
    { order: 'asc' },
    { sortColumn: 'last_updated_time' },
    { sortColumn: 'last_updated_time', order: 'asc' },
    { sortColumn: 'last_bet_time' },
    { sortColumn: 'last_bet_time', order: 'asc', limit: 12 },
    { sortColumn: 'last_comment_time', userId: 'other' },
    {
      sortColumn: 'last_bet_time',
      beforeVal: '2026-03-01T00:20:00.000Z',
      groupId: 'topic',
    },
  ]

  it.each(others)('renders the statement it rendered before: %o', (args) => {
    const sql = getMarketsSql({ ...newestFirst, ...args })
    expect(sql).toBe(oldMarketsSql({ ...newestFirst, ...args }))
    expect(sql).toContain('nulls last')
    expect(sql).not.toContain('is not null')
  })

  it('keeps markets with no trade last when sorted by last trade', async () => {
    const listed = await ids(
      getMarketsSql({ ...newestFirst, sortColumn: 'last_bet_time' })
    )
    expect(listed).toHaveLength(40)
    expect(listed[0]).toBe('m40')
    // The thirteen with no trade (every third) come after the 27 with one.
    expect(listed.slice(27).sort()).toEqual(
      Array.from({ length: 13 }, (_, i) => `m${(i + 1) * 3}`).sort()
    )
  })
})

describe('before a market id', () => {
  beforeEach(() => {
    jest.mocked(createSupabaseDirectClient).mockReturnValue({
      // As in pg-promise, the converter still runs, with null, on no row.
      oneOrNone: async (
        sql: string,
        values: unknown[],
        convert: (row: unknown) => unknown
      ) => convert((await db.query(sql, values)).rows[0] ?? null),
      map: async (
        sql: string,
        _values: undefined,
        convert: (row: unknown) => unknown
      ) => (await db.query(sql)).rows.map(convert),
    } as never)
  })
  const list = (before: string) =>
    getMarkets({ limit: 3, before }, undefined as never, undefined as never)

  it('lists the markets created before it', async () => {
    expect(await list('m21')).toMatchObject([
      { id: 'm20' },
      { id: 'm19' },
      { id: 'm18' },
    ])
  })

  it('answers "not found", not the first page again, when no market has it', async () => {
    await expect(list('none')).rejects.toMatchObject({
      name: 'APIError',
      code: 404,
      message: 'Could not find market with id: none',
    })
  })
})
