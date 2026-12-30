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
const sendPushNotificationsAsync = jest.fn()
jest.mock('./expo-client', () => ({
  createExpoClient: () => ({
    // Real chunks hold 100 messages; one each is enough to test a failure.
    chunkPushNotifications: (messages: unknown[]) => messages.map((m) => [m]),
    sendPushNotificationsAsync,
  }),
}))

import { Notification } from 'common/notification'
import { PrivateUser } from 'common/user'
import { createPushNotifications } from './create-push-notifications'
import { bulkInsert } from './supabase/utils'
import { log } from './utils'

beforeEach(() => jest.clearAllMocks())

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

describe('when the push service refuses one request', () => {
  const pushes = ['u1', 'u2'].map(
    (id) =>
      [
        { id, pushToken: `ExponentPushToken[${id}]` } as PrivateUser,
        { id: `n-${id}`, userId: id, reason: 'tagged_user' } as Notification,
        'title',
        'body',
      ] as [PrivateUser, Notification, string, string]
  )
  beforeEach(() => {
    sendPushNotificationsAsync
      .mockReset()
      .mockRejectedValueOnce(new Error('push service is down'))
      .mockResolvedValueOnce([{ status: 'ok', id: 'ticket-2' }])
  })

  it('logs it, sends the rest and does not throw', async () => {
    await expect(createPushNotifications(pushes)).resolves.toBe(1)
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(bulkInsert).toHaveBeenCalledTimes(1)
    expect(jest.mocked(bulkInsert).mock.calls[0][2]).toEqual([
      expect.objectContaining({ id: 'ticket-2', user_id: 'u2' }),
    ])
  })

  it('throws at once for a caller that asks to be told', async () => {
    await expect(
      createPushNotifications(pushes, { throwOnFailure: true })
    ).rejects.toThrow('push service is down')
    expect(sendPushNotificationsAsync).toHaveBeenCalledTimes(1)
    expect(bulkInsert).not.toHaveBeenCalled()
  })
})
