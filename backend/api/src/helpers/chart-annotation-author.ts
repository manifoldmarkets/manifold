import {
  APIError,
  type AuthedUser,
  requireSignedInSession,
} from 'api/helpers/endpoint'
import { getActiveUserBans } from 'api/helpers/rate-limit'
import { isUserBanned } from 'common/ban-utils'
import type { Contract } from 'common/contract'
import { throwErrorIfNotMod } from 'shared/helpers/auth'
import { getContractSupabase, getUser } from 'shared/utils'

// Public notes can be added or corrected after resolution. Both operations
// require current market permissions, even for the original note author.
export async function getChartAnnotationAuthor(
  contractId: string,
  auth: AuthedUser
) {
  const { uid } = auth
  const [contract, creator, bans] = await Promise.all([
    getContractSupabase(contractId),
    getUser(uid),
    getActiveUserBans(uid),
  ])
  if (!contract || contract.deleted)
    throw new APIError(404, 'Market no longer exists.')
  if (contract.creatorId !== uid) {
    await throwErrorIfNotMod(uid)
    // A mod's API key is an ordinary key: staff powers take a session.
    requireSignedInSession(auth, "annotate someone else's market")
  }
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

export function chartStart(contract: Contract, answerId?: string | null) {
  if (answerId == null) return contract.createdTime
  const answer =
    'answers' in contract
      ? contract.answers.find((a) => a.id === answerId)
      : undefined
  if (!answer || !Number.isFinite(answer.createdTime))
    throw new APIError(400, 'Answer unavailable on this market.')
  return Math.max(contract.createdTime, answer.createdTime)
}
