// Everything that changes a verification flag or what a flag covers: the two
// admin endpoints (flag / clear, set bonus eligibility), the identity approval,
// and the admin read of the flag reason. The reason and the pre-flag snapshot
// are the user's admin note.
//
// What is checked here:
//   - Before the move migration has run, the new handlers and the previous
//     API version act on the same two keys. From the same state, each step
//     agrees with the old version except a new clear of an unflagged user,
//     which leaves both the user and the note alone.
//   - After the move, the note lives in user_admin_notes and never on the
//     user row.
//   - Every decision is made from the user's state and note read together
//     under the user-row lock in the transaction that writes: a change that
//     commits while a handler waits is seen, never overwritten, and an
//     approval cannot verify an account that stayed bonus-blocked.
//   - The websocket update goes out after commit, and not at all for an
//     attempt that is rolled back.
//
// The real handlers, the real note store and the real updateUser run against
// an in-memory PostgreSQL. One connection cannot run two transactions at
// once, so "an admin acts while this handler waits for the row" is played by
// running that admin action at the moment the handler's transaction begins,
// which is the only place the row lock lets it land. No live database or
// network is used.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'

jest.mock('api/helpers/endpoint', () => {
  const { APIError } = jest.requireActual('common/api/utils')
  return {
    APIError,
    // The same rule as the real one, which cannot load here (it brings the
    // web server with it).
    requireSignedInSession: (
      auth: { creds?: { kind: string } },
      action: string
    ) => {
      if (auth.creds?.kind !== 'jwt')
        throw new APIError(403, `Sign in on the website to ${action}.`)
    },
  }
})
jest.mock('shared/supabase/init', () => {
  const actual = jest.requireActual('shared/supabase/init')
  return { ...actual, createSupabaseDirectClient: jest.fn() }
})
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedUser: jest.fn(),
  broadcastUpdatedPrivateUser: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
  getContractSupabase: jest.fn(),
  getBettingStreakResetTimeBeforeNow: jest.fn(),
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('shared/transact-with-retries', () => ({
  runTransactionWithRetries: jest.fn(),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnFromBank: jest.fn() }))
jest.mock('shared/referral-bonus', () => ({ payReferralBonus: jest.fn() }))
jest.mock('shared/create-notification', () => ({
  createReferralNotification: jest.fn(),
}))
jest.mock('firebase-admin', () => ({
  auth: () => ({
    getUser: jest.fn().mockRejectedValue(new Error('no firebase in tests')),
  }),
}))

import { adminFlagForVerification } from 'api/admin-flag-for-verification'
import { adminGetUserInfo } from 'api/admin-get-user-info'
import { adminSetBonusEligibility } from 'api/admin-set-bonus-eligibility'
import { applyIdenfyApproval } from 'api/idenfy/approval'
import { LEGACY_VERIFIED_SIGNUP_TOP_UP } from 'common/economy'
import { ENV_CONFIG } from 'common/envs/constants'
import { convertUser } from 'common/supabase/users'
import { Row } from 'common/supabase/utils'
import { ADMIN_ONLY_USER_KEYS } from 'common/user-admin-notes'
import { payReferralBonus } from 'shared/referral-bonus'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { runTxnFromBank } from 'shared/txn/run-txn'
import { getPrivateUser, getUser, log } from 'shared/utils'
import { broadcastUpdatedUser } from 'shared/websockets/helpers'

jest.setTimeout(120_000)

const ADMIN = ENV_CONFIG.adminIds[0]
const OTHER_ADMIN = ENV_CONFIG.adminIds[1]
const NOT_ADMIN = 'ordinary-user'
const TARGET = 'target-user'
const REFERRER = 'referrer'

const migration = (name: string) =>
  readFileSync(resolve(__dirname, '../../supabase/migrations', name), 'utf8')
const MOVE = migration('2026120902_user_admin_notes.sql')
const CONSTRAINTS = migration('2026120903_user_admin_note_constraints.sql')

type AnyRow = Record<string, unknown>
type Eligibility = 'verified' | 'grandfathered' | 'eligible' | 'ineligible'

let db: PGlite
// What happened, in order: 'begin', 'commit', 'rollback', 'broadcast'.
let events: string[] = []
// Run once, at the start of the next transaction a handler opens: the change
// another request commits while this one waits for the user row.
let whileWaitingForTheRow: (() => Promise<void>) | undefined
// Makes the next transaction fail at commit.
let failNextCommit = false

