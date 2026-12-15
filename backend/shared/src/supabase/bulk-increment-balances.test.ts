// bulkIncrementBalancesQuery against an in-memory Postgres: what a non-finite
// delta would do to a balance, and that the helper refuses to build the
// statement instead.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedUser: jest.fn(),
  broadcastUpdatedPrivateUser: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getBettingStreakResetTimeBeforeNow: jest.fn(),
}))

import { PGlite } from '@electric-sql/pglite'
import { pgp, SupabaseDirectClient } from 'shared/supabase/init'
import { broadcastUpdatedUser } from 'shared/websockets/helpers'
import { bulkIncrementBalances, bulkIncrementBalancesQuery } from './users'

jest.setTimeout(30_000)

type Deltas = Parameters<typeof bulkIncrementBalancesQuery>[0]
const COLUMNS = [
  'balance',
  'cash_balance',
  'spice_balance',
  'total_deposits',
  'total_cash_deposits',
] as const

let db: PGlite

// Each user's five columns as Postgres prints them, so NaN shows as 'NaN'.
const stored = async () =>
  Object.fromEntries(
    (
      await db.query<Record<string, string>>(
        `select id, ${COLUMNS.map((c) => `${c}::text`).join(', ')}
         from users order by id`
      )
    ).rows.map((r) => [r.id, COLUMNS.map((c) => r[c])])
  )

const UNTOUCHED = {
  ann: ['100', '10', '0', '50', '5'],
  bob: ['200', '20', '0', '60', '6'],
  cat: ['300', '30', '0', '70', '7'],
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`create table users (
    id text primary key,
    balance numeric not null default 0,
    cash_balance numeric not null default 0,
    spice_balance numeric not null default 0,
    total_deposits numeric not null default 0,
    total_cash_deposits numeric not null default 0)`)
})
afterAll(async () => {
  await db.close()
})
beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec(`truncate users;
    insert into users values
      ('ann', 100, 10, 0, 50, 5),
      ('bob', 200, 20, 0, 60, 6),
      ('cat', 300, 30, 0, 70, 7)`)
})

// Why the helper has to check: these run the statement it would otherwise
// build, written out by hand with the same pg-promise formatting.
describe('what Postgres does with a non-finite delta', () => {
  const statement = (rows: [string, number][]) =>
    `update users as u set balance = u.balance + v.balance
     from (values ${rows
       .map((row) => pgp.as.format('($1, $2)', row))
       .join(', ')}) as v(id, balance)
     where u.id = v.id`

  it('pg-promise writes NaN and Infinity as quoted text', () => {
    expect(pgp.as.format('$1', [NaN])).toBe(`'NaN'`)
    expect(pgp.as.format('$1', [Infinity])).toBe(`'+Infinity'`)
    expect(pgp.as.format('$1', [-Infinity])).toBe(`'-Infinity'`)
  })

  it('stores NaN when another row has a number with decimals, and it stays NaN', async () => {
    // The column takes its type from the numbers in it. A decimal makes it
    // numeric, and 'NaN' is a valid numeric.
    await db.exec(
      statement([
        ['ann', NaN],
        ['bob', -5.5],
      ])
    )
    expect((await stored()).ann[0]).toBe('NaN')
    expect((await stored()).bob[0]).toBe('194.5')

    // Nothing brings it back: every later increment is NaN too, and a NaN
    // balance passes any "has at least this much" comparison.
    await db.exec(`update users set balance = balance + 1000 where id = 'ann'`)
    expect((await stored()).ann[0]).toBe('NaN')
    const { rows } = await db.query<{ enough: boolean }>(
      `select balance >= 1000000000 as enough from users where id = 'ann'`
    )
    expect(rows[0].enough).toBe(true)
  })

  it('stores Infinity the same way', async () => {
    await db.exec(
      statement([
        ['ann', Infinity],
        ['bob', -5.5],
      ])
    )
    expect((await stored()).ann[0]).toBe('Infinity')
  })

  it('refuses it only by accident: beside a whole number, or alone', async () => {
    // Whole numbers make the column an integer, which 'NaN' is not.
    await expect(
      db.exec(
        statement([
          ['ann', NaN],
          ['bob', -5],
        ])
      )
    ).rejects.toThrow('invalid input syntax for type integer')
    // With no number at all the column is text, and numeric + text fails.
    await expect(db.exec(statement([['ann', NaN]]))).rejects.toThrow(
      'operator does not exist'
    )
    expect(await stored()).toEqual(UNTOUCHED)
  })
})

