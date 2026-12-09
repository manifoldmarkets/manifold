import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updateUser } from 'shared/supabase/users'
import {
  lockUserAdminNote,
  writeUserAdminNote,
} from 'shared/supabase/user-admin-notes'
import { FieldVal } from 'shared/supabase/utils'
import { log } from 'shared/utils'
import { broadcastUpdatedUser } from 'shared/websockets/helpers'
import {
  APIError,
  APIHandler,
  requireSignedInSession,
} from './helpers/endpoint'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import { isAdminId } from 'common/envs/constants'
import {
  getAdminNoteOnFlag,
  getRestorableSnapshot,
  hasUnrestorableSnapshot,
} from 'common/user-admin-notes'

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
//               account with full bonuses). If already clear, nothing changes.
//
// The reason and the pre-flag snapshot are the user's admin note (see
// shared/supabase/user-admin-notes.ts for where it is stored). The user's
// current state and note are read under the user-row lock, in the transaction
// that writes the result, so two admins acting on one user cannot overwrite
// each other's snapshot or reason: the second to take the lock decides from
// what the first one wrote.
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
  requireSignedInSession(auth, 'change verification flags')

  if (isAdminId(userId)) {
    throw new APIError(403, 'Cannot flag an admin account')
  }

  const pg = createSupabaseDirectClient()

  const { userUpdate, restored } = await pg.tx(async (tx) => {
    const locked = await lockUserAdminNote(tx, userId)
    if (!locked) throw new APIError(404, 'User not found')
    const { user, note, store } = locked

    if (flag) {
      // Snapshot the prior state so clearing the flag later restores it (see
      // getAdminNoteOnFlag).
      await writeUserAdminNote(
        tx,
        userId,
        store,
        getAdminNoteOnFlag(note, user.bonusEligibility, reason)
      )
      const userUpdate = await updateUser(
        tx,
        userId,
        { bonusEligibility: 'requires_verification' },
        { broadcast: false }
      )
      return { userUpdate, restored: undefined }
    }

    if (user.bonusEligibility !== 'requires_verification') {
      return { userUpdate: null, restored: user.bonusEligibility }
    }

    // A snapshot that is not a state we can restore must not be read as "no
    // snapshot": that would hand the user full default bonuses. Nothing is
    // changed; the admin sets the state they want directly.
    if (hasUnrestorableSnapshot(note)) {
      throw new APIError(
        409,
        'The state saved when this user was flagged is not one that can be restored. Set their bonus eligibility directly instead.'
      )
    }
    // Restore the pre-flag eligibility if we stashed one; otherwise revert to
    // unset (the user had no eligibility before the flag).
    const restored = getRestorableSnapshot(note)
    await writeUserAdminNote(tx, userId, store, {})
    const userUpdate = await updateUser(
      tx,
      userId,
      { bonusEligibility: restored ?? FieldVal.delete() },
      { broadcast: false }
    )
    return { userUpdate, restored }
  })
  if (!userUpdate) {
    log(
      `Admin ${auth.uid} found verification flag already clear for user ${userId}`
    )
    return { success: true, bonusEligibility: restored }
  }
  // Only once the change has committed.
  broadcastUpdatedUser(userUpdate)

  if (flag) {
    log(
      `Admin ${auth.uid} flagged user ${userId} for verification${
        reason ? ` (reason: ${reason})` : ''
      }`
    )
    return { success: true, bonusEligibility: 'requires_verification' as const }
  }
  log(
    `Admin ${auth.uid} cleared verification flag for user ${userId}${
      restored ? ` (restored bonusEligibility: ${restored})` : ''
    }`
  )
  return { success: true, bonusEligibility: restored }
}
