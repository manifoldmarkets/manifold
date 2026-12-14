import { PGlite } from '@electric-sql/pglite'
import { anonymizeUser } from 'api/anonymize-user'
import { ENV_CONFIG } from 'common/envs/constants'
import { PrivateUser, User } from 'common/user'
import * as random from 'common/util/random'
import {
  isAnonymizedIdentity,
  revalidateContractPages,
  scrubUserIdentityCaches,
  updateUserDenormalizedFields,
} from './anonymize-user-caches'
import { createSupabaseDirectClient, pgp } from './supabase/init'
import {
  getPrivateUser,
  getUser,
  log,
  revalidateContractStaticProps,
} from './utils'
import { scrubAnonymizedUserCaches } from '../../scripts/scrub-anonymized-user-caches'

jest.mock('../../scripts/run-script', () => ({ runScript: jest.fn() }))
jest.mock('./supabase/init', () => ({
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('./utils', () => ({
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  revalidateContractStaticProps: jest.fn(),
}))
jest.mock('./analytics', () => ({ trackPublicEvent: jest.fn() }))
jest.mock('./websockets/helpers', () => ({
  broadcastUpdatedUser: jest.fn(),
  broadcastUpdatedPrivateUser: jest.fn(),
}))
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))

jest.setTimeout(60_000)
let db: PGlite
const query = (sql: string, params?: unknown) =>
  db.query<Record<string, unknown>>(pgp.as.format(sql, params))
const one = async (sql: string, params?: unknown) => {
  const { rows } = await query(sql, params)
  if (rows.length !== 1) throw new Error('Expected a single row')
  return rows[0]
}

// pg-promise formats the production SQL. Run it in PostgreSQL, including
// the savepoint used when the backfill holds a lock on the user.
let inTransaction = false
const pg = {
  one,
  oneOrNone: async (sql: string, params?: unknown) =>
    (await query(sql, params)).rows[0] ?? null,
  manyOrNone: async (sql: string, params?: unknown) =>
    (await query(sql, params)).rows,
  none: query,
  result: async (sql: string, params: unknown) => ({
    rowCount: (await query(sql, params)).affectedRows,
  }),
  tx: async (run: (tx: unknown) => Promise<unknown>) => {
    const nested = inTransaction
    await db.exec(nested ? 'savepoint scrub' : 'begin')
    inTransaction = true
    try {
      const result = await run(pg)
      await db.exec(nested ? 'release savepoint scrub' : 'commit')
      return result
    } catch (error) {
      await db.exec(nested ? 'rollback to savepoint scrub' : 'rollback')
      throw error
    } finally {
      inTransaction = nested
    }
  },
} as unknown as ReturnType<typeof createSupabaseDirectClient>

const identity = {
  name: 'Deleted User uPRQ',
  username: 'deleted_9ISg0td6',
  avatarUrl: '',
}
const creator = {
  creatorName: identity.name,
  creatorUsername: identity.username,
  creatorAvatarUrl: '',
}
const author = {
  userName: identity.name,
  userUsername: identity.username,
  userAvatarUrl: '',
}
const columns = {
  creator_id: 'target',
  creator_name: identity.name,
  creator_username: identity.username,
  creator_avatar_url: '',
}
const counts = {
  contracts: 1,
  contract_comments: 1,
  old_posts: 1,
  contract_bets: 1,
  user_contract_metrics: 1,
  chart_annotations: 1,
  dashboards: 1,
  posts: 1,
}
const pages = [
  { slug: 'target-market', creatorUsername: 'target-old' },
  { slug: 'target-market', creatorUsername: identity.username },
  { slug: 'other-market', creatorUsername: 'other-old' },
]

beforeAll(async () => {
  db = new PGlite({ parsers: { 20: Number } })
  await db.exec(`
    create table users (id text primary key, name text, username text, data jsonb);
    create table private_users (id text primary key, data jsonb);
    create table contracts (id text primary key, creator_id text, slug text, data jsonb);
    create table contract_comments (user_id text, contract_id text, data jsonb);
    create table old_posts (creator_id text, data jsonb);
    create table contract_bets (user_id text, bet_id text, data jsonb);
    create table user_contract_metrics (user_id text, contract_id text, data jsonb);
    create table chart_annotations (creator_id text, creator_name text, creator_username text, creator_avatar_url text);
    create table dashboards (like chart_annotations);
    create table posts (user_id text, user_name text, user_username text, user_avatar_url text);
  `)
})
afterAll(async () => {
  await db.close()
})
afterEach(() => jest.restoreAllMocks())

beforeEach(async () => {
  jest.clearAllMocks()
  jest.mocked(createSupabaseDirectClient).mockReturnValue(pg)
  await db.exec(`
    truncate users, private_users, contracts, contract_comments, old_posts,
      contract_bets, user_contract_metrics, chart_annotations, dashboards, posts;
    insert into users values
      ('target', 'Deleted User uPRQ', 'deleted_9ISg0td6', '{"userDeleted":true,"avatarUrl":""}'),
      ('other', 'Deleted User cN0y', 'deleted_phl0uzdE', '{"userDeleted":false}'),
      ('real', 'deleted_cat', 'deleted_cat', '{"userDeleted":true}');
  `)
  for (const id of ['target', 'other']) {
    const old = id + '-old'
    await db.exec(
      pgp.as.format(
        `
      insert into private_users values ($1, $2:json);
      insert into contracts values ($1, $1, $3, $4:json);
      insert into old_posts values ($1, $4:json);
      insert into contract_comments values ($1, $5, $6:json);
      insert into contract_bets values
        ($1, 'legacy', $7:json), ($1, 'modern', '{"amount":8}');
      insert into user_contract_metrics values
        ($1, 'legacy', $8:json), ($1, 'modern', '{"profit":42}');
      insert into chart_annotations values ($1, 'Old', $9, 'old.png');
      insert into dashboards values ($1, 'Old', $9, 'old.png');
      insert into posts values ($1, 'Old', $9, 'old.png');
    `,
        [
          id,
          {
            email: 'current@example.invalid',
            old_e_mail: 'old@example.invalid',
            keep: true,
          },
          id + '-market',
          {
            creatorName: 'Old',
            creatorUsername: old,
            creatorAvatarUrl: 'old.png',
            keep: true,
          },
          id === 'target' ? 'other' : 'target',
          {
            userName: 'Old',
            userUsername: old,
            userAvatarUrl: 'old.png',
            keep: true,
          },
          {
            userAvatarUrl: 'old.png',
            amount: 12,
            isApi: true,
            isRedemption: false,
            isAutoRedemption: false,
          },
          { userUsername: old, profit: 3 },
          old,
        ]
      )
    )
  }
})

const stored = async (id: string) => ({
  user: await one('select * from users where id = $1', [id]),
  privateUser: await one('select * from private_users where id = $1', [id]),
  contract: await one('select * from contracts where creator_id = $1', [id]),
  comment: await one('select * from contract_comments where user_id = $1', [
    id,
  ]),
  oldPost: await one('select * from old_posts where creator_id = $1', [id]),
  bet: await one(
    "select * from contract_bets where user_id = $1 and bet_id = 'legacy'",
    [id]
  ),
  modernBet: await one(
    "select * from contract_bets where user_id = $1 and bet_id = 'modern'",
    [id]
  ),
  metric: await one(
    "select * from user_contract_metrics where user_id = $1 and contract_id = 'legacy'",
    [id]
  ),
  modernMetric: await one(
    "select * from user_contract_metrics where user_id = $1 and contract_id = 'modern'",
    [id]
  ),
  annotation: await one(
    'select * from chart_annotations where creator_id = $1',
    [id]
  ),
  dashboard: await one('select * from dashboards where creator_id = $1', [id]),
  post: await one('select * from posts where user_id = $1', [id]),
})

test('a partial rename only merges defined fields on the three original tables', async () => {
  const before = await stored('target')
  const other = await stored('other')
  await updateUserDenormalizedFields(pg, 'target', {
    name: "O'Neil",
    username: undefined,
    avatarUrl: '',
  })
  const data = {
    creatorName: "O'Neil",
    creatorUsername: 'target-old',
    creatorAvatarUrl: '',
    keep: true,
  }
  expect(await stored('target')).toEqual({
    ...before,
    contract: { ...before.contract, data },
    oldPost: { ...before.oldPost, data },
    comment: {
      ...before.comment,
      data: {
        userName: "O'Neil",
        userUsername: 'target-old',
        userAvatarUrl: '',
        keep: true,
      },
    },
  })
  expect(await stored('other')).toEqual(other)
  expect(log).toHaveBeenCalledWith('Updated 1 contracts.')
})

test('scrubs every cache, including partial legacy copies, for this user alone', async () => {
  const before = await stored('target')
  const other = await stored('other')
  const result = await scrubUserIdentityCaches(pg, 'target', identity, {
    clearEmail: true,
  })
  expect(await stored('other')).toEqual(other)
  const after = await stored('target')
  expect(after.modernBet).toEqual(before.modernBet)
  expect(after.modernMetric).toEqual(before.modernMetric)
  expect(after.contract.data).toEqual({ ...creator, keep: true })
  expect(after.oldPost.data).toEqual({ ...creator, keep: true })
  expect(after.comment.data).toEqual({ ...author, keep: true })
  expect(after.bet.data).toEqual({
    ...author,
    amount: 12,
    isApi: true,
    isRedemption: false,
    isAutoRedemption: false,
  })
  expect(after.metric.data).toEqual({ ...author, profit: 3 })
  expect(after.annotation).toEqual(columns)
  expect(after.dashboard).toEqual(columns)
  expect(after.post).toEqual({
    user_id: 'target',
    user_name: identity.name,
    user_username: identity.username,
    user_avatar_url: '',
  })
  expect(after.user).toEqual(before.user)
  expect(after.privateUser.data).toEqual({ keep: true })
  expect(result.counts).toEqual({ ...counts, private_users: 1 })
  expect(result.pages).toHaveLength(3)
  expect(result.pages).toEqual(expect.arrayContaining(pages))
})

test('preserves both addresses without clearEmail and refreshes the previous and stored usernames', async () => {
  const before = await stored('target')
  const result = await scrubUserIdentityCaches(pg, 'target', identity, {
    clearEmail: false,
    previousUsername: 'previous',
  })
  expect((await stored('target')).privateUser).toEqual(before.privateUser)
  expect(result.counts.private_users).toBe(0)
  // Re-anonymizing after an earlier anonymize: the caller knows only the
  // earlier random username, while the market still stores the real one.
  expect(result.pages).toEqual(
    expect.arrayContaining([
      { slug: 'target-market', creatorUsername: 'previous' },
      { slug: 'target-market', creatorUsername: 'target-old' },
      { slug: 'target-market', creatorUsername: identity.username },
    ])
  )
})

test('a late failure rolls back all earlier cache writes', async () => {
  const before = await stored('target')
  await db.exec(
    "alter table posts add constraint keep_name check (user_name = 'Old')"
  )
  try {
    await expect(
      scrubUserIdentityCaches(pg, 'target', identity, { clearEmail: true })
    ).rejects.toThrow('keep_name')
    expect(await stored('target')).toEqual(before)
  } finally {
    await db.exec('alter table posts drop constraint keep_name')
  }
})

test.each([
  ['deleted_9ISg0td6', 'Deleted User uPRQ'],
  ['deleted_phl0uzdE', 'Deleted User cN0y'],
  // Include letters and digits the current random bit mask skips.
  ['deleted_1abCD7Tx', 'Deleted User Z4kJ'],
])('recognizes the generated identity %s', (username, name) => {
  expect(isAnonymizedIdentity(username, name)).toBe(true)
})

test.each([
  ['deleted_accnt', 'deleted_accnt'],
  ['deleted_cat', 'deleted_cat'],
  ['deleted_9ISg0td6', 'Real Name'],
  ['deleted_9ISg0td', identity.name],
  ['deleted_9ISg0td6z', identity.name],
  ['deleted_9ISg0td_', identity.name],
  [identity.username, 'Deleted User uPR-'],
  [identity.username, 'Deleted User uPRQ1'],
])('rejects %s / %s', (username, name) => {
  expect(isAnonymizedIdentity(username, name)).toBe(false)
})

test('revalidates distinct paths with limited concurrency and continues after failures', async () => {
  let active = 0
  let peak = 0
  const revalidate = jest.mocked(revalidateContractStaticProps)
  revalidate.mockImplementation(async (page) => {
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    if (page.slug === 'target-market') throw new Error('unavailable')
  })
  await revalidateContractPages([...pages, { ...pages[1] }], 2)
  expect(peak).toBe(2)
  expect(revalidate.mock.calls.map(([page]) => page)).toEqual(pages)
  expect(log.error).toHaveBeenCalledTimes(2)
  revalidate.mockReset()
})

test('anonymizing an already deleted user rotates the identity and defers revalidation', async () => {
  jest
    .mocked(getUser)
    .mockResolvedValue({ id: 'target', ...identity, userDeleted: true } as User)
  jest.mocked(getPrivateUser).mockResolvedValue({ id: 'target' } as PrivateUser)
  jest
    .spyOn(random, 'randomString')
    .mockReturnValueOnce('abcdefgh')
    .mockReturnValueOnce('ABCD')
  const response = await anonymizeUser(
    { userId: 'target' },
    { uid: ENV_CONFIG.adminIds[0] } as Parameters<typeof anonymizeUser>[1],
    {} as Parameters<typeof anonymizeUser>[2]
  )
  if (!('continue' in response)) throw new Error('Missing continuation')
  expect(response.result).toEqual({
    success: true,
    newName: 'Deleted User ABCD',
    newUsername: 'deleted_abcdefgh',
  })
  const after = await stored('target')
  expect(after.user).toMatchObject({
    name: response.result.newName,
    username: response.result.newUsername,
    data: { userDeleted: true, avatarUrl: '' },
  })
  expect(after.privateUser.data).toEqual({ keep: true })
  expect(after.bet.data).toMatchObject({
    userUsername: response.result.newUsername,
  })
  expect(revalidateContractStaticProps).not.toHaveBeenCalled()
  await response.continue()
  expect(revalidateContractStaticProps).toHaveBeenCalledWith(pages[1])
  expect(revalidateContractStaticProps).toHaveBeenCalledWith({
    slug: 'target-market',
    creatorUsername: response.result.newUsername,
  })
})

describe('backfill', () => {
  test('dry run counts differences and reports only address presence without writing', async () => {
    const before = await stored('target')
    const print = jest.spyOn(console, 'log').mockImplementation(() => {})
    await scrubAnonymizedUserCaches(pg, [])
    expect(print).toHaveBeenCalledTimes(2)
    expect(print).toHaveBeenCalledWith('target', identity.username, {
      ...counts,
      email: 'yes',
      old_e_mail: 'yes',
    })
    expect(JSON.stringify(print.mock.calls)).not.toContain('@')
    expect(await stored('target')).toEqual(before)
    expect(revalidateContractStaticProps).not.toHaveBeenCalled()
  })

  test.each([
    ['--clear-emails'],
    ['--apply', '--user-ids='],
    ['--apply', '--user-ids=target,missing'],
    ['--apply', '--user-ids=target,other'],
    ['--apply', '--user-ids=target,real'],
  ])(
    'refuses unsafe flags or selections before writing (%s %s)',
    async (...args) => {
      const before = await stored('target')
      await expect(scrubAnonymizedUserCaches(pg, args)).rejects.toThrow()
      expect(await stored('target')).toEqual(before)
    }
  )

  test('apply reuses the stored identity, only clears email on request, and leaves no differences', async () => {
    const print = jest.spyOn(console, 'log').mockImplementation(() => {})
    await db.exec(
      `update users set data = data || '{"avatarUrl":"current.png"}' where id = 'target'`
    )
    const before = await stored('target')
    await scrubAnonymizedUserCaches(pg, ['--apply', '--user-ids=target'])
    const after = await stored('target')
    expect(after.user).toEqual(before.user)
    expect(after.privateUser).toEqual(before.privateUser)
    expect(after.metric.data).toEqual({
      ...author,
      profit: 3,
      userAvatarUrl: 'current.png',
    })
    expect(revalidateContractStaticProps).toHaveBeenCalledTimes(3)
    expect(print).toHaveBeenCalledWith('target', identity.username, {
      ...counts,
      private_users: 0,
    })
    await scrubAnonymizedUserCaches(pg, ['--apply', '--clear-emails'])
    expect((await stored('target')).privateUser.data).toEqual({ keep: true })
    await scrubAnonymizedUserCaches(pg, [])
    expect(print).toHaveBeenLastCalledWith('target', identity.username, {
      contracts: 0,
      contract_comments: 0,
      old_posts: 0,
      contract_bets: 0,
      user_contract_metrics: 0,
      chart_annotations: 0,
      dashboards: 0,
      posts: 0,
      email: 'no',
      old_e_mail: 'no',
    })
    expect(JSON.stringify(print.mock.calls)).not.toContain('@')
  })
})
