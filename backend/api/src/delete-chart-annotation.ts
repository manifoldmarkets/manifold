import { z } from 'zod'
import {
  authEndpoint,
  validate,
  requireSignedInSession,
} from 'api/helpers/endpoint'
import { throwErrorIfNotMod } from 'shared/helpers/auth'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const bodySchema = z
  .object({
    id: z.number(),
  })
  .strict()

export const deletechartannotation = authEndpoint(async (req, auth) => {
  const { id } = validate(bodySchema, req.body)

  const pg = createSupabaseDirectClient()
  const res = await pg.one<{
    creator_id: string
    contract_creator_id: string | null
  }>(
    `select a.creator_id, c.creator_id as contract_creator_id
     from chart_annotations a
     left join contracts c on c.id = a.contract_id
     where a.id = $1`,
    [id]
  )
  if (res.creator_id !== auth.uid) {
    throwErrorIfNotMod(auth.uid)
    requireSignedInSession(auth, "delete someone else's chart annotation")
  }
  // Only a mod's session can annotate someone else's market
  // (create-chart-annotation.ts), so taking that note down takes one too.
  if (res.contract_creator_id !== auth.uid)
    requireSignedInSession(auth, "change someone else's market chart")
  await pg.none(`delete from chart_annotations where id = $1`, [id])

  return { success: true, id }
})
