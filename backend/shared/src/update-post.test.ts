import { PGlite, type Transaction } from '@electric-sql/pglite'
import type { Request } from 'express'

import type { AuthedUser } from 'api/helpers/endpoint'
import { updatePost } from 'api/update-post'
import type { ValidatedAPIParams } from 'common/api/schema'
import { MOD_IDS } from 'common/envs/constants'
import type { TopLevelPost } from 'common/top-level-post'
import { createSupabaseDirectClient, pgp } from './supabase/init'

jest.mock('./utils', () => ({}))
jest.mock('./supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual('pg-promise')(),
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('api/create-post-comment', () => ({ revalidatePost: jest.fn() }))
jest.setTimeout(30_000)

let db: PGlite
const client = (pg: PGlite | Transaction) => ({
  oneOrNone: async (
    sql: string,
    params: unknown[],
    convert: (row: unknown) => unknown
  ) => {
    const query = pgp.as.format(sql, params)
    // PGlite serializes transactions, so check the row lock Postgres needs too.
    if (pg !== db) expect(query).toMatch(/for update/i)
    const { rows } = await pg.query(query)
    return convert(rows[0] ?? null)
  },
  one: async (sql: string) => (await pg.query(sql)).rows[0],
})

beforeAll(async () => {
  db = new PGlite()
  const pg = {
    ...client(db),
    tx: <T>(run: (tx: ReturnType<typeof client>) => Promise<T>) =>
      db.transaction((tx) => run(client(tx))),
  }
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      pg as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  await db.exec(`
    create table old_posts (
      id text primary key, data jsonb not null,
      importance_score numeric default 0, boosted boolean default false
    );
  `)
})
afterAll(() => db.close())

const edit = (
  uid: string,
  changes: Omit<ValidatedAPIParams<'update-post'>, 'id'>
) =>
  updatePost(
    { id: 'post', ...changes },
    MOD_IDS.includes(uid)
      ? ({ uid, creds: { kind: 'jwt', data: {} } } as unknown as AuthedUser)
      : { uid, creds: { kind: 'key', data: 'test' } },
    {} as Request
  )

const read = async () =>
  (await db.query<{ data: TopLevelPost }>('select data from old_posts')).rows[0]
    .data

beforeEach(async () => {
  await db.exec(`
    truncate old_posts;
    insert into old_posts (id, data) values
      ('post', '{"id":"post","creatorId":"author","visibility":"public"}');
  `)
})

it('returns 404 when the post has been deleted', async () => {
  await db.exec('delete from old_posts')
  await expect(edit('author', { title: 'Edited' })).rejects.toMatchObject({
    code: 404,
  })
})

it.each([
  { title: 'Edited' },
  { title: 'Edited', visibility: 'unlisted' },
] as const)(
  'preserves a moderator unlisting after an author edit %j',
  async (changes) => {
    await edit(MOD_IDS[0], { visibility: 'unlisted' })
    await edit('author', changes)
    expect(await read()).toMatchObject({
      title: 'Edited',
      visibility: 'unlisted',
      unlistedById: MOD_IDS[0],
    })
    await expect(
      edit('author', { visibility: 'public' })
    ).rejects.toMatchObject({
      code: 403,
    })
    expect((await read()).visibility).toBe('unlisted')
  }
)

it('records the author when they unlist their own post and lets them relist', async () => {
  await edit('author', { visibility: 'unlisted' })
  expect(await read()).toMatchObject({
    visibility: 'unlisted',
    unlistedById: 'author',
  })
  await edit('author', { visibility: 'public' })
  expect((await read()).visibility).toBe('public')
})

it('leaves an ordinary public post without an unlisting attribution', async () => {
  await edit('author', { title: 'Edited' })
  expect((await read()).unlistedById).toBeUndefined()
})

it('refuses an unlisting by an unrelated user', async () => {
  await expect(
    edit('stranger', { visibility: 'unlisted' })
  ).rejects.toMatchObject({ code: 403 })
  expect((await read()).visibility).toBe('public')
})

it.each([
  [MOD_IDS[0], 'author'],
  ['author', MOD_IDS[0]],
])(
  'records the moderator when %s and then %s unlist the post',
  async (first, second) => {
    await Promise.all([
      edit(first, { visibility: 'unlisted' }),
      edit(second, { visibility: 'unlisted' }),
    ])
    expect((await read()).unlistedById).toBe(MOD_IDS[0])
  }
)
