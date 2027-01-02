import { convertUser } from 'common/supabase/users'
import { Row } from 'common/supabase/utils'
import { User } from 'common/user'
import {
  isEmptyUserAdminNote,
  UserAdminNote,
  userAdminNoteFromLegacyData,
  userAdminNoteFromRow,
} from 'common/user-admin-notes'
import { SupabaseDirectClient } from 'shared/supabase/init'

// Admin-only notes about a user (see UserAdminNote): why an admin flagged
// them, and the bonus eligibility they had before the flag.
//
// WHERE A NOTE LIVES
//
// 'legacy': two keys under users.data, exactly as the previous API code kept
//   them. This is where every note lives until the move migration
//   (2026120902_user_admin_notes.sql) has run. Old and new API instances read
//   and write the same keys during a rolling deploy.
// 'table': a row in user_admin_notes, which has row level security on, no
//   policy and no grants for the public roles. From the moment the move
//   commits, every instance uses the table and nothing writes the keys.
//
// The table existing is the switch: the migration creates it, copies every
// note in and removes the keys in one transaction. That transaction takes
// USER_ADMIN_NOTES_LOCK_KEY exclusively and every note transaction here takes
// it shared, so the move waits for note transactions in flight and none can
// straddle it: a note transaction sees the store entirely before or entirely
// after.
//
// Callers must be admin-gated (or the server acting on its own, like the
// identity verification callback): never return a note to anyone else.

// Shared by note transactions, exclusive in the move migration. The same
// number is written out in that migration.
export const USER_ADMIN_NOTES_LOCK_KEY = 721600901

const lockNoteStore = (tx: SupabaseDirectClient) =>
  tx.one(`select pg_advisory_xact_lock_shared($1)`, [USER_ADMIN_NOTES_LOCK_KEY])

export type UserAdminNoteStore = 'legacy' | 'table'

const getStore = async (db: SupabaseDirectClient) => {
  const { moved } = await db.one<{ moved: boolean }>(
    `select to_regclass('public.user_admin_notes') is not null as moved`
  )
  return (moved ? 'table' : 'legacy') as UserAdminNoteStore
}

const readTableNote = async (db: SupabaseDirectClient, userId: string) =>
  userAdminNoteFromRow(
    await db.oneOrNone<{
      verification_flag_reason: string | null
      previous_bonus_eligibility: string | null
    }>(
      `select verification_flag_reason, previous_bonus_eligibility
       from user_admin_notes where user_id = $1`,
      [userId]
    )
  )

export type LockedUserAdminNote = {
  // The user as of the lock.
  user: User
  note: UserAdminNote
  store: UserAdminNoteStore
}

// For every change to a flag or to what a flag covers. Call it first in the
// transaction that makes the change, decide from what it returns, and write
// with writeUserAdminNote in the same transaction.
//
// It locks the user row before anything else, so two changes to one user
// cannot interleave, and the user's bonusEligibility and note are read
// together under that lock: a decision is never made from an eligibility read
// at one moment and a snapshot read at another. Every note writer, and the
// move migration, lock the user row before touching a note row.
//
// Returns null when there is no such user.
export const lockUserAdminNote = async (
  tx: SupabaseDirectClient,
  userId: string
): Promise<LockedUserAdminNote | null> => {
  await lockNoteStore(tx)
  const row = await tx.oneOrNone<Row<'users'>>(
    `select * from users where id = $1 for update`,
    [userId]
  )
  if (!row) return null

  const store = await getStore(tx)
  const note =
    store === 'table'
      ? await readTableNote(tx, userId)
      : userAdminNoteFromLegacyData(row.data)
  return { user: convertUser(row), note, store }
}

// Replaces the user's whole note in the store lockUserAdminNote reported.
// Only call it with the user row locked by that function in this transaction.
export const writeUserAdminNote = async (
  tx: SupabaseDirectClient,
  userId: string,
  store: UserAdminNoteStore,
  note: UserAdminNote
) => {
  if (store === 'legacy') {
    // The same two keys the previous code set and deleted: one present for
    // each value the note has, absent otherwise.
    await tx.none(
      `update users
       set data = (data - 'verificationFlagReason' - 'previousBonusEligibility')
         || $2::jsonb
       where id = $1`,
      [userId, JSON.stringify(note)]
    )
    return
  }
  if (isEmptyUserAdminNote(note)) {
    await tx.none(`delete from user_admin_notes where user_id = $1`, [userId])
    return
  }
  await tx.none(
    `insert into user_admin_notes
       (user_id, verification_flag_reason, previous_bonus_eligibility)
     values ($1, $2, $3)
     on conflict (user_id) do update set
       verification_flag_reason = excluded.verification_flag_reason,
       previous_bonus_eligibility = excluded.previous_bonus_eligibility,
       updated_time = now()`,
    [
      userId,
      note.verificationFlagReason ?? null,
      note.previousBonusEligibility ?? null,
    ]
  )
}

// A plain read, for showing the note to an admin. Not for deciding anything
// that gets written: use lockUserAdminNote for that.
export const getUserAdminNote = async (
  pg: SupabaseDirectClient,
  userId: string
): Promise<UserAdminNote> =>
  pg.tx(async (tx) => {
    await lockNoteStore(tx)
    if ((await getStore(tx)) === 'table') return readTableNote(tx, userId)
    const row = await tx.oneOrNone<{ data: unknown }>(
      `select data from users where id = $1`,
      [userId]
    )
    return userAdminNoteFromLegacyData(row?.data)
  })
