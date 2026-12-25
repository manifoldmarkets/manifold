// GET /v0/comments with a market slug, against real SQL.
const mockDb: { pg?: unknown } = {}
jest.mock('shared/supabase/init', () => ({
  ...jest.requireActual('shared/supabase/init'),
  createSupabaseDirectClient: () => mockDb.pg,
}))

import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import type { ContractComment } from 'common/comment'
import { getComments } from 'api/get-comments'

const { as } = pgPromise()
const db = new PGlite()

type Convert = (row: unknown) => unknown
const rows = async (sql: string, values: unknown[]) =>
  (await db.query(as.format(sql, values))).rows

beforeAll(async () => {
  await db.exec(`
    create table contracts (id text, slug text);
    insert into contracts
      values ('market', 'a-market'), ('other-market', 'another-market');
    create table contract_comments (
      comment_id text, contract_id text, user_id text, likes int default 0,
      created_time timestamptz default now(), data jsonb
    );
    insert into contract_comments (comment_id, contract_id, user_id, data)
    select id, contract, author, jsonb_build_object('id', id)
    from (values
      ('ann-here', 'market', 'ann'), ('bob-here', 'market', 'bob'),
      ('ann-there', 'other-market', 'ann')
    ) as t (id, contract, author)`)
  mockDb.pg = {
    // As in pg-promise, the converter also runs, with null, for no row.
    oneOrNone: async (sql: string, values: unknown[], convert: Convert) =>
      convert((await rows(sql, values))[0] ?? null),
    map: async (sql: string, values: unknown[], convert: Convert) =>
      (await rows(sql, values)).map(convert),
  }
}, 30_000)
afterAll(() => db.close())

const commentIds = async (props: Record<string, string>) => {
  const comments = await getComments(props as never, undefined, {} as never)
  return (comments as ContractComment[]).map((c) => c.id).sort()
}

it.each([
  ['on its own', {}],
  ['with a user', { userId: 'ann' }],
])('refuses an unknown market slug %s', async (_case, props) => {
  await expect(
    commentIds({ contractSlug: 'a-markte', ...props })
  ).rejects.toMatchObject({
    code: 400,
    message: 'No contract found with that slug',
  })
})

it.each([
  [{ contractSlug: 'a-market' }, ['ann-here', 'bob-here']],
  [{ contractSlug: 'a-market', userId: 'ann' }, ['ann-here']],
  [{ contractId: 'other-market' }, ['ann-there']],
  [{ userId: 'ann' }, ['ann-here', 'ann-there']],
])('still answers %j', async (props, expected) => {
  expect(await commentIds(props)).toEqual(expected)
})
