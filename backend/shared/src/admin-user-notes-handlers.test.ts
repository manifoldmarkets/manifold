// The admin endpoints that flag a user for verification, set bonus eligibility
// and show an admin the flag reason. The reason and the pre-flag snapshot used
// to be written to the user row, which anyone can read; they now go to
// user_admin_notes and the user row holds only the public bonusEligibility.
//
// The real handlers and the real note storage SQL run here against an
// in-memory PostgreSQL with the table from its migration. updateUser is a
// stand-in that applies the same change to users.data. No live database or
// network is used.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'

jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/utils', () => ({
  FieldVal: { delete: () => () => 'delete' },
}))
jest.mock('shared/supabase/users', () => ({ updateUser: jest.fn() }))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('firebase-admin', () => ({
  auth: () => ({
    getUser: jest.fn().mockRejectedValue(new Error('no firebase in tests')),
  }),
}))

import { adminFlagForVerification } from 'api/admin-flag-for-verification'
import { adminGetUserInfo } from 'api/admin-get-user-info'
import { adminSetBonusEligibility } from 'api/admin-set-bonus-eligibility'
import { ENV_CONFIG } from 'common/envs/constants'
import { convertUser } from 'common/supabase/users'
import { Row } from 'common/supabase/utils'
import { ADMIN_ONLY_USER_KEYS } from 'common/user-admin-notes'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updateUser } from 'shared/supabase/users'
import { getPrivateUser, getUser } from 'shared/utils'

jest.setTimeout(30_000)

const ADMIN = ENV_CONFIG.adminIds[0]
const NOT_ADMIN = 'ordinary-user'
const TARGET = 'target-user'

const pgp = pgPromise()
let db: PGlite

const rows = async <T>(sql: string, params?: unknown[]) =>
  (await db.query<T>(pgp.as.format(sql, params))).rows

const client = {
  oneOrNone: async (sql: string, params?: unknown[]) => {
    const result = await rows(sql, params)
    if (result.length > 1)
      throw new Error(`Expected at most one row, got ${result.length}`)
    return result[0] ?? null
  },
  none: async (sql: string, params?: unknown[]) => {
    await rows(sql, params)
  },
  tx: async <T>(fn: (tx: unknown) => Promise<T>) => {
    await db.exec('begin')
    try {
      const result = await fn(client)
      await db.exec('commit')
      return result
    } catch (e) {
      await db.exec('rollback')
      throw e
    }
  },
}

type Handler<T extends (...args: never[]) => unknown> = {
  auth: Parameters<T>[1]
  req: Parameters<T>[2]
}
const authAs = <T extends (...args: never[]) => unknown>(uid: string) =>
  ({ auth: { uid }, req: {} } as unknown as Handler<T>)

const flag = (uid: string, props: { flag: boolean; reason?: string }) => {
  const { auth, req } = authAs<typeof adminFlagForVerification>(uid)
  return adminFlagForVerification({ userId: TARGET, ...props }, auth, req)
}
const setEligibility = (
  uid: string,
  bonusEligibility:
    | 'verified'
    | 'grandfathered'
    | 'eligible'
    | 'ineligible'
    | null
) => {
  const { auth, req } = authAs<typeof adminSetBonusEligibility>(uid)
  return adminSetBonusEligibility(
    { userId: TARGET, bonusEligibility },
    auth,
    req
  )
}
const getInfo = (uid: string) => {
  const { auth, req } = authAs<typeof adminGetUserInfo>(uid)
  return adminGetUserInfo({ userId: TARGET }, auth, req)
}

const setTarget = async (data: Record<string, unknown>) => {
  await rows(`delete from users where id = $1`, [TARGET])
  await rows(
    `insert into users (id, name, username, data) values ($1, 'T', 't', $2::jsonb)`,
    [TARGET, JSON.stringify(data)]
  )
}
const targetData = async () =>
  (
    await rows<{ data: Record<string, unknown> }>(
      `select data from users where id = $1`,
      [TARGET]
    )
  )[0].data
