// "Related markets by topic" on a market page. The query was two copies of one
// query (markets by other creators, markets by the same creator) appended and
// sorted together, so every market in the topic was read twice. It is now one
// pass. Both run here on an in-memory PostgreSQL and must list the same
// markets in the same order.
import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import { RELATED_MARKETS_BY_GROUP_SQL } from './related-markets-by-group'

const pgp = pgPromise()

// The statement before this change.
const OLD_SQL = `
    with group_related as (
      select distinct on (other_contracts.importance_score, other_contracts.slug)
        other_contracts.data,
        other_contracts.importance_score,
        other_contracts.slug
      from contracts
        join group_contracts on contracts.id = group_contracts.contract_id
        join contracts as other_contracts on other_contracts.id in (
          select gc.contract_id
          from group_contracts gc
          where gc.group_id in (
            select group_id
            from group_contracts
            where contract_id = $1
          )
        )
      where contracts.id = $1
        and other_contracts.resolution_time is null
        and other_contracts.visibility = 'public'
        and other_contracts.deleted = false
        and (
          other_contracts.close_time > now()
          or (
            other_contracts.mechanism = 'perp'
            and other_contracts.close_time is null
          )
        )
        and other_contracts.id != $1
        and other_contracts.creator_id != contracts.creator_id
    ),
    group_and_creator_related as (
      select distinct on (other_contracts.importance_score, other_contracts.slug)
        other_contracts.data,
        other_contracts.importance_score,
        other_contracts.slug
      from contracts
        join group_contracts on contracts.id = group_contracts.contract_id
        join contracts as other_contracts on other_contracts.id in (
          select gc.contract_id
          from group_contracts gc
          where gc.group_id in (
            select group_id
            from group_contracts
            where contract_id = $1
          )
        )
      where contracts.id = $1
        and other_contracts.resolution_time is null
        and other_contracts.visibility = 'public'
        and other_contracts.deleted = false
        and (
          other_contracts.close_time > now()
          or (
            other_contracts.mechanism = 'perp'
            and other_contracts.close_time is null
          )
        )
        and other_contracts.id != $1
        and other_contracts.creator_id = contracts.creator_id
    ),
    combined_results as (
      select * from group_related
      union all
      select * from group_and_creator_related
    )
    select data
    from combined_results
    order by importance_score desc, slug
    offset $3 limit $2
  `

type Market = {
  id: string
  topics: string[]
  importance: number
  creator?: string
  slug?: string
  closes?: 'future' | 'past' | 'never'
  mechanism?: string
  resolved?: boolean
  visibility?: string
  deleted?: boolean
}

const MINE = 'creator-of-the-market'
const markets: Market[] = [
  // The market the page is for, in two topics.
  { id: 'page', topics: ['politics', 'usa'], importance: 0.5, creator: MINE },
  // In both of its topics: listed once.
  { id: 'both-topics', topics: ['politics', 'usa'], importance: 0.9 },
  { id: 'same-creator', topics: ['politics'], importance: 0.8, creator: MINE },
  { id: 'other-creator', topics: ['usa'], importance: 0.7 },
  // Two markets with one importance: ordered by slug.
  { id: 'tie-b', topics: ['usa'], importance: 0.6, slug: 'tie-b' },
  { id: 'tie-a', topics: ['politics'], importance: 0.6, slug: 'tie-a' },
  // A perp never closes, and is listed. Any other market with no close time
  // is not.
  {
    id: 'perp',
    topics: ['usa'],
    importance: 0.4,
    closes: 'never',
    mechanism: 'perp',
  },
  { id: 'no-close-time', topics: ['usa'], importance: 0.95, closes: 'never' },
  { id: 'closed', topics: ['usa'], importance: 0.96, closes: 'past' },
  { id: 'resolved', topics: ['usa'], importance: 0.97, resolved: true },
  { id: 'unlisted', topics: ['usa'], importance: 0.98, visibility: 'unlisted' },
  { id: 'deleted', topics: ['usa'], importance: 0.99, deleted: true },
  { id: 'another-topic', topics: ['sports'], importance: 1 },
  { id: 'no-topic', topics: [], importance: 1 },
  // A few old markets on prod share a slug. A pair by one creator with one
  // importance has always been listed once.
  { id: 'twin-1', topics: ['usa'], importance: 0.3, slug: 'twin' },
  { id: 'twin-2', topics: ['usa'], importance: 0.3, slug: 'twin' },
  // Alone in its topic.
  { id: 'alone', topics: ['solo'], importance: 0.2 },
  ...Array.from({ length: 25 }, (_, i) => ({
    id: `filler-${i}`,
    topics: [i % 2 ? 'politics' : 'usa'],
    importance: 0.1 + i / 1000,
    creator: i % 3 ? 'someone' : MINE,
  })),
]

