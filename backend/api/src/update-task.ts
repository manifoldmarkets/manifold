import { isEmpty } from 'lodash'

import type { Task } from 'common/todo'
import { removeUndefinedProps } from 'common/util/object'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'
import { transactWithRetries } from 'shared/transact-with-retries'
import { log } from 'shared/utils'
import { APIError, APIHandler } from './helpers/endpoint'
import { throwIfBannedFromAction } from './helpers/rate-limit'
import {
  assertCanUseTaskCategory,
  canUseTaskCategory,
} from './helpers/task-category'

export const updateTask: APIHandler<'update-task'> = async (props, auth) => {
  const { id, text, completed, priority, category_id, archived, assignee_id } =
    props
  const updates = removeUndefinedProps({
    completed,
    priority,
    category_id,
    text,
    archived,
    assignee_id,
  })
  if (isEmpty(updates)) throw new APIError(400, 'No task fields to update')

  const pg = createSupabaseDirectClient()
  log('Updating task', props)
  return transactWithRetries(
    pg,
    3,
    async (tx) => {
      const task = await tx.oneOrNone<
        Pick<Task, 'creator_id' | 'assignee_id' | 'category_id'>
      >(
        `select creator_id, assignee_id, category_id from tasks
         where id = $1 and (creator_id = $2 or assignee_id = $2)
         for update`,
        [id, auth.uid]
      )
      if (!task) throw new APIError(404, 'Task not found or unauthorized')

      // Changing text or assignment is a message if someone else will see it.
      if (text !== undefined || assignee_id !== undefined) {
        const assignee = assignee_id ?? task.assignee_id
        if (task.creator_id !== auth.uid || assignee !== auth.uid)
          await throwIfBannedFromAction(auth.uid, 'message', tx)
      }

      let fields = updates
      if (category_id !== undefined) {
        await assertCanUseTaskCategory(tx, auth.uid, category_id)
      } else if (
        assignee_id !== undefined &&
        assignee_id !== task.assignee_id &&
        !(await canUseTaskCategory(tx, auth.uid, task.category_id))
      ) {
        // The creator can take a task back without gaining the assignee's category.
        fields = { ...updates, category_id: -1 }
      }

      const result = await tx.oneOrNone<Pick<Task, 'id' | 'category_id'>>(
        `update tasks set $3:raw
         where id = $1 and (creator_id = $2 or assignee_id = $2)
         returning id, category_id`,
        [id, auth.uid, pgp.helpers.sets(fields)]
      )
      if (!result) throw new APIError(404, 'Task not found or unauthorized')
      return { success: true, category_id: result.category_id }
    },
    { mode: 'default' }
  )
}
