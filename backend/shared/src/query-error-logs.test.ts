// What the logs get to see of a failed query: enough to find the fault, and
// none of the values in it. Run against a stand-in for Postgres that gives the
// answers a real one (16) gave to these queries.
process.env.GOOGLE_CLOUD_PROJECT = 'test'

import { AddressInfo, createServer, Server } from 'net'
import { inspect } from 'util'
import {
  DIGEST_TAG,
  drainLogCounts,
  enableLogCounting,
  OPS_LOG_COUNTS_TAG,
  runAsLogCountFlush,
} from './monitoring/log-counts'
import { FAST_TICK_TX_TAG } from './perps/oracle-tick-bounds'
import { pgp, SupabaseDirectClient } from './supabase/init'
import { queryWithoutValues } from './supabase/query-errors'
import { log } from './utils'

const PRIVATE = /ACCOUNT-99|ROUTING-99|Brien|ada@example/
const ACCOUNT = { account: 'ACCOUNT-99', name: "Ada O'Brien" }

// Postgres' answer to the next query that isn't a transaction's own: an error,
// by the letters of its wire protocol, or no rows.
type Answer = Partial<Record<'C' | 'M' | 'D' | 'W' | 't' | 'c' | 'n', string>>
let answer: Answer | undefined

let server: Server
let db: SupabaseDirectClient
let printed: string[] = []

