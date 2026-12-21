import { PGlite } from '@electric-sql/pglite'

import { searchMarketsFull, searchMarketsLite } from 'api/search-contracts'
import { fullSearchProps, searchProps } from 'common/api/market-search-types'
import { PROD_MANIFOLD_LOVE_GROUP_SLUG } from 'common/envs/constants'
import { createSupabaseDirectClient, pgp } from './init'
import { sortFields } from './search-contracts'

jest.mock('./init', () => ({
  pgp: jest.requireActual('pg-promise')(),
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/helpers/openai-utils', () => ({}))

let db: PGlite
const req = { headers: {}, socket: {} } as Parameters<
  typeof searchMarketsFull
>[2]
const full = async (props: Record<string, unknown> = {}, uid?: string) => {
  const result = await searchMarketsFull(
    fullSearchProps.parse(props),
    uid ? { uid, creds: { kind: 'key', data: 'test' } } : undefined,
    req
  )
  return Array.isArray(result) ? result : result.result
}
const ids = (markets: { id: string }[]) => markets.map((m) => m.id)

beforeAll(async () => {
  db = new PGlite()
  // Run both the basic query and the complete lexical batch as rendered by the API.
  type Row = Record<string, unknown>
  const query = async (sql: string, args?: unknown[]) =>
    (await db.query<Row>(pgp.as.format(sql, args))).rows
  const client = {
    one: async (sql: string, args: unknown[], pick: (r: Row) => unknown) =>
      pick((await query(sql, args))[0]),
    oneOrNone: async () => null, // no private user preferences
    map: async (
      sql: string,
      args: unknown[] | undefined,
      map: (r: Row) => unknown
    ) => (await query(sql, args)).map(map),
    multi: async (sql: string) => (await db.exec(sql)).map((r) => r.rows),
  }
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
  await db.exec(`
    create text search configuration english_extended (copy=english);
    create text search configuration english_nostop_with_prefix (copy=english);
    create function millis_to_ts(bigint) returns timestamptz immutable
      language sql as 'select to_timestamp($1::numeric / 1000)';
    create table contracts (
      id text primary key, data jsonb, group_slugs text[], created_time timestamptz,
      importance_score numeric, freshness_score numeric, daily_score numeric,
      home_page_score_adjustment numeric, home_page_score_adjustment_expires_at timestamptz,
      view_count bigint, conversion_score numeric, boosted boolean, unique_bettor_count int,
      creator_id text default 'maker', token text default 'MANA', deleted boolean default false,
      visibility text default 'public', outcome_type text default 'BINARY', mechanism text default 'cpmm-1',
      close_time timestamptz default now() + interval '1 day', resolution_time timestamptz,
      resolution text, last_updated_time timestamptz, question_fts tsvector,
      question_nostop_fts tsvector, description_fts tsvector
    );
    create table answers (contract_id text, text_fts tsvector);
    create table contract_bets (contract_id text, user_id text);
    create table contract_perp_events (contract_id text, user_id text, event_type text);
    create table groups (id text, slug text);
    create table group_contracts (contract_id text, group_id text);
    create table group_groups (top_id text, bottom_id text);
    insert into groups values ('personal-id', 'personal');
    insert into group_contracts values ('mixed', 'personal-id');
  `)
  // More than a page of hidden markets lead both rankings. Another is
  // between the first and second eligible pages, behind the newest cursor.
  await db.query(
    `insert into contracts (id, group_slugs, created_time, importance_score,
      freshness_score, daily_score, question_fts, data)
    select id, topics, millis_to_ts(1700000000000 + n), n, n, n,
      to_tsvector('english', id), jsonb_build_object(
        'id', id, 'question', id, 'createdTime', 1700000000000 + n,
        'volume24Hours', n, 'prob', 0.5, 'outcomeType', 'BINARY',
        'mechanism', 'cpmm-1', 'pool', '{"YES":10,"NO":10}'::jsonb, 'p', 0.5
      )
    from (values
      ('mixed', 8, array['science', 'personal']),
      ('bot', 7, array['trading-bots']),
      ('love', 6, array[$1::text]),
      ('empty', 5, '{}'::text[]),
      ('missing', 4, null),
      ('hidden', 3, array['jokes']),
      ('science', 2, array['science']),
      ('older', 1, null)
    ) as markets(id, n, topics)`,
    [PROD_MANIFOLD_LOVE_GROUP_SLUG]
  )
}, 30_000)

afterAll(async () => {
  await db.close()
})

it.each(Object.keys(sortFields))(
  'excludes hidden topics but keeps empty, null and ordinary topics for %s',
  async (sort) => {
    expect(ids(await full({ sort })).sort()).toEqual([
      'empty',
      'missing',
      'older',
      'science',
    ])
  }
)

it.each(['score', 'freshness-score', 'daily-score', 'newest'])(
  'fills both %s pages after excluding hidden topics',
  async (sort) => {
    const props = { sort, limit: 2 }
    const first = await full(props)
    expect(ids(first)).toEqual(['empty', 'missing'])
    expect(ids(await full({ ...props, offset: 2 }))).toEqual([
      'science',
      'older',
    ])
    if (sort === 'newest') {
      const next = await full({ ...props, beforeTime: first[1].createdTime })
      expect(ids(next)).toEqual(['science', 'older'])
    }
  }
)

it.each(['score', 'newest'])(
  'treats whitespace as empty for %s Browse',
  async (sort) => {
    const page = await full({ sort, term: ' \t ', enableSemanticSearch: true })
    expect(ids(page)).toEqual(['empty', 'missing', 'science', 'older'])
  }
)

it.each([
  { term: 'mixed' },
  { topicSlug: 'personal' },
  { creatorId: 'maker' },
  { gids: 'personal-id' },
  { sportsDiscovery: 'sitemap', sort: 'score' },
])('keeps hidden topics for explicit requests %j', async (props) => {
  expect(ids(await full(props))).toContain('mixed')
})

it.each([{ topicSlug: 'recent' }, { topicSlug: 'followed' }, { forYou: '1' }])(
  'excludes hidden topics when signed out with no user to scope %j',
  async (props) => {
    const markets = ids(await full(props))
    expect(markets).not.toContain('mixed')
    expect(markets).toContain('science')
  }
)

it.each(['score', 'newest'])(
  'keeps hidden topics for signed-in %s Browse',
  async (sort) => {
    expect(ids(await full({ sort }, 'reader'))).toContain('mixed')
  }
)

it.each(['score', 'newest'])(
  'preserves public search-markets for %s',
  async (sort) => {
    const result = await searchMarketsLite(
      searchProps.parse({ sort }),
      undefined,
      req
    )
    const markets = ids(Array.isArray(result) ? result : result.result)
    expect(markets).toContain('mixed')
    expect(markets.includes('love')).toBe(sort !== 'newest')
  }
)
