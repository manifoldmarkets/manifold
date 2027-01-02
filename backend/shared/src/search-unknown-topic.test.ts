jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))

import {
  getRecentMarkets,
  searchMarketsFull,
  searchMarketsLite,
} from 'api/search-contracts'
import { fullSearchProps, searchProps } from 'common/api/market-search-types'
import { createSupabaseDirectClient } from 'shared/supabase/init'

// No topic has any slug. As in pg-promise, `one` rejects when there is no row
// and `oneOrNone` answers null.
const pg = {
  one: jest.fn(async () => {
    throw new Error('No data returned from the query.')
  }),
  oneOrNone: jest.fn(async () => null),
  map: jest.fn(async () => []),
  multi: jest.fn(async () => []),
}

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})

type Handler = (props: unknown, auth?: { uid: string }) => Promise<unknown>
const endpoints = {
  'search-markets': [searchMarketsLite, searchProps],
  'search-markets-full': [searchMarketsFull, fullSearchProps],
  'recent-markets': [getRecentMarkets, searchProps],
} as const

it.each(Object.entries(endpoints))(
  '%s answers 404 for a topic slug that does not exist',
  async (_name, [handler, props]) => {
    const request = (handler as unknown as Handler)(
      props.parse({ topicSlug: 'no-such-topic' }),
      { uid: 'u1' }
    )
    await expect(request).rejects.toMatchObject({
      name: 'APIError',
      code: 404,
      message: 'No topic has this slug',
    })
    // Not an unfiltered search, which would look like the topic's markets.
    expect(pg.map).not.toHaveBeenCalled()
    expect(pg.multi).not.toHaveBeenCalled()
  }
)
