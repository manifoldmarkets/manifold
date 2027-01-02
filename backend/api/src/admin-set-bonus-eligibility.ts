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
import { getAdminNoteOnFlagResolved } from 'common/user-admin-notes'

export const adminSetBonusEligibility: APIHandler<
  'admin-set-bonus-eligibility'
> = async (body, auth) => {
  const { userId, bonusEligibility } = body

  throwErrorIfNotAdmin(auth.uid)
  requireSignedInSession(auth, 'change bonus eligibility')

  if (isAdminId(userId)) {
    throw new APIError(403, 'Cannot modify admin account bonus eligibility')
  }

  const pg = createSupabaseDirectClient()

  const userUpdate = await pg.tx(async (tx) => {
    // Under the user-row lock, so this cannot interleave with a flag or a
    // clear on the same user.
    const locked = await lockUserAdminNote(tx, userId)
    if (!locked) throw new APIError(404, 'User not found')

    // Setting eligibility directly ends any flag, so drop its snapshot too —
    // a stale one would otherwise be restored by a later flag/unflag cycle.
    // The flag reason stays in the admin note, marked outdated.
    await writeUserAdminNote(
      tx,
      userId,
      locked.store,
      getAdminNoteOnFlagResolved(locked.note)
    )
    // null clears the field entirely - back to a default account (full
    // bonuses; prize drawings still need verification). Pausing bonuses until
    // the user verifies is admin-flag-for-verification, not this.
    return await updateUser(
      tx,
      userId,
      { bonusEligibility: bonusEligibility ?? FieldVal.delete() },
      { broadcast: false }
    )
  })
  // Only once the change has committed.
  broadcastUpdatedUser(userUpdate)

  log(
    bonusEligibility === null
      ? `Admin ${auth.uid} cleared bonusEligibility for user ${userId} (back to default)`
      : `Admin ${auth.uid} set bonusEligibility to '${bonusEligibility}' for user ${userId}`
  )

  return { success: true }
}
