import { Contract } from 'common/contract'
import { Notification } from 'common/notification'
import {
  AnswerCancellationReason,
  PendingAnswer,
  PendingAnswerNotificationData,
} from 'common/pending-answer'
import { User } from 'common/user'
import { getNotificationDestinationsForUser } from 'common/user-notification-preferences'
import { createPushNotifications } from 'shared/create-push-notifications'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { insertNotificationToSupabase } from 'shared/supabase/notifications'
import { getContract, getPrivateUser, getUser } from 'shared/utils'

type NotificationUser = Pick<User, 'id' | 'name' | 'username' | 'avatarUrl'>

const pendingAnswerNotification = (
  id: string,
  userId: string,
  contract: Contract,
  pendingAnswer: PendingAnswer,
  // Whose name and picture the notification shows.
  from: NotificationUser,
  data: PendingAnswerNotificationData
): Notification => ({
  id,
  userId,
  reason: 'answer_approvals',
  createdTime: Date.now(),
  isSeen: false,
  sourceId: String(pendingAnswer.id),
  sourceType: 'answer',
  sourceUpdateType: data.status === 'pending' ? 'created' : 'updated',
  sourceContractId: contract.id,
  sourceUserName: from.name,
  sourceUserUsername: from.username,
  sourceUserAvatarUrl: from.avatarUrl,
  sourceText: pendingAnswer.text,
  sourceContractCreatorUsername: contract.creatorUsername,
  sourceContractTitle: contract.question,
  sourceContractSlug: contract.slug,
  sourceSlug: contract.slug,
  sourceTitle: contract.question,
  data: { pendingAnswer: data },
})

const deliver = async (notification: Notification, title: string) => {
  const pg = createSupabaseDirectClient()
  const recipient = await getPrivateUser(notification.userId, pg)
  if (!recipient) return
  const { sendToBrowser, sendToMobile } = getNotificationDestinationsForUser(
    recipient,
    notification.reason
  )
  if (sendToBrowser) await insertNotificationToSupabase(notification, pg)
  if (sendToMobile)
    await createPushNotifications([
      [recipient, notification, title, notification.sourceText ?? ''],
    ])
}

export const createPendingAnswerNotification = async (
  contract: Contract,
  submitter: NotificationUser,
  answer: PendingAnswer
) => {
  const notification = pendingAnswerNotification(
    `pending-answer-${answer.id}`,
    contract.creatorId,
    contract,
    answer,
    submitter,
    { status: 'pending', amount: answer.amount }
  )
  await deliver(
    notification,
    `${submitter.name} submitted an answer for your approval`
  )
}

type Outcome =
  | { status: 'approved' | 'denied'; reviewerId: string }
  | { status: 'expired'; reason: 'expired' }
  | { status: 'cancelled'; reason: AnswerCancellationReason }

export const createPendingAnswerReviewedNotification = async (
  answer: PendingAnswer,
  outcome: Outcome,
  market?: Contract
) => {
  const pg = createSupabaseDirectClient()
  const contract = market ?? (await getContract(pg, answer.contractId))
  if (!contract) return
  const reviewer =
    'reviewerId' in outcome && outcome.reviewerId !== contract.creatorId
      ? await getUser(outcome.reviewerId, pg)
      : undefined
  const from = reviewer ?? {
    id: contract.creatorId,
    name: contract.creatorName,
    username: contract.creatorUsername,
    avatarUrl: contract.creatorAvatarUrl ?? '',
  }
  const { status } = outcome
  const notification = pendingAnswerNotification(
    `pending-answer-${answer.id}-${status}`,
    answer.userId,
    contract,
    answer,
    from,
    {
      status,
      amount: answer.amount,
      ...('reason' in outcome ? { refundReason: outcome.reason } : {}),
    }
  )
  const title =
    status === 'approved'
      ? `${from.name} approved your answer`
      : status === 'denied'
      ? `${from.name} declined your answer. M${answer.amount} refunded.`
      : `Your answer wasn't reviewed. M${answer.amount} refunded.`
  await deliver(notification, title)
}
