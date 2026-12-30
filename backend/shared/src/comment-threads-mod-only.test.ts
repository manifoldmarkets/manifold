// A market's comment threads, and the same read narrowed to the threads with a
// mod comment in them, against an in-memory PostgreSQL. The query under test
// is the API's own. No live database or network is used.
import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'

import { getCommentThreads } from './supabase/contract-comments'
import { SupabaseDirectClient } from './supabase/init'

const pgp = pgPromise()
let db: PGlite
// The one part of pg-promise the read uses.
const pg = {
  map: async (
    sql: string,
    params: unknown,
    convert: (row: unknown) => unknown
  ) => (await db.query(pgp.as.format(sql, params))).rows.map(convert),
} as unknown as SupabaseDirectClient

const BASE = 1_700_000_000_000
let clock = 0
const insertComment = async (
  id: string,
  data: Record<string, unknown> = {},
  contract = 'market'
) => {
  const time = BASE + ++clock * 1000
  await db.query(
    pgp.as.format(
      `insert into contract_comments (contract_id, comment_id, user_id, created_time, data)
       values ($1, $2, 'alice', to_timestamp($3 / 1000.0), $4)`,
      [
        contract,
        id,
        time,
        {
          id,
          userId: 'alice',
          contractId: contract,
          createdTime: time,
          ...data,
        },
      ]
    )
  )
}
const read = async (filters: {
  modOnly?: boolean
  limit?: number
  page?: number
}) => {
  const { parentComments, replyComments } = await getCommentThreads(pg, {
    contractId: 'market',
    limit: 10,
    page: 0,
    ...filters,
  })
  return {
    parents: parentComments.map((c) => c.id),
    replies: replyComments.map((c) => c.id).sort(),
  }
}

beforeEach(async () => {
  // The read logs how many comments it found.
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  clock = 0
  db = new PGlite()
  await db.exec(`
    create table contract_comments (
      contract_id text not null,
      comment_id text not null,
      user_id text not null,
      created_time timestamptz not null,
      data jsonb not null,
      likes integer not null default 0,
      primary key (contract_id, comment_id)
    );
  `)
  // Oldest first. A thread is a top-level comment and its replies.
  await insertComment('plain')
  await insertComment('plain-reply', { replyToCommentId: 'plain' })
  await insertComment('mod', { isModComment: true })
  await insertComment('mod-reply', { replyToCommentId: 'mod' })
  await insertComment('answered')
  await insertComment('answered-reply', { replyToCommentId: 'answered' })
  await insertComment('answered-mod-reply', {
    replyToCommentId: 'answered',
    isModComment: true,
  })
  // The label turned off again is stored as false.
  await insertComment('label-off', { isModComment: false })
  await insertComment('deleted-mod', { isModComment: true, deleted: true })
  await insertComment('deleted-mod-reply-only')
  await insertComment('gone-mod-reply', {
    replyToCommentId: 'deleted-mod-reply-only',
    isModComment: true,
    deleted: true,
  })
  await insertComment('deleted-parent', { deleted: true })
  await insertComment('orphan-mod-reply', {
    replyToCommentId: 'deleted-parent',
    isModComment: true,
  })
  await insertComment('elsewhere', { isModComment: true }, 'other-market')
})
afterEach(async () => {
  jest.restoreAllMocks()
  await db.close()
})

test('without the filter every thread on the market is read, newest first', async () => {
  expect(await read({})).toEqual({
    parents: [
      'deleted-mod-reply-only',
      'label-off',
      'answered',
      'mod',
      'plain',
    ],
    replies: [
      'answered-mod-reply',
      'answered-reply',
      'mod-reply',
      'plain-reply',
    ],
  })
  // Left out and false are the same read.
  expect(await read({ modOnly: false })).toEqual(await read({}))
})

test('with it, only threads holding a mod comment, each with all of its replies', async () => {
  expect(await read({ modOnly: true })).toEqual({
    // A mod comment on top, or among the replies. Not one that was deleted,
    // had its label turned off, sits under a deleted comment, or belongs to
    // another market.
    parents: ['answered', 'mod'],
    replies: ['answered-mod-reply', 'answered-reply', 'mod-reply'],
  })
})

test('a hidden mod comment, or a hidden comment on top, keeps its thread out', async () => {
  await insertComment('hidden-mod', { isModComment: true, hidden: true })
  await insertComment('hidden-mod-reply-only')
  await insertComment('hidden-mod-reply', {
    replyToCommentId: 'hidden-mod-reply-only',
    isModComment: true,
    hidden: true,
  })
  await insertComment('hidden-parent', { hidden: true })
  await insertComment('mod-reply-under-hidden', {
    replyToCommentId: 'hidden-parent',
    isModComment: true,
  })
  // One mod reply hidden and one not: the thread counts.
  await insertComment('half-hidden')
  await insertComment('half-hidden-mod-reply', {
    replyToCommentId: 'half-hidden',
    isModComment: true,
    hidden: true,
  })
  await insertComment('half-shown-mod-reply', {
    replyToCommentId: 'half-hidden',
    isModComment: true,
  })
  // A comment shown again is stored with hidden: false.
  await insertComment('shown-again-mod', { isModComment: true, hidden: false })

  expect(await read({ modOnly: true })).toEqual({
    parents: ['shown-again-mod', 'half-hidden', 'answered', 'mod'],
    // A thread that counts still comes with every reply, hidden ones too.
    replies: [
      'answered-mod-reply',
      'answered-reply',
      'half-hidden-mod-reply',
      'half-shown-mod-reply',
      'mod-reply',
    ],
  })
  // The threads kept out don't use up the limit.
  expect((await read({ modOnly: true, limit: 3 })).parents).toEqual([
    'shown-again-mod',
    'half-hidden',
    'answered',
  ])
  // The full read still has them.
  expect((await read({ limit: 20 })).parents).toEqual(
    expect.arrayContaining([
      'hidden-mod',
      'hidden-mod-reply-only',
      'hidden-parent',
    ])
  )
})

test('the filtered read pages like the full one', async () => {
  expect(await read({ modOnly: true, limit: 1 })).toEqual({
    parents: ['answered'],
    replies: ['answered-mod-reply', 'answered-reply'],
  })
  expect(await read({ modOnly: true, limit: 1, page: 1 })).toEqual({
    parents: ['mod'],
    replies: ['mod-reply'],
  })
  expect(await read({ modOnly: true, limit: 1, page: 2 })).toEqual({
    parents: [],
    replies: [],
  })
})

test('a market with no mod comments reads as empty', async () => {
  await db.exec(
    `update contract_comments set data = data - 'isModComment' where contract_id = 'market'`
  )
  expect(await read({ modOnly: true })).toEqual({ parents: [], replies: [] })
})
