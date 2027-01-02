jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedPrivateUser: jest.fn(),
}))
jest.mock('api/follow-user', () => ({ followUserInternal: jest.fn() }))
jest.mock('shared/utils', () => ({
  ...jest.requireActual('shared/utils'),
  getUser: jest.fn(),
}))
jest.mock('shared/supabase/init', () => {
  const actual = jest.requireActual('shared/supabase/init')
  return { ...actual, createSupabaseDirectClient: jest.fn() }
})

import { PGlite } from '@electric-sql/pglite'
import { API } from 'common/api/schema'
import { ENV_CONFIG } from 'common/envs/constants'
import { fill, LimitBet } from 'common/bet'
import { PrivateUser, User } from 'common/user'
import {
  createSupabaseDirectClient,
  pgp,
  SupabaseDirectClient,
  SupabaseDirectClientTimeout,
} from 'shared/supabase/init'
import { getUser } from 'shared/utils'
import {
  bulkInsert,
  bulkUpdate,
  bulkUpdateData,
  bulkUpdateQuery,
  bulkUpsert,
  FieldVal,
  insert,
  update,
  updateDataQuery,
} from './utils'
import { limit as limitSql, renderSql, select } from './sql-builder'
import { incrementBalance } from './users'
import { getBetsWithFilter, getBetsWithFilterSql } from './bets'
import { getContractPrivacyWhereSQLFilter } from './contracts'
import { getFollowedReposts } from './reposts'
import {
  basicSearchSQL,
  getForYouSQL,
  getSemanticSearchContractSQL,
  privateUserBlocksSql,
} from './search-contracts'
import { userIdsToAverageTopicConversionScores } from 'shared/topic-interests'
import { getBulkUpdateLimitOrdersQueryAndValues } from 'api/helpers/bets'
import { blockUser, unblockUser } from 'api/block-user'
import { unblockMarket } from 'api/block-market'
import { unblockGroup } from 'api/block-group'
import { updateNotifSettings } from 'api/update-notif-settings'
import { getUserContractMetricsWithContracts } from 'api/get-user-contract-metrics-with-contracts'
import { searchMarketsLite } from 'api/search-contracts'

// Strips quoted literals ('...' with '' escapes) and quoted identifiers, so
// whatever is left is the statement structure the server will parse.
const structureOf = (sql: string) =>
  sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""')

const expectSingleStatement = (sql: string) => {
  const structure = structureOf(sql)
  expect(structure).not.toMatch(/;/)
  expect(structure).not.toMatch(/--/)
  expect(structure).not.toMatch(/\/\*/)
}

const HOSTILE = [
  `x' returning *; select 1; --`,
  `x}'::text[]) where false; select 1; --`,
  `x'); select 1; --`,
  `$1`,
  `$1:raw`,
  `\${a}`,
  `a,b}`,
  `"quoted"`,
  `back\\slash`,
]

// Stand-ins for the database client. PgStub lists the methods the code under
// test calls, with pg-promise's argument order, so a stand-in that drifts from
// how it is called stops compiling. asClient is the one place a stand-in is
// passed off as the real client.
type Convert<T> = (row: never) => T
type PgStub = {
  one?: <T>(sql: string, values?: unknown, convert?: Convert<T>) => Promise<T>
  oneOrNone?: <T>(
    sql: string,
    values?: unknown,
    convert?: Convert<T>
  ) => Promise<T | null>
  none?: (sql: string, values?: unknown) => Promise<null>
  many?: <T>(sql: string, values?: unknown) => Promise<T[]>
  map?: <T>(sql: string, values: unknown, convert: Convert<T>) => Promise<T[]>
  tx?: <T>(work: (tx: SupabaseDirectClient) => Promise<T>) => Promise<T>
}
const asClient = (stub: PgStub) =>
  stub as unknown as SupabaseDirectClientTimeout

// A stand-in that runs each statement on PGlite. `run` gets the final text:
// values are formatted client-side with pg-promise, as in production.
type Rows = Record<string, unknown>[]
const pgliteStub = (run: (sql: string) => Promise<Rows>) => {
  const rowsOf = (sql: string, values?: unknown) =>
    run(values === undefined ? sql : pgp.as.format(sql, values))
  const stub: Required<Omit<PgStub, 'map'>> = {
    one: async <T>(sql: string, values?: unknown, convert?: Convert<T>) => {
      const rows = await rowsOf(sql, values)
      if (rows.length !== 1) throw new Error(`expected 1 row: ${sql}`)
      return convert ? convert(rows[0] as never) : (rows[0] as T)
    },
    oneOrNone: async <T>(
      sql: string,
      values?: unknown,
      convert?: Convert<T>
    ) => {
      const row = (await rowsOf(sql, values))[0]
      if (row === undefined) return null
      return convert ? convert(row as never) : (row as T)
    },
    none: async (sql: string, values?: unknown) => {
      await rowsOf(sql, values)
      return null
    },
    many: async <T>(sql: string, values?: unknown) =>
      (await rowsOf(sql, values)) as T[],
    tx: <T>(work: (tx: SupabaseDirectClient) => Promise<T>) =>
      work(asClient(stub)),
  }
  return stub
}

