// Sending mana: once the transfer is committed, a notification that fails must
// not reach the sender as an error, or they send the mana again. Real handler
// against a fake client.
jest.mock('./utils', () => ({
  LOCAL_ONLY: true,
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
  getUser: jest.fn(),
  getUsers: jest.fn(),
}))
jest.mock('./supabase/init', () => ({ createSupabaseDirectClient: jest.fn() }))
jest.mock('./supabase/posts', () => ({
  getPost: jest.fn(),
  incrementPostTippedAmount: jest.fn(),
}))
jest.mock('./supabase/users', () => ({
  broadcastUserUpdates: jest.fn(),
  bulkIncrementBalancesQuery: jest.fn(() => ''),
}))
jest.mock('./txn/run-txn', () => ({ insertTxns: jest.fn() }))
jest.mock('./create-notification', () => ({
  createManaPaymentNotification: jest.fn(),
}))
jest.mock('./helpers/fn-queue', () => ({
  betsQueue: { enqueueFn: (fn: () => unknown) => fn() },
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('api/create-post-comment', () => ({ revalidatePost: jest.fn() }))
jest.mock('common/can-send-mana', () => ({
  canSendMana: () => ({ canSend: true }),
}))

import { AuthedUser } from 'api/helpers/endpoint'
import { managram } from 'api/managram'
import { createManaPaymentNotification } from './create-notification'
import { createSupabaseDirectClient } from './supabase/init'
import { insertTxns } from './txn/run-txn'
import { getUser, getUsers, log } from './utils'

const send = () =>
  managram(
    { amount: 10, toIds: ['ann', 'bob'], message: 'hi', token: 'M$' },
    { uid: 'sender' } as AuthedUser,
    {} as any
  )

beforeEach(() => {
  jest.clearAllMocks()
  const tx = { manyOrNone: async () => [], many: async () => [] }
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    tx: (run: (t: typeof tx) => unknown) => run(tx),
  } as any)
  jest
    .mocked(getUser)
    .mockResolvedValue({ id: 'sender', name: 'Sender', balance: 100 } as any)
  jest.mocked(getUsers).mockResolvedValue([{ id: 'ann' }, { id: 'bob' }] as any)
})

it('succeeds, and tells the others, when one notification fails', async () => {
  jest
    .mocked(createManaPaymentNotification)
    .mockRejectedValueOnce(new Error('database busy'))
    .mockResolvedValue(undefined)

  await expect(send()).resolves.toBeUndefined()

  expect(insertTxns).toHaveBeenCalledTimes(1)
  expect(createManaPaymentNotification).toHaveBeenCalledTimes(2)
  expect(log.error).toHaveBeenCalledTimes(1)
})

it('still reports a transfer that fails', async () => {
  jest.mocked(insertTxns).mockRejectedValueOnce(new Error('no transfer'))

  await expect(send()).rejects.toThrow('no transfer')

  expect(createManaPaymentNotification).not.toHaveBeenCalled()
})
