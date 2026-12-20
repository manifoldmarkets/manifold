import { APIError } from 'api/helpers/endpoint'
import { getActiveUserBans } from 'api/helpers/rate-limit'
import { isUserBanned } from 'common/ban-utils'
import { throwErrorIfNotMod } from 'shared/helpers/auth'
import { getContractSupabase, getUser } from 'shared/utils'

// Public notes can be added or corrected after resolution. Both operations
// require current market permissions, even for the original note author.
export async function getChartAnnotationAuthor(
  contractId: string,
  uid: string
) {
  const [contract, creator, bans] = await Promise.all([
    getContractSupabase(contractId),
    getUser(uid),
    getActiveUserBans(uid),
  ])
  if (!contract || contract.deleted)
    throw new APIError(404, 'Market no longer exists.')
  if (contract.creatorId !== uid) await throwErrorIfNotMod(uid)
  if (!creator || creator.userDeleted)
    throw new APIError(403, 'This account is unavailable.')
  if (
    creator.isBannedFromPosting ||
    isUserBanned(bans, 'posting') ||
    isUserBanned(bans, 'marketControl')
  )
    throw new APIError(403, 'You cannot post or edit chart notes.')
  return { contract, creator }
}
