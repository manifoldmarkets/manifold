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
jest.mock('./supabase/utils', () => ({
  bulkInsert: jest.fn(),
  FieldVal: { delete: () => 'deleted' },
}))
const mockSend = jest.fn()
jest.mock('./expo-client', () => ({
  createExpoClient: () => ({
    chunkPushNotifications: (messages: unknown[]) =>
      messages.length ? [messages] : [],
    sendPushNotificationsAsync: mockSend,
  }),
}))

import { Notification } from 'common/notification'
import { PrivateUser } from 'common/user'
import { createPushNotifications } from './create-push-notifications'
import { updatePrivateUser } from './supabase/users'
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

it.each([
  // The app was uninstalled, or its notifications turned off.
  { error: 'DeviceNotRegistered', level: 'warn', clears: true },
  // Our own credentials or message are wrong.
  { error: 'MismatchSenderId', level: 'error', clears: false },
  { error: 'MessageTooBig', level: 'error', clears: false },
] as const)(
  'logs a push refused with $error at level $level',
  async ({ error, level, clears }) => {
    const ticket = { status: 'error', message: 'No.', details: { error } }
    mockSend.mockResolvedValue([ticket])
    const sent = await createPushNotifications([
      [
        { id: 'u1', pushToken: 'ExponentPushToken[device]' } as PrivateUser,
        { id: 'n1', userId: 'u1', reason: 'tagged_user' } as Notification,
        'title',
        'body',
      ],
    ])
    expect(sent).toBe(0)
    expect(log[level]).toHaveBeenCalledWith(
      'Error generating push notification, ticket:',
      { ticket }
    )
    expect(log[level === 'warn' ? 'error' : 'warn']).not.toHaveBeenCalled()
    expect(updatePrivateUser).toHaveBeenCalledTimes(clears ? 1 : 0)
  }
)
