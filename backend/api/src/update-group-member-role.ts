import { z } from 'zod'

import { isOfficialSportsGroupSlug } from 'common/sports'
import {
  APIError,
  authEndpoint,
  validate,
  hasModeratorSession,
  requireSessionIfStaff,
} from './helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const bodySchema = z
  .object({
    groupId: z.string(),
    memberId: z.string(),
    role: z.enum(['admin', 'member', 'moderator']),
  })
  .strict()

export const updatememberrole = authEndpoint(async (req, auth) => {
  const { groupId, memberId, role } = validate(bodySchema, req.body)

  const db = createSupabaseDirectClient()

  return db.tx(async (tx) => {
    const affectedMember = await tx.oneOrNone(
      'select * from group_members where member_id = $1 and group_id = $2',
      [memberId, groupId]
    )

    const group = await tx.oneOrNone('select * from groups where id = $1', [
      groupId,
    ])

    const requesterUser = await tx.oneOrNone(
      `select data from users where id = $1`,
      [auth.uid]
    )

    if (!group) throw new APIError(404, 'Group cannot be found')
    if (!affectedMember)
      throw new APIError(404, 'Member cannot be found in group')
    if (!requesterUser) throw new APIError(401, 'Your account was not found')

    if (!hasModeratorSession(auth)) {
      const requesterMembership = await tx.oneOrNone(
        'select role from group_members where member_id = $1 and group_id = $2',
        [auth.uid, groupId]
      )
      const requesterRole = requesterMembership?.role

      if (
        requesterRole !== 'admin' &&
        (!requesterRole || auth.uid !== affectedMember.member_id)
      ) {
        throw new APIError(403, 'User does not have permission to change roles')
      }

      if (auth.uid === affectedMember.member_id && role !== 'member')
        throw new APIError(403, 'You can only change your role to a lower role')
    }

    // An official sports topic is made by a sports job or a signed-in admin,
    // never with an API key. An admin or mod sets who runs it from a session.
    if (isOfficialSportsGroupSlug(group.slug))
      requireSessionIfStaff(auth, 'change an official sports topic')

    const ret = await tx.one(
      `update group_members
       set role = $1 where member_id = $2 and group_id = $3
       returning *`,
      [role, memberId, groupId]
    )

    return { status: 'success', member: ret }
  })
})
