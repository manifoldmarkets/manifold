import { Contract } from 'common/contract'
import { Notification } from 'common/notification'
import { PrivateUser, User } from 'common/user'
import {
  getDefaultNotificationPreferences,
  notification_destination_types,
} from 'common/user-notification-preferences'
import { createPushNotifications } from '../create-push-notifications'
import { createNewAnswerOnContractNotification } from './create-new-answer-on-contract-notification'

const map = jest.fn()
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({ map }),
}))
jest.mock('shared/supabase/notifications', () => ({
  bulkInsertNotifications: jest.fn(),
}))
jest.mock('../emails', () => ({ sendNewAnswerEmail: jest.fn() }))
// Copied at the time of the call: a list filled only afterwards would look
// right in jest's own record, which keeps a reference to it.
const pushed: [string, string, string][] = []
jest.mock('../create-push-notifications', () => ({
  createPushNotifications: jest.fn(
    async (list: [PrivateUser, Notification, string, string][]) => {
      pushed.push(
        ...list.map(
          ([user, , title, body]) =>
            [user.id, title, body] as [string, string, string]
        )
      )
    }
  ),
}))

const follower = (
  id: string,
  mine: notification_destination_types[],
  watched: notification_destination_types[]
) =>
  ({
    id,
    pushToken: `ExponentPushToken[${id}]`,
    blockedUserIds: [],
    blockedByUserIds: [],
    notificationPreferences: {
      ...getDefaultNotificationPreferences(),
      all_answers_on_my_markets: mine,
      all_answers_on_watched_markets: watched,
    },
  } as unknown as PrivateUser)

it('pushes a new answer once to each follower who asked for it', async () => {
  map.mockResolvedValue([
    follower('creator', ['browser', 'mobile'], ['browser', 'mobile']),
    follower('mobile-off', ['mobile'], ['browser']),
  ])

  await createNewAnswerOnContractNotification(
    'answer',
    { id: 'answerer', name: 'Ann' } as User,
    'Maybe',
    { id: 'market', creatorId: 'creator', question: 'Who wins?' } as Contract
  )

  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  expect(pushed).toEqual([['creator', 'Ann answered Who wins?', 'Maybe']])
})
