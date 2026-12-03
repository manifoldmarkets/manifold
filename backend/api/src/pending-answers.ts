import { timingSafeEqual } from 'node:crypto'

import { APIError, APIHandler } from 'api/helpers/endpoint'
import { Contract } from 'common/contract'
import { isAdminId, isModId } from 'common/envs/constants'
import { createPendingAnswerReviewedNotification } from 'shared/notifications/create-pending-answer-notifications'
import {
  closePendingAnswer,
  convertPendingAnswer,
  getPendingAnswer,
  getPendingAnswers as getPendingAnswersFor,
  PendingAnswerRow,
} from 'shared/pending-answers'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { getContract, getUser, log } from 'shared/utils'
import { broadcastPendingAnswersChanged } from 'shared/websockets/helpers'
import { createApprovedAnswer } from './create-answer-cpmm'
import {
  onlyUsersWhoCanPerformAction,
  throwIfBannedFromAction,
} from './helpers/rate-limit'

// Answers held for a market creator's approval (common/pending-answer.ts):
// listing them, and approving, declining and withdrawing them. Submitting one
// is the ordinary add-answer endpoint (create-answer-cpmm.ts), which also
// does the adding when one is approved.

// Whoever can edit a market can review its pending answers: its creator, and
// mods and admins, as in update-market.
const canReview = (creatorId: string, userId: string) =>
  creatorId === userId || isAdminId(userId) || isModId(userId)

const getPendingAnswerToReview = async (
  pg: SupabaseDirectClient,
  pendingAnswerId: number,
  userId: string
) => {
  const pendingAnswer = await getPendingAnswer(pg, pendingAnswerId)
  if (!pendingAnswer) throw new APIError(404, 'Pending answer not found')
  const contract = await getContract(pg, pendingAnswer.contractId)
  if (!contract) throw new APIError(404, 'Contract not found')
  if (!canReview(contract.creatorId, userId))
    throw new APIError(
      403,
      "Only the question's creator or a moderator can review its pending answers"
    )
  if (pendingAnswer.status !== 'pending')
    throw new APIError(409, 'This answer has already been reviewed')
  return { pendingAnswer, contract }
}

// The reviewer as a notification shows them. The creator's details are on
// the contract; a mod's are looked up.
const getReviewer = async (contract: Contract, reviewerId: string) =>
  reviewerId === contract.creatorId
    ? {
        id: contract.creatorId,
        name: contract.creatorName,
        username: contract.creatorUsername,
        avatarUrl: contract.creatorAvatarUrl ?? '',
      }
    : (await getUser(reviewerId)) ?? undefined

export const getPendingAnswers: APIHandler<'get-pending-answers'> = async (
  props,
  auth
) => {
  const { contractId } = props
  const pg = createSupabaseDirectClient()
  const contract = await pg.oneOrNone<{ creator_id: string }>(
    `select creator_id from contracts where id = $1`,
    [contractId]
  )
  return await getPendingAnswersFor(
    pg,
    contractId,
    auth.uid,
    !!contract && canReview(contract.creator_id, auth.uid)
  )
}

export const approvePendingAnswer: APIHandler<'approve-pending-answer'> =
  onlyUsersWhoCanPerformAction('updateMarket', async (props, auth) => {
    const pg = createSupabaseDirectClient()
    const { pendingAnswer, contract } = await getPendingAnswerToReview(
      pg,
      props.pendingAnswerId,
      auth.uid
    )
    const { newAnswerId, cost, continuation } = await createApprovedAnswer(
      pendingAnswer,
      auth.uid
    )
    return {
      result: { newAnswerId },
      continue: async () => {
        // The submitter first: they've just been charged, and should hear of
        // it even if telling the market's followers goes wrong.
        await createPendingAnswerReviewedNotification(
          contract,
          pendingAnswer,
          await getReviewer(contract, auth.uid),
          { status: 'approved', cost }
        )
        await continuation()
      },
    }
  })

