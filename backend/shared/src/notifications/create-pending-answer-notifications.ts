import { Contract } from 'common/contract'
import { Notification } from 'common/notification'
import {
  PendingAnswer,
  PendingAnswerNotificationData,
} from 'common/pending-answer'
import { User } from 'common/user'
import {
  getNotificationDestinationsForUser,
  userIsBlocked,
} from 'common/user-notification-preferences'
import { removeUndefinedProps } from 'common/util/object'
import { createPushNotifications } from 'shared/create-push-notifications'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { insertNotificationToSupabase } from 'shared/supabase/notifications'
import { getPrivateUser } from 'shared/utils'

type NotificationUser = Pick<User, 'id' | 'name' | 'username' | 'avatarUrl'>

const pendingAnswerNotification = (
  id: string,
  userId: string,
  reason: Notification['reason'],
  contract: Contract,
  pendingAnswer: PendingAnswer,
  // Whose name and picture the notification shows.
  from: NotificationUser,
  data: PendingAnswerNotificationData
): Notification => ({
  id,
  userId,
  reason,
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
  data: { pendingAnswer: removeUndefinedProps(data) },
})

// Tells a market's creator that an answer is waiting for their approval.
export const createPendingAnswerNotification = async (
  contract: Contract,
  submitter: NotificationUser,
  pendingAnswer: PendingAnswer
) => {
  const pg = createSupabaseDirectClient()
  const privateUser = await getPrivateUser(contract.creatorId, pg)
  if (!privateUser || userIsBlocked(privateUser, submitter.id)) return

  const reason = 'all_answers_on_my_markets'
  const notification = pendingAnswerNotification(
    `pending-answer-${pendingAnswer.id}`,
    contract.creatorId,
    reason,
    contract,
    pendingAnswer,
    submitter,
    { status: 'pending', autoApproveTime: pendingAnswer.autoApproveTime }
  )
  const { sendToBrowser } = getNotificationDestinationsForUser(
    privateUser,
    reason
  )
  if (sendToBrowser) await insertNotificationToSupabase(notification, pg)
  // Skips anyone who hasn't asked for these on their phone.
  await createPushNotifications([
    [
      privateUser,
      notification,
      `${submitter.name} submitted an answer for your approval`,
      pendingAnswer.text,
    ],
  ])
}

// Tells the submitter of a pending answer what became of it.
export const createPendingAnswerReviewedNotification = async (
  contract: Contract,
  pendingAnswer: PendingAnswer,
  // The creator or mod who reviewed it. Undefined when nobody did: its wait
  // ran out, and it was approved automatically or couldn't be added.
  reviewer: NotificationUser | undefined,
  data: PendingAnswerNotificationData
) => {
  const pg = createSupabaseDirectClient()
  const privateUser = await getPrivateUser(pendingAnswer.userId, pg)
  if (!privateUser) return

  const reason = 'answer_approvals'
  const { sendToBrowser } = getNotificationDestinationsForUser(
    privateUser,
    reason
  )
  if (!sendToBrowser) return
  const notification = pendingAnswerNotification(
    `pending-answer-${pendingAnswer.id}-${data.status}`,
    pendingAnswer.userId,
    reason,
    contract,
    pendingAnswer,
    reviewer ?? {
      id: contract.creatorId,
      name: contract.creatorName,
      username: contract.creatorUsername,
      avatarUrl: contract.creatorAvatarUrl ?? '',
    },
    data
  )
  await insertNotificationToSupabase(notification, pg)
}
