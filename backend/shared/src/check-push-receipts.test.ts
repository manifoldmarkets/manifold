jest.mock('shared/monitoring/log', () => ({
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
const mockNone = jest.fn()
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({
    map: async () => [{ id: 'receipt', userId: 'u1' }],
    none: mockNone,
  }),
}))
const mockGetReceipts = jest.fn()
jest.mock('./expo-client', () => ({
  createExpoClient: () => ({
    chunkPushNotificationReceiptIds: (ids: string[]) => [ids],
    getPushNotificationReceiptsAsync: mockGetReceipts,
  }),
}))
jest.mock('./supabase/users', () => ({ updatePrivateUser: jest.fn() }))
jest.mock('./supabase/utils', () => ({
  FieldVal: { delete: () => 'deleted' },
}))

import { log } from 'shared/monitoring/log'
import { checkPushNotificationReceipts } from './check-push-receipts'
import { updatePrivateUser } from './supabase/users'

const LINE = 'There was an error sending a notification: No.'

beforeEach(() => jest.clearAllMocks())

const checkReceipt = async (details?: { error: string }) => {
  mockGetReceipts.mockResolvedValue({
    receipt: { status: 'error', message: 'No.', details },
  })
  await checkPushNotificationReceipts()
}

it('warns about a device that is gone, and forgets its token', async () => {
  await checkReceipt({ error: 'DeviceNotRegistered' })
  expect(log.warn).toHaveBeenCalledWith(LINE)
  expect(log.error).not.toHaveBeenCalled()
  expect(updatePrivateUser).toHaveBeenCalledWith(expect.anything(), 'u1', {
    pushToken: 'deleted',
  })
  expect(mockNone).toHaveBeenCalledWith(expect.any(String), [
    'error',
    'DeviceNotRegistered',
    'receipt',
  ])
})

it.each([{ error: 'InvalidCredentials' }, undefined])(
  'logs any other failed push as an error: %p',
  async (details) => {
    await checkReceipt(details)
    expect(log.error).toHaveBeenCalledWith(LINE)
    expect(log.warn).not.toHaveBeenCalled()
    expect(updatePrivateUser).not.toHaveBeenCalled()
    expect(mockNone).toHaveBeenCalledWith(expect.any(String), [
      'error',
      details?.error ?? null,
      'receipt',
    ])
  }
)
