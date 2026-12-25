// Hiding a post comment and bulk-deleting spam comments refresh the static page
// they change. typedEndpoint runs a handler's `continue` only next to `result`,
// so these go through the real wrapper rather than calling the handlers.
const mockPg = {
  oneOrNone: jest.fn(),
  manyOrNone: jest.fn(),
  none: jest.fn(),
}
jest.mock('firebase-admin', () => ({
  auth: () => ({ verifyIdToken: async () => ({ user_id: 'mod' }) }),
}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isModId: (id: string) => id === 'mod',
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => mockPg,
}))
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: false,
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  getUser: jest.fn(async (id: string) => ({ id })),
  revalidateContractStaticProps: jest.fn(),
}))
jest.mock('shared/supabase/utils', () => ({ updateData: jest.fn() }))
jest.mock('shared/supabase/posts', () => ({
  getPost: jest.fn(async () => ({ id: 'p1', slug: 'a-post' })),
}))
jest.mock('./create-post-comment', () => ({ revalidatePost: jest.fn() }))
jest.mock('./helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))

import type { Request, Response } from 'express'
import type { APIPath } from 'common/api/schema'
import { revalidateContractStaticProps } from 'shared/utils'
import { revalidatePost } from './create-post-comment'
import { deleteSpamComments } from './delete-spam-comments'
import { updatePostComment } from './edit-post-comment'
import { type APIHandler, typedEndpoint } from './helpers/endpoint'

const call = async <N extends APIPath>(
  name: N,
  handler: APIHandler<N>,
  body: Record<string, unknown>
) => {
  const req = { body, params: {}, get: () => 'Bearer session' }
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await typedEndpoint(name, handler)(
    req as unknown as Request,
    res as unknown as Response,
    next
  )
  expect(next).not.toHaveBeenCalled()
  return JSON.parse(JSON.stringify(res.json.mock.calls[0][0])) // as sent
}

beforeEach(() => jest.clearAllMocks())

it('refreshes the post page when a moderator hides a comment on it', async () => {
  const comment = { id: 'pc1', userId: 'author', hidden: true }
  mockPg.oneOrNone.mockResolvedValue(comment)

  const response = await call('update-post-comment', updatePostComment, {
    commentId: 'pc1',
    postId: 'p1',
    hidden: true,
  })

  expect(response).toEqual({ comment })
  expect(revalidatePost).toHaveBeenCalledTimes(1)
  expect(revalidatePost).toHaveBeenCalledWith({ id: 'p1', slug: 'a-post' })
})

it('refreshes each market that lost comments to a spam clean-up', async () => {
  const markets = [
    { slug: 'one', creatorUsername: 'ann' },
    { slug: 'two', creatorUsername: 'bob' },
  ]
  mockPg.manyOrNone.mockResolvedValue(markets)

  const response = await call('delete-spam-comments', deleteSpamComments, {
    commentIds: ['c1', 'c2', 'c3'],
  })

  expect(response).toEqual({ success: true, deletedCount: 3 })
  expect(
    jest.mocked(revalidateContractStaticProps).mock.calls.map(([c]) => c)
  ).toEqual(markets)
})