const rows = async <T = AnyRow>(sql: string, params?: unknown) =>
  (await db.query<T>(pgp.as.format(sql, params))).rows

// pg-promise formats the placeholders as it would in production; PGlite
// executes the result.
const client = {
  one: async (sql: string, params?: unknown) => {
    const result = await rows(sql, params)
    if (result.length !== 1)
      throw new Error(`Expected one row, got ${result.length}`)
    return result[0]
  },
  oneOrNone: async (sql: string, params?: unknown) => {
    const result = await rows(sql, params)
    if (result.length > 1)
      throw new Error(`Expected at most one row, got ${result.length}`)
    return result[0] ?? null
  },
  none: async (sql: string, params?: unknown) => {
    await rows(sql, params)
  },
  tx: async <T>(...args: unknown[]): Promise<T> => {
    const fn = args[args.length - 1] as (tx: unknown) => Promise<T>
    const interleaved = whileWaitingForTheRow
    whileWaitingForTheRow = undefined
    if (interleaved) await interleaved()

    await db.exec('begin')
    events.push('begin')
    try {
      const result = await fn(client)
      if (failNextCommit) {
        failNextCommit = false
        throw new Error('could not commit')
      }
      await db.exec('commit')
      events.push('commit')
      return result
    } catch (e) {
      await db.exec('rollback')
      events.push('rollback')
      throw e
    }
  },
}

type HandlerArgs<T extends (...args: never[]) => unknown> = {
  auth: Parameters<T>[1]
  req: Parameters<T>[2]
}
// Signed in on the website unless the test says the caller used an API key.
type SignIn = 'jwt' | 'key'
const authAs = <T extends (...args: never[]) => unknown>(
  uid: string,
  kind: SignIn = 'jwt'
) => ({ auth: { uid, creds: { kind } }, req: {} } as unknown as HandlerArgs<T>)

