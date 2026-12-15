import type { SupabaseTransaction } from 'shared/supabase/init'
import { APIError } from './endpoint'

export const canUseTaskCategory = async (
  tx: SupabaseTransaction,
  userId: string,
  categoryId: number
) => {
  if (categoryId === -1) return true // Inbox has no category row.

  // Checked at read time, without locking the qualifying task: two opposite
  // moves would each lock the other's task and deadlock. Without the lock such
  // a swap can both succeed, but it only moves the caller's own tasks between
  // categories they could already use, so it grants nothing new.
  const category = await tx.oneOrNone(
    `select 1 from categories c
     where c.id = $1 and (
       c.user_id = $2 or exists (
         select 1 from tasks
         where category_id = c.id and assignee_id = $2
       )
     )
     for share`,
    [categoryId, userId]
  )
  return !!category
}

export const assertCanUseTaskCategory = async (
  tx: SupabaseTransaction,
  userId: string,
  categoryId: number
) => {
  if (!(await canUseTaskCategory(tx, userId, categoryId))) {
    throw new APIError(403, 'You cannot use this task category.')
  }
}
