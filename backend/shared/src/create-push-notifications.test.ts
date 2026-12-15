// An invalid push token is logged by a short hash, never itself: the line is
// an ERROR, which the logs and the ops digest keep (round 4).
jest.mock('common/user-notification-preferences', () => ({
  getNotificationDestinationsForUser: () => ({ sendToMobile: true }),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => ({})),
}))
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
}))
jest.mock('./supabase/users', () => ({ updatePrivateUser: jest.fn() }))
jest.mock('./supabase/utils', () => ({ bulkInsert: jest.fn() }))

import { Notification } from 'common/notification'
import { PrivateUser } from 'common/user'
import { createPushNotifications } from './create-push-notifications'
import { log } from './utils'

it('logs an invalid push token by a hash, not the token', async () => {
  const token = 'ExponentPushToken[not-closed-secret-device-id'
  await createPushNotifications([
    [
      { id: 'u1', pushToken: token } as PrivateUser,
      { id: 'n1', userId: 'u1', reason: 'tagged_user' } as Notification,
      'title',
      'body',
    ],
  ])
  expect(log.error).toHaveBeenCalledTimes(1)
  const [line, props] = jest.mocked(log.error).mock.calls[0] as unknown as [
    string,
    unknown
  ]
  expect(line).toMatch(
    /^Push token sha256:[0-9a-f]{8} is not a valid Expo push token$/
  )
  expect(line).not.toContain('secret-device-id')
  expect(props).toEqual({ userId: 'u1' })
})
