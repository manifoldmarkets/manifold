import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import { getCommentThread } from './contract-comments'
import { type SupabaseDirectClient } from './init'

jest.mock('./init', () => ({}))
jest.setTimeout(60_000)

const { as } = pgPromise()
let db: PGlite

type Convert = (row: unknown) => unknown
const rows = async (sql: string, values: unknown[]) =>
  (await db.query(as.format(sql, values))).rows
// As in pg-promise, oneOrNone's converter also runs, with null, when there is
// no row.
const pg = {
  oneOrNone: async (sql: string, values: unknown[], convert: Convert) =>
    convert((await rows(sql, values))[0] ?? null),
  map: async (sql: string, values: unknown[], convert: Convert) =>
    (await rows(sql, values)).map(convert),
  multi: async (sql: string, values: unknown[]) =>
    (await db.exec(as.format(sql, values))).map((result) => result.rows),
} as unknown as SupabaseDirectClient

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contract_comments (
      comment_id text, contract_id text, created_time timestamptz,
      likes int default 0, data jsonb
    );
    insert into contract_comments (comment_id, contract_id, created_time, data)
    select id, 'market', to_timestamp(seconds), jsonb_strip_nulls(
      jsonb_build_object('id', id, 'createdTime', seconds * 1000,
                         'replyToCommentId', parent))
    from (values
      ('older', 1, null), ('parent', 2, null), ('newer', 3, null),
      ('reply', 4, 'parent'), ('stray', 5, 'no-such-comment')
    ) as t (id, seconds, parent);
  `)
})

afterAll(async () => {
  await db.close()
})

const NOTHING = {
  parentComment: null,
  replyComments: [],
  parentComments: [],
  nextParentComments: [],
  nextReplyComments: [],
}

describe('getCommentThread', () => {
  it.each([
    ['an unknown comment', 'no-such-comment', 'market'],
    ['a comment on another market', 'parent', 'other-market'],
    ['a reply to an unknown comment', 'stray', 'market'],
  ])('answers with nothing for %s', async (_case, commentId, contractId) => {
    expect(await getCommentThread(pg, commentId, contractId)).toEqual(NOTHING)
  })

  it.each(['parent', 'reply'])('finds the thread of "%s"', async (id) => {
    const thread = await getCommentThread(pg, id, 'market')
    expect(thread.parentComment?.id).toBe('parent')
    expect(thread.replyComments.map((c) => c.id)).toEqual(['reply'])
    expect(thread.parentComments.map((c) => c.id)).toEqual(['newer'])
    expect(thread.nextParentComments.map((c) => c.id)).toEqual(['older'])
  })
})
