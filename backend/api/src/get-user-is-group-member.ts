import { createSupabaseDirectClient } from 'shared/supabase/init'
import { z } from 'zod'
import { authEndpoint, validate } from './helpers/endpoint'
const bodySchema = z
  .object({
    groupSlug: z.string(),
  })
  .strict()

export const getuserisgroupmember = authEndpoint(async (req, auth) => {
  const { groupSlug } = validate(bodySchema, req.body)
  if (!auth.uid) {
    return { isGroupMember: false }
  }
  const pg = createSupabaseDirectClient()
  const group = await pg.oneOrNone('select id from groups where slug = $1', [
    groupSlug,
  ])
  if (!group) return { isGroupMember: false }
  const userIsMember = await pg.one(
    `select exists(
        select * from group_members
        where group_id = $1
        and member_id= $2)`,
    [group.id, auth.uid]
  )
  return { isGroupMember: userIsMember.exists }
})
