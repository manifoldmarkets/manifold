// A finished poll must keep its result, whoever still has its page open.
const mockTx = { oneOrNone: jest.fn(), none: jest.fn() }
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({
    tx: (run: (t: typeof mockTx) => unknown) => run(mockTx),
  }),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getUser: jest.fn(async (id: string) => ({ id })),
  revalidateContractStaticProps: jest.fn(async () => undefined),
  log: Object.assign(jest.fn(), { info: jest.fn(), warn: jest.fn() }),
  metrics: { inc: jest.fn() },
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/create-notification', () => ({
  createVotedOnPollNotification: jest.fn(),
}))
jest.mock('./helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))

import type { Request } from 'express'
import { HOUR_MS } from 'common/util/time'
import { updateContract } from 'shared/supabase/contracts'
import { getContract } from 'shared/utils'
import { castpollvote } from './cast-poll-vote'
import { AuthedUser } from './helpers/endpoint'

const vote = (poll: object) => {
  jest.mocked(getContract).mockResolvedValue({
    id: 'poll',
    outcomeType: 'POLL',
    uniqueBettorCount: 0,
    options: [
      { id: 'a', text: 'A', votes: 1 },
      { id: 'b', text: 'B', votes: 0 },
    ],
    ...poll,
  } as never)
  return castpollvote(
    { contractId: 'poll', voteId: 'b' } as never,
    { uid: 'voter', creds: { kind: 'key', data: 'key' } } as AuthedUser,
    {} as Request
  )
}

beforeEach(() => jest.clearAllMocks())

describe('cast-poll-vote', () => {
  it.each([
    ['has closed', { closeTime: Date.now() - 1 }],
    ['has a winner', { closeTime: Date.now() + HOUR_MS, isResolved: true }],
  ])('refuses a vote when the poll %s', async (_, poll) => {
    await expect(vote(poll)).rejects.toMatchObject({
      code: 403,
      message: 'This poll is closed',
    })
    expect(updateContract).not.toHaveBeenCalled()
    expect(mockTx.none).not.toHaveBeenCalled()
  })

  it.each([
    ['closes later', { closeTime: Date.now() + HOUR_MS }],
    ['never closes', {}],
  ])('counts a vote when the poll %s', async (_, poll) => {
    await vote(poll)
    expect(jest.mocked(updateContract).mock.calls[0][2]).toMatchObject({
      options: [{ votes: 1 }, { votes: 1 }],
      uniqueBettorCount: 1,
    })
    expect(mockTx.none).toHaveBeenCalledTimes(1)
  })
})
