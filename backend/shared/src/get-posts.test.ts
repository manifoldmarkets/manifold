// get-posts used to count commenters and reactors by joining both tables to
// every post, which makes comments x reactions rows per post. It now looks
// each count up per post. The handler runs here on an in-memory PostgreSQL and
// is compared with the statement it used before.
import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))

import { getPosts } from 'api/get-posts'
import { ENV_CONFIG } from 'common/envs/constants'
import { TopLevelPost } from 'common/top-level-post'
import { createSupabaseDirectClient, pgp } from 'shared/supabase/init'

jest.setTimeout(60_000)

const oldSql = (where: string, orderBy: string) => `
  select op.*, count(distinct opc.user_id) as comment_count,
    count(distinct r.user_id) as reaction_count,
    max(opc.created_time) as last_comment_time
  from old_posts op
  left join old_post_comments opc on op.id = opc.post_id
  left join user_reactions r on op.id = r.content_id
  where op.group_id is null and ${where}
  group by op.id order by ${orderBy}`

let db: PGlite
const rows = async (sql: string, params?: unknown) =>
  (await db.query<Record<string, any>>(pgp.as.format(sql, params))).rows

type Listed = TopLevelPost & { reactionCount: number }
const list = async (props: object = {}, uid?: string) => {
  const posts = (await getPosts(
    { sortBy: 'created_time', limit: 100, offset: 0, ...props } as any,
    (uid ? { uid } : undefined) as any,
    {} as any
  )) as Listed[]
  return posts.map((p) => ({
    id: p.id,
    score: Number(p.importanceScore),
    comments: p.commentCount,
    reactions: p.reactionCount,
    last: p.lastCommentTime,
  }))
}
type Row = Awaited<ReturnType<typeof list>>[number]
const day = (n: number) => `2026-11-${String(n).padStart(2, '0')}T00:00:00Z`

beforeAll(async () => {
  // The app's client reads timestamps as text too.
  db = new PGlite({ parsers: { 1184: (value: string) => value } })
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    manyOrNone: rows,
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
  await db.exec(`
    create table old_posts (id text primary key, creator_id text,
      created_time timestamptz, importance_score numeric, visibility text,
      group_id text, data jsonb default '{}', boosted boolean default false);
    insert into old_posts values
      ('busy', 'author', '${day(1)}', 0.5, 'public'),
      ('quiet', 'author', '${day(2)}', 0.5, 'public'),
      ('reactions-only', 'author', '${day(3)}', 0.1, 'public'),
      ('comments-only', 'author', '${day(4)}', 0.3, 'public'),
      ('undated-comment', 'author', '${day(5)}', 0, 'public'),
      ('admins', '${ENV_CONFIG.adminIds[0]}', '${day(6)}', 0.4, 'public'),
      ('unlisted', 'author', '${day(7)}', 0.9, 'unlisted'),
      ('in-a-group', 'author', '${day(8)}', 0.9, 'public');
    update old_posts set group_id = 'group' where id = 'in-a-group';
    create table old_post_comments (post_id text, comment_id int,
      user_id text, created_time timestamptz, data jsonb default '{}');
    insert into old_post_comments values
      ('busy', 1, 'ann', '${day(10)}'), ('busy', 2, 'ann', '${day(12)}'),
      ('busy', 3, 'bob', '${day(11)}'), ('busy', 4, 'cat', '${day(13)}'),
      ('comments-only', 5, 'ann', '${day(9)}'),
      -- The person and the time can both be null.
      ('comments-only', 6, null, '${day(20)}'),
      ('undated-comment', 7, 'bob', null), ('unlisted', 8, 'bob', '${day(15)}');
    -- Hidden and deleted comments count, as they did.
    update old_post_comments set data = '{"hidden": true, "deleted": true}'
      where comment_id = 4;
    create table user_reactions (content_id text, content_type text,
      reaction_id int, user_id text);
    insert into user_reactions values
      ('busy', 'post', 1, 'ann'), ('busy', 'post', 2, 'ann'),
      ('busy', 'post', 3, 'dan'), ('reactions-only', 'post', 4, 'dan'),
      ('another-thing', 'comment', 5, 'dan');`)
})
afterAll(() => db.close())

it('counts each person once, and gives the last comment time', async () => {
  const counts = (await list()).map((p) => [
    p.id,
    p.comments,
    p.reactions,
    p.last,
  ])
  expect(counts).toEqual([
    ['admins', 0, 0, null],
    ['undated-comment', 1, 0, null],
    ['comments-only', 1, 0, Date.parse(day(20))],
    ['reactions-only', 0, 1, null],
    ['quiet', 0, 0, null],
    ['busy', 3, 2, Date.parse(day(13))],
  ])
})

const isPublic = `op.visibility = 'public'`
const score = (p: Row) => p.score + (p.id === 'admins' ? 0.2 : 0)
it.each<[string, object, string | undefined, string, string, (p: Row) => any]>([
  ['newest', {}, undefined, isPublic, 'op.created_time desc', (p) => p.id],
  [
    'best',
    { sortBy: 'importance_score' },
    undefined,
    isPublic,
    `op.importance_score + (case when op.creator_id in ($1:csv) then 0.2 else 0 end) desc`,
    score,
  ],
  [
    'new comments',
    { sortBy: 'new-comments' },
    undefined,
    isPublic,
    'last_comment_time desc nulls last',
    (p) => p.last,
  ],
  [
    'your own, with unlisted ones',
    { userId: 'author' },
    'author',
    `op.creator_id = 'author'`,
    'op.created_time desc',
    (p) => p.id,
  ],
  ['none', { userId: 'x' }, undefined, 'false', '1', (p) => p.id],
])(
  'lists what the old statement did: %s',
  async (_name, props, uid, where, orderBy, sortKey) => {
    const old = (await rows(oldSql(where, orderBy), [ENV_CONFIG.adminIds])).map(
      (row): Row => ({
        id: row.id,
        score: Number(row.importance_score),
        comments: row.comment_count,
        reactions: row.reaction_count,
        last: row.last_comment_time && Date.parse(row.last_comment_time),
      })
    )
    const now = await list(props, uid)
    // Posts that tie have no fixed order in either, so compare the sort keys.
    expect(now.map(sortKey)).toEqual(old.map(sortKey))
    expect(now).toHaveLength(old.length)
    expect(now).toEqual(expect.arrayContaining(old))
  }
)

it('pages without repeating or missing a post', async () => {
  const pages = await Promise.all(
    [0, 2, 4, 6].map((offset) => list({ limit: 2, offset }))
  )
  expect(pages.flat()).toEqual(await list())
})