const noteRow = async () =>
  (
    await rows<{
      verification_flag_reason: string | null
      previous_bonus_eligibility: string | null
    }>(
      `select verification_flag_reason, previous_bonus_eligibility
       from user_admin_notes where user_id = $1`,
      [TARGET]
    )
  )[0]

const expectNothingAdminOnlyOnUserRow = async () => {
  const data = await targetData()
  for (const key of ADMIN_ONLY_USER_KEYS) expect(data).not.toHaveProperty(key)
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create table users (
      id text primary key,
      name text not null default '',
      username text not null default '',
      created_time timestamptz not null default now(),
      balance numeric not null default 0,
      cash_balance numeric not null default 0,
      spice_balance numeric not null default 0,
      total_deposits numeric not null default 0,
      total_cash_deposits numeric not null default 0,
      data jsonb not null
    );
  `)
  await db.exec(
    readFileSync(
      resolve(
        __dirname,
        '../../supabase/migrations/2026112101_user_admin_notes.sql'
      ),
      'utf8'
    )
  )
})

beforeEach(async () => {
  jest.clearAllMocks()
  await db.exec('delete from user_admin_notes; delete from users;')

  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(getUser).mockImplementation(async (userId: string) => {
    const [row] = await rows<Row<'users'>>(
      `select * from users where id = $1`,
      [userId]
    )
    return row ? convertUser(row) : null
  })
  jest
    .mocked(getPrivateUser)
    .mockImplementation(
      async (userId: string) =>
        ({ id: userId, email: 'target@example.com' } as Awaited<
          ReturnType<typeof getPrivateUser>
        >)
    )
  // Same effect as the real one on users.data: a FieldVal (a function) removes
  // the key, anything else sets it.
  jest.mocked(updateUser).mockImplementation(async (_db, id, update) => {
    for (const [key, value] of Object.entries(update)) {
      if (typeof value === 'function')
        await rows(`update users set data = data - $1 where id = $2`, [key, id])
      else
        await rows(`update users set data = data || $1::jsonb where id = $2`, [
          JSON.stringify({ [key]: value }),
          id,
        ])
    }
  })
})

afterAll(async () => {
  await db.close()
})

describe('flagging a user for verification', () => {
  it('keeps the reason and the snapshot off the user row', async () => {
    await setTarget({ bio: 'hi', bonusEligibility: 'ineligible' })

    const result = await flag(ADMIN, { flag: true, reason: 'suspected alt' })

    expect(result).toEqual({
      success: true,
      bonusEligibility: 'requires_verification',
    })
    expect(await targetData()).toEqual({
      bio: 'hi',
      bonusEligibility: 'requires_verification',
    })
    expect(await noteRow()).toEqual({
      verification_flag_reason: 'suspected alt',
      previous_bonus_eligibility: 'ineligible',
    })
    // Nothing admin-only is handed to updateUser, which also broadcasts it.
    const sent = JSON.stringify(jest.mocked(updateUser).mock.calls)
    expect(sent).not.toContain('suspected alt')
    for (const key of ADMIN_ONLY_USER_KEYS) expect(sent).not.toContain(key)
  })

  it('restores the pre-flag state when the flag is cleared', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })

    const result = await flag(ADMIN, { flag: false })

    expect(result).toEqual({ success: true, bonusEligibility: 'ineligible' })
    expect(await targetData()).toEqual({ bonusEligibility: 'ineligible' })
    expect(await noteRow()).toBeUndefined()
  })

  it('returns a user with no prior state to unset', async () => {
    await setTarget({ bio: 'hi' })
    await flag(ADMIN, { flag: true })
    expect(await noteRow()).toBeUndefined()

    const result = await flag(ADMIN, { flag: false })

    expect(result).toEqual({ success: true, bonusEligibility: undefined })
    expect(await targetData()).toEqual({ bio: 'hi' })
  })

  it('keeps the first snapshot when an already-flagged user is flagged again', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'first' })
    await flag(ADMIN, { flag: true, reason: 'second' })

    expect(await noteRow()).toEqual({
      verification_flag_reason: 'second',
      previous_bonus_eligibility: 'verified',
    })
    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: 'verified',
    })
  })

  it('restores a flag that was set before the notes moved', async () => {
    // The row still carries the legacy keys: the cleanup migration has not run.
    await setTarget({
      bonusEligibility: 'requires_verification',
      verificationFlagReason: 'flagged before the move',
      previousBonusEligibility: 'ineligible',
    })

    const result = await flag(ADMIN, { flag: false })

    expect(result).toEqual({ success: true, bonusEligibility: 'ineligible' })
    expect(await targetData()).toEqual({ bonusEligibility: 'ineligible' })
    expect(await noteRow()).toBeUndefined()
  })

  it('moves a legacy note into the table when the user is flagged again', async () => {
    await setTarget({
      bonusEligibility: 'requires_verification',
      verificationFlagReason: 'flagged before the move',
      previousBonusEligibility: 'eligible',
    })

    await flag(ADMIN, { flag: true })

    await expectNothingAdminOnlyOnUserRow()
    expect(await noteRow()).toEqual({
      verification_flag_reason: 'flagged before the move',
      previous_bonus_eligibility: 'eligible',
    })
  })

  it('refuses a caller who is not an admin and writes nothing', async () => {
    await setTarget({ bonusEligibility: 'verified' })

    await expect(flag(NOT_ADMIN, { flag: true, reason: 'x' })).rejects.toThrow(
      /must be an admin/
    )
    await expect(flag(TARGET, { flag: false })).rejects.toThrow(
      /must be an admin/
    )
    expect(await targetData()).toEqual({ bonusEligibility: 'verified' })
    expect(await noteRow()).toBeUndefined()
    expect(updateUser).not.toHaveBeenCalled()
  })
})

describe('setting bonus eligibility directly', () => {
  it('ends a flag: the snapshot goes and the reason is marked outdated', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })

    await setEligibility(ADMIN, 'verified')

    expect(await targetData()).toEqual({ bonusEligibility: 'verified' })
    expect(await noteRow()).toEqual({
      verification_flag_reason: 'suspected alt (outdated)',
      previous_bonus_eligibility: null,
    })
    // A later flag/unflag cycle restores 'verified', not the old 'ineligible'.
    await flag(ADMIN, { flag: true })
    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: 'verified',
    })
  })

  it('clears the field for null and leaves no note behind', async () => {
    await setTarget({ bio: 'hi', bonusEligibility: 'eligible' })

    await setEligibility(ADMIN, null)

    expect(await targetData()).toEqual({ bio: 'hi' })
    expect(await noteRow()).toBeUndefined()
  })

  it('takes a legacy note off the user row', async () => {
    await setTarget({
      bonusEligibility: 'requires_verification',
      verificationFlagReason: 'flagged before the move',
      previousBonusEligibility: 'ineligible',
    })

    await setEligibility(ADMIN, 'grandfathered')

    expect(await targetData()).toEqual({ bonusEligibility: 'grandfathered' })
    expect(await noteRow()).toEqual({
      verification_flag_reason: 'flagged before the move (outdated)',
      previous_bonus_eligibility: null,
    })
  })

  it('refuses a caller who is not an admin and writes nothing', async () => {
    await setTarget({ bonusEligibility: 'requires_verification' })

    await expect(setEligibility(NOT_ADMIN, 'verified')).rejects.toThrow(
      /must be an admin/
    )
    expect(await targetData()).toEqual({
      bonusEligibility: 'requires_verification',
    })
    expect(updateUser).not.toHaveBeenCalled()
  })
})

describe('reading the flag reason', () => {
  it('gives an admin the reason from the notes table', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })

    expect(await getInfo(ADMIN)).toMatchObject({
      verificationFlagReason: 'suspected alt',
    })
  })

  it('gives an admin a reason that is still on the user row', async () => {
    await setTarget({
      bonusEligibility: 'requires_verification',
      verificationFlagReason: 'flagged before the move',
    })

    expect(await getInfo(ADMIN)).toMatchObject({
      verificationFlagReason: 'flagged before the move',
    })
  })

  it('refuses everyone else, the flagged user included', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })

    await expect(getInfo(NOT_ADMIN)).rejects.toThrow(/must be an admin/)
    await expect(getInfo(TARGET)).rejects.toThrow(/must be an admin/)
  })
})
