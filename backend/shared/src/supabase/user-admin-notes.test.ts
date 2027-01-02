// Admin-only notes about a user (why an admin flagged them, and the bonus
// eligibility they had before the flag) are two keys under users.data, a row
// anyone can read. The move migration puts them in user_admin_notes.
//
// Until the move has run, the note store here reads and writes those keys
// exactly as the previous API code does, so old and new instances can serve
// side by side. From the move on it uses the table only.
//
// The real storage SQL and both migration files run here against in-memory
// PostgreSQL databases. No live database or network is used. One connection
// cannot show two transactions blocking each other, so what is checked about
// locking is that the locks are taken, and in which order.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'
import { SupabaseDirectClient } from './init'
import {
  getUserAdminNote,
  lockUserAdminNote,
  USER_ADMIN_NOTES_LOCK_KEY,
  writeUserAdminNote,
} from './user-admin-notes'

jest.mock('./init', () => ({
  createSupabaseDirectClient: jest.fn(() => {
    throw new Error('This test must not create a network database client')
  }),
}))

jest.setTimeout(60_000)

const pgp = pgPromise()

const migrations = resolve(__dirname, '../../../supabase/migrations')
const moveFile = '2026120902_user_admin_notes.sql'
const constraintsFile = '2026120903_user_admin_note_constraints.sql'
const MOVE = readFileSync(resolve(migrations, moveFile), 'utf8')
const CONSTRAINTS = readFileSync(resolve(migrations, constraintsFile), 'utf8')

type AnyRow = Record<string, unknown>

// A database as it is before the move: users, the two roles the public REST
// API runs as, and Supabase's default of granting every new table in public
// to those roles.
const newDatabase = async () => {
  const db = new PGlite()
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    alter default privileges in schema public
      grant all on tables to anon, authenticated;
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

  const statements: string[] = []
  const rows = async <T = AnyRow>(sql: string, params?: unknown) => {
    const formatted = pgp.as.format(sql, params)
    statements.push(formatted.replace(/\s+/g, ' ').trim())
    return (await db.query<T>(formatted)).rows
  }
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
  }
  const inTransaction = async <T>(fn: () => Promise<T>) => {
    await rows('begin')
    try {
      const result = await fn()
      await rows('commit')
      return result
    } catch (e) {
      await rows('rollback')
      throw e
    }
  }
  const pg = {
    ...client,
    tx: <T>(fn: (tx: typeof client) => Promise<T>) =>
      inTransaction(() => fn(client)),
  } as unknown as SupabaseDirectClient

  return {
    db,
    pg,
    rows,
    statements,
    inTransaction,
    addUser: (id: string, data: AnyRow) =>
      db.query(`insert into users (id, data) values ($1, $2)`, [
        id,
        JSON.stringify(data),
      ]),
    userData: async (id: string) =>
      (
        await db.query<{ data: AnyRow }>(
          `select data from users where id = $1`,
          [id]
        )
      ).rows[0].data,
    noteRows: async () =>
      (
        await db.query<{
          user_id: string
          verification_flag_reason: string | null
          previous_bonus_eligibility: string | null
        }>(
          `select user_id, verification_flag_reason, previous_bonus_eligibility
           from user_admin_notes order by user_id`
        )
      ).rows,
    asRole: async <T>(role: string, fn: () => Promise<T>) => {
      await db.exec(`set role ${role}`)
      try {
        return await fn()
      } finally {
        await db.exec('reset role')
      }
    },
    // What a lock, read and write in one transaction leaves behind.
    lockAndWrite: (
      userId: string,
      note: Parameters<typeof writeUserAdminNote>[3]
    ) =>
      inTransaction(async () => {
        const locked = await lockUserAdminNote(pg, userId)
        if (!locked) throw new Error('no such user')
        await writeUserAdminNote(pg, userId, locked.store, note)
        return locked
      }),
    lockAndRead: (userId: string) =>
      inTransaction(() => lockUserAdminNote(pg, userId)),
  }
}
type Database = Awaited<ReturnType<typeof newDatabase>>

