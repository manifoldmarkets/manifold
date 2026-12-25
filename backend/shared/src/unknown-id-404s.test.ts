// Ids that match nothing are "not found", not a server error.
const pg = {
  // No row matches. As in pg-promise, the converter still runs, with null.
  oneOrNone: jest.fn(
    async (
      _sql: string,
      _values: unknown[],
      convert: (row: null) => unknown = (row) => row
    ) => convert(null)
  ),
  none: jest.fn(),
}
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => pg,
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('shared/utils', () => ({
  getUser: async (id: string) => ({ id }),
  log: jest.fn(),
}))
jest.mock('api/create-post-comment', () => ({ revalidatePost: jest.fn() }))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))

import { cancelBet } from 'api/cancel-bet'
import { editPostComment } from 'api/edit-post-comment'
import { getPostTipInfo } from 'api/get-post-tip-info'

const auth = { uid: 'ann', creds: { kind: 'jwt' } } as never
const req = {} as never

it('cancelling a bet that does not exist', async () => {
  await expect(cancelBet({ betId: 'none' }, auth, req)).rejects.toMatchObject({
    name: 'APIError',
    code: 404,
    message: 'Bet not found',
  })
  expect(pg.none).not.toHaveBeenCalled()
})

it('reading a post that does not exist', async () => {
  await expect(
    getPostTipInfo({ postId: 'none' }, auth, req)
  ).rejects.toMatchObject({
    name: 'APIError',
    code: 404,
    message: 'Post not found',
  })
})

it('editing a forum comment that does not exist', async () => {
  const content = { type: 'doc', content: [] }
  await expect(
    editPostComment({ commentId: 'none', postId: 'p', content }, auth, req)
  ).rejects.toMatchObject({
    name: 'APIError',
    code: 404,
    message: 'Comment none not found',
  })
  expect(pg.none).not.toHaveBeenCalled()
})
