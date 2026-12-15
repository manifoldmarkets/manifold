import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import { getCashouts } from 'api/get-cashouts'
import type { AuthedUser } from 'api/helpers/endpoint'
import { ENV_CONFIG } from 'common/envs/constants'
import { createSupabaseDirectClient } from './supabase/init'

jest.mock('./supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))
jest.mock('./utils', () => ({}))

jest.setTimeout(30_000)

const admin = ENV_CONFIG.adminIds[0]
const details = { txnId: 'pending', AccountNumber: '123', RoutingNumber: '456' }
const pgp = pgPromise()
let db: PGlite
const map = jest.fn(
  async (sql: string, params: unknown[], convert: (row: unknown) => unknown) =>
    (await db.query(pgp.as.format(sql, params))).rows.map(convert)
)

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table users (id text primary key, name text, username text, data jsonb);
    create table txns (id text primary key, from_id text, amount int, created_time timestamp, category text, data jsonb);
    create table delete_after_reading (user_id text, data jsonb);
    create table redemption_status (txn_id text, transaction_id text);
    create table gidx_receipts (merchant_transaction_id text, transaction_status_message text, created_time timestamp);
  `)
  await db.query('insert into users (id) values ($1), ($2)', ['user', admin])
  await db.query(
    `insert into txns values ('pending', $1, 100, now(), 'CASH_OUT', $2)`,
    ['user', { data: { payoutInDollars: 1 } }]
  )
  await db.query('insert into delete_after_reading values ($1, $2)', [
    'user',
    details,
  ])
  jest.mocked(createSupabaseDirectClient).mockReturnValue({ map } as never)
})
afterAll(() => db.close())

const read = (uid: string, kind: 'key' | 'jwt', userId?: string) =>
  getCashouts(
    { userId, limit: 10, offset: 0 },
    { uid, creds: { kind } } as AuthedUser,
    {} as never
  )

it.each(['key', 'jwt'] as const)(
  'returns only status to the owner with a %s',
  async (kind) => {
    const result = await read('user', kind, 'user')
    expect(result).toMatchObject([
      { txn: { id: 'pending', gidxStatus: 'Needs review' } },
    ])
    expect(JSON.parse(JSON.stringify(result))[0]).not.toHaveProperty('data')
  }
)

it('also redacts explicit self-reads by admins', async () => {
  await db.query('update delete_after_reading set user_id = $1', [admin])
  try {
    for (const kind of ['key', 'jwt'] as const)
      expect(await read(admin, kind, admin)).toMatchObject([
        { data: undefined },
      ])
  } finally {
    await db.query('update delete_after_reading set user_id = $1', ['user'])
  }
})

it.each(['user', undefined])(
  'restricts review data for %s to admin sessions',
  async (userId) => {
    map.mockClear()
    await expect(read(admin, 'key', userId)).rejects.toMatchObject({
      code: 403,
    })
    await expect(read('other', 'jwt', userId)).rejects.toMatchObject({
      code: 403,
    })
    expect(map).not.toHaveBeenCalled()
    expect(await read(admin, 'jwt', userId)).toMatchObject([{ data: details }])
  }
)
