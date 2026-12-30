// The Comments tab of a profile puts someone's market comments and post
// comments in one list. It read all of them to show a page; each kind now
// stops at the last row the page can need. The query runs here on an in-memory
// PostgreSQL and is compared with the statement it used before.
import { PGlite } from '@electric-sql/pglite'
import { getPostAndContractComments } from './contract-comments'
import { pgp, SupabaseDirectClient } from './init'

jest.setTimeout(60_000)

const OLD_SQL = `
  SELECT * FROM (
    SELECT cc.data, cc.created_time, cc.comment_id, c.slug, c.question as title
    FROM contract_comments cc JOIN contracts c ON cc.contract_id = c.id
    WHERE c.visibility = 'public' AND cc.user_id = $3
      AND ($4 IS NULL OR cc.created_time > $4)
      AND (cc.data->>'deleted' IS NULL OR cc.data->>'deleted' = 'false')
      AND ($5 IS NULL OR cc.data->>'text' ILIKE $5
        OR (cc.data->'content')::text ILIKE $5 OR c.question ILIKE $5)
    UNION ALL
    SELECT opc.data, opc.created_time, opc.comment_id,
      op.data->>'slug' as slug, op.data->>'title' as title
    FROM old_post_comments opc join old_posts op on opc.post_id = op.id
    WHERE opc.user_id = $3 AND ($4 IS NULL OR opc.created_time > $4)
      and op.visibility = 'public'
      AND ($5 IS NULL OR opc.data->>'text' ILIKE $5
        OR (opc.data->'content')::text ILIKE $5
        OR op.data->>'title' ILIKE $5)
  ) AS combined_comments
  ORDER BY created_time DESC LIMIT $1 OFFSET $2`

let db: PGlite
const rows = async (sql: string, params?: unknown) =>
  (await db.query<Record<string, any>>(pgp.as.format(sql, params))).rows
const pg = {
  map: async (sql: string, params: unknown, fn: (row: any) => unknown) =>
    (await rows(sql, params)).map(fn),
} as unknown as SupabaseDirectClient

type Filters = Parameters<typeof getPostAndContractComments>[1]
const page = async (filters: Partial<Filters> = {}) =>
  (await getPostAndContractComments(pg, { userId: 'ann', ...filters })).map(
    (comment) => comment.id
  )
const start = Date.UTC(2026, 10, 1)
const DAYS = 24 * 60 * 60 * 1000

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contracts (id text, slug text, question text, visibility text);
    insert into contracts values ('m1', 'rain', 'Will it rain?', 'public'),
      ('m2', 'snow', 'Will it snow?', 'public'),
      ('secret', 'secret', 'Unlisted?', 'unlisted');
    create table old_posts (id text, visibility text, data jsonb);
    insert into old_posts values
      ('p1', 'public', '{"slug": "weather", "title": "Weather"}'),
      ('draft', 'unlisted', '{"slug": "draft", "title": "Draft"}');
    create table contract_comments (comment_id text, contract_id text,
      user_id text, created_time timestamptz, data jsonb);
    create table old_post_comments (comment_id text, post_id text,
      user_id text, created_time timestamptz, data jsonb);`)
  // Ann's comments, a day apart: seven on markets, then three on a post, then
  // three on markets.
  const add = (
    id: string,
    parent: string,
    day: number | null,
    { user = 'ann', ...data }: { user?: string; [key: string]: unknown } = {}
  ) =>
    rows(`insert into $1:name values ($2, $3, $4, $5, $6)`, [
      parent === 'p1' || parent === 'draft'
        ? 'old_post_comments'
        : 'contract_comments',
      id,
      parent,
      user,
      day === null ? null : new Date(start + day * DAYS),
      {
        id,
        commentType: parent === 'p1' ? 'post' : 'contract',
        content: { text: id === 'c3' ? 'an umbrella' : 'words' },
        ...data,
      },
    ])
  for (let n = 1; n <= 13; n++)
    await add('c' + n, n >= 8 && n <= 10 ? 'p1' : n % 2 ? 'm1' : 'm2', n)
  await add('hidden', 'm1', 14, { hidden: true, deleted: false })
  await add('deleted', 'm1', 15, { deleted: true })
  await add('on-unlisted-market', 'secret', 16)
  await add('on-unlisted-post', 'draft', 17)
  await add('by-bob', 'm1', 18, { user: 'bob' })
})
afterAll(() => db.close())

it('takes each page from both kinds of comment, newest first', async () => {
  expect(await page({ limit: 5 })).toEqual([
    'hidden',
    'c13',
    'c12',
    'c11',
    'c10',
  ])
  expect(await page({ limit: 5, page: 1 })).toEqual([
    'c9',
    'c8',
    'c7',
    'c6',
    'c5',
  ])
  expect(await page({ limit: 5, page: 2 })).toEqual(['c4', 'c3', 'c2', 'c1'])
  expect(await page({ limit: 5, page: 3 })).toEqual([])
})

it('names the post a comment is on', async () => {
  const [comment] = await getPostAndContractComments(pg, {
    userId: 'ann',
    term: 'weather',
  })
  expect(comment).toMatchObject({ postSlug: 'weather', postTitle: 'Weather' })
})

it.each<[string, Partial<Filters>]>([
  ['no filters', {}],
  ['a word in one comment', { term: 'umbrella' }],
  ['a word in a market question', { term: 'snow' }],
  ['a word in a post title', { term: 'weather' }],
  ['a word nobody wrote', { term: 'zebra' }],
  ['since a time', { afterTime: start + 6 * DAYS }],
  ['someone else', { userId: 'bob' }],
  ['someone who never commented', { userId: 'nobody' }],
])(
  'lists what the old statement did on every page: %s',
  async (_name, filters) => {
    for (const limit of [1, 2, 3, 7, 1000])
      for (let n = 0; n < 8; n++) {
        const old = await rows(OLD_SQL, [
          limit,
          n * limit,
          filters.userId ?? 'ann',
          filters.afterTime ? new Date(filters.afterTime) : null,
          filters.term ? `%${filters.term}%` : null,
        ])
        expect(await page({ ...filters, limit, page: n })).toEqual(
          old.map((row) => row.comment_id)
        )
      }
  }
)

// Nothing orders two comments with the same time, before or after, so compare
// the times. A post comment can also have no time; those come first.
it('keeps the same times on every page when some are equal or missing', async () => {
  await db.exec(`
    begin;
    update contract_comments set created_time = '2026-11-05Z'
      where comment_id in ('c2', 'c4', 'c6', 'c12');
    update old_post_comments set created_time = '2026-11-05Z'
      where comment_id in ('c8', 'c9');
    update old_post_comments set created_time = null where comment_id = 'c10';`)
  try {
    const times = new Map(
      (
        await rows(`select comment_id, created_time from contract_comments
          union all select comment_id, created_time from old_post_comments`)
      ).map((row) => [row.comment_id, row.created_time])
    )
    for (const limit of [1, 2, 3, 5])
      for (let n = 0; n < 15; n++) {
        const old = await rows(OLD_SQL, [limit, n * limit, 'ann', null, null])
        expect(
          (await page({ limit, page: n })).map((id) => times.get(id))
        ).toEqual(old.map((row) => row.created_time))
      }
    expect(await page({ limit: 1 })).toEqual(['c10'])
  } finally {
    await db.exec('rollback')
  }
})
