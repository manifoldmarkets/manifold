// Closing a market and editing a post comment check the caller's bans on every
// request, like the other market control and posting endpoints. Before, they
// relied on the auth check alone, which a website session never had and which
// an API key keeps for up to a minute (helpers/api-key-cache.ts).
const mockPg = {
  multi: jest.fn(),
  oneOrNone: jest.fn(),
  none: jest.fn(),
}
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => mockPg),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(),
  getUser: jest.fn(),
  log: Object.assign(jest.fn(), { info: jest.fn(), warn: jest.fn() }),
  metrics: { inc: jest.fn() },
  sanitizeJsonContent: (c: unknown) => c,
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/supabase/utils', () => ({ updateData: jest.fn() }))
jest.mock('shared/supabase/posts', () => ({ getPost: jest.fn() }))
jest.mock('./create-post-comment', () => ({ revalidatePost: jest.fn() }))
jest.mock('shared/analytics', () => ({ getIp: jest.fn() }))

import type { Request } from 'express'
import { getContract, getUser } from 'shared/utils'
import { updateContract } from 'shared/supabase/contracts'
import { updateData } from 'shared/supabase/utils'
import { closeMarket } from './close-market'
import { editPostComment } from './edit-post-comment'
import { AuthedUser } from './helpers/endpoint'

const req = {} as Request
const creator = {
  uid: 'creator',
  creds: { kind: 'key', data: 'key' },
} as AuthedUser

const userRow = { id: 'creator', username: 'creator', data: {} }
const ban = (ban_type: string) => ({
  id: 1,
  user_id: 'creator',
  ban_type,
  reason: 'test',
  end_time: null,
  ended_at: null,
})
// What onlyUsersWhoCanPerformAction reads: the user row, then active bans.
const withBans = (types: string[]) =>
  mockPg.multi.mockResolvedValue([[userRow], types.map(ban)])

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getContract).mockResolvedValue({
    id: 'c1',
    creatorId: 'creator',
    closeTime: Date.now() + 86_400_000,
  } as never)
})

describe('market/:contractId/close', () => {
  it('refuses a creator banned from market control, before reading the market', async () => {
    withBans(['marketControl'])
    await expect(
      closeMarket({ contractId: 'c1' } as never, creator, req)
    ).rejects.toMatchObject({ code: 403 })
    expect(getContract).not.toHaveBeenCalled()
    expect(updateContract).not.toHaveBeenCalled()
  })

  it('lets a creator with no market control ban close their market', async () => {
    withBans(['posting'])
    await closeMarket({ contractId: 'c1' } as never, creator, req)
    expect(updateContract).toHaveBeenCalledTimes(1)
  })
})

describe('edit-post-comment', () => {
  const props = {
    commentId: 'pc1',
    postId: 'p1',
    content: { type: 'doc', content: [] },
  }

  it('refuses an author banned from posting, before touching the comment', async () => {
    withBans(['posting'])
    await expect(
      editPostComment(props as never, creator, req)
    ).rejects.toMatchObject({ code: 403 })
    expect(getUser).not.toHaveBeenCalled()
    expect(updateData).not.toHaveBeenCalled()
  })

  it('refuses a deleted account', async () => {
    mockPg.multi.mockResolvedValue([
      [{ ...userRow, data: { userDeleted: true } }],
      [],
    ])
    await expect(
      editPostComment(props as never, creator, req)
    ).rejects.toMatchObject({ code: 403 })
    expect(updateData).not.toHaveBeenCalled()
  })
})
