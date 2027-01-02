import { z } from 'zod'
import { APIError, authEndpoint, validate } from 'api/helpers/endpoint'
import {
  chartStart,
  getChartAnnotationAuthor,
} from 'api/helpers/chart-annotation-author'
import { MAX_ANSWER_LENGTH } from 'common/answer'
import type { ChartAnnotation } from 'common/supabase/chart-annotations'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { log, revalidateContractStaticProps } from 'shared/utils'
import { broadcastChartAnnotationChange } from 'shared/websockets/helpers'

const bodySchema = z
  .object({
    id: z.number().int().positive().safe(),
    eventTime: z.number().int().positive().safe(),
    text: z.string().trim().min(1).max(MAX_ANSWER_LENGTH).optional(),
    probChange: z.number().min(-1).max(1).nullable(),
  })
  .strict()

export const editChartAnnotation = authEndpoint(async (req, auth) => {
  const { id, eventTime, text, probChange } = validate(bodySchema, req.body)
  const pg = createSupabaseDirectClient()
  const note = await pg.oneOrNone<ChartAnnotation>(
    'select * from chart_annotations where id = $1',
    [id]
  )
  if (!note) throw new APIError(404, 'Chart note no longer exists.')
  // Moderators can remove content, but cannot rewrite someone else's words.
  if (note.creator_id !== auth.uid)
    throw new APIError(403, 'You can only edit your own chart notes.')
  if (note.comment_id && text != null)
    throw new APIError(400, 'Edit the linked comment to change its text.')

  const { contract } = await getChartAnnotationAuthor(
    note.contract_id,
    auth.uid
  )
  if (
    eventTime < chartStart(contract, note.answer_id) ||
    eventTime > Date.now()
  )
    throw new APIError(
      400,
      'Choose a time between the start of this chart and now.'
    )

  const annotation = await pg.oneOrNone<ChartAnnotation>(
    `update chart_annotations
        set event_time = $3, prob_change = $4,
            text = case when comment_id is null then coalesce($5, text) else text end
      where id = $1 and creator_id = $2
      returning *`,
    [id, auth.uid, eventTime, probChange, text ?? null]
  )
  if (!annotation) throw new APIError(404, 'Chart note no longer exists.')
  log('Edited chart annotation', {
    contractId: note.contract_id,
    id,
    editorId: auth.uid,
    previousEventTime: note.event_time,
    eventTime,
    textChanged: note.text !== annotation.text,
  })
  broadcastChartAnnotationChange(contract, { annotation })
  await revalidateContractStaticProps(contract)
  return { annotation }
})