export const cancelPendingAnswer: APIHandler<'cancel-pending-answer'> = async (
  props,
  auth
) => {
  const { pendingAnswerId } = props
  const pg = createSupabaseDirectClient()
  const pendingAnswer = await getPendingAnswer(pg, pendingAnswerId)
  if (!pendingAnswer) throw new APIError(404, 'Pending answer not found')

  // Its submitter is taking it back, which is always theirs to do.
  if (pendingAnswer.userId === auth.uid) {
    const withdrawn = await closePendingAnswer(
      pg,
      pendingAnswerId,
      'withdrawn',
      auth.uid
    )
    if (!withdrawn)
      throw new APIError(409, 'This answer has already been reviewed')
    broadcastPendingAnswersChanged(pendingAnswer.contractId)
    return { success: true as const }
  }

  // Anyone else is turning it down, which takes the right to review it.
  const { contract } = await getPendingAnswerToReview(
    pg,
    pendingAnswerId,
    auth.uid
  )
  await throwIfBannedFromAction(pg, auth.uid, 'updateMarket')
  const denied = await closePendingAnswer(
    pg,
    pendingAnswerId,
    'denied',
    auth.uid
  )
  if (!denied) throw new APIError(409, 'This answer has already been reviewed')
  broadcastPendingAnswersChanged(contract.id)
  return {
    result: { success: true as const },
    continue: async () => {
      await createPendingAnswerReviewedNotification(
        contract,
        pendingAnswer,
        await getReviewer(contract, auth.uid),
        { status: 'denied' }
      )
    },
  }
}

// Called only by the scheduler's auto-approve-pending-answers job, for a
// pending answer whose wait for the creator has run out. Authenticated with
// API_SECRET rather than a user token, as the other internal- endpoints are.
//
// An answer that can't be added as things stand (the market closed, went
// creator-only or is full, its submitter can't pay for it or was banned, or
// an answer now costs more than they agreed to) is closed as failed and its
// submitter told why: the job would otherwise retry it every run. A failure
// on our side (5xx, or anything unexpected) is thrown and left pending for
// the next run.
export const internalApprovePendingAnswer: APIHandler<
  'internal-approve-pending-answer'
> = async (props) => {
  const { apiSecret, pendingAnswerId } = props
  const secret = process.env.API_SECRET
  if (!secret) throw new APIError(500, 'API_SECRET is not configured.')
  const provided = Buffer.from(apiSecret)
  const expected = Buffer.from(secret)
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  )
    throw new APIError(403, 'Invalid API secret.')

  const pg = createSupabaseDirectClient()
  const row = await pg.oneOrNone<PendingAnswerRow & { due: boolean }>(
    // Due by the database's clock, which set auto_approve_time.
    `select *, coalesce(auto_approve_time <= now(), false) as due
     from pending_answers where id = $1`,
    [pendingAnswerId]
  )
  if (!row) throw new APIError(404, 'Pending answer not found')
  const pendingAnswer = convertPendingAnswer(row)
  // Reviewed since the job listed it.
  if (pendingAnswer.status !== 'pending')
    return { status: pendingAnswer.status }
  if (!row.due)
    throw new APIError(400, 'This answer is not due for automatic approval')

  const contract = await getContract(pg, pendingAnswer.contractId)
  if (!contract) throw new APIError(404, 'Contract not found')
  // The status to report where it stopped being pending and that wasn't
  // this request's doing: someone reviewed it while this was under way.
  const reviewedMeanwhile = async () => ({
    status: (await getPendingAnswer(pg, pendingAnswerId))?.status ?? 'pending',
  })

  try {
    const { cost, continuation } = await createApprovedAnswer(
      pendingAnswer,
      null
    )
    return {
      result: { status: 'approved' as const },
      continue: async () => {
        await createPendingAnswerReviewedNotification(
          contract,
          pendingAnswer,
          undefined,
          { status: 'approved', automatic: true, cost }
        )
        await continuation()
      },
    }
  } catch (e) {
    if (!(e instanceof APIError) || e.code >= 500) throw e
    // Lost to a review that landed while this one waited for the market.
    if (e.code === 409) return await reviewedMeanwhile()

    const failureReason = e.message
    log(
      `Pending answer ${pendingAnswerId} could not be approved automatically`,
      {
        contractId: contract.id,
        failureReason,
      }
    )
    const failed = await closePendingAnswer(
      pg,
      pendingAnswerId,
      'failed',
      null,
      failureReason
    )
    if (!failed) return await reviewedMeanwhile()
    broadcastPendingAnswersChanged(contract.id)
    return {
      result: { status: 'failed' as const },
      continue: async () => {
        await createPendingAnswerReviewedNotification(
          contract,
          pendingAnswer,
          undefined,
          { status: 'failed', failureReason }
        )
      },
    }
  }
}
