// The real set-push-token handler and the real bank txn, against an in-memory
// Postgres. Only the process boundaries are replaced: the database client, the
// in-process bets queue, websocket broadcasts and the notification write.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  SERIAL_MODE: {},
  // The txn insert is built with pg-promise.
  pgp: jest.requireActual('pg-promise')(),
}))
// shared/utils loads the database module it is loaded by, so it is stubbed
// rather than partly kept: the two row loaders the handler uses, as written
// there.
jest.mock('shared/utils', () => {
  const { convertPrivateUser, convertUser } = jest.requireActual(
    'common/supabase/users'
  )
  type Loader = { oneOrNone: (...args: unknown[]) => Promise<unknown> }
  const defaultClient = (): Loader =>
    jest.requireMock('shared/supabase/init').createSupabaseDirectClient()
  return {
    log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
    getUser: (userId: string, pg: Loader = defaultClient()) =>
      pg.oneOrNone(
        `select * from users where id = $1 limit 1`,
        [userId],
        convertUser
      ),
    getPrivateUser: (userId: string, pg: Loader = defaultClient()) =>
      pg.oneOrNone(
        `select * from private_users where id = $1 limit 1`,
        [userId],
        convertPrivateUser
      ),
  }
})
jest.mock('shared/helpers/fn-queue', () => ({
  betsQueue: { enqueueFn: (fn: () => unknown) => fn() },
}))
jest.mock('shared/create-notification', () => ({
  createPushNotificationBonusNotification: jest.fn(),
}))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedPrivateUser: jest.fn(),
  broadcastUpdatedUser: jest.fn(),
}))

import { PGlite } from '@electric-sql/pglite'
import { setPushToken } from 'api/push-token'
import { PUSH_NOTIFICATION_BONUS } from 'common/economy'
import { createPushNotificationBonusNotification } from 'shared/create-notification'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'

jest.setTimeout(30_000)

type Rows = Record<string, unknown>[]
type Transform = (row: unknown) => unknown

let db: PGlite

// pg-promise formats values client-side, as in production.
const exec = async (sql: string, values?: unknown) =>
  (await db.exec(values === undefined ? sql : pgp.as.format(sql, values))).map(
    (result) => result.rows as Rows
  )
const lastRows = async (sql: string, values?: unknown) => {
  const results = await exec(sql, values)
  return results[results.length - 1] ?? []
}
const client = {
  one: async (sql: string, values?: unknown, transform?: Transform) => {
    const rows = await lastRows(sql, values)
    if (rows.length !== 1) throw new Error(`expected one row from: ${sql}`)
    return transform ? transform(rows[0]) : rows[0]
  },
  oneOrNone: async (sql: string, values?: unknown, transform?: Transform) => {
    const row = (await lastRows(sql, values))[0] ?? null
    return transform ? transform(row) : row
  },
  none: async (sql: string, values?: unknown) => {
    await exec(sql, values)
  },
  multi: exec,
  // A real transaction, so a failed call leaves nothing behind.
  tx: async (...args: unknown[]) => {
    const run = args[args.length - 1] as (tx: unknown) => Promise<unknown>
    await db.exec('begin')
    try {
      const result = await run(client)
      await db.exec('commit')
      return result
    } catch (e) {
      await db.exec('rollback')
      throw e
    }
  },
}

const setToken = (uid: string, pushToken: string) =>
  (
    setPushToken as (
      props: { pushToken: string },
      auth: { uid: string }
    ) => Promise<unknown>
  )({ pushToken }, { uid })

const addUser = (id: string, data: Record<string, unknown> = {}) =>
  db.exec(
    pgp.as.format(
      `insert into users (id, name, username, data) values ($1, $1, $1, $2);
       insert into private_users (id, data) values ($1, $3)`,
      [id, JSON.stringify(data), JSON.stringify({ id })]
    )
  )

const bonusesPaidTo = async (id: string) =>
  (
    await db.query<{ amount: string }>(
      `select amount from txns
       where to_id = $1 and category = 'PUSH_NOTIFICATION_BONUS'`,
      [id]
    )
  ).rows.map((r) => Number(r.amount))

const balanceOf = async (id: string) =>
  Number(
    (
      await db.query<{ balance: string }>(
        `select balance from users where id = $1`,
        [id]
      )
    ).rows[0].balance
  )

const storedTokenOf = async (id: string) =>
  (
    await db.query<{ token: string | null }>(
      `select data->>'pushToken' as token from private_users where id = $1`,
      [id]
    )
  ).rows[0].token

// As me/private/update does on logout or when the user turns pushes off.
const clearToken = (id: string) =>
  db.query(`update private_users set data = data - 'pushToken' where id = $1`, [
    id,
  ])

