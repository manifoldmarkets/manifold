import { isAdminId, isModId } from 'common/envs/constants'
import { APIError, AuthedUser } from './endpoint'

export const canReview = (creatorId: string, auth: AuthedUser) =>
  creatorId === auth.uid ||
  (auth.creds.kind === 'jwt' && (isAdminId(auth.uid) || isModId(auth.uid)))

export const requireAnswerReviewer = (creatorId: string, auth: AuthedUser) => {
  if (!canReview(creatorId, auth))
    throw new APIError(
      403,
      'Only the creator or signed-in staff can review this answer'
    )
}
