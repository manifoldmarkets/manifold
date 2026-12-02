// A superban takes the user's Yaps off Yap, as a moderator removing each one
// would, within the same size limits as their comments.
jest.mock('shared/analytics', () => ({ trackPublicEvent: jest.fn() }))
jest.mock('shared/resolve-market-helpers', () => ({
  resolveMarketHelper: jest.fn(),
}))
jest.mock('shared/supabase/contracts', () => ({ updateContract: jest.fn() }))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/users', () => ({ updateUser: jest.fn() }))
jest.mock('shared/supabase/utils', () => ({ updateData: jest.fn() }))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  getUserByUsername: jest.fn(),
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  revalidateContractStaticProps: jest.fn(),
  revalidateStaticProps: jest.fn(),
}))
jest.mock('shared/social-posts', () => ({
  lockSocialThread: jest.fn(),
  withdrawLockedPost: jest.fn(),
}))

import { User } from 'common/user'
import { DAY_MS } from 'common/util/time'
import {
  lockSocialThread,
  SocialRow,
  withdrawLockedPost,
} from '../social-posts'
import { createSupabaseDirectClient } from '../supabase/init'
import { getUser, log } from '../utils'
import { superBanUserCore } from './super-ban'

const MOD = 'mod'
const SPAMMER = 'spammer'

let yapIds: string[]
let pg: {
  one: jest.Mock
  map: jest.Mock
  manyOrNone: jest.Mock
  none: jest.Mock
  result: jest.Mock
  tx: jest.Mock
}

const yapRow = (id: string, removed = false) =>
  ({
    id,
    user_id: SPAMMER,
    root_id: id,
    deleted_time: removed ? '2026-12-01T00:00:00Z' : null,
  } as SocialRow)

const repostUndo = () =>
  pg.result.mock.calls.filter(([sql]) =>
    (sql as string).includes('update social_reposts')
  )

beforeEach(() => {
  jest.clearAllMocks()
  yapIds = []
  pg = {
    one: jest.fn().mockResolvedValue({ count: 0 }),
    map: jest.fn(async (sql: string, _values: unknown, fn: any) =>
      sql.includes('from social_posts') ? yapIds.map((id) => fn({ id })) : []
    ),
    manyOrNone: jest.fn().mockResolvedValue([]),
    none: jest.fn().mockResolvedValue(null),
    result: jest.fn().mockResolvedValue({ rowCount: 2 }),
    tx: jest.fn(async (fn) => fn(pg)),
  }
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  jest.mocked(getUser).mockImplementation(
    async (id: string) =>
      ({
        id,
        username: id,
        // Not a new account: the smaller limits apply.
        createdTime: Date.now() - 30 * DAY_MS,
      } as User)
  )
  jest
    .mocked(lockSocialThread)
    .mockImplementation(async (_pg, id) => yapRow(id))
})

test("withdraws each of the user's Yaps as the moderator and undoes their re-Yaps", async () => {
  yapIds = ['post', 'reply', 'mc-comment']
  await superBanUserCore(SPAMMER, MOD, 'spam')

  const [sql, values] = pg.map.mock.calls.find(([q]) =>
    (q as string).includes('from social_posts')
  )!
  expect(values).toEqual([SPAMMER])
  // Their posts, replies and comment copies; not market or trade cards.
  expect(sql).toContain('deleted_time is null')
  expect(sql).toContain(
    "canonical_key is null or canonical_key like 'comment:%'"
  )

  expect(pg.tx).toHaveBeenCalledTimes(3)
  expect(jest.mocked(withdrawLockedPost).mock.calls).toEqual(
    yapIds.map((id) => [pg, yapRow(id), MOD])
  )
  expect(repostUndo()).toHaveLength(1)
  expect(repostUndo()[0][1]).toEqual([SPAMMER])
})

test('a Yap removed while the ban runs is left as it is', async () => {
  yapIds = ['post', 'gone']
  jest
    .mocked(lockSocialThread)
    .mockImplementation(async (_pg, id) => yapRow(id, id === 'gone'))
  await superBanUserCore(SPAMMER, MOD, 'spam')
  expect(
    jest.mocked(withdrawLockedPost).mock.calls.map((c) => c[1].id)
  ).toEqual(['post'])
})

test('one Yap that fails to come off does not stop the others', async () => {
  yapIds = ['a', 'b', 'c']
  jest.mocked(withdrawLockedPost).mockImplementation(async (_tx, post) => {
    if (post.id === 'b') throw new Error('boom')
  })
  await superBanUserCore(SPAMMER, MOD, 'spam')
  expect(withdrawLockedPost).toHaveBeenCalledTimes(3)
  expect(log.error).toHaveBeenCalledWith('Error deleting Yap:', {
    error: expect.any(Error),
    id: 'b',
  })
  expect(repostUndo()).toHaveLength(1)
})

test('an established user with more Yaps than the limit keeps them', async () => {
  yapIds = Array.from({ length: 31 }, (_, i) => `post-${i}`)
  await superBanUserCore(SPAMMER, MOD, 'spam')
  expect(withdrawLockedPost).not.toHaveBeenCalled()
  expect(repostUndo()).toHaveLength(0)
  expect(log).toHaveBeenCalledWith('Not deleting Yaps (>30).')
})

test('a new account has the larger limit', async () => {
  jest
    .mocked(getUser)
    .mockImplementation(
      async (id: string) =>
        ({ id, username: id, createdTime: Date.now() - DAY_MS } as User)
    )
  yapIds = Array.from({ length: 31 }, (_, i) => `post-${i}`)
  await superBanUserCore(SPAMMER, MOD, 'spam')
  expect(withdrawLockedPost).toHaveBeenCalledTimes(31)
})