const TOKEN_A = 'ExponentPushToken[AAAAAAAAAAAAAAAAAAAAAA]'
const TOKEN_B = 'ExponentPushToken[BBBBBBBBBBBBBBBBBBBBBB]'
const TOKEN_C = 'ExpoPushToken[CCCCCCCCCCCCCCCCCCCCCC]'

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table users (
      id text primary key, name text, username text,
      data jsonb not null default '{}',
      balance numeric not null default 0,
      cash_balance numeric not null default 0,
      spice_balance numeric not null default 0,
      total_deposits numeric not null default 0,
      total_cash_deposits numeric not null default 0,
      created_time timestamptz not null default now());
    create table private_users (id text primary key, data jsonb not null);
    create table txns (
      id text primary key default md5(random()::text),
      data jsonb not null, amount numeric not null,
      token text not null default 'M$',
      from_id text not null, from_type text not null,
      to_id text not null, to_type text not null,
      category text not null,
      created_time timestamptz not null default now());
  `)
})
afterAll(async () => {
  await db.close()
})
beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec('truncate users; truncate private_users; truncate txns')
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  await addUser('ann')
  await addUser('bob')
})

describe('the push bonus is paid once per account', () => {
  it('pays when an account first registers a token', async () => {
    await setToken('ann', TOKEN_A)

    expect(await bonusesPaidTo('ann')).toEqual([PUSH_NOTIFICATION_BONUS])
    expect(await balanceOf('ann')).toBe(PUSH_NOTIFICATION_BONUS)
    expect(await storedTokenOf('ann')).toBe(TOKEN_A)
    expect(createPushNotificationBonusNotification).toHaveBeenCalledTimes(1)
  })

  it('does not pay again for the same token or for a new one', async () => {
    await setToken('ann', TOKEN_A)
    await setToken('ann', TOKEN_A)
    await setToken('ann', TOKEN_B)
    await setToken('ann', TOKEN_A)

    expect(await bonusesPaidTo('ann')).toEqual([PUSH_NOTIFICATION_BONUS])
    expect(await balanceOf('ann')).toBe(PUSH_NOTIFICATION_BONUS)
    expect(await storedTokenOf('ann')).toBe(TOKEN_A)
    expect(createPushNotificationBonusNotification).toHaveBeenCalledTimes(1)
  })

  it('does not pay again after the token is cleared and set again', async () => {
    await setToken('ann', TOKEN_A)
    await clearToken('ann')
    await setToken('ann', TOKEN_A)
    await clearToken('ann')
    await setToken('ann', TOKEN_C)

    expect(await bonusesPaidTo('ann')).toEqual([PUSH_NOTIFICATION_BONUS])
    expect(await balanceOf('ann')).toBe(PUSH_NOTIFICATION_BONUS)
  })

  it('does not pay again when a token moves to another account and back', async () => {
    await setToken('ann', TOKEN_A)
    // The same device signs in as bob: the token leaves ann.
    await setToken('bob', TOKEN_A)
    expect(await storedTokenOf('ann')).toBeNull()
    await setToken('ann', TOKEN_A)
    expect(await storedTokenOf('bob')).toBeNull()
    await setToken('bob', TOKEN_A)

    // Once each: the limit is per account, not per device.
    expect(await bonusesPaidTo('ann')).toEqual([PUSH_NOTIFICATION_BONUS])
    expect(await bonusesPaidTo('bob')).toEqual([PUSH_NOTIFICATION_BONUS])
  })

  it.each(['ineligible', 'requires_verification'])(
    'stores the token but pays nothing to a %s account',
    async (bonusEligibility) => {
      await addUser('cat', { bonusEligibility })
      await setToken('cat', TOKEN_A)

      expect(await storedTokenOf('cat')).toBe(TOKEN_A)
      expect(await bonusesPaidTo('cat')).toEqual([])
      expect(await balanceOf('cat')).toBe(0)
    }
  )
})

describe('only a token the apps could have sent is stored or paid for', () => {
  const NOT_TOKENS = [
    '',
    'abc',
    'any string at all',
    'ExponentPushToken[]',
    'ExponentPushToken[abc',
    'ExponentPushToken[a b]',
    'prefix ExponentPushToken[AAAAAAAAAAAAAAAAAAAAAA]',
    'a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6',
  ]

  it.each(NOT_TOKENS)('refuses %j', async (pushToken) => {
    await expect(setToken('ann', pushToken)).rejects.toMatchObject({
      code: 400,
    })

    expect(await storedTokenOf('ann')).toBeNull()
    expect(await bonusesPaidTo('ann')).toEqual([])
    expect(await balanceOf('ann')).toBe(0)
    expect(createPushNotificationBonusNotification).not.toHaveBeenCalled()
  })

  it('leaves a registered token in place when refusing another', async () => {
    await setToken('ann', TOKEN_A)
    await expect(setToken('ann', 'abc')).rejects.toMatchObject({ code: 400 })

    expect(await storedTokenOf('ann')).toBe(TOKEN_A)
    expect(await bonusesPaidTo('ann')).toEqual([PUSH_NOTIFICATION_BONUS])
  })

  it('does not take a token away from another account when refusing', async () => {
    await setToken('bob', TOKEN_B)
    await expect(setToken('ann', `${TOKEN_B} `)).rejects.toMatchObject({
      code: 400,
    })

    expect(await storedTokenOf('bob')).toBe(TOKEN_B)
  })
})