const open: Database[] = []
const fresh = async () => {
  const database = await newDatabase()
  open.push(database)
  return database
}
afterAll(async () => {
  for (const database of open) await database.db.close()
})

const FLAGGED = {
  bio: 'hi',
  bonusEligibility: 'requires_verification',
  verificationFlagReason: 'suspected alt',
  previousBonusEligibility: 'ineligible',
}

describe('before the move: the note is the two keys under users.data', () => {
  let d: Database
  beforeAll(async () => {
    d = await fresh()
  })
  beforeEach(async () => {
    await d.db.exec('delete from users')
  })

  it('reads the user and their note together, from the user row', async () => {
    await d.addUser('u1', FLAGGED)
    const locked = await d.lockAndRead('u1')
    expect(locked?.store).toBe('legacy')
    expect(locked?.user.id).toBe('u1')
    expect(locked?.user.bonusEligibility).toBe('requires_verification')
    expect(locked?.note).toEqual({
      verificationFlagReason: 'suspected alt',
      previousBonusEligibility: 'ineligible',
    })
    // The user object it hands back is the public one.
    expect(locked?.user).not.toHaveProperty('verificationFlagReason')
    expect(locked?.user).not.toHaveProperty('previousBonusEligibility')
  })

  it('finds no user and no note for an unknown id', async () => {
    expect(await d.lockAndRead('nobody')).toBeNull()
    expect(await getUserAdminNote(d.pg, 'nobody')).toEqual({})
  })

  it('writes the two keys the way the previous code leaves them', async () => {
    await d.addUser('u1', { bio: 'hi', bonusEligibility: 'verified' })

    await d.lockAndWrite('u1', {
      verificationFlagReason: 'manual review',
      previousBonusEligibility: 'verified',
    })
    expect(await d.userData('u1')).toEqual({
      bio: 'hi',
      bonusEligibility: 'verified',
      verificationFlagReason: 'manual review',
      previousBonusEligibility: 'verified',
    })

    // A value the note no longer has is a key that is gone, not a null.
    await d.lockAndWrite('u1', { verificationFlagReason: 'manual review' })
    expect(await d.userData('u1')).toEqual({
      bio: 'hi',
      bonusEligibility: 'verified',
      verificationFlagReason: 'manual review',
    })

    await d.lockAndWrite('u1', {})
    expect(await d.userData('u1')).toEqual({
      bio: 'hi',
      bonusEligibility: 'verified',
    })
  })

  it('keeps an empty reason', async () => {
    await d.addUser('u1', {})
    await d.lockAndWrite('u1', { verificationFlagReason: '' })
    expect(await d.userData('u1')).toEqual({ verificationFlagReason: '' })
    expect(await getUserAdminNote(d.pg, 'u1')).toEqual({
      verificationFlagReason: '',
    })
  })

  it('sees what an old instance wrote, and an old instance sees what it wrote', async () => {
    await d.addUser('u1', { bonusEligibility: 'ineligible' })
    // Old code flags: one update of the user row.
    await d.db.query(`update users set data = data || $1 where id = 'u1'`, [
      JSON.stringify({
        bonusEligibility: 'requires_verification',
        verificationFlagReason: 'old instance',
        previousBonusEligibility: 'ineligible',
      }),
    ])
    expect((await d.lockAndRead('u1'))?.note).toEqual({
      verificationFlagReason: 'old instance',
      previousBonusEligibility: 'ineligible',
    })

    // New code re-flags with a new reason. Old code reads the row afterwards.
    await d.lockAndWrite('u1', {
      verificationFlagReason: 'new instance',
      previousBonusEligibility: 'ineligible',
    })
    const data = await d.userData('u1')
    expect(data.verificationFlagReason).toBe('new instance')
    expect(data.previousBonusEligibility).toBe('ineligible')
  })

  it('takes the shared lock, then the user row, before it reads the note', async () => {
    await d.addUser('u1', FLAGGED)
    d.statements.length = 0
    await d.inTransaction(async () => {
      await lockUserAdminNote(d.pg, 'u1')

      expect(d.statements[1]).toBe(
        `select pg_advisory_xact_lock_shared(${USER_ADMIN_NOTES_LOCK_KEY})`
      )
      expect(d.statements[2]).toBe(
        `select * from users where id = 'u1' for update`
      )
      // Both are held until the transaction ends.
      const advisory = await d.db.query<{ mode: string }>(
        `select mode from pg_locks
         where locktype = 'advisory' and objid = $1 and granted`,
        [USER_ADMIN_NOTES_LOCK_KEY]
      )
      expect(advisory.rows).toEqual([{ mode: 'ShareLock' }])
      const row = await d.db.query<{ locked: boolean }>(
        `select xmax::text <> '0' as locked from users where id = 'u1'`
      )
      expect(row.rows[0].locked).toBe(true)
    })
    const after = await d.db.query(
      `select 1 from pg_locks where locktype = 'advisory'`
    )
    expect(after.rows).toEqual([])
  })

  it('holds the shared lock from store selection through the admin read', async () => {
    await d.addUser('u1', FLAGGED)
    d.statements.length = 0
    expect(await getUserAdminNote(d.pg, 'u1')).toEqual({
      verificationFlagReason: 'suspected alt',
      previousBonusEligibility: 'ineligible',
    })
    expect(d.statements).toEqual([
      'begin',
      `select pg_advisory_xact_lock_shared(${USER_ADMIN_NOTES_LOCK_KEY})`,
      "select to_regclass('public.user_admin_notes') is not null as moved",
      "select data from users where id = 'u1'",
      'commit',
    ])
  })
})

