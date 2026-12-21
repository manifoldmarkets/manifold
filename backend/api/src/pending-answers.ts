import { APIError, APIHandler, AuthedUser } from 'api/helpers/endpoint'
import { betsQueue } from 'shared/helpers/fn-queue'
import {
  createPendingAnswerNotification,
  createPendingAnswerReviewedNotification,
} from 'shared/notifications/create-pending-answer-notifications'
import {
  getPendingAnswerRoute,
  getPendingAnswers as getPendingAnswersFor,
  refundPendingAnswer,
  submitPendingAnswer,
} from 'shared/pending-answers'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import {
  broadcastPendingAnswersChanged,
  broadcastUpdatedUser,
} from 'shared/websockets/helpers'
import { createApprovedAnswer } from './create-answer-cpmm'
import { canReview, requireAnswerReviewer } from './helpers/answer-review'
import { onlyUsersWhoCanPerformAction } from './helpers/rate-limit'

export const suggestAnswer: APIHandler<'market/:contractId/suggest-answer'> =
  onlyUsersWhoCanPerformAction('createAnswer', async (props, auth) => {
    const { contractId } = props
    return betsQueue.enqueueFn(async () => {
      const { pendingAnswer, submitter, contract, update } =
        await runTransactionWithRetries(
          (tx) => submitPendingAnswer(tx, props, auth.uid),
          3,
          { mode: 'default' }
        )
      if (update) broadcastUpdatedUser(update)
      broadcastPendingAnswersChanged(contractId)
      return {
        result: { pendingAnswer },
        continue: () =>
          createPendingAnswerNotification(contract, submitter, pendingAnswer),
      }
    }, [contractId, auth.uid])
  })

export const getPendingAnswers: APIHandler<'get-pending-answers'> = async (
  { contractId },
  auth
) => {
  const pg = createSupabaseDirectClient()
  const contract = await pg.oneOrNone<{ creator_id: string }>(
    `select creator_id from contracts where id = $1`,
    [contractId]
  )
  return getPendingAnswersFor(
    pg,
    contractId,
    auth.uid,
    !!contract && canReview(contract.creator_id, auth)
  )
}

const getVisiblePendingAnswerRoute = async (
  pendingAnswerId: number,
  auth: AuthedUser
) => {
  const route = await getPendingAnswerRoute(
    createSupabaseDirectClient(),
    pendingAnswerId
  )
  if (
    !route ||
    (route.userId !== auth.uid && !canReview(route.creatorId, auth))
  )
    throw new APIError(404, 'Pending answer not found')
  return route
}

export const approvePendingAnswer: APIHandler<
  'approve-pending-answer'
> = async (props, auth, req) => {
  const route = await getVisiblePendingAnswerRoute(props.pendingAnswerId, auth)
  return onlyUsersWhoCanPerformAction<'approve-pending-answer'>(
    'updateMarket',
    async () => {
      const { newAnswerId, continuation } = await createApprovedAnswer(
        route,
        auth
      )
      return { result: { newAnswerId }, continue: continuation }
    }
  )(props, auth, req)
}

export const cancelPendingAnswer: APIHandler<'cancel-pending-answer'> = async (
  props,
  auth,
  req
) => {
  const route = await getVisiblePendingAnswerRoute(props.pendingAnswerId, auth)
  const { contractId, userId } = route
  const withdraw = userId === auth.uid
  const cancel = () =>
    betsQueue.enqueueFn(async () => {
      const result = await runTransactionWithRetries(
        (tx) =>
          refundPendingAnswer(tx, route, (locked) => {
            if (locked.userId !== userId)
              throw new APIError(409, 'Submission changed')
            if (withdraw) return { status: 'withdrawn', actorId: auth.uid }
            requireAnswerReviewer(locked.creatorId, auth)
            return { status: 'denied', actorId: auth.uid }
          }),
        3,
        { mode: 'default' }
      )
      if (!result) throw new APIError(409, 'Answer is no longer pending')
      if (result.update) broadcastUpdatedUser(result.update)
      broadcastPendingAnswersChanged(contractId)
      const success = { success: true as const }
      if (withdraw) return success
      return {
        result: success,
        continue: () =>
          createPendingAnswerReviewedNotification(result.answer, {
            status: 'denied',
            reviewerId: auth.uid,
          }),
      }
    }, [contractId, userId])

  // A ban must never prevent the submitter from reclaiming their own hold.
  if (withdraw) return cancel()
  return onlyUsersWhoCanPerformAction<'cancel-pending-answer'>(
    'updateMarket',
    cancel
  )(props, auth, req)
}