let db: PGlite

const slugs = async (
  sql: string,
  contractId: string,
  limit: number,
  offset: number
) => {
  const { rows } = await db.query<{ data: { slug: string } }>(
    pgp.as.format(sql, [contractId, limit, offset])
  )
  return rows.map((row) => row.data.slug)
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contracts (
      id text primary key, slug text not null, data jsonb not null,
      creator_id text not null, importance_score numeric not null,
      mechanism text not null, visibility text not null,
      deleted boolean not null, close_time timestamptz,
      resolution_time timestamptz
    );
    create table group_contracts (
      group_id text not null, contract_id text not null,
      primary key (group_id, contract_id)
    );
    create index group_contracts_contract_id on group_contracts (contract_id);
  `)
  for (const m of markets) {
    const slug = m.slug ?? m.id
    const closes = m.closes ?? 'future'
    await db.query(
      `insert into contracts values ($1, $2, $3, $4, $5, $6, $7, $8,
        case $9 when 'future' then now() + interval '1 day'
                when 'past' then now() - interval '1 day' end,
        case when $10 then now() end)`,
      [
        m.id,
        slug,
        JSON.stringify({ id: m.id, slug }),
        m.creator ?? 'someone',
        m.importance,
        m.mechanism ?? 'cpmm-1',
        m.visibility ?? 'public',
        m.deleted ?? false,
        closes,
        m.resolved ?? false,
      ]
    )
    for (const topic of m.topics)
      await db.query(`insert into group_contracts values ($1, $2)`, [
        topic,
        m.id,
      ])
  }
})

afterAll(async () => {
  await db.close()
})

test('lists open public markets in the same topics, most important first', async () => {
  expect(
    (await slugs(RELATED_MARKETS_BY_GROUP_SQL, 'page', 8, 0)).slice(0, 8)
  ).toEqual([
    'both-topics',
    'same-creator',
    'other-creator',
    'tie-a',
    'tie-b',
    'perp',
    'twin',
    'filler-24',
  ])
})

test.each([
  ['page', 10, 0],
  ['page', 10, 10],
  ['page', 10, 20],
  ['page', 10, 30],
  ['page', 100, 0],
  ['page', 3, 5],
  ['both-topics', 100, 0],
  ['tie-a', 100, 0],
  ['twin-1', 100, 0],
  ['alone', 100, 0],
  ['no-topic', 100, 0],
  ['another-topic', 100, 0],
  ['not-a-market', 100, 0],
])(
  'lists what the two-pass query listed (market %s, limit %i, offset %i)',
  async (contractId, limit, offset) => {
    const before = await slugs(OLD_SQL, contractId, limit, offset)
    const after = await slugs(
      RELATED_MARKETS_BY_GROUP_SQL,
      contractId,
      limit,
      offset
    )
    expect(after).toEqual(before)
  }
)

test('a market alone in its topic, or in none, has no related markets', async () => {
  expect(await slugs(RELATED_MARKETS_BY_GROUP_SQL, 'alone', 100, 0)).toEqual([])
  expect(await slugs(RELATED_MARKETS_BY_GROUP_SQL, 'no-topic', 100, 0)).toEqual(
    []
  )
})
