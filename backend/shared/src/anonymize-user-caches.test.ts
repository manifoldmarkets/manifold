import { PGlite } from '@electric-sql/pglite'
import { anonymizeUser } from 'api/anonymize-user'
import { ENV_CONFIG } from 'common/envs/constants'
import * as random from 'common/util/random'
import {
  isAnonymizedIdentity,
  revalidateContractPages,
  revalidateUserPages,
  scrubUserIdentityCaches,
  updateUserDenormalizedFields,
} from './anonymize-user-caches'
import { createSupabaseDirectClient, pgp } from './supabase/init'
import {
  log,
  revalidateContractStaticProps,
  revalidateStaticProps,
} from './utils'
import { scrubAnonymizedUserCaches } from '../../scripts/scrub-anonymized-user-caches'

jest.mock('../../scripts/run-script', () => ({ runScript: jest.fn() }))
jest.mock('./supabase/init', () => ({
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('./utils', () => ({
  log: Object.assign(jest.fn(), { error: jest.fn() }),
  revalidateContractStaticProps: jest.fn(),
  revalidateStaticProps: jest.fn(),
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
  name: 'Deleted User Wx9k',
  username: 'deleted_Ab3dE7gH',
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
  old_post_comments: 1,
  contract_bets: 1,
  user_contract_metrics: 1,
  chart_annotations: 1,
  dashboards: 1,
  posts: 1,
}
const extraMarkets = ['bet-legacy', 'metric-legacy', 'annotation']
const extraPages = extraMarkets.map((slug) => ({
  slug,
  creatorUsername: 'creator',
}))
const pages = [
  { slug: 'target-market', creatorUsername: 'target-old' },
  { slug: 'target-market', creatorUsername: identity.username },
  { slug: 'other-market', creatorUsername: 'other-old' },
]
// Each affected market is also refreshed at its /market/<slug> alias.
const withAliases = (list: { slug: string; creatorUsername: string }[]) => [
  ...list,
  ...Array.from(new Set(list.map(({ slug }) => slug))).map((slug) => ({
    slug,
    creatorUsername: 'market',
  })),
]

beforeAll(async () => {
  db = new PGlite({ parsers: { 20: Number } })
  await db.exec(`
    create table users (id text primary key, name text, username text, data jsonb);
    create table private_users (id text primary key, data jsonb);
    create table contracts (id text primary key, creator_id text, slug text, data jsonb);
    create table contract_comments (user_id text, contract_id text, data jsonb,
      comment_id text default gen_random_uuid()::text, primary key (contract_id, comment_id));
    create table old_posts (id text primary key, creator_id text, data jsonb);
    create table old_post_comments (user_id text, post_id text, data jsonb);
    create table contract_bets (user_id text, bet_id text primary key, contract_id text, data jsonb);
    create table bet_updates (n int);
    create function record_update() returns trigger language plpgsql as $$
      begin insert into bet_updates values (1); return null; end $$;
    create trigger bets_updated after update on contract_bets
      for each statement execute function record_update();
    create table user_contract_metrics (user_id text, contract_id text, data jsonb);
    create table chart_annotations (creator_id text, creator_name text, creator_username text, creator_avatar_url text);
    create table dashboards (like chart_annotations);
    alter table chart_annotations add column contract_id text, add column thumbnail_url text;
    alter table dashboards add column slug text;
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
    truncate users, private_users, contracts, contract_comments, old_posts, old_post_comments, bet_updates,
      contract_bets, user_contract_metrics, chart_annotations, dashboards, posts;
    insert into users values
      ('target', 'Deleted User Wx9k', 'deleted_Ab3dE7gH', '{"userDeleted":true,"avatarUrl":""}'),
      ('other', 'Deleted User Mn4p', 'deleted_q2RsT8uV', '{"userDeleted":false}'),
      ('real', 'deleted_dog', 'deleted_dog', '{"userDeleted":true}'),
      ('avatar', 'Deleted User Z4kJ', 'deleted_1abCD7Tx', '{"userDeleted":true,"avatarUrl":"kept.png"}');
    insert into contracts
      select slug, 'creator', slug, '{"creatorUsername":"creator"}'::jsonb
      from unnest(array['bet-legacy','metric-legacy','annotation','modern','bettor','unrelated']) as slug;
  `)
  for (const id of ['target', 'other']) {
    const old = id + '-old'
    await db.exec(
      pgp.as.format(
        `
      insert into private_users values ($1, $2:json);
      insert into contracts values ($1, $1, $3, $4:json);
      insert into old_posts values ($1, $1, $4:json::jsonb || jsonb_build_object('slug', $1 || '-post'));
      insert into old_post_comments values ($1, $5, $6:json);
      insert into contract_comments values ($1, $5, $6:json);
      insert into contract_bets values
        ($1, $1 || '-legacy', 'bet-legacy', $7:json), ($1, $1 || '-modern', 'modern', '{"amount":8}');
      insert into user_contract_metrics values
        ($1, 'metric-legacy', $8:json), ($1, 'modern', '{"profit":42}');
      insert into chart_annotations values ($1, 'Old', $9, 'old.png', 'annotation', 'old.png');
      insert into dashboards values ($1, 'Old', $9, 'old.png', $1 || '-dash');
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
  postComment: await one('select * from old_post_comments where user_id = $1', [
    id,
  ]),
  bet: await one(
    "select * from contract_bets where user_id = $1 and contract_id = 'bet-legacy'",
    [id]
  ),
  modernBet: await one(
    "select * from contract_bets where user_id = $1 and contract_id = 'modern'",
    [id]
  ),
  metric: await one(
    "select * from user_contract_metrics where user_id = $1 and contract_id = 'metric-legacy'",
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
    oldPost: { ...before.oldPost, data: { ...data, slug: 'target-post' } },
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
  expect(after.oldPost.data).toEqual({
    ...creator,
    keep: true,
    slug: 'target-post',
  })
  expect(after.postComment.data).toEqual({ ...author, keep: true })
  expect(after.comment.data).toEqual({ ...author, keep: true })
  expect(after.bet.data).toEqual({
    ...author,
    amount: 12,
    isApi: true,
    isRedemption: false,
    isAutoRedemption: false,
  })
  expect(after.metric.data).toEqual({ ...author, profit: 3 })
  expect(after.annotation).toEqual({
    ...columns,
    contract_id: 'annotation',
    thumbnail_url: null,
  })
  expect(after.dashboard).toEqual({ ...columns, slug: 'target-dash' })
  expect(after.post).toEqual({
    user_id: 'target',
    user_name: identity.name,
    user_username: identity.username,
    user_avatar_url: '',
  })
  expect(after.user).toEqual(before.user)
  expect(after.privateUser.data).toEqual({ keep: true })
  expect(result.counts).toEqual({ ...counts, private_users: 1 })
  const expectedPages = withAliases([...pages, ...extraPages])
  expect(result.pages).toHaveLength(expectedPages.length)
  expect(result.pages).toEqual(expect.arrayContaining(expectedPages))
  expect(result.paths.sort()).toEqual([
    '/news',
    '/news/target-dash',
    '/post/other-post',
    '/post/target-post',
    '/target-old/calibration',
  ])
})

test('changes legacy bettor fields before renaming authors, including other authors on target bets', async () => {
  await db.exec(`
    update contract_comments set data = data || '{"bettorName":"Old","bettorUsername":"target-old"}'
      where user_id = 'target';
    insert into contract_bets values ('third', 'third-bet', 'unrelated', '{}');
    insert into contract_comments values
      ('reader', 'bettor', '{"betId":"target-modern","bettorUsername":"earlier","userName":"Reader"}'),
      ('by-id', 'bettor', '{"bettorId":"target","bettorUsername":"different"}'),
      ('third-party', 'unrelated', '{"betId":"third-bet","bettorUsername":"third","bettorName":"Third"}'),
      ('no-cache', 'unrelated', '{"bettorId":"target"}'),
      ('target', 'other', '{"userUsername":"target-old","bettorUsername":"third","bettorName":"Third","betId":"third-bet"}'),
      ('target', 'other', '{"userUsername":"target-old","bettorUsername":"target-old","betId":"third-bet","case":"adopted"}'),
      ('target', 'other', '{"userUsername":"target-old","bettorUsername":"target-old","bettorId":"third","case":"other-id"}'),
      ('name-only', 'bettor', '{"bettorId":"target","bettorName":"Old"}');
  `)
  const print = jest.spyOn(console, 'log').mockImplementation(() => {})
  await scrubAnonymizedUserCaches(pg, [])
  expect(print).toHaveBeenLastCalledWith(
    'target',
    identity.username,
    expect.objectContaining({ contract_comments: 7 })
  )
  const { counts, pages } = await scrubUserIdentityCaches(
    pg,
    'target',
    identity,
    { clearEmail: false }
  )
  const bettor = {
    bettorName: identity.name,
    bettorUsername: identity.username,
  }
  const { rows } = await query('select user_id, data from contract_comments')
  expect(rows).toEqual(
    expect.arrayContaining([
      { user_id: 'target', data: { ...author, ...bettor, keep: true } },
      {
        user_id: 'reader',
        data: { ...bettor, betId: 'target-modern', userName: 'Reader' },
      },
      { user_id: 'by-id', data: { ...bettor, bettorId: 'target' } },
      {
        user_id: 'third-party',
        data: {
          betId: 'third-bet',
          bettorUsername: 'third',
          bettorName: 'Third',
        },
      },
      { user_id: 'no-cache', data: { bettorId: 'target' } },
      // A matching username never overrides a bet or bettorId that names
      // someone else (for example, after the commenter took a username the
      // bettor once had).
      {
        user_id: 'target',
        data: {
          ...author,
          bettorUsername: 'target-old',
          betId: 'third-bet',
          case: 'adopted',
        },
      },
      {
        user_id: 'target',
        data: {
          ...author,
          bettorUsername: 'target-old',
          bettorId: 'third',
          case: 'other-id',
        },
      },
      // A copy holding only bettorName is replaced too.
      { user_id: 'name-only', data: { ...bettor, bettorId: 'target' } },
      {
        user_id: 'target',
        data: {
          ...author,
          betId: 'third-bet',
          bettorUsername: 'third',
          bettorName: 'Third',
        },
      },
    ])
  )
  expect(counts.contract_comments).toBe(7)
  expect(pages.filter((p) => p.slug === 'bettor')).toEqual([
    { slug: 'bettor', creatorUsername: 'creator' },
    { slug: 'bettor', creatorUsername: 'market' },
  ])
  expect(pages.some((p) => ['unrelated', 'modern'].includes(p.slug))).toBe(
    false
  )
})

test('leaves a custom annotation thumbnail intact when clearing the avatar', async () => {
  await db.exec(
    "update chart_annotations set thumbnail_url = 'article.png' where creator_id = 'target'"
  )
  await scrubUserIdentityCaches(pg, 'target', identity, { clearEmail: false })
  expect((await stored('target')).annotation).toEqual({
    ...columns,
    contract_id: 'annotation',
    thumbnail_url: 'article.png',
  })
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
  ['deleted_Ab3dE7gH', 'Deleted User Wx9k'],
  ['deleted_q2RsT8uV', 'Deleted User Mn4p'],
  // Include letters and digits the current random bit mask skips.
  ['deleted_1abCD7Tx', 'Deleted User Z4kJ'],
])('recognizes the generated identity %s', (username, name) => {
  expect(isAnonymizedIdentity(username, name)).toBe(true)
})

test.each([
  ['deleted_acct', 'deleted_acct'],
  ['deleted_dog', 'deleted_dog'],
  ['deleted_Ab3dE7gH', 'Real Name'],
  ['deleted_Ab3dE7g', identity.name],
  ['deleted_Ab3dE7gHz', identity.name],
  ['deleted_Ab3dE7g_', identity.name],
  [identity.username, 'Deleted User Wx9-'],
  [identity.username, 'Deleted User Wx9k1'],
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

const anonymizeTarget = () => {
  jest
    .spyOn(random, 'randomString')
    .mockReturnValueOnce('abcdefgh')
    .mockReturnValueOnce('ABCD')
  return anonymizeUser(
    { userId: 'target' },
    { uid: ENV_CONFIG.adminIds[0] } as Parameters<typeof anonymizeUser>[1],
    {} as Parameters<typeof anonymizeUser>[2]
  )
}

test('an endpoint failure clearing email rolls back the profile, private data and every cache', async () => {
  await db.exec(`
    update users set name = 'Old', username = 'target-old', data = '{"avatarUrl":"old.png","bio":"bio"}'
      where id = 'target';
    update private_users set data = data || '{"twitchInfo":{"id":"old"}}' where id = 'target';
    update contract_comments set data = data || '{"bettorUsername":"target-old"}' where user_id = 'target';
    alter table private_users add constraint keep_email check (data ? 'email');
  `)
  try {
    const before = await stored('target')
    await expect(anonymizeTarget()).rejects.toThrow('keep_email')
    expect(await stored('target')).toEqual(before)
    expect(revalidateContractStaticProps).not.toHaveBeenCalled()
    expect(revalidateStaticProps).not.toHaveBeenCalled()
  } finally {
    await db.exec('alter table private_users drop constraint keep_email')
  }
})

test('deduplicates other pages and keeps going after a failed revalidation', async () => {
  const revalidate = jest.mocked(revalidateStaticProps)
  revalidate.mockRejectedValueOnce(new Error('unavailable'))
  await revalidateUserPages(
    { pages: [], paths: ['/post/first', '/post/first', '/news/second'] },
    1
  )
  expect(revalidate.mock.calls).toEqual([['/post/first'], ['/news/second']])
  expect(log.error).toHaveBeenCalledTimes(1)
})

test('anonymizing an already deleted user rotates the identity and defers revalidation', async () => {
  const response = await anonymizeTarget()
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
  expect(revalidateStaticProps).not.toHaveBeenCalled()
  await response.continue()
  expect(revalidateStaticProps).toHaveBeenCalledWith('/post/target-post')
  expect(revalidateStaticProps).toHaveBeenCalledWith('/post/other-post')
  expect(revalidateStaticProps).toHaveBeenCalledWith('/news/target-dash')
  expect(revalidateStaticProps).toHaveBeenCalledWith('/news')
  // Both the username before this anonymize and the one markets stored.
  expect(revalidateStaticProps).toHaveBeenCalledWith(
    '/deleted_Ab3dE7gH/calibration'
  )
  expect(revalidateStaticProps).toHaveBeenCalledWith('/target-old/calibration')
  expect(revalidateContractStaticProps).toHaveBeenCalledWith(pages[0])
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
    ['--clear-emails', '--user-ids=target'],
    ['--apply', '--clear-emails'],
    ['--apply', '--user-ids=target,avatar'],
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

  test('a second apply writes zero rows and skips the statement-level bets trigger', async () => {
    // Another author's reply to a modern target bet is the only cached copy
    // on the 'modern' market, so only bettor ownership finds that page again.
    await db.exec(`
      update contract_comments set data = data || '{"bettorUsername":"target-old"}' where user_id = 'target';
      insert into contract_comments values
        ('third', 'modern', '{"betId":"target-modern","bettorUsername":"target-old","bettorName":"Old"}');
    `)
    const print = jest.spyOn(console, 'log').mockImplementation(() => {})
    const args = ['--apply', '--clear-emails', '--user-ids=target']
    await scrubAnonymizedUserCaches(pg, args)
    expect(print).toHaveBeenLastCalledWith('target', identity.username, {
      ...counts,
      contract_comments: 2,
      private_users: 1,
    })
    expect(await one('select count(*) as n from bet_updates')).toEqual({ n: 1 })
    const modernPage = { slug: 'modern', creatorUsername: 'creator' }
    expect(revalidateContractStaticProps).toHaveBeenCalledWith(modernPage)
    const firstRefresh = jest.mocked(revalidateContractStaticProps).mock.calls
    jest.clearAllMocks()
    await scrubAnonymizedUserCaches(pg, args)
    expect(print).toHaveBeenLastCalledWith(
      'target',
      identity.username,
      Object.fromEntries(
        [...Object.keys(counts), 'private_users'].map((key) => [key, 0])
      )
    )
    expect(await one('select count(*) as n from bet_updates')).toEqual({ n: 1 })
    // Nothing is written, but the same pages are refreshed again, so a rerun
    // retries page refreshes that failed the first time. The one exception is
    // the market's path under the old creator username: the first run
    // overwrote the only stored copy of that username.
    const oldCreatorPath = [
      { slug: 'target-market', creatorUsername: 'target-old' },
    ]
    const retried = firstRefresh.filter(
      (call) => JSON.stringify(call) !== JSON.stringify(oldCreatorPath)
    )
    expect(retried).toHaveLength(firstRefresh.length - 1)
    expect(jest.mocked(revalidateContractStaticProps).mock.calls).toEqual(
      expect.arrayContaining(retried)
    )
    expect(revalidateContractStaticProps).toHaveBeenCalledTimes(retried.length)
    expect(revalidateContractStaticProps).toHaveBeenCalledWith(modernPage)
  })

  test('apply reuses the stored identity, only clears email on request, and leaves no differences', async () => {
    const print = jest.spyOn(console, 'log').mockImplementation(() => {})
    const before = await stored('target')
    await scrubAnonymizedUserCaches(pg, ['--apply', '--user-ids=target'])
    const after = await stored('target')
    expect(after.user).toEqual(before.user)
    expect(after.privateUser).toEqual(before.privateUser)
    expect(after.metric.data).toEqual({
      ...author,
      profit: 3,
      userAvatarUrl: '',
    })
    // 6 canonical market paths plus the /market alias of each of 5 markets.
    expect(revalidateContractStaticProps).toHaveBeenCalledTimes(11)
    expect(revalidateStaticProps).toHaveBeenCalledWith('/post/target-post')
    expect(revalidateStaticProps).toHaveBeenCalledWith('/post/other-post')
    expect(revalidateStaticProps).toHaveBeenCalledWith('/news/target-dash')
    expect(print).toHaveBeenCalledWith('target', identity.username, {
      ...counts,
      private_users: 0,
    })
    await scrubAnonymizedUserCaches(pg, [
      '--apply',
      '--clear-emails',
      '--user-ids=target',
    ])
    expect((await stored('target')).privateUser.data).toEqual({ keep: true })
    await scrubAnonymizedUserCaches(pg, [])
    expect(print).toHaveBeenLastCalledWith('target', identity.username, {
      contracts: 0,
      contract_comments: 0,
      old_posts: 0,
      old_post_comments: 0,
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