describe('the move', () => {
  it('uses distinct migration versions for the move and its constraints', () => {
    const files = readdirSync(migrations)
    for (const name of [moveFile, constraintsFile]) {
      const version = name.split('_')[0]
      expect(files.filter((file) => file.startsWith(version + '_'))).toEqual([
        name,
      ])
    }
  })

  it('is locked out of every note transaction by the same key', () => {
    expect(MOVE).toContain(
      `pg_advisory_xact_lock(${USER_ADMIN_NOTES_LOCK_KEY})`
    )
  })

  it('leaves the public roles no privilege on the table', async () => {
    const d = await fresh()
    await d.db.exec(MOVE)

    // The fixture grants every new table to these roles, as Supabase does:
    // a table created without the revoke is wide open to them.
    await d.db.exec('create table probe (id int)')
    const privileges = await d.db.query<{
      role: string
      privilege: string
      on_notes: boolean
      on_probe: boolean
    }>(
      `select r as role, p as privilege,
         has_table_privilege(r, 'user_admin_notes', p) as on_notes,
         has_table_privilege(r, 'probe', p) as on_probe
       from unnest(array['anon', 'authenticated']) r,
            unnest(array['select', 'insert', 'update', 'delete']) p`
    )
    expect(privileges.rows).toHaveLength(8)
    for (const row of privileges.rows) {
      expect(row.on_probe).toBe(true)
      expect(row.on_notes).toBe(false)
    }

    await d.addUser('u1', {})
    await d.lockAndWrite('u1', { verificationFlagReason: 'secret' })
    for (const role of ['anon', 'authenticated'])
      await d.asRole(role, async () => {
        await expect(
          d.db.query('select * from user_admin_notes')
        ).rejects.toThrow(/permission denied/)
      })
  })

  it('shows those roles no rows even if a grant is added back', async () => {
    const d = await fresh()
    await d.db.exec(MOVE)
    await d.addUser('u1', {})
    await d.lockAndWrite('u1', { verificationFlagReason: 'secret' })
    await d.db.exec('grant select on user_admin_notes to anon, authenticated')
    for (const role of ['anon', 'authenticated']) {
      const visible = await d.asRole(role, () =>
        d.db.query('select * from user_admin_notes')
      )
      expect(visible.rows).toEqual([])
    }
  })

  it('copies every value as it is stored, and removes the keys', async () => {
    const d = await fresh()
    await d.addUser('flagged', FLAGGED)
    await d.addUser('reason-only', {
      bonusEligibility: 'verified',
      verificationFlagReason: 'manual review (outdated)',
    })
    await d.addUser('snapshot-only', {
      bonusEligibility: 'requires_verification',
      previousBonusEligibility: 'grandfathered',
    })
    await d.addUser('empty-reason', {
      bonusEligibility: 'requires_verification',
      verificationFlagReason: '',
      previousBonusEligibility: 'verified',
    })
    await d.addUser('only-empty-reason', { verificationFlagReason: '' })
    await d.addUser('odd-snapshot', {
      bonusEligibility: 'requires_verification',
      previousBonusEligibility: 'requires_verification',
    })
    await d.addUser('null-values', {
      bio: 'kept',
      verificationFlagReason: null,
      previousBonusEligibility: null,
    })
    await d.addUser('plain', { bio: 'untouched', bonusEligibility: 'eligible' })

    // What the API reads for each user before the move...
    const ids = [
      'flagged',
      'reason-only',
      'snapshot-only',
      'empty-reason',
      'only-empty-reason',
      'odd-snapshot',
      'null-values',
      'plain',
    ]
    const before: Record<string, unknown> = {}
    for (const id of ids) before[id] = (await d.lockAndRead(id))?.note

    await d.db.exec(MOVE)

    expect(await d.noteRows()).toEqual([
      {
        user_id: 'empty-reason',
        verification_flag_reason: '',
        previous_bonus_eligibility: 'verified',
      },
      {
        user_id: 'flagged',
        verification_flag_reason: 'suspected alt',
        previous_bonus_eligibility: 'ineligible',
      },
      {
        user_id: 'odd-snapshot',
        verification_flag_reason: null,
        previous_bonus_eligibility: 'requires_verification',
      },
      {
        user_id: 'only-empty-reason',
        verification_flag_reason: '',
        previous_bonus_eligibility: null,
      },
      {
        user_id: 'reason-only',
        verification_flag_reason: 'manual review (outdated)',
        previous_bonus_eligibility: null,
      },
      {
        user_id: 'snapshot-only',
        verification_flag_reason: null,
        previous_bonus_eligibility: 'grandfathered',
      },
    ])

    // ...is what it reads after, now from the table.
    for (const id of ids) {
      const locked = await d.lockAndRead(id)
      expect(locked?.store).toBe('table')
      expect(locked?.note).toEqual(before[id])
      expect(await getUserAdminNote(d.pg, id)).toEqual(before[id])
    }

    expect(await d.userData('flagged')).toEqual({
      bio: 'hi',
      bonusEligibility: 'requires_verification',
    })
    expect(await d.userData('null-values')).toEqual({ bio: 'kept' })
    expect(await d.userData('plain')).toEqual({
      bio: 'untouched',
      bonusEligibility: 'eligible',
    })
    const left = await d.rows(
      `select id from users
       where data ? 'verificationFlagReason' or data ? 'previousBonusEligibility'`
    )
    expect(left).toEqual([])
  })

  it('changes nothing when run again', async () => {
    const d = await fresh()
    await d.addUser('u1', FLAGGED)
    await d.db.exec(MOVE)
    const notes = await d.noteRows()
    const data = await d.userData('u1')

    await d.db.exec(MOVE)
    expect(await d.noteRows()).toEqual(notes)
    expect(await d.userData('u1')).toEqual(data)
  })

  it('moves keys that came back for a user who has no row', async () => {
    const d = await fresh()
    await d.addUser('u1', {})
    await d.db.exec(MOVE)
    // An old instance, still serving after the move, flags the user.
    await d.db.query(`update users set data = data || $1 where id = 'u1'`, [
      JSON.stringify({ verificationFlagReason: 'written by old code' }),
    ])

    await d.db.exec(MOVE)
    expect(await d.noteRows()).toEqual([
      {
        user_id: 'u1',
        verification_flag_reason: 'written by old code',
        previous_bonus_eligibility: null,
      },
    ])
    expect(await d.userData('u1')).toEqual({})
  })

  it('stops, changing nothing, when keys came back for a user who has a row', async () => {
    const d = await fresh()
    await d.addUser('u1', {})
    await d.addUser('u2', {})
    await d.db.exec(MOVE)
    await d.lockAndWrite('u1', {
      verificationFlagReason: 'written by new code',
      previousBonusEligibility: 'ineligible',
    })
    const legacy = { verificationFlagReason: 'written by old code' }
    for (const id of ['u1', 'u2'])
      await d.db.query(`update users set data = data || $1 where id = $2`, [
        JSON.stringify(legacy),
        id,
      ])

    // It cannot know which of the two is current for u1, so it must not pick:
    // overwriting the row would lose the 'ineligible' snapshot.
    await expect(d.db.exec(MOVE)).rejects.toThrow(
      /note keys under users\.data.*: u1\./
    )
    await d.db.exec('rollback')

    expect(await d.noteRows()).toEqual([
      {
        user_id: 'u1',
        verification_flag_reason: 'written by new code',
        previous_bonus_eligibility: 'ineligible',
      },
    ])
    // Not even u2, which has no row, was moved: all or nothing.
    expect(await d.userData('u1')).toEqual(legacy)
    expect(await d.userData('u2')).toEqual(legacy)
  })
})

