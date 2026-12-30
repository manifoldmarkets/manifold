import { APIError, type APIHandler } from './helpers/endpoint'
import { createBountyAwardedNotification } from 'shared/create-notification'
import { getContract, log } from 'shared/utils'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getComment } from 'shared/supabase/contract-comments'
import { awardBounty as doAwardBounty } from 'shared/bounty'

export const awardBounty: APIHandler<
  'market/:contractId/award-bounty'
> = async (props, auth) => {
  const { contractId, commentId, amount } = props
  const pg = createSupabaseDirectClient()
  const comment = await getComment(pg, commentId)
  if (comment.contractId !== contractId)
    throw new APIError(400, 'Comment does not belong to this market')

  const txn = await doAwardBounty({
    contractId,
    fromUserId: auth.uid,
    toUserId: comment.userId,
    commentId,
    prevBountyAwarded: comment.bountyAwarded,
    amount,
  })

  // The mana has moved. An error from here on would tell the creator that this
  // failed, and trying again would pay the award twice.
  try {
    const contract = await getContract(pg, contractId)
    if (contract) {
      await createBountyAwardedNotification(
        comment.userId,
        contract,
        contractId,
        amount
      )
    }
  } catch (error) {
    log.error('Failed to notify about an awarded bounty', { commentId, error })
  }

  return txn
}
