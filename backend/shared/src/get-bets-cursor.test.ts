// GET /v0/bets looks up the bet named by `before` or `after` to know where to
// start. Whatever went wrong in that lookup was answered as "bet not found",
// a database failure included. A script reading that stops, or drops a bet
// that exists, where it should try again.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/bets', () => ({
  getBetsWithFilter: jest.fn(async () => []),
}))

import { getBetsInternal } from 'api/get-bets'
import { APIError } from 'common/api/utils'
import { getBetsWithFilter } from 'shared/supabase/bets'
import { createSupabaseDirectClient } from 'shared/supabase/init'

const databaseError = Object.assign(
  new Error('canceling statement due to statement timeout'),
  { code: '57014' }
)

const useDatabase = (read: () => Promise<{ createdTime: number } | null>) =>
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    // As in pg-promise, a converter still runs, with null, on no row.
    oneOrNone: async (
      _sql: string,
      _values: unknown[],
      convert = (row: { createdTime: number } | null): unknown => row
    ) => convert(await read()),
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)

const list = (cursor: { before?: string; after?: string }) =>
  getBetsInternal({ contractId: 'market', limit: 10, ...cursor })

describe.each(['before', 'after'] as const)('%s a bet', (param) => {
  it('starts from the time of that bet', async () => {
    useDatabase(async () => ({ createdTime: 1000 }))
    await list({ [param]: 'bet' })
    expect(getBetsWithFilter).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ [`${param}Time`]: 1000 })
    )
  })

  it('answers "not found" when there is no such bet', async () => {
    useDatabase(async () => null)
    const error = await list({ [param]: 'none' }).catch((e) => e)
    expect(error).toBeInstanceOf(APIError)
    expect(error).toMatchObject({
      code: 404,
      message: `Bet specified in ${param} parameter not found`,
    })
  })

  it('passes a database error on, for the API to answer with a 500', async () => {
    useDatabase(async () => {
      throw databaseError
    })
    await expect(list({ [param]: 'bet' })).rejects.toBe(databaseError)
  })
})
