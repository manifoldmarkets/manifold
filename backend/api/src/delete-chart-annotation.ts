import { z } from 'zod'
import { APIError, authEndpoint, validate } from 'api/helpers/endpoint'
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
  const res = await pg.oneOrNone<{ creator_id: string; contract_id: string }>(
    `select creator_id, contract_id from chart_annotations where id = $1`,
    [id]
  )
  if (!res) throw new APIError(404, 'Chart note no longer exists.')
  if (res.creator_id !== auth.uid) await throwErrorIfNotMod(auth.uid)
  await pg.none(`delete from chart_annotations where id = $1`, [id])

  const contract = await getContractSupabase(res.contract_id)
  if (contract) {
    broadcastChartAnnotationChange(contract, { deletedId: id })
    await revalidateContractStaticProps(contract)
  }
  return { success: true, id }
})
