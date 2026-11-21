// Admin-only notes about a user (why an admin flagged them, and the bonus
// eligibility they had before the flag) used to be keys under users.data, a
// row anyone can read. They now live in user_admin_notes.
//
// The real storage SQL and both migration files run here against an in-memory
// PostgreSQL. No live database or network is used.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'
import { SupabaseDirectClient } from './init'
import { getUserAdminNote, setUserAdminNote } from './user-admin-notes'

jest.mock('./init', () => ({
  createSupabaseDirectClient: jest.fn(() => {
    throw new Error('This test must not create a network database client')
  }),
}))

jest.setTimeout(30_000)

const pgp = pgPromise()
let db: PGlite

const rows = async <T>(sql: string, params?: unknown[]) =>
  (await db.query<T>(pgp.as.format(sql, params))).rows

// pg-promise formats the placeholders as it would in production; PGlite
// executes the result.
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
}
const pg = client as unknown as SupabaseDirectClient

const migration = (name: string) =>
  readFileSync(resolve(__dirname, '../../../supabase/migrations', name), 'utf8')
const CREATE = migration('2026112101_user_admin_notes.sql')
const MOVE_LEGACY = migration('2026112102_user_admin_notes_move_legacy.sql')

const addUser = (id: string, data: Record<string, unknown>) =>
  rows(`insert into users (id, data) values ($1, $2::jsonb)`, [
    id,
    JSON.stringify(data),
  ])
const userData = async (id: string) =>
  (
    await rows<{ data: Record<string, unknown> }>(
      `select data from users where id = $1`,
      [id]
    )
  )[0].data
const noteRows = () =>
  rows<{
    user_id: string
    verification_flag_reason: string | null
    previous_bonus_eligibility: string | null
  }>(
    `select user_id, verification_flag_reason, previous_bonus_eligibility
     from user_admin_notes order by user_id`
  )
const asRole = async <T>(role: string, fn: () => Promise<T>) => {
  await db.exec(`set role ${role}`)
  try {
    return await fn()
  } finally {
    await db.exec('reset role')
  }
}