// A stand-in that only records what a query was run with.
const recordingMap = () =>
  jest.fn(
    async (_sql: string, _values: unknown, _convert: Convert<unknown>) => []
  )

// The helpers are typed to the real tables and their columns. Some tests run
// them on a scratch table, or hand them values the types rule out on purpose.
// They are widened here, once, and those tests call them through `loose`.
type LooseWrite = (
  db: SupabaseDirectClient,
  table: string,
  ...rest: unknown[]
) => Promise<unknown>
const loose = {
  insert: insert as unknown as LooseWrite,
  bulkInsert: bulkInsert as unknown as LooseWrite,
  update: update as unknown as LooseWrite,
  bulkUpdate: bulkUpdate as unknown as LooseWrite,
  bulkUpsert: bulkUpsert as unknown as LooseWrite,
  bulkUpdateData: bulkUpdateData as unknown as LooseWrite,
  bulkUpdateQuery: bulkUpdateQuery as unknown as (
    table: string,
    idFields: string[],
    values: Record<string, unknown>[]
  ) => string,
  updateDataQuery: updateDataQuery as unknown as (
    table: string,
    idField: string,
    data: Record<string, unknown>
  ) => string,
}

// An API handler called the way the router calls it, minus the request.
type Handler = (
  props: Record<string, unknown>,
  auth?: { uid: string; creds?: { kind: string } }
) => Promise<unknown>
const handler = (h: unknown) => h as Handler

describe('updateDataQuery', () => {
  it.each(HOSTILE)('keeps a hostile id inside a literal: %s', (id) => {
    const sql = updateDataQuery('private_users', 'id', {
      id,
      blockedByUserIds: FieldVal.arrayConcat('u1'),
    })
    expectSingleStatement(sql)
    expect(sql).toContain(`where id = ${pgp.as.text(id)} returning *`)
  })

  it('does not re-format values already inside FieldVal fragments', () => {
    // basic data with a quote plus a fragment value that looks like a
    // pg-promise variable: the variable must stay literal text.
    const sql = updateDataQuery('private_users', 'id', {
      id: 'u1',
      email: "o'brien@example.com",
      blockedContractIds: FieldVal.arrayConcat('$3:raw', '$1'),
    })
    expectSingleStatement(sql)
    expect(sql).toContain('["$3:raw","$1"]')
    expect(sql).toContain(`'{"email":"o''brien@example.com"}'`)
  })

  it('keeps plain identifiers unquoted and escapes others', () => {
    const sql = updateDataQuery('contracts', 'id', { id: 'c1', question: 'q' })
    expect(sql).toMatch(/^update contracts set data = data/)
    expect(sql).toContain(`where id = 'c1' returning *`)
    const odd = loose.updateDataQuery('contracts', 'a"b', { 'a"b': 'c1' })
    expect(odd).toContain(`where "a""b" = 'c1' returning *`)
    expectSingleStatement(odd)
  })

  it('applies deletes before merges', () => {
    const sql = updateDataQuery('private_users', 'id', {
      id: 'u1',
      blockedUserIds: FieldVal.arrayConcat('u2'),
      pushToken: FieldVal.delete(),
    })
    expect(sql.indexOf(`- 'pushToken'`)).toBeLessThan(
      sql.indexOf('blockedUserIds')
    )
  })
})

