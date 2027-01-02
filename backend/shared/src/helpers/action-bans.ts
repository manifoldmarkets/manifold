import { BanAction, getBanBlockingAction } from 'common/ban-utils'
import { convertUser } from 'common/supabase/users'
import { BanType, UserBan } from 'common/user'
import { SupabaseDirectClient } from 'shared/supabase/init'

export type ActionBlock =
  | { kind: 'missing' }
  | { kind: 'deleted' }
  | { kind: 'banned'; banType: BanType; reason?: string }

/**
 * Why this account may not do the action right now, or undefined if it may.
 * One round trip for the user row and their active bans. Pass a transaction to
 * check again after taking a lock.
 *
 * API handlers get this through onlyUsersWhoCanPerformAction or
 * throwIfBannedFromAction in api/helpers/rate-limit. Code outside the API
 * (the scheduler, shared helpers) calls it directly. The rule itself is
 * getBanBlockingAction in common/ban-utils.
 */
export const getActionBlock = async (
  pg: Pick<SupabaseDirectClient, 'multi'>,
  userId: string,
  action: BanAction
): Promise<ActionBlock | undefined> => {
  const results = await pg.multi(
    `select * from users where id = $1;
     select * from user_bans where user_id = $1 and ended_at is null and (end_time is null or end_time > now());`,
    [userId]
  )
  const user = results[0][0] ? convertUser(results[0][0]) : null
  const activeBans = results[1] as UserBan[]

  if (!user) return { kind: 'missing' }
  if (user.userDeleted) return { kind: 'deleted' }
  const ban = getBanBlockingAction(action, user, activeBans)
  return ban ? { kind: 'banned', ...ban } : undefined
}
