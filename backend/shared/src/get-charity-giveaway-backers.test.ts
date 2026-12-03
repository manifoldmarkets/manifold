const manyOrNone = jest.fn()
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => ({ manyOrNone })),
}))

import { getCharityGiveawayBackers } from 'api/get-charity-giveaway-backers'

type Handler = (props: unknown) => Promise<unknown>
const handler = getCharityGiveawayBackers as unknown as Handler

beforeEach(() => manyOrNone.mockReset())

it("lists one charity's backers, biggest giver first", async () => {
  manyOrNone.mockResolvedValue([
    {
      user_id: 'u1',
      username: 'alice',
      name: 'Alice',
      avatar_url: 'https://a.png',
      total_tickets: 120.5,
      total_mana_spent: 5000,
      num_entries: 3,
      last_entry_ms: 1_700_000_000_000,
      total_backers: 4,
    },
    {
      user_id: 'u2',
      username: 'bob',
      name: 'Bob',
      avatar_url: null,
      total_tickets: 10,
      total_mana_spent: 100,
      num_entries: 1,
      last_entry_ms: 1_690_000_000_000,
      total_backers: 4,
    },
  ])

  await expect(
    handler({ giveawayNum: 7, charityId: 'givewell', limit: 2 })
  ).resolves.toEqual({
    backers: [
      {
        userId: 'u1',
        username: 'alice',
        name: 'Alice',
        avatarUrl: 'https://a.png',
        totalTickets: 120.5,
        totalManaSpent: 5000,
        numEntries: 3,
        lastEntryTime: 1_700_000_000_000,
      },
      {
        userId: 'u2',
        username: 'bob',
        name: 'Bob',
        avatarUrl: '',
        totalTickets: 10,
        totalManaSpent: 100,
        numEntries: 1,
        lastEntryTime: 1_690_000_000_000,
      },
    ],
    // Counts everyone, not just the two that fit under the limit.
    totalBackers: 4,
  })

  const [sql, params] = manyOrNone.mock.calls[0]
  expect(params).toEqual([7, 'givewell', 2])
  expect(sql).toMatch(/WHERE giveaway_num = \$1 AND charity_id = \$2/)
  expect(sql).toMatch(/GROUP BY user_id/)
  expect(sql).toMatch(/LIMIT \$3/)
})

it('says no one backed a charity with no entries', async () => {
  manyOrNone.mockResolvedValue([])
  await expect(
    handler({ giveawayNum: 7, charityId: 'nobody', limit: 100 })
  ).resolves.toEqual({ backers: [], totalBackers: 0 })
})
