// The evening streak reminder must name the real deadline: streaks reset at
// midnight Pacific, not a few hours after the reminder.
jest.mock('./create-push-notifications', () => ({
  createPushNotifications: jest.fn(),
}))
jest.mock('./emails', () => ({}))
jest.mock('shared/supabase/notifications', () => ({
  bulkInsertNotifications: jest.fn(),
}))
jest.mock('common/supabase/users', () => ({
  convertPrivateUser: (user: unknown) => user,
}))
jest.mock('common/user-notification-preferences', () => ({
  getNotificationDestinationsForUser: () => ({
    sendToBrowser: true,
    sendToMobile: true,
  }),
}))

import { SupabaseDirectClient } from 'shared/supabase/init'
import { bulkInsertNotifications } from 'shared/supabase/notifications'
import { createBettingStreakExpiringNotification } from './create-notification'
import { createPushNotifications } from './create-push-notifications'

afterEach(() => jest.useRealTimers())

it('says the streak is safe until midnight Pacific, with the date', async () => {
  // 6:30 PM Pacific on Dec 24, when the reminder job runs.
  jest.useFakeTimers({ now: Date.parse('2026-12-25T02:30:00Z') })
  const pg = {
    map: async () => [{ id: 'u1' }],
  } as unknown as SupabaseDirectClient

  await createBettingStreakExpiringNotification([['u1', 7]], pg)

  const [[, , title, body]] = jest.mocked(createPushNotifications).mock
    .calls[0][0]
  expect(title).toBe('7 day streak expiring!')
  expect(body).toBe(
    'Place a prediction by 11:59 PM Pacific on Dec 24 to keep it.'
  )
  expect(bulkInsertNotifications).toHaveBeenCalledTimes(1)
})