describe('FieldVal', () => {
  it.each(HOSTILE)('arrayRemove keeps values as array elements: %s', (v) => {
    const sql = updateDataQuery('private_users', 'id', {
      id: 'u1',
      blockedContractIds: FieldVal.arrayRemove(v),
    })
    expectSingleStatement(sql)
    expect(sql).toContain(`- array[${pgp.as.text(v)}]::text[]`)
  })

  it('arrayRemove handles several values and none', () => {
    expect(FieldVal.arrayRemove('a', 'b')('f')).toContain(
      `- array['a','b']::text[]`
    )
    expect(FieldVal.arrayRemove()('f')).toContain(`- '{}'::text[]`)
  })

  it('increment renders a numeric parameter', () => {
    expect(FieldVal.increment(5)('totalLiquidity')).toBe(
      `|| jsonb_build_object('totalLiquidity', coalesce(data->'totalLiquidity', 'null'::jsonb)::numeric + 5)`
    )
    expect(FieldVal.increment(-2.5)('bountyLeft')).toContain('+ -2.5')
    expect(FieldVal.incrementFromZero(5)('subsidyPool')).toBe(
      `|| jsonb_build_object('subsidyPool', coalesce((data->>'subsidyPool')::numeric, 0) + 5)`
    )
  })

  it.each<unknown>([NaN, Infinity, -Infinity, '1; select 1'])(
    'increment rejects %s',
    (n) => {
      // Not a finite number, whatever the signature says.
      expect(() => FieldVal.increment(n as number)).toThrow()
      expect(() => FieldVal.incrementFromZero(n as number)).toThrow()
    }
  )

  it('quotes field names', () => {
    expect(FieldVal.delete()(`a'b`)).toBe(`- 'a''b'`)
    expectSingleStatement(FieldVal.increment(1)(`a'); select 1; --`))
  })
})

describe('route id validation', () => {
  const routes = [
    ['user/by-id/:id/block', 'id'],
    ['user/by-id/:id/unblock', 'id'],
    ['market/:contractId/block', 'contractId'],
    ['market/:contractId/unblock', 'contractId'],
  ] as const

  it.each(routes)('%s accepts real ids', (route, field) => {
    const props = API[route].props
    expect(
      props.safeParse({ [field]: 'TmnWR9E6lAYtlJa9lvXdwP47rPR2' }).success
    ).toBe(true)
    expect(props.safeParse({ [field]: 'aB3_x-9Qz' }).success).toBe(true)
  })

  it.each(routes)('%s rejects non-id strings', (route, field) => {
    const props = API[route].props
    for (const v of ['', `x'`, 'a b', 'a;b', 'a/b', '$1']) {
      expect(props.safeParse({ [field]: v }).success).toBe(false)
    }
  })
})

// The handlers below run against PGlite with pg-promise formatting, as in
// production. exec() uses the simple query protocol, which (like production)
// would run a second statement if one were smuggled into the text; the canary
// table is what such a statement would drop.
describe('handlers against Postgres', () => {
  // The parts of a private user's data these tests read back.
  type PrivateData = {
    blockedUserIds: string[]
    blockedByUserIds: string[]
    blockedContractIds: string[]
    blockedGroupSlugs: string[]
    notificationPreferences: Record<string, string[]>
  }
  let db: PGlite
  let queries: string[]

  const client = pgliteStub(async (sql) => {
    queries.push(sql)
    const results = await db.exec(sql)
    return results[results.length - 1]?.rows ?? []
  })
  const dataOf = async (id: string) =>
    (
      await db.query<{ data: PrivateData }>(
        'select data from private_users where id = $1',
        [id]
      )
    ).rows[0].data
  const canaryExists = async () =>
    (await db.query<{ t: string | null }>(`select to_regclass('canary') as t`))
      .rows[0]

  beforeAll(async () => {
    db = new PGlite()
    await db.exec(
      `create table private_users (id text primary key, data jsonb not null)`
    )
  })
  afterAll(async () => {
    await db.close()
  })

  beforeEach(async () => {
    queries = []
    await db.exec(
      `truncate private_users; create table if not exists canary ()`
    )
    for (const id of ['me', 'target', ...HOSTILE]) {
      await db.query(`insert into private_users values ($1, $2)`, [
        id,
        { id, blockedUserIds: [], blockedByUserIds: [] },
      ])
    }
    jest.mocked(createSupabaseDirectClient).mockReturnValue(asClient(client))
    jest.mocked(getUser).mockResolvedValue({ id: 'target' } as User)
  })

  afterEach(async () => {
    expect((await canaryExists()).t).toBe('canary')
    queries.forEach(expectSingleStatement)
  })

  it.each(HOSTILE)('block then unblock user %s', async (v) => {
    await handler(blockUser)({ id: v }, { uid: 'me' })
    expect((await dataOf('me')).blockedUserIds).toEqual([v])
    expect((await dataOf(v)).blockedByUserIds).toEqual(['me'])

    await handler(unblockUser)({ id: v }, { uid: 'me' })
    expect((await dataOf('me')).blockedUserIds).toEqual([])
    expect((await dataOf(v)).blockedByUserIds).toEqual([])
    expect((await dataOf('target')).blockedByUserIds).toEqual([])
  })

  it.each(HOSTILE)('unblock market and group %s', async (v) => {
    await db.query(`update private_users set data = $1 where id = 'me'`, [
      {
        blockedContractIds: ['a', v, 'b,c'],
        blockedGroupSlugs: ['{x}', v],
      },
    ])
    await handler(unblockMarket)({ contractId: v }, { uid: 'me' })
    await handler(unblockGroup)({ slug: v }, { uid: 'me' })
    const data = await dataOf('me')
    expect(data.blockedContractIds).toEqual(['a', 'b,c'])
    expect(data.blockedGroupSlugs).toEqual(['{x}'])
  })

  it('FieldVal operations keep their meaning', async () => {
    await db.query(`update private_users set data = $1 where id = 'me'`, [
      { n: 10, gone: true, list: ['a', 'b', 'c'] },
    ])
    // Fields no private user has, to exercise each operation.
    await client.one(
      loose.updateDataQuery('private_users', 'id', {
        id: 'me',
        n: FieldVal.increment(-2.5),
        gone: FieldVal.delete(),
        list: FieldVal.arrayRemove('a', 'c'),
        added: FieldVal.arrayConcat('x', "y'z"),
        plain: "it's",
      })
    )
    expect(await dataOf('me')).toEqual({
      n: 7.5,
      list: ['b'],
      added: ['x', "y'z"],
      plain: "it's",
    })
  })

  it('blockUser 404s for a user that does not exist', async () => {
    jest.mocked(getUser).mockResolvedValue(null)
    await expect(
      handler(blockUser)({ id: 'nobody' }, { uid: 'me' })
    ).rejects.toMatchObject({ code: 404 })
    expect(queries).toEqual([])
  })

  it('update-notif-settings rejects unknown preference types', async () => {
    for (const type of HOSTILE.concat(['not_a_preference', '__proto__'])) {
      await expect(
        handler(updateNotifSettings)(
          { type, medium: 'email', enabled: true },
          { uid: 'me' }
        )
      ).rejects.toMatchObject({ code: 400 })
    }
    expect(queries).toEqual([])
  })

  it('update-notif-settings writes the preference', async () => {
    await db.query(`update private_users set data = $1 where id = 'me'`, [
      { notificationPreferences: { trending_markets: ['email'] } },
    ])
    await handler(updateNotifSettings)(
      { type: 'trending_markets', medium: 'browser', enabled: true },
      { uid: 'me' }
    )
    expect(
      (await dataOf('me')).notificationPreferences.trending_markets
    ).toEqual(['email', 'browser'])
  })
})

