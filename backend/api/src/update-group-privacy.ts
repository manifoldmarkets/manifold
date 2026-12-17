import { z } from 'zod'
import { isAdminId } from 'common/envs/constants'
import { isOfficialSportsGroupSlug } from 'common/sports'
import {
  APIError,
  authEndpoint,
  validate,
  requireSessionIfStaff,
  requireSignedInSession,
} from './helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const bodySchema = z
  .object({
    groupId: z.string(),
    privacy: z.enum(['public', 'curated']),
  })
  .strict()

export const updategroupprivacy = authEndpoint(async (req, auth) => {
  const { groupId, privacy } = validate(bodySchema, req.body)

  const pg = createSupabaseDirectClient()

  const requester = await pg.oneOrNone(
    `select * from group_members where member_id = $1 and group_id = $2`,
    [auth.uid, groupId]
  )

  const group = await pg.oneOrNone(`select * from groups where id = $1`, [
    groupId,
  ])

  if (!group) throw new APIError(404, 'Group cannot be found')

  if (requester?.role !== 'admin') {
    if (!isAdminId(auth.uid))
      throw new APIError(
        403,
        'You do not have permission to change group privacy'
      )
    requireSignedInSession(auth, 'override group privacy')
  }

  // An official sports topic is made by a sports job or a signed-in admin,
  // never with an API key. An admin or mod changes it from a session too.
  if (isOfficialSportsGroupSlug(group.slug))
    requireSessionIfStaff(auth, 'change an official sports topic')

  if (privacy == group.privacy_status) {
    throw new APIError(403, 'Group privacy is already set to this!')
  }

  await pg.none(`update groups set privacy_status = $1 where id = $2`, [
    privacy,
    group.id,
  ])

  return { status: 'success', message: 'Group privacy updated' }
})
