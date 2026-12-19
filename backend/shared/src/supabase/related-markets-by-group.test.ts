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
  creator?: string | null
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
  // Only one of these two shares the source's creator.
  { id: 'source', topics: ['shared'], importance: 0.2, creator: MINE },
  {
    id: 'mine',
    topics: ['shared'],
    importance: 0.4,
    slug: 'shared',
    creator: MINE,
  },
  { id: 'theirs', topics: ['shared'], importance: 0.4, slug: 'shared' },
  { id: 'no-creator', topics: ['usa'], importance: 1, creator: null },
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

const ids = async (
  sql: string,
  contractId: string,
  limit: number,
  offset: number
) => {
  const { rows } = await db.query<{ data: { id: string } }>(
    pgp.as.format(sql, [contractId, limit, offset])
  )
  return rows.map((row) => row.data.id)
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create table contracts (
      id text primary key, slug text not null, data jsonb not null,
      creator_id text, importance_score numeric not null,
      mechanism text not null, visibility text not null,
      deleted boolean not null, close_time timestamptz,
      resolution_time timestamptz
    );
    create table group_contracts (
      group_id text not null, contract_id text not null,
      primary key (group_id, contract_id)
    );
    create index group_contracts_contract_id on group_contracts (contract_id);
    insert into group_contracts values ('usa', 'orphan');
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
        m.creator === undefined ? 'someone' : m.creator,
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
  expect(await ids(RELATED_MARKETS_BY_GROUP_SQL, 'page', 8, 0)).toEqual([
    'both-topics',
    'same-creator',
    'other-creator',
    'tie-a',
    'tie-b',
    'perp',
    expect.stringMatching(/^twin-[12]$/),
    'filler-24',
  ])
})

test('lists both markets with a shared score and slug across creators', async () => {
  expect(await ids(RELATED_MARKETS_BY_GROUP_SQL, 'source', 10, 0)).toEqual([
    'theirs',
    'mine',
  ])
  expect(await ids(RELATED_MARKETS_BY_GROUP_SQL, 'source', 1, 1)).toEqual([
    'mine',
  ])
})

test('leaves out a candidate with no creator', async () => {
  expect(await ids(RELATED_MARKETS_BY_GROUP_SQL, 'page', 100, 0)).not.toContain(
    'no-creator'
  )
})

test.each(['orphan', 'no-creator', 'alone', 'no-topic'])(
  'lists nothing for %s',
  async (contractId) => {
    expect(await ids(RELATED_MARKETS_BY_GROUP_SQL, contractId, 100, 0)).toEqual(
      []
    )
  }
)

// Within one half the old query never specified which twin survived. When
// one twin is the source, only the other is eligible, so check its exact id.
const comparableIds = (source: string, result: string[]) => {
  const twins = ['twin-1', 'twin-2']
  if (twins.includes(source)) return result
  // The old outer sort left the two halves tied. These pages always include
  // both or neither of the shared pair, and no other markets in that topic.
  if (source === 'source') return result.sort()
  return result.map((id) => (twins.includes(id) ? 'twin' : id))
}

const sources = [...markets.map((m) => m.id), 'orphan', 'not-a-market']
describe.each(sources)('related markets for %s', (source) => {
  test.each([
    [100, 0],
    [10, 0],
    [10, 10],
    [10, 20],
    [10, 30],
    [3, 5],
  ])('matches the old query at limit %i, offset %i', async (limit, offset) => {
    const before = await ids(OLD_SQL, source, limit, offset)
    const after = await ids(RELATED_MARKETS_BY_GROUP_SQL, source, limit, offset)
    expect(comparableIds(source, after)).toEqual(comparableIds(source, before))
  })
})
