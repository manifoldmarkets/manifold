import { z } from 'zod'
import {
  APIError,
  authEndpoint,
  validate,
  requireSessionIfStaff,
  requireSignedInSession,
} from 'api/helpers/endpoint'
import { throwErrorIfNotMod } from 'shared/helpers/auth'
import { broadcastChartAnnotationChange } from 'shared/websockets/helpers'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  getContractSupabase,
  revalidateContractStaticProps,
} from 'shared/utils'

const bodySchema = z
  .object({
    id: z.number().int().positive().safe(),
  })
  .strict()

export const deletechartannotation = authEndpoint(async (req, auth) => {
  const { id } = validate(bodySchema, req.body)

  const pg = createSupabaseDirectClient()
  const res = await pg.oneOrNone<{
    creator_id: string
    contract_id: string
    contract_creator_id: string | null
  }>(
    `select a.creator_id, a.contract_id, c.creator_id as contract_creator_id
     from chart_annotations a
     left join contracts c on c.id = a.contract_id
     where a.id = $1`,
    [id]
  )
  if (!res) throw new APIError(404, 'Chart note no longer exists.')
  if (res.creator_id !== auth.uid) {
    await throwErrorIfNotMod(auth.uid)
    requireSignedInSession(auth, "delete someone else's chart annotation")
  }
  // Only a mod's session can annotate someone else's market
  // (chart-annotation-author.ts), so a mod takes that note down from one too.
  if (res.contract_creator_id !== auth.uid)
    requireSessionIfStaff(auth, "change someone else's market chart")
  await pg.none(`delete from chart_annotations where id = $1`, [id])

  const contract = await getContractSupabase(res.contract_id)
  if (contract) {
    broadcastChartAnnotationChange(contract, { deletedId: id })
    await revalidateContractStaticProps(contract)
  }
  return { success: true, id }
})
