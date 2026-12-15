import type { SupabaseTransaction } from 'shared/supabase/init'
import { APIError } from './endpoint'

export const assertCanUseTaskCategory = async (
  tx: SupabaseTransaction,
  userId: string,
  categoryId: number
) => {
  if (categoryId === -1) return // Inbox has no category row.

  // Match get-categories. Hold the existing assignment until the write commits.
  const category = await tx.oneOrNone(
    `select 1 from categories c
     where c.id = $1 and (
       c.user_id = $2 or exists (
         select 1 from tasks
         where category_id = c.id and assignee_id = $2
         for no key update
       )
     )
     for share`,
    [categoryId, userId]
  )
  if (!category) throw new APIError(403, 'You cannot use this task category.')
}
