// A cancelled bounty is resolved and should take no more mana: before, adding
// to one debited the caller, and the creator could cancel again to collect it.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getUser: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/supabase/utils', () => ({
  FieldVal: { increment: (n: number) => ({ increment: n }) },
}))
jest.mock('./run-txn', () => ({
  runTxnInBetQueue: jest.fn(async (_tx: unknown, data: object) => data),
}))

import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updateContract } from 'shared/supabase/contracts'
import { getContract, getUser } from 'shared/utils'
import { runTxnInBetQueue } from './run-txn'
import { runAddBountyTxn, runCancelBountyTxn } from './run-bounty-txn'

const tx = { oneOrNone: jest.fn() }

const bounty = (props: object = {}) => ({
  id: 'b1',
  outcomeType: 'BOUNTIED_QUESTION',
  creatorId: 'creator',
  isResolved: false,
  bountyLeft: 500,
  ...props,
})

const add = () =>
  runAddBountyTxn({
    fromId: 'donor',
    fromType: 'USER',
    toId: 'b1',
    toType: 'CONTRACT',
    amount: 100,
    token: 'M$',
    category: 'BOUNTY_ADDED',
  })

const cancel = (amount: number) =>
  runCancelBountyTxn({
    fromId: 'b1',
    fromType: 'CONTRACT',
    toId: 'creator',
    toType: 'USER',
    amount,
    token: 'M$',
    category: 'BOUNTY_CANCELED',
  })

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    tx: (fn: (t: typeof tx) => unknown) => fn(tx),
  } as never)
  jest.mocked(getUser).mockResolvedValue({ id: 'creator' } as never)
})

describe('adding to a bounty', () => {
  it('works while the bounty is open', async () => {
    jest.mocked(getContract).mockResolvedValue(bounty() as never)
    await add()
    expect(runTxnInBetQueue).toHaveBeenCalledTimes(1)
    expect(updateContract).toHaveBeenCalledTimes(1)
  })

  it('is refused once the bounty is cancelled, and moves no mana', async () => {
    jest
      .mocked(getContract)
      .mockResolvedValue(bounty({ isResolved: true, bountyLeft: 0 }) as never)
    await expect(add()).rejects.toMatchObject({ code: 403 })
    expect(runTxnInBetQueue).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
  })
})

describe('cancelling a bounty', () => {
  it('pays the creator what is left while the bounty is open', async () => {
    jest.mocked(getContract).mockResolvedValue(bounty() as never)
    await cancel(500)
    expect(runTxnInBetQueue).toHaveBeenCalledTimes(1)
    expect(updateContract).toHaveBeenCalledWith(
      tx,
      'b1',
      expect.objectContaining({ isResolved: true })
    )
  })

  it('is refused a second time, even with bounty left', async () => {
    jest
      .mocked(getContract)
      .mockResolvedValue(bounty({ isResolved: true, bountyLeft: 500 }) as never)
    await expect(cancel(500)).rejects.toMatchObject({ code: 403 })
    expect(runTxnInBetQueue).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
  })
})
