import { removeUndefinedProps } from 'common/util/object'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { log } from 'shared/utils'
import { APIError, APIHandler } from './helpers/endpoint'
import { assertCanUseTaskCategory } from './helpers/task-category'

export const updateTask: APIHandler<'update-task'> = async (props, auth) => {
  const { id, text, completed, priority, category_id, archived, assignee_id } =
    props
  const pg = createSupabaseDirectClient()
  log('Updating task', props)

  const updates = removeUndefinedProps({
    completed,
    priority,
    category_id,
    text,
    archived,
    assignee_id,
  })

  return pg.tx(async (tx) => {
    if (category_id !== undefined) {
      await assertCanUseTaskCategory(tx, auth.uid, category_id)
    }

    const result = await tx.oneOrNone(
      `update tasks set $3:raw
       where id = $1 and (creator_id = $2 or assignee_id = $2)
       returning id`,
      [id, auth.uid, pgp.helpers.sets(updates)]
    )
    if (!result) throw new APIError(404, 'Task not found or unauthorized')

    return { success: true }
  })
}
