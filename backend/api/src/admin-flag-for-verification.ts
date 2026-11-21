import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updateUser } from 'shared/supabase/users'
import {
  getUserAdminNote,
  setUserAdminNote,
} from 'shared/supabase/user-admin-notes'
import { FieldVal } from 'shared/supabase/utils'
import { getUser, log } from 'shared/utils'
import { APIError, APIHandler } from './helpers/endpoint'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import { isAdminId } from 'common/envs/constants'
import { getAdminNoteOnFlag } from 'common/user-admin-notes'

// Dedicated admin endpoint for flipping a user into the 'requires_verification'
// bonus state — separate from admin-set-bonus-eligibility because:
//   - Flagging is a specific, audit-worthy action (suspected alt, fraud signal,
//     manual review) that deserves its own log line and a required reason
//     workflow distinct from the generic state setter.
//   - It keeps the simple eligibility setter focused on verified / grandfathered
//     / ineligible without overloading it with the flag-with-reason workflow.
//
// flag: true  → bonusEligibility = 'requires_verification', stores reason
// flag: false → clears the flag and reason, restoring the eligibility the user
//               had before the flag (unset if they had none — a default
//               account with full bonuses)
//
// The reason and the pre-flag snapshot are admin-only: they are written to
// user_admin_notes, never to the user row, which anyone can read.
//
// Important: this endpoint does not write prizeEligibility directly. Prize
// access remains on its own field when an explicit override is set; when it is
// unset, the normal fallback still derives from the user's current identity
// verification state.
export const adminFlagForVerification: APIHandler<
  'admin-flag-for-verification'
> = async (body, auth) => {
  const { userId, flag, reason } = body

  throwErrorIfNotAdmin(auth.uid)

  if (isAdminId(userId)) {
    throw new APIError(403, 'Cannot flag an admin account')
  }

  const pg = createSupabaseDirectClient()

  const user = await getUser(userId)
  if (!user) {
    throw new APIError(404, 'User not found')
  }

  // Admin-only; read here and never returned to the caller's user objects.
  const note = await getUserAdminNote(pg, userId)

  if (flag) {
    // Snapshot the prior state so clearing the flag later restores it (see
    // getAdminNoteOnFlag). The flag and its note change together.
    await pg.tx(async (tx) => {
      await setUserAdminNote(
        tx,
        userId,
        getAdminNoteOnFlag(note, user.bonusEligibility, reason)
      )
      await updateUser(tx, userId, {
        bonusEligibility: 'requires_verification',
      })
    })
    log(
      `Admin ${auth.uid} flagged user ${userId} for verification${
        reason ? ` (reason: ${reason})` : ''
      }`
    )
    return { success: true, bonusEligibility: 'requires_verification' as const }
  } else {
    // Restore the pre-flag eligibility if we stashed one; otherwise revert to
    // unset (the user had no eligibility before the flag).
    const restored = note.previousBonusEligibility
    await pg.tx(async (tx) => {
      await setUserAdminNote(tx, userId, {})
      await updateUser(tx, userId, {
        bonusEligibility: restored ?? (FieldVal.delete() as any),
      })
    })
    log(
      `Admin ${auth.uid} cleared verification flag for user ${userId}${
        restored ? ` (restored bonusEligibility: ${restored})` : ''
      }`
    )
    return { success: true, bonusEligibility: restored }
  }
}