beforeAll(async () => {
  const message = (type: string, body: string) => {
    const bytes = Buffer.from(body)
    const head = Buffer.alloc(5)
    head.write(type)
    head.writeInt32BE(bytes.length + 4, 1)
    return Buffer.concat([head, bytes])
  }
  const ready = message('Z', 'I')
  server = createServer((socket) => {
    let started = false
    socket.on('error', () => {})
    socket.on('data', (data) => {
      if (!started) {
        started = true
        socket.write(Buffer.concat([message('R', '\0\0\0\0'), ready]))
        return
      }
      if (data.toString('latin1', 0, 1) !== 'Q') return
      const own = /^(begin|commit|rollback)/i.test(data.toString('utf8', 5))
      const fields = own ? undefined : answer
      const reply = fields
        ? message(
            'E',
            Object.entries({ S: 'ERROR', V: 'ERROR', ...fields })
              .map(([key, value]) => `${key}${value}\0`)
              .join('') + '\0'
          )
        : message('C', 'SELECT 0\0')
      socket.write(Buffer.concat([reply, ready]))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  db = pgp({ host: '127.0.0.1', port, user: 'test', database: 'test' })
})
afterAll(() => {
  pgp.end()
  server.close()
})
beforeEach(() => {
  printed = []
  for (const method of ['log', 'error', 'warn'] as const)
    jest
      .spyOn(console, method)
      .mockImplementation((...args) => void printed.push(args.map(show).join()))
})
afterEach(() => {
  jest.restoreAllMocks()
  enableLogCounting(false)
  drainLogCounts()
})
const nowhere = pgp({ host: '127.0.0.1', port: 1, user: 'test' })
const show = (arg: unknown) => (typeof arg === 'string' ? arg : inspect(arg))
const lines = () => printed.map((line) => JSON.parse(line))

const fail = async (
  run: (pg: SupabaseDirectClient) => Promise<unknown>,
  how?: Answer,
  pg: SupabaseDirectClient = db
) => {
  answer = how
  return await run(pg).then(
    () => {
      throw new Error('It was meant to fail')
    },
    (e) => e
  )
}

// The ways a caught error reaches the logs: the API's error handler, the job
// runner, an unhandled rejection, a plain log line and the console.
const logEverywhere = (e: any) => {
  log.error(e)
  log.warn('Run failed', { err: e, stack: e.stack })
  log.error('Unhandled', { error: e.message, stack: e.stack })
  log('caught', e)
  log(`caught ${e}`, { error: e })
  console.error('caught', e)
  printed.push(JSON.stringify(e))
}

const INSERT = 'insert into cashouts (user_id, amount, data) values '
const cases: {
  name: string
  run: (pg: SupabaseDirectClient) => Promise<unknown>
  answer?: Answer
  error: Record<string, unknown>
  query: string
}[] = [
  {
    name: 'an insert with bank details',
    run: (pg) =>
      pg.none(INSERT + '($1, $2, $3)', ['ada@example.com', null, ACCOUNT]),
    answer: {
      C: '23502',
      M: 'null value in column "amount" of relation "cashouts" violates not-null constraint',
      D: `Failing row contains (ada@example.com, null, ${JSON.stringify(
        ACCOUNT
      )}).`,
      t: 'cashouts',
      c: 'amount',
    },
    error: {
      code: '23502',
      table: 'cashouts',
      column: 'amount',
      message:
        'null value in column "amount" of relation "cashouts" violates not-null constraint',
    },
    query: INSERT + '(?, null, ?)',
  },
  {
    name: 'a unique violation',
    run: (pg) =>
      pg.none('update private_users set email = $1 where id = $2', [
        'ada@example.com',
        'ACCOUNT-99',
      ]),
    answer: {
      C: '23505',
      M: 'duplicate key value violates unique constraint "private_users_email"',
      D: 'Key (email)=(ada@example.com) already exists.',
      t: 'private_users',
      n: 'private_users_email',
    },
    error: {
      code: '23505',
      table: 'private_users',
      constraint: 'private_users_email',
      message:
        'duplicate key value violates unique constraint "private_users_email"',
    },
    query: 'update private_users set email = ? where id = ?',
  },
  {
    name: 'a value of the wrong type in a query built by hand',
    run: (pg) =>
      pg.any(`select * from cashouts where amount = 'ACCOUNT-99' and paid`),
    answer: {
      C: '22P02',
      M: 'invalid input syntax for type integer: "ACCOUNT-99"',
    },
    error: {
      code: '22P02',
      message: 'invalid input syntax for type integer: "…"',
    },
    query: 'select * from cashouts where amount = ? and paid',
  },
  {
    // Its middle quote ends the text early: what follows only looks like SQL.
    name: 'a name with an apostrophe in a query built by hand',
    run: (pg) =>
      pg.any(
        `select * from cashouts where name = 'Ada O'Brien' and data = 'ACCOUNT-99'`
      ),
    answer: { C: '42601', M: 'syntax error at or near "Brien"' },
    error: { code: '42601', message: 'syntax error at or near "…"' },
    query: 'select * from cashouts where name = ?…',
  },
  {
    name: 'a mistake in the SQL',
    run: (pg) =>
      pg.any('select * from cashouts where data = $1 and and paid', [ACCOUNT]),
    answer: { C: '42601', M: 'syntax error at or near "and"' },
    error: { code: '42601', message: 'syntax error at or near "and"' },
    query: 'select * from cashouts where data = ?…',
  },
  {
    name: 'several queries sent as one',
    run: (pg) =>
      pg.multi(
        `insert into payees values ($1); ${INSERT}($2, 25, $3); select 'ROUTING-99'`,
        ['ROUTING-99', 'ada@example.com', ACCOUNT]
      ),
    answer: {
      C: '23505',
      M: 'duplicate key value violates unique constraint "payees_pkey"',
      D: 'Key (id)=(ROUTING-99) already exists.',
      n: 'payees_pkey',
    },
    error: { code: '23505', constraint: 'payees_pkey' },
    query: `insert into payees values (?); ${INSERT}(?, …); select ?`,
  },
  {
    name: 'a batch',
    run: (pg) =>
      pg.task((t) =>
        t.batch([t.none(INSERT + '($1, 25, $2)', ['ada@example.com', ACCOUNT])])
      ),
    answer: {
      C: '23514',
      M: 'new row for relation "cashouts" violates check constraint "cashouts_min"',
      D: 'Failing row contains (ada@example.com, 25, {"account": "ACCOUNT-99"}).',
      n: 'cashouts_min',
    },
    error: { code: '23514', constraint: 'cashouts_min' },
    query: INSERT + '(?, …)',
  },
  {
    name: 'a trigger',
    run: (pg) => pg.none('delete from cashouts where id = $1', ['ACCOUNT-99']),
    answer: {
      C: '42P01',
      M: 'relation "archive" does not exist',
      W: `SQL statement "insert into archive values ('ACCOUNT-99')"\nPL/pgSQL function archive_cashout() line 3 at EXECUTE`,
    },
    error: { code: '42P01', message: 'relation "archive" does not exist' },
    query: 'delete from cashouts where id = ?',
  },
  {
    name: 'a row that should be there',
    run: (pg) => pg.one('select * from cashouts where id = $1', ['ACCOUNT-99']),
    error: { message: 'No data returned from the query.' },
    query: 'select * from cashouts where id = ?',
  },
  {
    name: 'a parameter too few',
    run: (pg) =>
      pg.any('select * from cashouts where id = $1 and data = $2', [
        'ACCOUNT-99',
      ]),
    error: { message: 'Variable $2 out of range. Parameters array length: 1' },
    query: 'select * from cashouts where id = $1 and data = $2',
  },
]

for (const { name, run, answer, error, query } of cases)
  for (const tag of [undefined, 'cash-out'])
    test(`${name}${tag ? ', in a transaction' : ''}`, async () => {
      const e = await fail(
        (pg) => (tag ? (db as any).tx({ tag }, run) : run(pg)),
        answer
      )
      expect(lines()).toHaveLength(1)
      expect(lines()[0]).toMatchObject({
        severity: 'ERROR',
        message: 'pgPromise background error',
        error,
        query,
      })
      // A batch here has a task of its own, without the tag.
      if (name !== 'a batch') expect(lines()[0].tag).toBe(tag)

      logEverywhere(e)
      expect(printed).toHaveLength(8)
      expect(printed.join('\n')).not.toMatch(PRIVATE)
    })

test('the line names the function of ours that failed', async () => {
  const { run, answer } = cases.find((c) => c.name === 'a trigger')!
  await fail(run, answer)
  expect(lines()[0].inFunctions).toEqual([
    'PL/pgSQL function archive_cashout() line 3 at EXECUTE',
  ])
})

test('code that reads the error finds everything it did before', async () => {
  const { run, answer } = cases.find((c) => c.name === 'a unique violation')!
  const e = await fail(run, answer)
  expect(e).toMatchObject({ code: '23505', constraint: 'private_users_email' })
  expect(e.detail).toBe('Key (email)=(ada@example.com) already exists.')
  expect(e.message).toBe(answer!.M)
})

test('a connection that fails has no query to show', async () => {
  const select = (pg: SupabaseDirectClient) =>
    pg.any('select $1', ['ACCOUNT-99'])
  await fail(select, undefined, nowhere)
  expect(lines()).toHaveLength(1)
  expect(lines()[0]).toMatchObject({
    severity: 'ERROR',
    message: 'pgPromise background error',
    error: {
      code: 'ECONNREFUSED',
      message: 'connect ECONNREFUSED 127.0.0.1:1',
    },
  })
  expect(lines()[0]).not.toHaveProperty('query')
})

describe('what was quiet stays quiet, and what was counted is counted', () => {
  const update = (pg: SupabaseDirectClient) =>
    pg.none('update cashouts set data = $1', ['ACCOUNT-99'])
  const tagged = (tag: string) => () => (db as any).tx({ tag }, update)
  const counts = () =>
    drainLogCounts().map(({ level, label, count }) => ({ level, label, count }))
  beforeEach(() => enableLogCounting())

  test('a serialization failure', async () => {
    const M = 'could not serialize access due to concurrent update'
    await fail(update, { C: '40001', M })
    expect(lines()).toEqual([
      {
        severity: 'WARNING',
        port: expect.any(String),
        message: `pg serialization failure (retried or reported by its caller): ${M}`,
      },
    ])
    expect(counts()).toEqual([])
  })

  test('a deadlock', async () => {
    await fail(update, { C: '40P01', M: 'deadlock detected' })
    expect(lines()).toEqual([
      {
        severity: 'WARNING',
        port: expect.any(String),
        message:
          'pg deadlock (retried or reported by its caller): deadlock detected',
        ...DIGEST_TAG,
      },
    ])
    expect(counts()).toMatchObject([{ level: 'warn', count: 1 }])
  })

  test.each([
    ['55P03', 'canceling statement due to lock timeout'],
    ['57014', 'canceling statement due to statement timeout'],
  ])('%s is a skipped slot for the fast oracle tick only', async (C, M) => {
    await fail(tagged(FAST_TICK_TX_TAG), { C, M })
    expect(lines()).toMatchObject([
      {
        severity: 'WARNING',
        message: `perp oracle tick gave up its slot (${C}): ${M}`,
      },
    ])
    printed = []
    await fail(tagged('another'), { C, M })
    expect(lines()).toMatchObject([
      { severity: 'ERROR', message: 'pgPromise background error' },
    ])
  })

  test("the ops digest's own queries", async () => {
    const missing = { C: '42P01', M: 'relation "x" does not exist' }
    await fail(tagged(OPS_LOG_COUNTS_TAG), missing)
    await runAsLogCountFlush(() => fail(update, undefined, nowhere))
    expect(printed).toEqual([])
  })

  test('any other error', async () => {
    const { run, answer } = cases[2]
    log.error(await fail(run, answer))
    const [handler, caller] = drainLogCounts()
    expect(handler).toMatchObject({
      level: 'error',
      label: 'pgPromise background error',
      count: 1,
    })
    expect(caller).toMatchObject({
      level: 'error',
      label: 'error: invalid input syntax for type integer: "…"',
      count: 1,
    })
  })

  test("the digest's sample of an error has no values in it", async () => {
    const { run, answer } = cases[2]
    log.error(await fail(run, answer))
    const samples = drainLogCounts().map((c) => c.sample)
    expect(samples).toHaveLength(2)
    expect(samples.join()).not.toMatch(PRIVATE)
  })
})

test.each([
  [`where a = 'it''s' and b = 12.50 and c`, 'where a = ? and b = ? and c'],
  [String.raw`where a = '\' and b = 'x'`, 'where a = ? and b = ?'],
  [String.raw`where a = E'\'x' and b = 1`, 'where a = E? and b = ?'],
  [`where "a's" = 'x'`, `where "a's" = ?`],
  [`do $a1$ select 'x'; $a1$ language sql`, 'do ? language sql'],
  [
    `select t1.a2 -- it's\n, 'x' /* it's */ from t1`,
    'select t1.a2 , ? from t1',
  ],
  [
    `values ('x', 1, true), (null, -2.5e3, '{}'::jsonb)`,
    'values (?, …), (null, -?, …::jsonb)',
  ],
  [`where a = $1 and b in ($2:csv)`, 'where a = $1 and b in ($2:csv)'],
])('%s becomes %s', (sql, expected) => {
  expect(queryWithoutValues(sql, true)).toBe(expected)
})

test('a bulk write is cut short, by its start alone if it is huge', () => {
  const rows = (n: number) =>
    INSERT + Array(n).fill(`('ACCOUNT-99', 1, null)`).join()
  expect(queryWithoutValues(rows(500), true)).toHaveLength(1000)
  expect(queryWithoutValues(rows(50_000), true)).toBe(INSERT + '(?…')
})
