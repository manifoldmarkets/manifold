import { APIError } from 'common/api/utils'
import { BanAction, getBanBlockingAction } from 'common/ban-utils'
import type { PerpContract } from 'common/contract'
import { ENV, isAdminId } from 'common/envs/constants'
import { getMnxInstrument } from 'common/perps/mnx'
import { convertUser } from 'common/supabase/users'
import type { UserBan } from 'common/user'
import type { SupabaseDirectClient } from 'shared/supabase/init'
import { getMnxCreatorId } from './creator-accounts'

// Identity is pinned by environment, never inferred from a username or badge.
export const isPerpManager = (userId: string, contract?: PerpContract) =>
  isAdminId(userId) ||
  (userId === getMnxCreatorId(ENV) &&
    (!contract ||
      (contract.creatorId === userId &&
        !!getMnxInstrument(contract.oracleFeedId))))

// Pass `action` for a write (editing a market's rules, funding its pools):
// the account's bans then count as they would for anyone doing the same thing
// to an ordinary market. Reading the dashboard needs none.
export const requirePerpManager = async (
  pg: Pick<SupabaseDirectClient, 'oneOrNone' | 'manyOrNone'>,
  userId: string,
  contract?: PerpContract,
  action?: BanAction
) => {
  if (!isPerpManager(userId, contract))
    throw new APIError(
      403,
      'Only admins and the MNX account managing its own MNX markets may do this.'
    )
  const user = await pg.oneOrNone(
    'select * from users where id = $1',
    [userId],
    convertUser
  )
  if (!user || user.userDeleted || user.isBannedFromPosting)
    throw new APIError(403, 'An active, unbanned manager account is required.')
  if (action) {
    const bans = await pg.manyOrNone<UserBan>(
      `select * from user_bans
       where user_id = $1 and ended_at is null
         and (end_time is null or end_time > now())`,
      [userId]
    )
    if (getBanBlockingAction(action, user, bans))
      throw new APIError(
        403,
        'An active, unbanned manager account is required.'
      )
  }
  return user
}