beforeAll(async () => {
  db = new PGlite()
  // The two roles the public REST API runs as.
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create table users (id text primary key, data jsonb not null);
    grant select on users to anon, authenticated;
  `)
  await db.exec(CREATE)
})

beforeEach(async () => {
  await db.exec('delete from user_admin_notes; delete from users;')
})

afterAll(async () => {
  await db.close()
})

describe('user_admin_notes table', () => {
  it('can be created again without error', async () => {
    await expect(db.exec(CREATE)).resolves.toBeDefined()
  })

  it.each(['anon', 'authenticated'])(
    'cannot be read or written by the %s role',
    async (role) => {
      await addUser('u1', {})
      await setUserAdminNote(pg, 'u1', { verificationFlagReason: 'secret' })

      await asRole(role, async () => {
        await expect(
          db.query('select * from user_admin_notes')
        ).rejects.toThrow(/permission denied/)
        await expect(
          db.query(`insert into user_admin_notes (user_id) values ('u1')`)
        ).rejects.toThrow(/permission denied/)
        await expect(
          db.query(`update user_admin_notes set verification_flag_reason = 'x'`)
        ).rejects.toThrow(/permission denied/)
        await expect(db.query('delete from user_admin_notes')).rejects.toThrow(
          /permission denied/
        )
      })
    }
  )

  it('shows no rows to those roles even if a grant is added back', async () => {
    await addUser('u1', {})
    await setUserAdminNote(pg, 'u1', { verificationFlagReason: 'secret' })
    await db.exec('grant select on user_admin_notes to anon, authenticated')
    try {
      for (const role of ['anon', 'authenticated']) {
        const visible = await asRole(role, () =>
          db.query('select * from user_admin_notes')
        )
        expect(visible.rows).toEqual([])
      }
    } finally {
      await db.exec('revoke all on user_admin_notes from anon, authenticated')
    }
  })

  it('rejects a snapshot that is not a restorable state', async () => {
    await addUser('u1', {})
    await expect(
      db.query(
        `insert into user_admin_notes (user_id, previous_bonus_eligibility)
         values ('u1', 'requires_verification')`
      )
    ).rejects.toThrow(/check constraint/)
  })
})

describe('reading and writing a note', () => {
  it('is empty for a user with nothing stored and for an unknown user', async () => {
    await addUser('u1', { bio: 'hi' })
    expect(await getUserAdminNote(pg, 'u1')).toEqual({})
    expect(await getUserAdminNote(pg, 'nobody')).toEqual({})
  })

  it('stores the note in the table and nothing on the user row', async () => {
    await addUser('u1', {
      bio: 'hi',
      bonusEligibility: 'requires_verification',
    })
    await setUserAdminNote(pg, 'u1', {
      verificationFlagReason: 'suspected alt of @other-user',
      previousBonusEligibility: 'ineligible',
    })

    expect(await getUserAdminNote(pg, 'u1')).toEqual({
      verificationFlagReason: 'suspected alt of @other-user',
      previousBonusEligibility: 'ineligible',
    })
    expect(await userData('u1')).toEqual({
      bio: 'hi',
      bonusEligibility: 'requires_verification',
    })
    // What the public REST roles can read of this user holds no trace of it.
    const visible = await asRole('anon', () =>
      db.query<{ row: string }>(`select users::text as row from users`)
    )
    expect(visible.rows[0].row).not.toContain('suspected alt')
    expect(visible.rows[0].row).not.toContain('ineligible')
  })

  it('replaces the whole note on each write', async () => {
    await addUser('u1', {})
    await setUserAdminNote(pg, 'u1', {
      verificationFlagReason: 'first',
      previousBonusEligibility: 'verified',
    })
    await setUserAdminNote(pg, 'u1', { verificationFlagReason: 'second' })
    expect(await getUserAdminNote(pg, 'u1')).toEqual({
      verificationFlagReason: 'second',
    })
    expect(await noteRows()).toHaveLength(1)
  })

  it('removes the row when the note becomes empty', async () => {
    await addUser('u1', {})
    await setUserAdminNote(pg, 'u1', { verificationFlagReason: 'first' })
    await setUserAdminNote(pg, 'u1', {})
    expect(await noteRows()).toEqual([])
    expect(await getUserAdminNote(pg, 'u1')).toEqual({})
  })

  it('falls back to the legacy keys until the note is next written', async () => {
    await addUser('u1', {
      bio: 'hi',
      bonusEligibility: 'requires_verification',
      verificationFlagReason: 'flagged before the move',
      previousBonusEligibility: 'verified',
    })
    expect(await getUserAdminNote(pg, 'u1')).toEqual({
      verificationFlagReason: 'flagged before the move',
      previousBonusEligibility: 'verified',
    })

    // Any write, even one that empties the note, removes the legacy keys and
    // leaves the rest of the user row alone.
    await setUserAdminNote(pg, 'u1', {})
    expect(await userData('u1')).toEqual({
      bio: 'hi',
      bonusEligibility: 'requires_verification',
    })
    expect(await getUserAdminNote(pg, 'u1')).toEqual({})
  })

  it('does not rewrite a user row that has no legacy keys', async () => {
    await addUser('u1', { bio: 'hi' })
    const before = await rows<{ xmin: string }>(
      `select xmin::text from users where id = 'u1'`
    )
    await setUserAdminNote(pg, 'u1', { verificationFlagReason: 'note' })
    const after = await rows<{ xmin: string }>(
      `select xmin::text from users where id = 'u1'`
    )
    expect(after).toEqual(before)
  })
})

describe('moving the legacy keys (second migration)', () => {
  it('copies each note, removes the keys, and keeps everything else', async () => {
    await addUser('flagged', {
      bio: 'hi',
      bonusEligibility: 'requires_verification',
      verificationFlagReason: 'suspected alt',
      previousBonusEligibility: 'ineligible',
    })
    await addUser('reason-only', {
      bonusEligibility: 'verified',
      verificationFlagReason: 'manual review (outdated)',
    })
    await addUser('snapshot-only', {
      bonusEligibility: 'requires_verification',
      previousBonusEligibility: 'grandfathered',
    })
    await addUser('plain', { bio: 'untouched', bonusEligibility: 'eligible' })

    await db.exec(MOVE_LEGACY)

    expect(await noteRows()).toEqual([
      {
        user_id: 'flagged',
        verification_flag_reason: 'suspected alt',
        previous_bonus_eligibility: 'ineligible',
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
    expect(await userData('flagged')).toEqual({
      bio: 'hi',
      bonusEligibility: 'requires_verification',
    })
    expect(await userData('reason-only')).toEqual({
      bonusEligibility: 'verified',
    })
    expect(await userData('snapshot-only')).toEqual({
      bonusEligibility: 'requires_verification',
    })
    expect(await userData('plain')).toEqual({
      bio: 'untouched',
      bonusEligibility: 'eligible',
    })
    const left = await rows(
      `select id from users
       where data ? 'verificationFlagReason' or data ? 'previousBonusEligibility'`
    )
    expect(left).toEqual([])
  })

  it('reads the same note before and after the move', async () => {
    await addUser('u1', {
      bonusEligibility: 'requires_verification',
      verificationFlagReason: 'suspected alt',
      previousBonusEligibility: 'ineligible',
    })
    const before = await getUserAdminNote(pg, 'u1')
    await db.exec(MOVE_LEGACY)
    expect(await getUserAdminNote(pg, 'u1')).toEqual(before)
    expect(before).toEqual({
      verificationFlagReason: 'suspected alt',
      previousBonusEligibility: 'ineligible',
    })
  })

  it('changes nothing when run again', async () => {
    await addUser('u1', {
      bio: 'hi',
      verificationFlagReason: 'suspected alt',
      previousBonusEligibility: 'verified',
    })
    await db.exec(MOVE_LEGACY)
    const notes = await noteRows()
    const data = await userData('u1')

    await db.exec(MOVE_LEGACY)
    expect(await noteRows()).toEqual(notes)
    expect(await userData('u1')).toEqual(data)
  })

  it('leaves notes written by the new code alone', async () => {
    await addUser('u1', { bonusEligibility: 'requires_verification' })
    await setUserAdminNote(pg, 'u1', {
      verificationFlagReason: 'written after the deploy',
      previousBonusEligibility: 'eligible',
    })
    await db.exec(MOVE_LEGACY)
    expect(await getUserAdminNote(pg, 'u1')).toEqual({
      verificationFlagReason: 'written after the deploy',
      previousBonusEligibility: 'eligible',
    })
  })

  it('picks up keys an old API instance wrote after the first run', async () => {
    await addUser('u1', {})
    await setUserAdminNote(pg, 'u1', {
      verificationFlagReason: 'older row',
      previousBonusEligibility: 'ineligible',
    })
    await db.exec(MOVE_LEGACY)
    // Old code clears and re-flags the user: it only knows users.data.
    await rows(`update users set data = data || $1::jsonb where id = 'u1'`, [
      JSON.stringify({ verificationFlagReason: 'newer legacy reason' }),
    ])

    await db.exec(MOVE_LEGACY)
    expect(await noteRows()).toEqual([
      {
        user_id: 'u1',
        verification_flag_reason: 'newer legacy reason',
        previous_bonus_eligibility: null,
      },
    ])
    expect(await userData('u1')).toEqual({})
  })

  it('keeps a row when the leftover legacy keys hold no value', async () => {
    await addUser('u1', {})
    await setUserAdminNote(pg, 'u1', { verificationFlagReason: 'row reason' })
    await rows(`update users set data = data || $1::jsonb where id = 'u1'`, [
      JSON.stringify({ verificationFlagReason: null }),
    ])
    // The API reads the row here too: a null is not a legacy value.
    expect(await getUserAdminNote(pg, 'u1')).toEqual({
      verificationFlagReason: 'row reason',
    })

    await db.exec(MOVE_LEGACY)
    expect(await getUserAdminNote(pg, 'u1')).toEqual({
      verificationFlagReason: 'row reason',
    })
    expect(await userData('u1')).toEqual({})
  })

  it('drops values that hold nothing usable, and still removes the keys', async () => {
    await addUser('empty-reason', { verificationFlagReason: '' })
    await addUser('bad-snapshot', {
      previousBonusEligibility: 'requires_verification',
    })
    await addUser('null-values', {
      verificationFlagReason: null,
      previousBonusEligibility: null,
    })

    await db.exec(MOVE_LEGACY)

    expect(await noteRows()).toEqual([])
    for (const id of ['empty-reason', 'bad-snapshot', 'null-values'])
      expect(await userData(id)).toEqual({})
  })
})
