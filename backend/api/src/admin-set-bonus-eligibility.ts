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
import { getAdminNoteOnFlagResolved } from 'common/user-admin-notes'

export const adminSetBonusEligibility: APIHandler<
  'admin-set-bonus-eligibility'
> = async (body, auth) => {
  const { userId, bonusEligibility } = body

  throwErrorIfNotAdmin(auth.uid)

  if (isAdminId(userId)) {
    throw new APIError(403, 'Cannot modify admin account bonus eligibility')
  }

  const pg = createSupabaseDirectClient()

  const user = await getUser(userId)
  if (!user) {
    throw new APIError(404, 'User not found')
  }

  // Setting eligibility directly ends any flag, so drop its snapshot too —
  // a stale one would otherwise be restored by a later flag/unflag cycle. The
  // flag reason stays in the admin-only note, marked outdated.
  const note = await getUserAdminNote(pg, userId)

  await pg.tx(async (tx) => {
    await setUserAdminNote(tx, userId, getAdminNoteOnFlagResolved(note))
    // null clears the field entirely - back to a default account (full
    // bonuses; prize drawings still need verification). Pausing bonuses until
    // the user verifies is admin-flag-for-verification, not this.
    await updateUser(tx, userId, {
      bonusEligibility: bonusEligibility ?? (FieldVal.delete() as any),
    })
  })
  log(
    bonusEligibility === null
      ? `Admin ${auth.uid} cleared bonusEligibility for user ${userId} (back to default)`
      : `Admin ${auth.uid} set bonusEligibility to '${bonusEligibility}' for user ${userId}`
  )

  return { success: true }
}
