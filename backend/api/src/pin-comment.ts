import { isAdminId, isModId } from 'common/envs/constants'
import { getContract, revalidateContractStaticProps } from 'shared/utils'
import {
  APIError,
  type APIHandler,
  requireSignedInSession,
} from './helpers/endpoint'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getComment } from 'shared/supabase/contract-comments'
import { updateData } from 'shared/supabase/utils'

const pinCommentMain: APIHandler<'pin-comment'> = async (
  { commentPath },
  auth
) => {
  // Extract contractId from commentPath
  // Comment path is of the form /[username]/[contractId]/comment/[commentId] because firebase
  const [, contractId, , commentId] = commentPath.split('/')
  if (!contractId || !commentId) {
    throw new APIError(
      400,
      'Invalid comment path. If you can read this, tell sinclair to change this endpoint to have more sensible inputs'
    )
  }

  const pg = createSupabaseDirectClient()
  const contract = await getContract(pg, contractId)
  if (!contract) throw new APIError(404, 'Contract not found')

  if (contract.creatorId !== auth.uid) {
    if (!isAdminId(auth.uid) && !isModId(auth.uid))
      throw new APIError(
        403,
        'Only the market creator or mod can pin/unpin comments'
      )
    requireSignedInSession(auth, "pin comments on someone else's market")
  }

  const comment = await getComment(pg, commentId)
  if (comment.contractId !== contractId)
    throw new APIError(400, 'Comment does not belong to this market')

  // update the comment
  await updateData(pg, 'contract_comments', 'comment_id', {
    comment_id: commentId,
    pinned: !comment.pinned,
    pinnedTime: Date.now(),
    pinnerId: auth.uid,
  })

  await revalidateContractStaticProps(contract)
}

// Pinning is the creator's and the mods' say over a market's comments, as
// hiding is.
export const pinComment: APIHandler<'pin-comment'> =
  onlyUsersWhoCanPerformAction('pinComment', pinCommentMain)
