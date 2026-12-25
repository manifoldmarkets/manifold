// A job alert whose pushes failed must not read as a confirmed send: its
// record then blocks sending the same alert to the same people again.
jest.mock('shared/monitoring/log', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))
const sendPushNotificationsAsync = jest.fn()
jest.mock('shared/expo-client', () => ({
  createExpoClient: () => ({
    chunkPushNotifications: (messages: unknown[]) => [messages],
    sendPushNotificationsAsync,
  }),
}))

import { sendJobAlert } from 'api/admin-job-alert'
import { PrivateUser } from 'common/user'
import { getDefaultNotificationPreferences } from 'common/user-notification-preferences'
import * as init from './supabase/init'

afterEach(() => jest.restoreAllMocks())

it('marks a job alert uncertain when the push service fails', async () => {
  const pg = {} as ReturnType<typeof init.createSupabaseDirectClient>
  jest.spyOn(init, 'createSupabaseDirectClient').mockReturnValue(pg)
  sendPushNotificationsAsync.mockRejectedValue(
    new Error('push service is down')
  )
  const match = {
    user: {
      userId: 'u1',
      channels: { notification: false, push: true, email: false },
    },
    privateUser: {
      id: 'u1',
      pushToken: 'ExponentPushToken[u1]',
      notificationPreferences: {
        ...getDefaultNotificationPreferences(),
        job_alerts: ['mobile'],
      },
    } as unknown as PrivateUser,
  } as unknown as Parameters<typeof sendJobAlert>[1][number]

  const counts = await sendJobAlert(
    pg,
    [match],
    { title: 'New role', body: 'Details' } as Parameters<
      typeof sendJobAlert
    >[2],
    'https://example.com/jobs',
    'alert'
  )

  expect(sendPushNotificationsAsync).toHaveBeenCalledTimes(1)
  expect(counts).toMatchObject({ push: 0, uncertain: true })
})