describe('after the move: the note is a row in user_admin_notes', () => {
  let d: Database
  beforeAll(async () => {
    d = await fresh()
    await d.db.exec(MOVE)
  })
  beforeEach(async () => {
    await d.db.exec('delete from user_admin_notes; delete from users;')
  })

  it('stores the note in the table and nothing on the user row', async () => {
    await d.addUser('u1', {
      bio: 'hi',
      bonusEligibility: 'requires_verification',
    })
    const locked = await d.lockAndWrite('u1', {
      verificationFlagReason: 'suspected alt of @other-user',
      previousBonusEligibility: 'ineligible',
    })
    expect(locked.store).toBe('table')

    expect((await d.lockAndRead('u1'))?.note).toEqual({
      verificationFlagReason: 'suspected alt of @other-user',
      previousBonusEligibility: 'ineligible',
    })
    expect(await d.userData('u1')).toEqual({
      bio: 'hi',
      bonusEligibility: 'requires_verification',
    })
    // What the public REST roles can read of this user holds no trace of it.
    await d.db.exec('grant select on users to anon')
    const visible = await d.asRole('anon', () =>
      d.db.query<{ row: string }>(`select users::text as row from users`)
    )
    expect(visible.rows[0].row).not.toContain('suspected alt')
    expect(visible.rows[0].row).not.toContain('ineligible')
  })

  it('replaces the whole note on each write', async () => {
    await d.addUser('u1', {})
    await d.lockAndWrite('u1', {
      verificationFlagReason: 'first',
      previousBonusEligibility: 'verified',
    })
    await d.lockAndWrite('u1', { verificationFlagReason: 'second' })
    expect(await getUserAdminNote(d.pg, 'u1')).toEqual({
      verificationFlagReason: 'second',
    })
    expect(await d.noteRows()).toHaveLength(1)
  })

  it('removes the row when the note becomes empty, and keeps one for an empty reason', async () => {
    await d.addUser('u1', {})
    await d.lockAndWrite('u1', { verificationFlagReason: '' })
    expect(await d.noteRows()).toEqual([
      {
        user_id: 'u1',
        verification_flag_reason: '',
        previous_bonus_eligibility: null,
      },
    ])
    await d.lockAndWrite('u1', {})
    expect(await d.noteRows()).toEqual([])
    expect(await getUserAdminNote(d.pg, 'u1')).toEqual({})
  })

  it('stores a snapshot that is not a known state rather than refusing it', async () => {
    await d.addUser('u1', {})
    await d.lockAndWrite('u1', { previousBonusEligibility: 'something-else' })
    expect(await getUserAdminNote(d.pg, 'u1')).toEqual({
      previousBonusEligibility: 'something-else',
    })
  })

  it('locks the user row before it touches the note row, as the move does', async () => {
    await d.addUser('u1', {})
    d.statements.length = 0
    await d.lockAndWrite('u1', { verificationFlagReason: 'x' })
    const order = d.statements.map((s) =>
      s.includes('pg_advisory_xact_lock_shared')
        ? 'shared lock'
        : s.includes('from users') && s.includes('for update')
        ? 'user row lock'
        : s.includes('user_admin_notes') && s.startsWith('select to_regclass')
        ? 'which store'
        : s.includes('user_admin_notes')
        ? 'note row'
        : s
    )
    expect(order).toEqual([
      'begin',
      'shared lock',
      'user row lock',
      'which store',
      'note row',
      'note row',
      'commit',
    ])
  })
})

