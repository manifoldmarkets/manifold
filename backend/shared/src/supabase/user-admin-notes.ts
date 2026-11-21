import {
  isEmptyUserAdminNote,
  resolveUserAdminNote,
  UserAdminNote,
  UserAdminNoteRow,
} from 'common/user-admin-notes'
import { SupabaseDirectClient } from 'shared/supabase/init'

// Admin-only notes about a user (see UserAdminNote). The table has row level
// security on and no policy, so only the backend's direct connection reads it.
// Callers must be admin-gated (or the server acting on its own, like the
// identity verification callback): never return a note to anyone else.

export const getUserAdminNote = async (
  pg: SupabaseDirectClient,
  userId: string
): Promise<UserAdminNote> => {
  const row = await pg.oneOrNone<UserAdminNoteRow>(
    `select
       n.verification_flag_reason,
       n.previous_bonus_eligibility,
       u.data->>'verificationFlagReason' as legacy_verification_flag_reason,
       u.data->>'previousBonusEligibility' as legacy_previous_bonus_eligibility
     from users u
     left join user_admin_notes n on n.user_id = u.id
     where u.id = $1`,
    [userId]
  )
  return resolveUserAdminNote(row)
}

// Replaces the user's whole note (an empty note removes the row) and, in the
// same call, removes the legacy keys from users.data so resolveUserAdminNote
// stops falling back to them for this user. Run it in the transaction that
// changes the user's bonusEligibility, so the flag and its snapshot cannot
// disagree.
export const setUserAdminNote = async (
  tx: SupabaseDirectClient,
  userId: string,
  note: UserAdminNote
) => {
  if (isEmptyUserAdminNote(note)) {
    await tx.none(`delete from user_admin_notes where user_id = $1`, [userId])
  } else {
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
        note.verificationFlagReason || null,
        note.previousBonusEligibility ?? null,
      ]
    )
  }
  await tx.none(
    `update users
     set data = data - 'verificationFlagReason' - 'previousBonusEligibility'
     where id = $1
       and (data ? 'verificationFlagReason' or data ? 'previousBonusEligibility')`,
    [userId]
  )
}
