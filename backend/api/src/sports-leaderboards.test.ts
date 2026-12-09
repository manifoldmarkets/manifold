jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => ({})),
}))
jest.mock('shared/supabase/sports-leaderboards', () => ({
  getSportsLeaderboards: jest.fn(async () => ({
    profit: [],
    creator: [],
    updatedTime: null,
  })),
}))

import { getSportsLeaderboards } from 'shared/supabase/sports-leaderboards'
import { topicBoardKey } from 'common/sports-leaderboards'
import { sportsLeaderboards } from './sports-leaderboards'

const read = sportsLeaderboards as (
  props: Parameters<typeof sportsLeaderboards>[0]
) => ReturnType<typeof sportsLeaderboards>

it("reads a family page's board by the family's key", async () => {
  for (const sport of ['basketball', 'racing', 'baseball', 'nba']) {
    jest.mocked(getSportsLeaderboards).mockClear()
    await read({ sport, userId: 'u1' })
    expect(getSportsLeaderboards).toHaveBeenCalledWith(
      expect.anything(),
      sport,
      'u1'
    )
  }
})

it("reads a topic's board, or All's", async () => {
  jest.mocked(getSportsLeaderboards).mockClear()
  await read({ topic: 't1' })
  expect(getSportsLeaderboards).toHaveBeenCalledWith(
    expect.anything(),
    topicBoardKey('t1'),
    undefined
  )
  await read({})
  expect(getSportsLeaderboards).toHaveBeenLastCalledWith(
    expect.anything(),
    'all',
    undefined
  )
})
