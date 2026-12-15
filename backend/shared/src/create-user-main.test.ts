import { PGlite, Transaction } from '@electric-sql/pglite'

import { API } from 'common/api/schema'
import { STARTING_BALANCE } from 'common/economy'
import { createUserMain } from './create-user-main'
import { generateAvatarUrl } from './helpers/generate-and-update-avatar-urls'
import { onCreateUser } from './helpers/on-create-user'
import { createSupabaseDirectClient, pgp } from './supabase/init'
import * as utils from './utils'

jest.mock('firebase-admin', () => ({
  auth: () => ({
    getUser: async () => ({
      displayName: 'Example',
      providerData: [{ providerId: 'google.com' }],
    }),
  }),
}))
jest.mock('firebase-admin/storage', () => ({
  getStorage: () => ({ bucket: () => ({}) }),
}))
jest.mock('./helpers/generate-and-update-avatar-urls', () => ({
  generateAvatarUrl: jest.fn(async () => 'avatar.png'),
}))
jest.mock('./analytics', () => ({ track: jest.fn() }))
jest.mock('./fb-analytics', () => ({ trackSignupFB: jest.fn(async () => {}) }))
jest.mock('./helpers/on-create-user', () => ({ onCreateUser: jest.fn() }))
jest.mock('./helpers/embeddings', () => ({
  getAverageContractEmbedding: async () => 'embedding',
  getAverageGroupEmbedding: async () => null,
}))
jest.mock('./supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('./utils', () => ({
  ...jest.requireActual('./utils'),
  isProd: () => false,
  log: jest.fn(),
}))
jest.mock('./supabase/users', () => ({ broadcastUserUpdates: jest.fn() }))
jest.mock('./helpers/fn-queue', () => ({
  betsQueue: { enqueueFn: (fn: () => Promise<unknown>) => fn() },
}))

jest.setTimeout(30_000)
let db: PGlite

// Run the real signup and bank credit SQL, including the transaction boundary.
const client = (pg: PGlite | Transaction) => {
  type Row = Record<string, unknown>
  type Transform = (row: Row) => unknown
  const rows = async (sql: string, params?: unknown) =>
    (await pg.query<Row>(pgp.as.format(sql, params))).rows
  const oneOrNone = async (sql: string, params?: unknown, fn?: Transform) => {
    const [row] = await rows(sql, params)
    return row && fn ? fn(row) : row ?? null
  }
  return {
    oneOrNone,
    one: oneOrNone,
    none: rows,
    map: async (sql: string, params: unknown, fn: Transform) =>
      (await rows(sql, params)).map(fn),
    multi: async (sql: string, params?: unknown) =>
      (await pg.exec(pgp.as.format(sql, params))).map((r) => r.rows),
  }
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table users (
      id text primary key, name text, username text unique, data jsonb,
      created_time timestamptz default now(), balance int default 0,
      total_deposits int default 0, cash_balance int default 0,
      total_cash_deposits int default 0, spice_balance int default 0
    );
    create table private_users (id text primary key, data jsonb);
    create table txns (
      id serial primary key, data jsonb, amount int, token text,
      from_id text, to_id text, from_type text, to_type text,
      category text, created_time timestamptz default now()
    );
    create table signup_blocklist (id serial primary key, entry_type text, value text);
    create table user_contract_views (
      user_id text, contract_id text, page_views int, last_page_view_ts timestamptz,
      unique (user_id, contract_id)
    );
    create table group_contracts (group_id text, contract_id text);
    create table user_embeddings (
      user_id text primary key, interest_embedding text, contract_view_embedding text
    );
  `)
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    ...client(db),
    tx: (run: (tx: ReturnType<typeof client>) => Promise<unknown>) =>
      db.transaction((tx) => run(client(tx))),
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
})
afterAll(() => db.close())
beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec(
    'truncate users, private_users, txns, signup_blocklist, user_contract_views'
  )
})

const signup = (visitedContractIds?: string[]) =>
  createUserMain({ visitedContractIds }, 'alice', '192.0.2.1', undefined)

it('returns the balance and deposits committed by the signup credit', async () => {
  const { result } = await signup()
  const { rows } = await db.query(
    "select balance, total_deposits from users where id = 'alice'"
  )
  expect(rows).toEqual([
    { balance: STARTING_BALANCE, total_deposits: STARTING_BALANCE },
  ])
  expect(result.user).toMatchObject({
    balance: STARTING_BALANCE,
    totalDeposits: STARTING_BALANCE,
  })
  expect(result.privateUser.id).toBe('alice')
})

it('rejects a repeat signup before touching the avatar', async () => {
  await signup()
  jest.mocked(generateAvatarUrl).mockClear()
  await expect(signup()).rejects.toMatchObject({ code: 403 })
  expect(generateAvatarUrl).not.toHaveBeenCalled()
})

it('returns the same 403 when another signup wins the users insert', async () => {
  await signup()
  // Both existence checks ran before the other tab committed.
  const lookup = jest.spyOn(utils, 'getUser').mockResolvedValue(null)
  try {
    await expect(signup()).rejects.toMatchObject({
      code: 403,
      message: 'User already exists',
      details: { userId: 'alice' },
    })
    expect((await db.query('select * from txns')).rows).toHaveLength(1)
  } finally {
    lookup.mockRestore()
  }
})

it('checks the blocklist before generating an avatar', async () => {
  await db.exec(
    "insert into signup_blocklist (entry_type, value) values ('ip', '192.0.2.1')"
  )
  await expect(signup()).rejects.toMatchObject({ code: 403 })
  expect(generateAvatarUrl).not.toHaveBeenCalled()
})

it('does not overwrite a concurrent signup avatar when creating a new one', async () => {
  await signup()
  expect(generateAvatarUrl).toHaveBeenCalledWith(
    'alice',
    expect.any(String),
    expect.anything(),
    true
  )
})

it('ignores duplicate and already recorded visits without interrupting signup', async () => {
  const created = await signup(['first', 'first', 'second'])
  await db.exec(
    "insert into user_contract_views values ('alice', 'second', 7, now())"
  )
  await created.continue()
  const { rows } = await db.query(
    'select contract_id, page_views from user_contract_views order by contract_id'
  )
  expect(rows).toEqual([
    { contract_id: 'first', page_views: 1 },
    { contract_id: 'second', page_views: 7 },
  ])
  expect(onCreateUser).toHaveBeenCalled()
})

it('keeps the last 100 visits from older tabs and bounds the input', () => {
  const visits = Array.from({ length: 5001 }, (_, i) => String(i))
  const parse = (visitedContractIds: string[]) =>
    API.createuser.props.parse({ visitedContractIds }).visitedContractIds
  expect(parse(visits.slice(0, 100))).toEqual(visits.slice(0, 100))
  expect(parse(visits.slice(0, 101))).toEqual(visits.slice(1, 101))
  expect(parse(visits.slice(0, 5000))).toEqual(visits.slice(4900, 5000))
  expect(() => parse(visits)).toThrow()
})
