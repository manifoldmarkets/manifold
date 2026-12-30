import { isAdminId } from 'common/envs/constants'
import {
  APIError,
  type APIHandler,
  requireSignedInSession,
} from './helpers/endpoint'
import { getContract, log } from 'shared/utils'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updateContract } from 'shared/supabase/contracts'
import { closeEmailsSentAfterMove } from 'shared/close-reminder-count'
import { removeUndefinedProps } from 'common/util/object'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'

// Changing a market's close time is the same market control as
// market/:contractId/update, so the same bans apply.
export const closeMarket: APIHandler<'market/:contractId/close'> =
  onlyUsersWhoCanPerformAction('updateMarket', async (props, auth) => {
    const { contractId, closeTime } = props
    const pg = createSupabaseDirectClient()
    const contract = await getContract(pg, contractId)
    if (!contract) throw new APIError(404, 'Contract not found')
    const { creatorId } = contract

    if (creatorId !== auth.uid && !isAdminId(auth.uid))
      throw new APIError(403, 'User is not creator of contract')
    // Closing or reopening someone else's market is an admin power.
    if (creatorId !== auth.uid)
      requireSignedInSession(auth, "close someone else's market")

    const now = Date.now()
    if (!closeTime && contract.closeTime && contract.closeTime < now)
      throw new APIError(403, 'Contract already closed')

    if (closeTime && closeTime < now)
      throw new APIError(
        400,
        'Close time must be in the future. ' +
          'Alternatively, do not provide a close time to close immediately.'
      )

    const newCloseTime = closeTime ? closeTime : now
    await updateContract(
      pg,
      contractId,
      removeUndefinedProps({
        closeTime: newCloseTime,
        closeEmailsSent: closeEmailsSentAfterMove(contract, newCloseTime),
      })
    )

    log('contract ' + contractId + ' closed')
  })
