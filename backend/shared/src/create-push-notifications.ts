import { createHash } from 'crypto'
import { Expo, ExpoPushMessage, ExpoPushTicket } from 'expo-server-sdk'

import { Notification } from 'common/notification'
import { PrivateUser } from 'common/user'
import { getNotificationDestinationsForUser } from 'common/user-notification-preferences'
import { log } from 'shared/utils'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { createExpoClient } from './expo-client'
import { updatePrivateUser } from './supabase/users'
import { bulkInsert, FieldVal } from './supabase/utils'

type ExpoPushMessageWithNotification = ExpoPushMessage & {
  data: Notification
}

// Names a push token in a log line without the token itself: the logs and
// the ops digest keep only a short hash of it.
const tokenRef = (token: string | undefined) =>
  token
    ? `sha256:${createHash('sha256').update(token).digest('hex').slice(0, 8)}`
    : '(none)'

// A request the push service refuses is logged and skipped: callers store
// on-site notifications and send emails after this, and those must still go
// out. Pass throwOnFailure to be told instead.
export const createPushNotifications = async (
  userAndNotification: [PrivateUser, Notification, string, string][],
  options: { throwOnFailure?: boolean } = {}
) => {
  const pg = createSupabaseDirectClient()
  const expo = createExpoClient()
  const messages: ExpoPushMessageWithNotification[] = []

  for (const [privateUser, notification, title, body] of userAndNotification) {
    const { sendToMobile } = getNotificationDestinationsForUser(
      privateUser,
      notification.reason
    )
    if (!sendToMobile) continue

    const pushToken = privateUser.pushToken
    if (!Expo.isExpoPushToken(pushToken)) {
      log.error(
        `Push token ${tokenRef(pushToken)} is not a valid Expo push token`,
        { userId: privateUser.id }
      )
      continue
    }

    messages.push({
      to: pushToken,
      channelId: 'default',
      title,
      body,
      data: notification,
    })
  }
  const chunks = expo.chunkPushNotifications(messages)
  // chunkPushNotifications preserves order, and sendPushNotificationsAsync
  // returns one ticket per message in the same order. Track the running offset
  // into `messages` so each ticket maps back to the message (and recipient) it
  // came from. The previous code indexed into post-partition/post-filter arrays,
  // which misattributed tickets and could delete the wrong user's push token.
  let messageOffset = 0
  // Pushes Expo accepted (ok tickets), returned for callers that report it.
  let accepted = 0
  for (const chunk of chunks) {
    let tickets: ExpoPushTicket[]
    try {
      tickets = await expo.sendPushNotificationsAsync(chunk)
    } catch (error) {
      if (options.throwOnFailure) throw error
      // The message only: the error's details can list push tokens.
      log.error(`Failed to send ${chunk.length} push notifications`, {
        error: String(error),
      })
      messageOffset += chunk.length
      continue
    }

    const values: {
      id: string
      receipt_status: string
      user_id: string
      notification_id: string
      status: string
    }[] = []

    await Promise.all(
      tickets.map(async (ticket, i) => {
        const message = messages[messageOffset + i]
        if (ticket.status === 'ok') {
          accepted++
          values.push({
            id: ticket.id,
            receipt_status: 'not-checked',
            user_id: message.data.userId,
            notification_id: message.data.id,
            status: ticket.status,
          })
        } else if (ticket.status === 'error') {
          const isDeviceGone = ticket.details?.error === 'DeviceNotRegistered'
          log[isDeviceGone ? 'warn' : 'error'](
            'Error generating push notification, ticket:',
            { ticket }
          )
          if (isDeviceGone) {
            // The device this token belonged to is gone; clear it so we stop
            // trying to push to it.
            await updatePrivateUser(pg, message.data.userId, {
              pushToken: FieldVal.delete(),
            })
          }
        }
      })
    )

    if (values.length > 0) {
      await bulkInsert(pg, 'push_notification_tickets', values)
    }

    messageOffset += chunk.length
  }
  return accepted
}
