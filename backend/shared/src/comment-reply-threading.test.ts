// A reply to a reply is stored under its thread's top-level comment and names
// the reply it answers, for market comments and post comments.
//
// The real handlers' SQL runs against an in-memory PostgreSQL. Markets, users
// and posts are stand-ins. No live database or network is used.
import { PGlite } from '@electric-sql/pglite'

jest.mock('api/helpers/endpoint', () => ({
  APIError:
    jest.requireActual<typeof import('common/api/utils')>('common/api/utils')
      .APIError,
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('api/on-create-comment-on-contract', () => ({
  onCreateCommentOnContract: jest.fn(),
}))
jest.mock('api/follow-post', () => ({ followPostInternal: jest.fn() }))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))
jest.mock('shared/supabase/posts', () => ({
  getPost: jest.fn(async () => ({
    id: 'post',
    slug: 'post',
    creatorId: 'author',
    visibility: 'public',
  })),
}))
jest.mock('shared/utils', () => ({
  getContract: jest.fn(async () => ({
    id: 'market',
    slug: 'market',
    question: 'Will it?',
    creatorId: 'author',
    token: 'MANA',
    visibility: 'public',
  })),
  getUser: jest.fn(async () => ({
    id: 'author',
    name: 'Author',
    username: 'author',
  })),
  getPrivateUser: jest.fn(async () => ({
    blockedUserIds: [],
    blockedByUserIds: [],
  })),
  revalidateStaticProps: jest.fn(),
  sanitizeJsonContent: (content: unknown) => content,
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('shared/new-account-gate', () => ({
  passesNewAccountGate: jest.fn(async () => true),
  newAccountGateMessage: jest.fn(),
}))
jest.mock('shared/tiptap', () => ({ anythingToRichText: jest.fn() }))
jest.mock('shared/txn/run-txn', () => ({ runTxnInBetQueue: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastNewComment: jest.fn(),
  broadcastNewPostComment: jest.fn(),
}))
jest.mock('shared/notifications/create-new-contract-comment-notif', () => ({
  createCommentOnPostNotification: jest.fn(),
}))

import { createCommentOnContractInternal } from 'api/create-comment'
import { createPostComment } from 'api/create-post-comment'
import type { AuthedUser } from 'api/helpers/endpoint'
import { getCommentTrees } from 'shared/supabase/contract-comments'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'

jest.setTimeout(60_000)

type Row = { [column: string]: unknown }
let db: PGlite

const rows = async (sql: string, params?: unknown) =>
  (await db.query<Row>(pgp.as.format(sql, params))).rows

const client = {
  oneOrNone: async (sql: string, params?: unknown) =>
    (await rows(sql, params))[0] ?? null,
  one: async (sql: string, params?: unknown) => (await rows(sql, params))[0],
  none: async (sql: string, params?: unknown) => {
    await rows(sql, params)
  },
}

const auth = { uid: 'author', creds: { kind: 'jwt' } } as unknown as AuthedUser
const content = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }],
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contract_comments (
      contract_id text, comment_id text primary key, user_id text,
      created_time timestamptz default now(), data jsonb not null,
      likes integer default 0
    );
    create table old_post_comments (
      comment_id text primary key, post_id text, user_id text,
      created_time timestamptz default now(), data jsonb not null
    );
    create function millis_to_ts(millis bigint) returns timestamptz
      language sql as 'select to_timestamp(millis / 1000.0)';
  `)
  jest.mocked(createSupabaseDirectClient).mockReturnValue(client as never)
})

const onMarket = async (replyToCommentId?: string) =>
  (
    await createCommentOnContractInternal('market', auth, {
      content,
      replyToCommentId,
    })
  ).result

const onPost = async (replyToCommentId?: string) => {
  const response = await createPostComment(
    { postId: 'post', content, replyToCommentId },
    auth,
    {} as never
  )
  return (response as Extract<typeof response, { result: unknown }>).result
    .comment
}

describe.each([
  ['market comments', onMarket],
  ['post comments', onPost],
])('%s', (_name, create) => {
  it('keeps the thread root and names the reply answered', async () => {
    const root = await create()
    const first = await create(root.id)
    const second = await create(first.id)
    const third = await create(second.id)

    expect(root.replyToCommentId).toBeUndefined()
    expect(first.replyToCommentId).toBe(root.id)
    expect(first.parentReplyId).toBeUndefined()
    expect(second.replyToCommentId).toBe(root.id)
    expect(second.parentReplyId).toBe(first.id)
    expect(third.replyToCommentId).toBe(root.id)
    expect(third.parentReplyId).toBe(second.id)
  })

  it('refuses a comment that does not exist', async () => {
    await expect(create('missing')).rejects.toMatchObject({ code: 404 })
  })
})

it('refuses a reply in a thread whose top comment is gone', async () => {
  await rows(
    `insert into contract_comments (contract_id, comment_id, user_id, data)
     values ('market', 'orphan', 'author', '{"replyToCommentId": "gone"}')`
  )
  await expect(onMarket('orphan')).rejects.toMatchObject({ code: 400 })
})

it('returns a market thread nested, moving replies past deleted ones', async () => {
  const add = (id: string, minute: number, data: object) =>
    rows(
      `insert into contract_comments
         (contract_id, comment_id, user_id, created_time, data)
       values ('trees', $1, 'author', to_timestamp($2), $3)`,
      [id, minute * 60, { id, ...data }]
    )
  const reply = { replyToCommentId: 'a' }
  await add('a', 1, {})
  await add('b', 2, reply)
  await add('c', 3, { ...reply, parentReplyId: 'b', deleted: true })
  await add('d', 4, { ...reply, parentReplyId: 'c' })
  await add('e', 5, reply)
  await add('newer', 6, {})
  await add('gone', 7, { deleted: true })

  const pg = {
    map: async (sql: string, params: unknown, convert: (row: Row) => unknown) =>
      (await rows(sql, params)).map(convert),
  } as never
  const trees = await getCommentTrees(pg, {
    contractId: 'trees',
    limit: 10,
    page: 0,
  })

  expect(trees).toMatchObject([
    { id: 'newer', replies: [] },
    {
      id: 'a',
      replies: [
        { id: 'b', replies: [{ id: 'd', replies: [] }] },
        { id: 'e', replies: [] },
      ],
    },
  ])
  expect(
    await getCommentTrees(pg, { contractId: 'trees', limit: 1, page: 1 })
  ).toMatchObject([{ id: 'a' }])
})
