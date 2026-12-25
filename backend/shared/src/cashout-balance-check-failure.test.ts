// Cash-out requests: once the cash is debited and the request is filed, the
// balance check that follows must not reach the user as an error, or they ask
// again and do both twice. Real endpoint against a fake client.
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: true,
  getUser: async () => ({ id: 'ann', cashBalance: 100 }),
}))
jest.mock('shared/monitoring/log', () => ({
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('shared/analytics', () => ({ getIp: jest.fn(), track: jest.fn() }))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnInBetQueue: jest.fn() }))
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
  requireSignedInSession: jest.fn(),
}))

import { completeCashoutRequest } from 'api/gidx/complete-cashout-request'
import { SWEEPIES_CASHOUT_FEE } from 'common/economy'
import { log } from './monitoring/log'
import { createSupabaseDirectClient } from './supabase/init'
import { runTxnInBetQueue } from './txn/run-txn'

const AMOUNT = 40
const write = jest.fn()
const checkBalance = jest.fn()
const cashOut = () =>
  (completeCashoutRequest as (...args: unknown[]) => Promise<unknown>)(
    {
      PaymentMethod: {},
      PaymentAmount: {
        manaCash: AMOUNT,
        dollars: AMOUNT - SWEEPIES_CASHOUT_FEE,
      },
    },
    { uid: 'ann' },
    {}
  )

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(runTxnInBetQueue).mockResolvedValue({ id: 'txn' } as any)
  const tx = { none: write, one: async () => 100 - AMOUNT }
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    tx: (run: (t: typeof tx) => unknown) => run(tx),
    one: checkBalance,
  } as any)
})

it('succeeds when the balance check afterwards fails', async () => {
  checkBalance.mockRejectedValue(new Error('database busy'))

  await expect(cashOut()).resolves.toMatchObject({ status: 'success' })

  expect(runTxnInBetQueue).toHaveBeenCalledTimes(1)
  expect(log.error).toHaveBeenCalledTimes(1)
})

it('still logs a balance that is wrong', async () => {
  checkBalance.mockResolvedValue(100)

  await expect(cashOut()).resolves.toMatchObject({ status: 'success' })

  expect(log.error).toHaveBeenCalledTimes(1)
})

it('still reports a request that was not filed', async () => {
  write.mockRejectedValue(new Error('database busy'))

  await expect(cashOut()).rejects.toThrow('database busy')

  expect(checkBalance).not.toHaveBeenCalled()
})