describe('constraints after the move', () => {
  it('rejects any write that would put a note key back under users.data', async () => {
    const d = await fresh()
    await d.addUser('u1', { bio: 'hi' })
    await d.db.exec(MOVE)
    await d.db.exec(CONSTRAINTS)

    for (const key of ['verificationFlagReason', 'previousBonusEligibility']) {
      await expect(
        d.db.query(`update users set data = data || $1 where id = 'u1'`, [
          JSON.stringify({ [key]: 'x' }),
        ])
      ).rejects.toThrow(/users_no_admin_note_keys/)
      await expect(d.addUser(`new-${key}`, { [key]: 'x' })).rejects.toThrow(
        /users_no_admin_note_keys/
      )
    }
    // Everything else about a user still updates.
    await d.db.query(
      `update users set data = data || '{"bio":"new"}' where id = 'u1'`
    )
    expect(await d.userData('u1')).toEqual({ bio: 'new' })
  })

  it('adds and validates the foreign key after the move and preserves it on rerun', async () => {
    const d = await fresh()
    await d.addUser('u1', FLAGGED)
    await d.db.exec(MOVE)
    const foreignKeys = () =>
      d.rows(`select oid, conname, convalidated from pg_constraint
              where conrelid = 'public.user_admin_notes'::regclass and contype = 'f'`)
    expect(await foreignKeys()).toEqual([])
    await d.db.exec(MOVE)
    expect(await foreignKeys()).toEqual([])

    const notes = await d.noteRows()
    const data = await d.userData('u1')
    await d.db.exec(CONSTRAINTS)
    const keys = await foreignKeys()
    expect(keys).toEqual([
      {
        oid: expect.anything(),
        conname: 'user_admin_notes_user_id_fkey',
        convalidated: true,
      },
    ])
    await d.db.exec(CONSTRAINTS)
    expect(await foreignKeys()).toEqual(keys)
    expect(await d.noteRows()).toEqual(notes)
    expect(await d.userData('u1')).toEqual(data)
    await d.db.query('delete from users where id = $1', ['u1'])
    expect(await d.noteRows()).toEqual([])
  })

  it('fails to validate while a row still carries a key', async () => {
    const d = await fresh()
    await d.db.exec(MOVE)
    await d.addUser('u1', { verificationFlagReason: 'left behind' })
    await expect(d.db.exec(CONSTRAINTS)).rejects.toThrow(
      /users_no_admin_note_keys/
    )
  })
})