const flag = (
  uid: string,
  props: { flag: boolean; reason?: string },
  kind?: SignIn
) => {
  const { auth, req } = authAs<typeof adminFlagForVerification>(uid, kind)
  return adminFlagForVerification({ userId: TARGET, ...props }, auth, req)
}
const setEligibility = (
  uid: string,
  bonusEligibility: Eligibility | null,
  kind?: SignIn
) => {
  const { auth, req } = authAs<typeof adminSetBonusEligibility>(uid, kind)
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

const setTarget = async (data: AnyRow) => {
  await rows(`delete from users where id = $1`, [TARGET])
  await rows(
    `insert into users (id, name, username, data) values ($1, 'T', 't', $2::jsonb)`,
    [TARGET, JSON.stringify(data)]
  )
}
const targetData = async () =>
  (
    await rows<{ data: AnyRow }>(`select data from users where id = $1`, [
      TARGET,
    ])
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
const broadcasts = () =>
  jest.mocked(broadcastUpdatedUser).mock.calls.map(([update]) => update)

// The previous API version (7272bff9d), which knows only users.data: each
// action reads the user row and issues one update of it. Transcribed from
// admin-flag-for-verification.ts, admin-set-bonus-eligibility.ts and the
// approval block of idenfy/callback.ts as they were.
const markOutdated = (reason: string) =>
  reason.endsWith(' (outdated)') ? reason : `${reason} (outdated)`

const oldApi = {
  write: async (set: AnyRow, remove: string[]) => {
    await rows(
      `update users set data = (data - $1::text[]) || $2::jsonb where id = $3`,
      [remove, JSON.stringify(set), TARGET]
    )
  },
  flag: async (reason?: string) => {
    const user = await targetData()
    const set: AnyRow = { bonusEligibility: 'requires_verification' }
    const remove: string[] = []
    if (reason !== undefined) set.verificationFlagReason = reason
    if (user.bonusEligibility !== 'requires_verification') {
      if (user.bonusEligibility != null)
        set.previousBonusEligibility = user.bonusEligibility
      else remove.push('previousBonusEligibility')
    }
    await oldApi.write(set, remove)
  },
  clear: async () => {
    const restored = (await targetData()).previousBonusEligibility
    await oldApi.write(restored != null ? { bonusEligibility: restored } : {}, [
      'previousBonusEligibility',
      'verificationFlagReason',
      ...(restored != null ? [] : ['bonusEligibility']),
    ])
  },
  setEligibility: async (value: Eligibility | null) => {
    const reason = (await targetData()).verificationFlagReason
    await oldApi.write(
      {
        ...(value !== null ? { bonusEligibility: value } : {}),
        ...(typeof reason === 'string' && reason
          ? { verificationFlagReason: markOutdated(reason) }
          : {}),
      },
      [
        'previousBonusEligibility',
        ...(value === null ? ['bonusEligibility'] : []),
      ]
    )
  },
  approve: async () => {
    const user = await targetData()
    const keepsBonusBlock =
      user.bonusEligibility === 'ineligible' ||
      (user.bonusEligibility === 'requires_verification' &&
        user.previousBonusEligibility === 'ineligible')
    const reason = user.verificationFlagReason
    await oldApi.write(
      {
        bonusEligibility: keepsBonusBlock ? 'ineligible' : 'verified',
        ...(keepsBonusBlock ? {} : { prizeEligibility: 'eligible' }),
        ...(typeof reason === 'string' && reason
          ? { verificationFlagReason: markOutdated(reason) }
          : {}),
      },
      ['previousBonusEligibility']
    )
  },
}

const createDatabase = async () => {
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
    create table txns (
      id text primary key, to_id text, category text, data jsonb
    );
  `)
}

const applyMigrations = async () => {
  await db.exec(MOVE)
  await db.exec(CONSTRAINTS)
}

beforeEach(() => {
  jest.clearAllMocks()
  events = []
  whileWaitingForTheRow = undefined
  failNextCommit = false

  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(broadcastUpdatedUser).mockImplementation(() => {
    events.push('broadcast')
  })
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
  jest
    .mocked(runTransactionWithRetries)
    .mockImplementation((fn) =>
      client.tx(fn as (tx: unknown) => Promise<unknown>)
    )
  jest.mocked(payReferralBonus).mockResolvedValue(125)
})

afterEach(async () => {
  await db.exec('delete from users; delete from txns;')
})

afterAll(async () => {
  await db.close()
})

// The same behaviour is required on both sides of the move.
const eachStore = (
  name: string,
  body: (context: {
    store: 'legacy' | 'table'
    // The note as the API would read it, wherever it lives.
    note: () => Promise<{ reason?: string | null; previous?: string | null }>
  }) => void
) => {
  describe.each(['legacy', 'table'] as const)(`${name} (%s store)`, (store) => {
    beforeAll(async () => {
      if (db) await db.close()
      await createDatabase()
      if (store === 'table') await applyMigrations()
    })
    body({
      store,
      note: async () => {
        if (store === 'table') {
          const row = await noteRow()
          return {
            reason: row?.verification_flag_reason ?? undefined,
            previous: row?.previous_bonus_eligibility ?? undefined,
          }
        }
        const data = await targetData()
        return {
          reason: data.verificationFlagReason as string | undefined,
          previous: data.previousBonusEligibility as string | undefined,
        }
      },
    })
  })
}

eachStore('flagging and clearing', ({ store, note }) => {
  it.each(['in a row', 'while the second waits for the row'])(
    'keeps ineligible after two clears %s',
    async (timing) => {
      await setTarget({ bonusEligibility: 'ineligible' })
      await flag(ADMIN, { flag: true, reason: 'manual review' })
      const firstClear = async () => {
        expect(await flag(OTHER_ADMIN, { flag: false })).toEqual({
          success: true,
          bonusEligibility: 'ineligible',
        })
        jest.mocked(broadcastUpdatedUser).mockClear()
      }
      if (timing === 'in a row') await firstClear()
      else whileWaitingForTheRow = firstClear

      expect(await flag(ADMIN, { flag: false })).toEqual({
        success: true,
        bonusEligibility: 'ineligible',
      })
      expect(await targetData()).toEqual({ bonusEligibility: 'ineligible' })
      expect(await note()).toEqual({})
      expect(broadcasts()).toEqual([])
    }
  )

  it('leaves a never-flagged verified user alone without writing or broadcasting', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    const write = jest.spyOn(client, 'none')
    try {
      expect(await flag(ADMIN, { flag: false })).toEqual({
        success: true,
        bonusEligibility: 'verified',
      })
      expect(await targetData()).toEqual({ bonusEligibility: 'verified' })
      expect(await note()).toEqual({})
      expect(write).not.toHaveBeenCalled()
      expect(broadcasts()).toEqual([])
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('already clear'))
    } finally {
      write.mockRestore()
    }
  })

  it('snapshots the state the flag covers and restores it on clear', async () => {
    await setTarget({ bio: 'hi', bonusEligibility: 'ineligible' })

    expect(await flag(ADMIN, { flag: true, reason: 'suspected alt' })).toEqual({
      success: true,
      bonusEligibility: 'requires_verification',
    })
    expect((await targetData()).bonusEligibility).toBe('requires_verification')
    expect(await note()).toEqual({
      reason: 'suspected alt',
      previous: 'ineligible',
    })

    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: 'ineligible',
    })
    expect(await targetData()).toEqual({
      bio: 'hi',
      bonusEligibility: 'ineligible',
    })
    expect(await note()).toEqual({})
  })

  it('returns a user with no prior state to unset', async () => {
    await setTarget({ bio: 'hi' })
    await flag(ADMIN, { flag: true })
    expect(await note()).toEqual({})

    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: undefined,
    })
    expect(await targetData()).toEqual({ bio: 'hi' })
  })

  it('keeps the first snapshot when an already-flagged user is flagged again', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'first' })
    await flag(ADMIN, { flag: true, reason: 'second' })
    expect(await note()).toEqual({ reason: 'second', previous: 'verified' })

    // No reason given: the one on file stays.
    await flag(ADMIN, { flag: true })
    expect(await note()).toEqual({ reason: 'second', previous: 'verified' })
    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: 'verified',
    })
  })

  it('keeps an empty reason and serves it to admins', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: '' })
    expect(await note()).toEqual({ reason: '', previous: 'verified' })
    expect(await getInfo(ADMIN)).toMatchObject({ verificationFlagReason: '' })
  })

  it('hands nothing admin-only to the websocket', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })
    await flag(ADMIN, { flag: false })

    const sent = JSON.stringify(broadcasts())
    expect(sent).not.toContain('suspected alt')
    for (const key of ADMIN_ONLY_USER_KEYS) expect(sent).not.toContain(key)
    expect(broadcasts()).toEqual([
      { id: TARGET, bonusEligibility: 'requires_verification' },
      { id: TARGET, bonusEligibility: 'ineligible' },
    ])
  })

  it('announces the change only after it has committed', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true })
    expect(events).toEqual(['begin', 'commit', 'broadcast'])

    events = []
    await setEligibility(ADMIN, 'eligible')
    expect(events).toEqual(['begin', 'commit', 'broadcast'])
  })

  it('announces nothing when the change does not commit', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    failNextCommit = true
    await expect(flag(ADMIN, { flag: true, reason: 'x' })).rejects.toThrow(
      /could not commit/
    )
    expect(events).toEqual(['begin', 'rollback'])
    expect(broadcastUpdatedUser).not.toHaveBeenCalled()
    expect(await targetData()).toEqual({ bonusEligibility: 'verified' })
    expect(await note()).toEqual({})

    failNextCommit = true
    await expect(setEligibility(ADMIN, 'ineligible')).rejects.toThrow(
      /could not commit/
    )
    expect(broadcastUpdatedUser).not.toHaveBeenCalled()
    expect(await targetData()).toEqual({ bonusEligibility: 'verified' })
  })

  it('refuses to clear a flag whose saved state cannot be restored, and changes nothing', async () => {
    // Not a state the code writes, but one the store can hold. Reading it as
    // "no snapshot" would hand the user full default bonuses.
    const odd = 'requires_verification'
    if (store === 'table') {
      await setTarget({ bonusEligibility: 'requires_verification' })
      await rows(
        `insert into user_admin_notes (user_id, previous_bonus_eligibility)
         values ($1, $2)`,
        [TARGET, odd]
      )
    } else {
      await setTarget({
        bonusEligibility: 'requires_verification',
        previousBonusEligibility: odd,
      })
    }

    await expect(flag(ADMIN, { flag: false })).rejects.toThrow(
      /cannot be restored|not one that can be restored/
    )
    expect((await targetData()).bonusEligibility).toBe('requires_verification')
    expect(await note()).toEqual({ previous: odd })
    expect(broadcastUpdatedUser).not.toHaveBeenCalled()

    // The way out is to set the state directly.
    await setEligibility(ADMIN, 'ineligible')
    expect((await targetData()).bonusEligibility).toBe('ineligible')
    expect(await note()).toEqual({})
  })

  it('answers 404 for a user that does not exist', async () => {
    await expect(flag(ADMIN, { flag: true })).rejects.toThrow(/User not found/)
    await expect(setEligibility(ADMIN, 'verified')).rejects.toThrow(
      /User not found/
    )
    expect(broadcastUpdatedUser).not.toHaveBeenCalled()
  })

  it('refuses a caller who is not an admin and writes nothing', async () => {
    await setTarget({ bonusEligibility: 'verified' })

    await expect(flag(NOT_ADMIN, { flag: true, reason: 'x' })).rejects.toThrow(
      /must be an admin/
    )
    await expect(flag(TARGET, { flag: false })).rejects.toThrow(
      /must be an admin/
    )
    await expect(setEligibility(NOT_ADMIN, 'ineligible')).rejects.toThrow(
      /must be an admin/
    )
    expect(await targetData()).toEqual({ bonusEligibility: 'verified' })
    expect(await note()).toEqual({})
    expect(events).toEqual([])
  })

  it('refuses an admin who calls with an API key and writes nothing', async () => {
    await setTarget({ bonusEligibility: 'verified' })

    await expect(
      flag(ADMIN, { flag: true, reason: 'x' }, 'key')
    ).rejects.toThrow(/Sign in on the website to change verification flags/)
    await expect(flag(ADMIN, { flag: false }, 'key')).rejects.toThrow(
      /Sign in on the website to change verification flags/
    )
    await expect(setEligibility(ADMIN, 'ineligible', 'key')).rejects.toThrow(
      /Sign in on the website to change bonus eligibility/
    )
    expect(await targetData()).toEqual({ bonusEligibility: 'verified' })
    expect(await note()).toEqual({})
    expect(events).toEqual([])
  })
})

eachStore('setting bonus eligibility directly', ({ note }) => {
  it('ends a flag: the snapshot goes and the reason is marked outdated', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })

    await setEligibility(ADMIN, 'verified')

    expect((await targetData()).bonusEligibility).toBe('verified')
    expect(await note()).toEqual({ reason: 'suspected alt (outdated)' })
    jest.mocked(broadcastUpdatedUser).mockClear()
    await flag(ADMIN, { flag: false })
    expect(await note()).toEqual({ reason: 'suspected alt (outdated)' })
    expect(broadcasts()).toEqual([])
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
    expect(await note()).toEqual({})
  })
})

eachStore('two admins on one user', ({ note }) => {
  it('a re-flag that waited does not put back the snapshot it would have read before', async () => {
    // Flagged over 'eligible'. Admin A starts a re-flag with no reason. While
    // A waits for the row, admin B sets the user 'ineligible' and flags them
    // again, saving 'ineligible'. A must not write the 'eligible' it would
    // have seen had it read before B: clearing would then lift the block.
    await setTarget({ bonusEligibility: 'eligible' })
    await flag(ADMIN, { flag: true, reason: 'first look' })

    whileWaitingForTheRow = async () => {
      await setEligibility(OTHER_ADMIN, 'ineligible')
      await flag(OTHER_ADMIN, { flag: true, reason: 'confirmed alt' })
    }
    await flag(ADMIN, { flag: true })

    expect(await note()).toEqual({
      reason: 'confirmed alt',
      previous: 'ineligible',
    })
    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: 'ineligible',
    })
  })

  it('a re-flag with no reason does not erase a reason written meanwhile', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'first' })

    whileWaitingForTheRow = async () => {
      await flag(OTHER_ADMIN, { flag: true, reason: 'the newer reason' })
    }
    await flag(ADMIN, { flag: true })

    expect(await note()).toEqual({
      reason: 'the newer reason',
      previous: 'verified',
    })
  })

  it('a direct set that waited marks the reason that is there now', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'first' })

    whileWaitingForTheRow = async () => {
      await flag(OTHER_ADMIN, { flag: true, reason: 'second' })
    }
    await setEligibility(ADMIN, 'eligible')

    expect(await note()).toEqual({ reason: 'second (outdated)' })
    expect((await targetData()).bonusEligibility).toBe('eligible')
  })
})

eachStore('identity approval', ({ note }) => {
  const approve = () => applyIdenfyApproval(TARGET)
  const paidTopUp = () => jest.mocked(runTxnFromBank).mock.calls.length > 0

  it('verifies a flagged user, pins prizes and pays the legacy top-up', async () => {
    await setTarget({ bonusEligibility: 'grandfathered' })
    await flag(ADMIN, { flag: true, reason: 'manual review' })
    jest.clearAllMocks()
    events = []

    await approve()

    expect(await targetData()).toMatchObject({
      bonusEligibility: 'verified',
      prizeEligibility: 'eligible',
      signupBonusPaid: LEGACY_VERIFIED_SIGNUP_TOP_UP,
    })
    expect(await note()).toEqual({ reason: 'manual review (outdated)' })
    expect(paidTopUp()).toBe(true)
    // Announced once committed, not before.
    expect(events).toEqual(['begin', 'commit', 'broadcast', 'broadcast'])
    expect(broadcasts()).toEqual([
      {
        id: TARGET,
        bonusEligibility: 'verified',
        prizeEligibility: 'eligible',
      },
      { id: TARGET, signupBonusPaid: LEGACY_VERIFIED_SIGNUP_TOP_UP },
    ])
  })

  it('keeps a bonus block that sits under a flag: no verification, no prizes, no payouts', async () => {
    await setTarget({
      bonusEligibility: 'ineligible',
      referredByUserId: REFERRER,
    })
    await rows(`insert into users (id, data) values ($1, '{}')`, [REFERRER])
    await flag(ADMIN, { flag: true, reason: 'superbanned, appealing' })
    jest.clearAllMocks()

    await approve()

    const data = await targetData()
    expect(data.bonusEligibility).toBe('ineligible')
    expect(data).not.toHaveProperty('prizeEligibility')
    expect(data).not.toHaveProperty('signupBonusPaid')
    expect(await note()).toEqual({
      reason: 'superbanned, appealing (outdated)',
    })
    expect(paidTopUp()).toBe(false)
    expect(payReferralBonus).not.toHaveBeenCalled()
  })

  it('keeps an account that was never eligible as it is', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })

    await approve()

    const data = await targetData()
    expect(data).toEqual({ bonusEligibility: 'ineligible' })
    expect(paidTopUp()).toBe(false)
    expect(payReferralBonus).not.toHaveBeenCalled()
  })

  it('does not verify an account whose flag an admin cleared while the approval waited', async () => {
    // Flagged over 'ineligible'. The approval has been received; before its
    // transaction gets the user row, an admin clears the flag, which restores
    // 'ineligible' and removes the note. Deciding from "flagged" as read
    // earlier, with the note as it is now, would say "flagged over nothing"
    // and verify a blocked account, with prizes and payouts.
    await setTarget({
      bonusEligibility: 'ineligible',
      referredByUserId: REFERRER,
    })
    await rows(`insert into users (id, data) values ($1, '{}')`, [REFERRER])
    await flag(ADMIN, { flag: true, reason: 'superbanned' })
    jest.clearAllMocks()

    whileWaitingForTheRow = async () => {
      await flag(OTHER_ADMIN, { flag: false })
    }
    await approve()

    const data = await targetData()
    expect(data.bonusEligibility).toBe('ineligible')
    expect(data).not.toHaveProperty('prizeEligibility')
    expect(data).not.toHaveProperty('signupBonusPaid')
    expect(paidTopUp()).toBe(false)
    expect(payReferralBonus).not.toHaveBeenCalled()
  })

  it('does not verify an account an admin blocked while the approval waited', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'checking' })
    jest.clearAllMocks()

    whileWaitingForTheRow = async () => {
      await setEligibility(OTHER_ADMIN, 'ineligible')
    }
    await approve()

    const data = await targetData()
    expect(data.bonusEligibility).toBe('ineligible')
    expect(data).not.toHaveProperty('prizeEligibility')
    expect(paidTopUp()).toBe(false)
  })

  it('decides again from fresh state when an attempt is rolled back and retried', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'checking' })
    jest.clearAllMocks()
    events = []

    // First attempt: runs to the end and is then rolled back, as on a
    // serialization failure. Before the retry an admin blocks the account.
    jest.mocked(runTransactionWithRetries).mockImplementation(async (fn) => {
      const attempt = fn as (tx: unknown) => Promise<unknown>
      failNextCommit = true
      await client.tx(attempt).catch(() => undefined)
      await setEligibility(OTHER_ADMIN, 'ineligible')
      jest.mocked(broadcastUpdatedUser).mockClear()
      events = []
      return client.tx(attempt)
    })
    await approve()

    const data = await targetData()
    expect(data.bonusEligibility).toBe('ineligible')
    expect(data).not.toHaveProperty('prizeEligibility')
    // Only the attempt that committed is announced, and it says 'ineligible'.
    expect(events).toEqual(['begin', 'commit', 'broadcast'])
    expect(broadcasts()).toEqual([
      { id: TARGET, bonusEligibility: 'ineligible' },
    ])
  })

  it('pays the legacy referral half only to an account that is not blocked', async () => {
    await rows(`insert into users (id, data) values ($1, '{}')`, [REFERRER])
    await setTarget({
      bonusEligibility: 'grandfathered',
      referredByUserId: REFERRER,
      signupBonusPaid: 1000,
    })

    await approve()

    expect(payReferralBonus).toHaveBeenCalledTimes(1)
    expect(paidTopUp()).toBe(false)
    expect((await targetData()).bonusEligibility).toBe('verified')
  })

  it('does nothing for a user that does not exist', async () => {
    await approve()
    expect(events).toEqual([])
    expect(broadcastUpdatedUser).not.toHaveBeenCalled()
  })
})

describe('reading the flag reason', () => {
  beforeAll(async () => {
    if (db) await db.close()
    await createDatabase()
    await applyMigrations()
  })

  it('gives an admin the reason', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })
    expect(await getInfo(ADMIN)).toMatchObject({
      verificationFlagReason: 'suspected alt',
    })
  })

  it('refuses everyone else, the flagged user included', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })
    await expect(getInfo(NOT_ADMIN)).rejects.toThrow(/must be an admin/)
    await expect(getInfo(TARGET)).rejects.toThrow(/must be an admin/)
  })
})

describe('after the move the user row holds nothing admin-only', () => {
  beforeAll(async () => {
    if (db) await db.close()
    await createDatabase()
    await applyMigrations()
  })

  it('through a flag, a re-flag, a direct set, an approval and a clear', async () => {
    const expectClean = async () => {
      const data = await targetData()
      for (const key of ADMIN_ONLY_USER_KEYS)
        expect(data).not.toHaveProperty(key)
      expect(JSON.stringify(data)).not.toContain('suspected alt')
    }
    await setTarget({ bonusEligibility: 'ineligible' })
    await flag(ADMIN, { flag: true, reason: 'suspected alt' })
    await expectClean()
    await flag(ADMIN, { flag: true, reason: 'suspected alt, again' })
    await expectClean()
    await setEligibility(ADMIN, 'eligible')
    await expectClean()
    await flag(ADMIN, { flag: true, reason: 'suspected alt, third' })
    await applyIdenfyApproval(TARGET)
    await expectClean()
    await flag(ADMIN, { flag: false })
    await expectClean()
  })
})

describe('a flag set before the move, acted on after it', () => {
  beforeEach(async () => {
    if (db) await db.close()
    await createDatabase()
  })

  it('clears to the state it covered', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })
    await flag(ADMIN, { flag: true, reason: 'flagged before the move' })
    expect(await targetData()).toMatchObject({
      verificationFlagReason: 'flagged before the move',
      previousBonusEligibility: 'ineligible',
    })

    await db.exec(MOVE)
    expect(await targetData()).toEqual({
      bonusEligibility: 'requires_verification',
    })
    expect(await getInfo(ADMIN)).toMatchObject({
      verificationFlagReason: 'flagged before the move',
    })

    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: 'ineligible',
    })
    expect(await targetData()).toEqual({ bonusEligibility: 'ineligible' })
    expect(await noteRow()).toBeUndefined()
  })

  it('is approved without lifting the block it covered', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })
    await oldApi.flag('flagged by the old API')

    await db.exec(MOVE)
    await applyIdenfyApproval(TARGET)

    const data = await targetData()
    expect(data.bonusEligibility).toBe('ineligible')
    expect(data).not.toHaveProperty('prizeEligibility')
    expect(await noteRow()).toEqual({
      verification_flag_reason: 'flagged by the old API (outdated)',
      previous_bonus_eligibility: null,
    })
  })
})

describe('old and new API instances serving at once (before the move)', () => {
  beforeAll(async () => {
    if (db) await db.close()
    await createDatabase()
  })

  it('an old instance clears what a new instance flagged, and the block comes back', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })
    await flag(ADMIN, { flag: true, reason: 'by the new API' })

    await oldApi.clear()

    expect(await targetData()).toEqual({ bonusEligibility: 'ineligible' })
  })

  it('an old instance re-flags with a new reason, and the snapshot survives', async () => {
    await setTarget({ bonusEligibility: 'ineligible' })
    await flag(ADMIN, { flag: true, reason: 'by the new API' })

    await oldApi.flag('by the old API')

    expect(await targetData()).toEqual({
      bonusEligibility: 'requires_verification',
      verificationFlagReason: 'by the old API',
      previousBonusEligibility: 'ineligible',
    })
    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: 'ineligible',
    })
  })

  it('a new instance clears what an old instance flagged', async () => {
    await setTarget({ bonusEligibility: 'verified' })
    await oldApi.flag('by the old API')
    expect(await getInfo(ADMIN)).toMatchObject({
      verificationFlagReason: 'by the old API',
    })

    expect(await flag(ADMIN, { flag: false })).toEqual({
      success: true,
      bonusEligibility: 'verified',
    })
    expect(await targetData()).toEqual({ bonusEligibility: 'verified' })
  })

  it('matches each old transition except a new clear of an unflagged user', async () => {
    const operations = [
      {
        name: 'flag with reason',
        old: () => oldApi.flag('review'),
        new: () => flag(ADMIN, { flag: true, reason: 'review' }),
      },
      {
        name: 'flag without reason',
        old: () => oldApi.flag(),
        new: () => flag(ADMIN, { flag: true }),
      },
      {
        name: 'clear',
        old: oldApi.clear,
        new: () => flag(ADMIN, { flag: false }),
      },
      {
        name: 'set verified',
        old: () => oldApi.setEligibility('verified'),
        new: () => setEligibility(ADMIN, 'verified'),
      },
      {
        name: 'set ineligible',
        old: () => oldApi.setEligibility('ineligible'),
        new: () => setEligibility(ADMIN, 'ineligible'),
      },
      {
        name: 'approve',
        old: oldApi.approve,
        new: () => applyIdenfyApproval(TARGET),
      },
    ]
    const starts: AnyRow[] = [
      {},
      { bonusEligibility: 'verified' },
      { bonusEligibility: 'ineligible' },
      {
        bonusEligibility: 'requires_verification',
        previousBonusEligibility: 'ineligible',
        verificationFlagReason: 'initial reason',
      },
    ]
    const replicas = ['old', 'new'] as const
    let oldSteps = 0
    let steps = 0

    // Walk each prefix once. Before the move the whole note is in this JSON.
    // Replay each step from the same stored row so an earlier no-op clear
    // cannot hide a difference on a later operation.
    const restore = (data: AnyRow) =>
      rows('update users set data = $1::jsonb where id = $2', [
        JSON.stringify(data),
        TARGET,
      ])
    const visit = async (before: AnyRow, prefix: string[]): Promise<void> => {
      for (const op of operations) {
        await restore(before)
        await op.old()
        const oldResult = await targetData()
        for (const replica of replicas) {
          await restore(before)
          await op[replica]()
          const data = await targetData()
          const path = [...prefix, replica + ' ' + op.name]
          const alreadyClear =
            replica === 'new' &&
            op.name === 'clear' &&
            before.bonusEligibility !== 'requires_verification'
          const expected = alreadyClear ? before : oldResult
          expect({ path, data }).toEqual({ path, data: expected })
          steps++
          if (replica === 'old') oldSteps++
          if (path.length < 3) await visit(data, path)
        }
      }
    }
    for (const start of starts) {
      // Approval has no legacy payout to make on these accounts.
      const initial = { ...start, signupBonusPaid: 1000 }
      await setTarget(initial)
      await visit(initial, [])
    }
    expect(steps).toBe(starts.length * (12 + 12 ** 2 + 12 ** 3))
    expect(oldSteps).toBe(steps / 2)
  })
})
