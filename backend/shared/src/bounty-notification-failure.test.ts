// Bounties: once the mana has moved, a follow-up that fails must not reach the
// caller as an error, or they add or award it again. Real endpoints, with the
// transaction and the notifications faked.
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: true,
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
  getContract: jest.fn(),
  getContractSupabase: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/contract-comments', () => ({
  getComment: async () => ({ userId: 'ann', contractId: 'q' }),
}))
jest.mock('shared/txn/run-bounty-txn', () => ({
  runAddBountyTxn: jest.fn(),
  runCancelBountyTxn: jest.fn(),
}))
jest.mock('shared/bounty', () => ({ awardBounty: jest.fn() }))
jest.mock('shared/create-notification', () => ({
  createBountyAddedNotification: jest.fn(),
  createBountyAwardedNotification: jest.fn(),
  createBountyCanceledNotification: jest.fn(),
}))
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
  authEndpoint: (handler: unknown) => handler,
  validate: (_schema: unknown, body: unknown) => body,
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))

import { addBounty } from 'api/add-bounty'
import { awardBounty } from 'api/award-bounty'
import { cancelbounty } from 'api/cancel-bounty'
import { awardBounty as payAward } from './bounty'
import {
  createBountyAddedNotification,
  createBountyAwardedNotification,
  createBountyCanceledNotification,
} from './create-notification'
import { runAddBountyTxn, runCancelBountyTxn } from './txn/run-bounty-txn'
import { getContract, getContractSupabase, log } from './utils'

const question = {
  id: 'q',
  creatorId: 'creator',
  mechanism: 'none',
  outcomeType: 'BOUNTIED_QUESTION',
  bountyLeft: 50,
}
const txn = { id: 'txn' }
const call = (endpoint: unknown, props: object, uid: string) =>
  (endpoint as (...args: unknown[]) => Promise<unknown>)(props, { uid }, {})

const add = () => call(addBounty, { contractId: 'q', amount: 10 }, 'fan')
const award = () =>
  call(awardBounty, { contractId: 'q', commentId: 'c', amount: 10 }, 'creator')
const cancel = () =>
  call(cancelbounty, { body: { contractId: 'q' } }, 'creator')

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(getContract).mockResolvedValue(question as any)
  jest.mocked(getContractSupabase).mockResolvedValue(question as any)
})

describe.each([
  ['adding', add, runAddBountyTxn, createBountyAddedNotification, txn],
  ['awarding', award, payAward, createBountyAwardedNotification, txn],
  [
    'closing',
    cancel,
    runCancelBountyTxn,
    createBountyCanceledNotification,
    { status: 'success', txn },
  ],
] as [string, () => Promise<unknown>, jest.Mock, jest.Mock, object][])(
  '%s a bounty',
  (_name, run, pay, notify, answer) => {
    it('succeeds when the notification fails', async () => {
      pay.mockResolvedValue(txn)
      notify.mockRejectedValue(new Error('database busy'))

      await expect(run()).resolves.toEqual(answer)

      expect(pay).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(log.error).toHaveBeenCalledTimes(1)
    })

    it('still reports a payment that fails', async () => {
      pay.mockRejectedValue(new Error('not enough mana'))

      await expect(run()).rejects.toThrow('not enough mana')

      expect(notify).not.toHaveBeenCalled()
    })
  }
)

it.each([
  ['adding', add, runAddBountyTxn],
  ['awarding', award, payAward],
] as [string, () => Promise<unknown>, jest.Mock][])(
  '%s succeeds when the question cannot be read afterwards',
  async (_name, run, pay) => {
    pay.mockResolvedValue(txn)
    jest.mocked(getContract).mockRejectedValue(new Error('database busy'))

    await expect(run()).resolves.toEqual(txn)

    expect(log.error).toHaveBeenCalledTimes(1)
  }
)