// pg-promise variable syntax outside a quoted literal: anything left after
// rendering would be substituted by a later format.
const expectNoUnboundPlaceholders = (sql: string) => {
  expect(structureOf(sql)).not.toMatch(/\$(\d|\{|\(|<|\[|\/)/)
}

describe('write helpers against Postgres', () => {
  type ThingRow = {
    id: string
    k: number
    label: string | null
    n: string | null
    at: string | null
    data: Record<string, unknown> | null
  }
  type UserRow = { balance: string; total_deposits: string }
  let db: PGlite
  const run = async (sql: string): Promise<Rows> => {
    expectSingleStatement(sql)
    const results = await db.exec(sql)
    return results[results.length - 1]?.rows ?? []
  }
  const pg = asClient(pgliteStub(run))
  const all = async () =>
    (
      await db.query<ThingRow>(
        `select id, k, label, n, at::text as at, data from things order by id, k`
      )
    ).rows

  beforeAll(async () => {
    db = new PGlite()
  })
  afterAll(async () => {
    await db.close()
  })
  beforeEach(async () => {
    await db.exec(`
      drop table if exists things;
      create table things (
        id text not null, k integer not null, label text, n numeric,
        at timestamptz, data jsonb, primary key (id, k));
      create table if not exists canary ();
    `)
  })
  afterEach(async () => {
    expect(
      (
        await db.query<{ t: string | null }>(
          `select to_regclass('canary') as t`
        )
      ).rows[0].t
    ).toBe('canary')
  })

  const row = (id: string, label: string) => ({
    id,
    k: 1,
    label,
    n: 1.5,
    at: '2026-01-02T03:04:05.000Z',
    data: JSON.stringify({ label }),
  })

  it.each(HOSTILE.concat([`x::jsonb'`, `y::text`]))(
    'insert, update, bulk update and upsert keep %s as data',
    async (v) => {
      await loose.insert(pg, 'things', row(v, v))
      await loose.bulkInsert(pg, 'things', [row('b', v), row('c', v)])
      await loose.update(pg, 'things', 'id', {
        id: v,
        label: v,
        n: 2,
      })
      await loose.bulkUpdate(
        pg,
        'things',
        ['id', 'k'],
        [
          {
            id: 'b',
            k: 1,
            label: `${v}!`,
            at: '2026-05-05T00:00:00Z',
            data: JSON.stringify({ v }),
          },
          {
            id: 'c',
            k: 1,
            label: `${v}?`,
            at: '2026-05-06T00:00:00Z',
            data: JSON.stringify({ v: `${v}?` }),
          },
        ]
      )
      await loose.bulkUpsert(pg, 'things', ['id', 'k'], [row('d', v)])
      await loose.bulkUpdateData(pg, 'things', [{ id: 'd', label: v }])

      const rows = await all()
      expect(rows.map((r) => r.id).sort()).toEqual([v, 'b', 'c', 'd'].sort())
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
      expect(byId[v]).toMatchObject({ label: v, data: { label: v } })
      expect(Number(byId[v].n)).toBe(2)
      expect(byId['b']).toMatchObject({ label: `${v}!`, data: { v } })
      expect(byId['c'].label).toBe(`${v}?`)
      expect(byId['c'].at).toMatch(/^2026-05-06/)
      expect(byId['d'].data).toEqual({ label: v, id: 'd' })
    }
  )

  it('bulk update types columns from the table, not the literals', async () => {
    await loose.bulkInsert(pg, 'things', [row('a', 'x')])
    await loose.bulkUpdate(
      pg,
      'things',
      ['id', 'k'],
      [
        {
          id: 'a',
          k: 1,
          n: 3,
          at: '2026-07-08T09:10:11Z',
          data: JSON.stringify({ nested: { ok: true } }),
        },
      ]
    )
    const [a] = await all()
    expect(Number(a.n)).toBe(3)
    expect(a.at).toMatch(/^2026-07-08 09:10:11/)
    expect(a.data).toEqual({ nested: { ok: true } })
  })

  it('bulk update refuses a null key instead of skipping that row', async () => {
    await loose.bulkInsert(pg, 'things', [row('a', 'x'), row('b', 'y')])
    // A null key is valid SQL that matches no row. Sent, it would change 'a',
    // leave the other row as it was, and report success.
    for (const nullKey of [
      { id: null, k: 1 },
      { id: 'b', k: null },
    ]) {
      await expect(
        loose.bulkUpdate(
          pg,
          'things',
          ['id', 'k'],
          [
            { id: 'a', k: 1, label: 'changed' },
            { ...nullKey, label: 'lost' },
          ]
        )
      ).rejects.toThrow(/has a null (id|k)\b/)
    }
    expect((await all()).map((r) => r.label)).toEqual(['x', 'y'])

    // A null anywhere else is a value to write.
    await loose.bulkUpdate(
      pg,
      'things',
      ['id', 'k'],
      [
        { id: 'a', k: 1, label: null },
        { id: 'b', k: 1, label: 'kept' },
      ]
    )
    expect((await all()).map((r) => r.label)).toEqual([null, 'kept'])
  })

  it('limit order bulk update keeps values as data', async () => {
    await db.exec(
      `create table if not exists contract_bets (bet_id text primary key, data jsonb)`
    )
    for (const v of HOSTILE) {
      await db.query(`insert into contract_bets values ($1, '{}')`, [v])
    }
    const { query } = getBulkUpdateLimitOrdersQueryAndValues(
      HOSTILE.map((v) => ({
        // Only the fields the query is built from.
        bet: { id: v } as LimitBet,
        fills: [{ matchedBetId: v } as fill],
        isFilled: false,
        amount: 1,
        shares: 2,
      }))
    )
    await run(query)
    const rows = (
      await db.query<{
        bet_id: string
        data: { fills: { matchedBetId: string }[] }
      }>(`select * from contract_bets`)
    ).rows
    expect(rows).toHaveLength(HOSTILE.length)
    for (const r of rows) {
      expect(r.data.fills).toEqual([{ matchedBetId: r.bet_id }])
    }
  })

  it('increments balances and rejects non-finite deltas', async () => {
    await db.exec(`create table if not exists users (id text primary key,
      balance numeric, cash_balance numeric, spice_balance numeric,
      total_deposits numeric, total_cash_deposits numeric)`)
    await db.query(`insert into users values ('u', 10, 0, 0, 5, 0)`)
    await incrementBalance(
      pg,
      'u',
      { balance: -2.5, totalDeposits: 1 },
      { broadcast: false }
    )
    const [u] = (await db.query<UserRow>(`select * from users where id = 'u'`))
      .rows
    expect([Number(u.balance), Number(u.total_deposits)]).toEqual([7.5, 6])
    await expect(
      incrementBalance(pg, 'u', { balance: Infinity }, { broadcast: false })
    ).rejects.toThrow()
  })

  it('rejects a non-finite delta before applying any of the others', async () => {
    await db.exec(`create table if not exists users (id text primary key,
      balance numeric, cash_balance numeric, spice_balance numeric,
      total_deposits numeric, total_cash_deposits numeric)`)
    await db.query(`insert into users values ('mixed', 10, 0, 0, 5, 0)`)
    const stored = async () => {
      const [u] = (
        await db.query<UserRow>(`select * from users where id = 'mixed'`)
      ).rows
      return [Number(u.balance), Number(u.total_deposits)]
    }
    const increment = (deltas: Parameters<typeof incrementBalance>[2]) =>
      incrementBalance(pg, 'mixed', deltas, { broadcast: false })

    // NaN is falsy: it must be refused, not skipped while the finite delta
    // next to it is written. The last two are not numbers at all, which the
    // signature rules out and a caller's untyped data does not.
    const notFinite: unknown[] = [NaN, Infinity, -Infinity, null, '5']
    for (const value of notFinite) {
      const bad = value as number
      await expect(
        increment({ balance: bad, totalDeposits: 1 })
      ).rejects.toThrow('balance delta must be finite')
      await expect(
        increment({ balance: 1, totalDeposits: bad })
      ).rejects.toThrow('total_deposits delta must be finite')
      await expect(increment({ cashBalance: bad })).rejects.toThrow(
        'cash_balance delta must be finite'
      )
    }
    expect(await stored()).toEqual([10, 5])

    // Zeros and omitted deltas are still skipped, and the rest applied.
    const applied = await increment({
      balance: 0,
      cashBalance: undefined,
      totalDeposits: 2,
    })
    expect(Object.keys(applied ?? {}).sort()).toEqual(['id', 'totalDeposits'])
    expect(await stored()).toEqual([10, 7])
    expect(await increment({ balance: 0, totalDeposits: -0 })).toBeUndefined()
    expect(await increment({})).toBeUndefined()
    expect(await stored()).toEqual([10, 7])
  })
})

describe('sql-builder', () => {
  it.each<unknown>([-1, NaN, Infinity, '1; select 1'])(
    'limit rejects %s',
    (value) => {
      // Not a count, whatever the signature says.
      const n = value as number
      expect(() => limitSql(n)).toThrow()
      expect(() => limitSql(10, n)).toThrow()
    }
  )

  it('limit renders counts', () => {
    expect(renderSql(select('1'), limitSql(10, 20))).toContain(
      'limit 10\noffset 20'
    )
  })

  it('limit 0 asks for no rows rather than all of them', () => {
    expect(renderSql(select('1'), limitSql(0))).toContain('limit 0')
    expect(renderSql(select('1'), limitSql(0, 20))).toContain(
      'limit 0\noffset 20'
    )
    expect(
      getBetsWithFilterSql({ ...API.bets.props.parse({ limit: 0 }) })
    ).toContain('limit 0')
  })

  it('leaves the limit out when none is given', () => {
    expect(renderSql(select('1'))).not.toContain('limit')
  })
})

describe('rendered SQL is not formatted again', () => {
  const searchArgs = {
    term: '',
    filter: 'open',
    contractType: 'ALL',
    limit: 4,
    offset: 0,
    sort: 'score',
    token: 'MANA' as const,
  }
  // Saved block lists whose entries look like pg-promise variables.
  const privateUser = {
    id: 'u1',
    blockedByUserIds: ['$1'],
    blockedContractIds: ['$2:raw'],
    blockedUserIds: ['${constructor}'],
    blockedGroupSlugs: ['$1^', "it's"],
  } as PrivateUser
  const BLOCKED_AS_WRITTEN = ['$1', '$2:raw', '${constructor}', '$1^', "it''s"]
  // The score thresholds the for-you query reads once per process.
  const scoreThresholds: PgStub['one'] = async <T>(
    _sql: string,
    _values?: unknown,
    convert?: Convert<T>
  ) => {
    const row = { importance_score: 0.5, freshness_score: 0.5 }
    return convert ? convert(row as never) : (row as T)
  }

  it('for-you search binds every placeholder it uses', async () => {
    // Topic scores present, so the for-you query (not the basic fallback)
    // is built; the score thresholds come from a stub.
    userIdsToAverageTopicConversionScores['u1'] = { g1: 0.4, g2: 0.6 }
    jest
      .mocked(createSupabaseDirectClient)
      .mockReturnValue(asClient({ one: scoreThresholds }))
    for (const sort of ['score', 'freshness-score']) {
      expectNoUnboundPlaceholders(
        await getForYouSQL({
          ...searchArgs,
          sort,
          privateUser,
          uid: 'u1',
        } as Parameters<typeof getForYouSQL>[0])
      )
    }
  })

  it('personalized search runs the for-you query with no values', async () => {
    userIdsToAverageTopicConversionScores['u1'] = { g1: 0.4, g2: 0.6 }
    const map = recordingMap()
    jest.mocked(createSupabaseDirectClient).mockReturnValue(
      asClient({
        map,
        one: scoreThresholds,
        // The signed-in user's private row, for the block lists.
        oneOrNone: async <T>(
          _sql: string,
          _values?: unknown,
          convert?: Convert<T>
        ) => {
          const row = { id: 'u1', data: privateUser }
          return convert ? convert(row as never) : (row as T)
        },
      })
    )

    // The real handler, on the default signed-in browse request.
    const props = API['search-markets'].props.parse({ forYou: '1', limit: 4 })
    await handler(searchMarketsLite)(props, { uid: 'u1' })

    const forYou = map.mock.calls.filter(([sql]) =>
      sql.includes('avg_topic_conversion_score')
    )
    expect(forYou).toHaveLength(1)
    const [sql, values] = forYou[0]
    // (query, values, row mapper). The text is already rendered with the
    // block lists in it: any values here, even [term], would have pg-promise
    // scan it again and swap the '$1' a user saved for that value.
    expect(forYou[0]).toHaveLength(3)
    expect(values).toBeUndefined()
    expectSingleStatement(sql)
    for (const v of BLOCKED_AS_WRITTEN) {
      expect(sql).toContain(`'${v}'`)
    }
  })

  it('search builders bind every placeholder they use', () => {
    expectNoUnboundPlaceholders(
      basicSearchSQL({ ...searchArgs, privateUser, uid: 'u1' } as Parameters<
        typeof basicSearchSQL
      >[0])
    )
    expectNoUnboundPlaceholders(
      getSemanticSearchContractSQL({
        ...searchArgs,
        embedding: [0.1, 0.2],
        privateUser,
      } as Parameters<typeof getSemanticSearchContractSQL>[0])
    )
  })

  it('reposts keep block-list values literal', async () => {
    let rendered = ''
    const fake: PgStub = {
      map: async (sql: string, values: unknown) => {
        rendered = pgp.as.format(sql, values)
        return []
      },
    }
    const blockSql = renderSql(privateUserBlocksSql(privateUser)).replace(
      /^where /,
      'and '
    )
    await getFollowedReposts('u1', 5, 0, {}, blockSql, asClient(fake))
    expectSingleStatement(rendered)
    for (const v of BLOCKED_AS_WRITTEN) {
      expect(rendered).toContain(`'${v}'`)
    }
  })

  it.each(['key', 'jwt'])(
    'limits unlisted market access in search and profile positions (%s)',
    async (kind) => {
      const map = recordingMap()
      jest.mocked(createSupabaseDirectClient).mockReturnValue(
        asClient({
          map,
          oneOrNone: async () => null,
        })
      )
      const uid = ENV_CONFIG.adminIds[0]
      const auth = { uid, creds: { kind } }
      await handler(searchMarketsLite)(
        API['search-markets'].props.parse({}),
        auth
      )
      await handler(getUserContractMetricsWithContracts)(
        { userId: 'bettor', limit: 7 },
        auth
      )
      expect(map).toHaveBeenCalledTimes(2)
      for (const [sql, params] of map.mock.calls) {
        const rendered = pgp.as.format(sql, params)
        expect(rendered).toContain(`creator_id=${pgp.as.text(uid)}`)
        expect(rendered).toMatch(
          kind === 'jwt' ? /or true\s+or exists/i : /or false\s+or exists/i
        )
      }
    }
  )

  it('profile positions keep the viewer id in the privacy filter', async () => {
    let rendered = ''
    const fake: PgStub = {
      map: async (sql: string, values: unknown) => {
        rendered = pgp.as.format(sql, values)
        return []
      },
    }
    jest.mocked(createSupabaseDirectClient).mockReturnValue(asClient(fake))
    const positions = handler(getUserContractMetricsWithContracts)

    // The filter is rendered with the viewer's id before the query runs. If
    // the query's own values were then formatted into that text, $2 and $3
    // inside an id would become the offset (0) and the limit (7).
    for (const viewer of ['reader$2', 'reader$3:raw', '$1', "o'brien"]) {
      await positions(
        { userId: 'bettor', limit: 7, offset: 0 },
        { uid: viewer }
      )
      const quoted = pgp.as.text(viewer)
      expectSingleStatement(rendered)
      // The viewer's id, exactly as it was quoted the first time.
      expect(rendered).toContain(`creator_id=${quoted}`)
      expect(rendered).toContain(
        `select 1 from contract_bets where contract_id = c.id and user_id = ${quoted})`
      )
      // The query's own values, in whatever case its keywords are written.
      expect(rendered).toMatch(/\band ucm\.user_id = 'bettor'/i)
      expect(rendered).toMatch(/\boffset 0 limit 7\b/i)
    }

    await positions({ userId: 'bettor', limit: 7, offset: 0 })
    expect(rendered).toMatch(
      /\bwhere \(visibility = 'public' \)\s+and ucm\.user_id/i
    )
  })

  it('bets are queried with no values, so the rendered text is final', async () => {
    const map = recordingMap()
    const fake = asClient({ map })
    type BetsFilter = Parameters<typeof getBetsWithFilter>[1]
    const ids = {
      contractId: 'c${constructor}',
      userId: 'u$1',
      answerId: '$2:raw',
    }
    await getBetsWithFilter(fake, { ...ids, limit: 10 } as BetsFilter)
    await getBetsWithFilter(fake, {
      contractId: ['a$1', 'b${x}'],
      points: true,
      limit: 10,
    } as BetsFilter)

    expect(map).toHaveBeenCalledTimes(2)
    for (const call of map.mock.calls) {
      // (query, values, row mapper). pg-promise formats again for any values
      // other than undefined: [] and null rescan for $1, {} for ${name}.
      expect(call).toHaveLength(3)
      expect(call[1]).toBeUndefined()
      expectSingleStatement(call[0])
    }
    const [scalar, list] = map.mock.calls.map((call) => call[0])
    expect(scalar).toContain(`contract_id = 'c\${constructor}'`)
    expect(scalar).toContain(`user_id = 'u$1'`)
    expect(scalar).toContain(`answer_id = '$2:raw'`)
    expect(list).toContain(`contract_id = ANY(array['a$1','b\${x}'])`)
  })

  it('privacy filter quotes the user id', () => {
    const sql = getContractPrivacyWhereSQLFilter(`x' or true or '`, 'c.id')
    expectSingleStatement(sql)
    expect(sql).toContain(`creator_id='x'' or true or '''`)
    expect(getContractPrivacyWhereSQLFilter('abc', 'c.id')).toContain(
      `select 1 from contract_bets where contract_id = c.id and user_id = 'abc')`
    )
  })
})

describe('bulkUpdateQuery rejects rows it cannot write faithfully', () => {
  const rows = (second: Record<string, unknown>) => [
    { id: 'a', prob: 0.5, prob_change_week: 0.1 },
    { id: 'b', ...second },
  ]

  it.each([
    ['a missing column', { prob: 0.4 }],
    ['an undefined value', { prob: 0.4, prob_change_week: undefined }],
    ['NaN', { prob: NaN, prob_change_week: 0.2 }],
    ['Infinity', { prob: 0.4, prob_change_week: Infinity }],
    ['-Infinity', { prob: -Infinity, prob_change_week: 0.2 }],
    ['a null key', { id: null, prob: 0.4, prob_change_week: 0.2 }],
  ])('throws on %s', (_name, second) => {
    expect(() =>
      loose.bulkUpdateQuery('answers', ['id'], rows(second))
    ).toThrow()
  })

  it('names the key column that is null, whichever of several it is', () => {
    const league = (key: Record<string, unknown>) => [
      { user_id: 'u1', season: 1, mana_earned: 5 },
      { ...key, mana_earned: 6 },
    ]
    expect(() =>
      loose.bulkUpdateQuery(
        'leagues',
        ['user_id', 'season'],
        league({ user_id: null, season: 1 })
      )
    ).toThrow('has a null user_id')
    expect(() =>
      loose.bulkUpdateQuery(
        'leagues',
        ['user_id', 'season'],
        league({ user_id: 'u2', season: null })
      )
    ).toThrow('has a null season')
  })

  it('still writes nulls, zeros and negative numbers', () => {
    const sql = loose.bulkUpdateQuery(
      'answers',
      ['id'],
      rows({ prob: 0, prob_change_week: null })
    )
    expect(sql).toContain(`('b',0,null)`)
    expectSingleStatement(sql)
    expect(
      loose.bulkUpdateQuery(
        'answers',
        ['id'],
        rows({ prob: -1, prob_change_week: -0.5 })
      )
    ).toContain(`('b',-1,-0.5)`)
  })
})