describe('bulkIncrementBalancesQuery', () => {
  const run = async (updates: Deltas) =>
    db.exec(bulkIncrementBalancesQuery(updates))

  it('adds each delta, and the sum of several rows for one user', async () => {
    await run([
      { id: 'ann', balance: -30.5, totalDeposits: 2 },
      { id: 'bob', cashBalance: 1 },
      { id: 'ann', balance: 0.25, spiceBalance: 4 },
      { id: 'cat' },
    ])
    expect(await stored()).toEqual({
      ann: ['69.75', '10', '4', '52', '5'],
      bob: ['200', '21', '0', '60', '6'],
      cat: UNTOUCHED.cat,
    })
  })

  it('builds nothing for no updates', () => {
    expect(bulkIncrementBalancesQuery([])).toBe('select 1 where false')
  })

  const NOT_FINITE = [NaN, Infinity, -Infinity]
  const FIELDS = [
    'balance',
    'cashBalance',
    'spiceBalance',
    'totalDeposits',
    'totalCashDeposits',
  ] as const

  it.each(FIELDS.flatMap((field) => NOT_FINITE.map((value) => [field, value])))(
    'throws on %s: %s, in any row, and writes nothing',
    async (field, value) => {
      const bad = { id: 'bob', [field]: value }
      for (const updates of [
        [bad],
        [bad, { id: 'ann', balance: 1 }],
        [{ id: 'ann', balance: 1 }, { id: 'cat', totalDeposits: 2 }, bad],
        // The same user's other row is finite: the sum would hide nothing, but
        // each row is checked on its own.
        [{ id: 'bob', [field]: 1 }, bad],
      ] as Deltas[]) {
        expect(() => bulkIncrementBalancesQuery(updates)).toThrow(
          `${field} delta for user bob must be a finite number`
        )
      }
      expect(await stored()).toEqual(UNTOUCHED)
    }
  )

  it('throws when finite rows for one user sum to a non-finite total', () => {
    expect(() =>
      bulkIncrementBalancesQuery([
        { id: 'ann', balance: Number.MAX_VALUE },
        { id: 'ann', balance: Number.MAX_VALUE },
        { id: 'bob', balance: 1 },
      ])
    ).toThrow('balance delta for user ann must be a finite number')
  })

  it.each([
    ['null', null],
    ['a numeric string', '5'],
    ['a boolean', true],
    ['an object', {}],
  ])('throws on %s where a number belongs', (_name, value) => {
    expect(() =>
      bulkIncrementBalancesQuery([
        { id: 'ann', balance: 1 },
        { id: 'bob', balance: value },
      ] as unknown as Deltas)
    ).toThrow('balance delta for user bob must be a finite number')
  })

  it('still takes zeros, negatives and omitted fields', async () => {
    await run([
      { id: 'ann', balance: 0, cashBalance: -0, totalDeposits: undefined },
      { id: 'bob', balance: -250 },
    ])
    expect(await stored()).toEqual({
      ann: UNTOUCHED.ann,
      bob: ['-50', '20', '0', '60', '6'],
      cat: UNTOUCHED.cat,
    })
  })
})

describe('bulkIncrementBalances', () => {
  const client = () =>
    ({
      many: jest.fn(async (sql: string) => {
        const results = await db.exec(sql)
        return results[results.length - 1].rows
      }),
    } as unknown as SupabaseDirectClient & { many: jest.Mock })

  it('writes and announces the new balances', async () => {
    const pg = client()
    await bulkIncrementBalances(pg, [
      { id: 'ann', balance: 5 },
      { id: 'bob', balance: -5 },
    ])
    expect((await stored()).ann[0]).toBe('105')
    expect((await stored()).bob[0]).toBe('195')
    expect(broadcastUpdatedUser).toHaveBeenCalledTimes(2)
  })

  it('rejects before sending anything when a delta is not finite', async () => {
    const pg = client()
    await expect(
      bulkIncrementBalances(pg, [
        { id: 'ann', balance: 5 },
        { id: 'bob', balance: NaN },
      ])
    ).rejects.toThrow('balance delta for user bob must be a finite number')
    expect(pg.many).not.toHaveBeenCalled()
    expect(broadcastUpdatedUser).not.toHaveBeenCalled()
    expect(await stored()).toEqual(UNTOUCHED)
  })
})
