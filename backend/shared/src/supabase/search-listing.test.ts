// A market search runs one statement per kind of match (title prefix, title
// words, answer text, and so on) and merges what they return. With no term
// (a topic page, a filter, a sort) no statement has a match clause, so four
// of the five were the same statement, run four times, and the fifth joined
// on the answers matching an empty term: none. That listing was 6.6% of the
// database's statement time on 17 Dec 2026.
//
// Each distinct statement now runs once, and the answer lookup is left out
// where it can find nothing. The statements run here on an in-memory
// PostgreSQL.
import { PGlite } from '@electric-sql/pglite'
import { dedupeStatements } from 'shared/helpers/search-pagination'
import {
  getLexicalSearchTypes,
  getSearchContractSQL,
  SearchTypes,
} from './search-contracts'

// The lookups every search ran before this change (plus `ticker` first for a
// term that could be one).
const OLD_SEARCH_TYPES: SearchTypes[] = [
  'prefix',
  'without-stopwords',
  'answer',
  'with-stopwords',
  'description',
]

const listing = {
  filter: 'open',
  contractType: 'ALL',
  limit: 20,
  offset: 0,
  sort: 'score',
  token: 'MANA' as const,
}

const statement = (
  searchType: SearchTypes,
  args: Partial<typeof listing> & { term: string }
) => getSearchContractSQL({ ...listing, ...args, searchType })

describe('getLexicalSearchTypes', () => {
  it('runs every lookup for a term', () => {
    expect(getLexicalSearchTypes('bitcoin price', 'ALL')).toEqual(
      OLD_SEARCH_TYPES
    )
  })

  it('adds the ticker lookup first for a term that could be a ticker', () => {
    expect(getLexicalSearchTypes('BTC', 'ALL')).toEqual([
      'ticker',
      ...OLD_SEARCH_TYPES,
    ])
  })

  it('leaves the answer lookup out when there is no term', () => {
    expect(getLexicalSearchTypes('', 'ALL')).toEqual([
      'prefix',
      'without-stopwords',
      'with-stopwords',
      'description',
    ])
    expect(getLexicalSearchTypes('', 'MULTIPLE_CHOICE')).not.toContain('answer')
  })

  it.each(['BINARY', 'STONK', 'BOUNTIED_QUESTION', 'POLL', 'PERP'])(
    'leaves it out for %s markets, which have no answers',
    (contractType) => {
      expect(getLexicalSearchTypes('bitcoin', contractType)).toEqual([
        'ticker',
        'prefix',
        'without-stopwords',
        'with-stopwords',
        'description',
      ])
    }
  )

  it.each([
    'ALL',
    'MULTIPLE_CHOICE',
    'DEPENDENT_MULTIPLE_CHOICE',
    'INDEPENDENT_MULTIPLE_CHOICE',
    'FREE_RESPONSE',
    // This filter also lists NUMBER and MULTI_NUMERIC markets, which have
    // answers.
    'PSEUDO_NUMERIC',
    'NUMBER',
    'MULTI_NUMERIC',
    'DATE',
  ])('keeps it for %s', (contractType) => {
    expect(getLexicalSearchTypes('who wins', contractType)).toContain('answer')
  })
})

describe('a pasted market link', () => {
  const link = 'https://manifold.markets/alice/will-it-rain'
  const lookup = statement('prefix', { term: link })

  it('looks the market up by its slug', () => {
    expect(lookup).toContain("slug = 'will-it-rain'")
  })

  it.each(['?r=Ym9i', '#comment-1', '?tab=bets#comment-1', '/', '/?r=Ym9i'])(
    'finds the same market with %s on the end',
    (end) => {
      expect(statement('prefix', { term: link + end })).toBe(lookup)
    }
  )

  it('leaves ? and # in other searches alone', () => {
    const term = 'who wins? #1 http://example.com/a?b'
    expect(statement('description', { term })).toContain(`'${term}'`)
  })
})

describe('dedupeStatements', () => {
  it('keeps one of each statement and says where its rows are', () => {
    expect(dedupeStatements(['a', 'b', 'a', 'c', 'b'])).toEqual({
      distinctStatements: ['a', 'b', 'c'],
      resultIndexes: [0, 1, 0, 2, 1],
    })
  })

  it('leaves distinct statements as they are', () => {
    expect(dedupeStatements(['a', 'b', 'c'])).toEqual({
      distinctStatements: ['a', 'b', 'c'],
      resultIndexes: [0, 1, 2],
    })
  })

  it('handles none', () => {
    expect(dedupeStatements([])).toEqual({
      distinctStatements: [],
      resultIndexes: [],
    })
  })
})

describe('a listing with no term', () => {
  const listings: [string, Partial<typeof listing>][] = [
    ['the default', {}],
    ['a sort', { sort: 'liquidity' }],
    ['newest first', { sort: 'newest' }],
    ['a filter and a type', { filter: 'closing-week', contractType: 'BINARY' }],
  ]

  it.each(listings)(
    'renders one statement for all its lookups: %s',
    (_name, args) => {
      const types = getLexicalSearchTypes('', args.contractType ?? 'ALL')
      const { distinctStatements, resultIndexes } = dedupeStatements(
        types.map((type) => statement(type, { ...args, term: '' }))
      )
      expect(distinctStatements).toHaveLength(1)
      expect(resultIndexes).toEqual(types.map(() => 0))

      // It is the statement each of those lookups ran before.
      for (const type of OLD_SEARCH_TYPES.filter((t) => t !== 'answer'))
        expect(statement(type, { ...args, term: '' })).toBe(
          distinctStatements[0]
        )
    }
  )

  it('still renders a statement per lookup once there is a term', () => {
    const types = getLexicalSearchTypes('bitcoin', 'ALL')
    const { distinctStatements } = dedupeStatements(
      types.map((type) => statement(type, { term: 'bitcoin' }))
    )
    expect(distinctStatements).toHaveLength(types.length)
  })
})

describe('against PostgreSQL', () => {
  let db: PGlite

  const ids = async (sql: string) => {
    const { rows } = await db.query<{ data: { id: string } }>(sql)
    return rows.map((row) => row.data.id)
  }

  beforeAll(async () => {
    db = new PGlite()
    await db.exec(`
      create text search configuration english_extended (copy = english);
      create text search configuration english_nostop_with_prefix (copy = english);
      create table contracts (
        id text primary key, data jsonb not null, question text not null,
        slug text, creator_id text not null default 'creator',
        importance_score numeric not null default 0,
        home_page_score_adjustment numeric,
        home_page_score_adjustment_expires_at timestamptz,
        freshness_score numeric not null default 0,
        conversion_score numeric not null default 0,
        daily_score numeric not null default 0,
        view_count bigint not null default 0,
        unique_bettor_count bigint not null default 0,
        token text not null default 'MANA',
        boosted boolean not null default false,
        outcome_type text not null default 'BINARY',
        mechanism text not null default 'cpmm-1',
        visibility text not null default 'public',
        deleted boolean not null default false,
        is_spice_payout boolean not null default false,
        group_slugs text[],
        created_time timestamptz not null default now(),
        last_updated_time timestamptz,
        close_time timestamptz, resolution_time timestamptz,
        question_fts tsvector generated always as (
          to_tsvector('english_extended'::regconfig, question)) stored,
        question_nostop_fts tsvector generated always as (
          to_tsvector('english_nostop_with_prefix'::regconfig, question)) stored,
        description_fts tsvector generated always as (
          to_tsvector('english_extended'::regconfig,
            coalesce(data ->> 'description', ''))) stored
      );
      create table answers (
        id text primary key, contract_id text not null, text text not null,
        text_fts tsvector generated always as (
          to_tsvector('english_extended'::regconfig, text)) stored
      );
      create table contract_bets (contract_id text, user_id text);
      create table contract_perp_events (
        contract_id text, user_id text, event_type text
      );

      -- Thirty open binary markets and ten open multiple choice ones, with
      -- distinct scores, bettor counts, ages and elasticities.
      insert into contracts (
        id, data, question, importance_score, unique_bettor_count,
        created_time, close_time, outcome_type, mechanism
      )
      select
        'm' || n,
        jsonb_build_object(
          'id', 'm' || n, 'elasticity', (n * 7) % 41,
          'description', 'About market ' || n),
        'Will event ' || n || ' happen?',
        ((n * 13) % 40) / 40.0, (n * 5) % 23,
        timestamptz '2026-01-01' + n * interval '1 day',
        now() + n * interval '1 day',
        case when n > 30 then 'MULTIPLE_CHOICE' else 'BINARY' end,
        case when n > 30 then 'cpmm-multi-2' else 'cpmm-1' end
      from generate_series(1, 40) n;
      insert into contracts (id, data, question, resolution_time)
      values ('resolved', '{"id": "resolved"}', 'Did it happen?', now());
      insert into answers (id, contract_id, text)
      select 'a' || n || '-1', 'm' || n, 'Alice' from generate_series(31, 40) n;
      insert into answers (id, contract_id, text)
      select 'a' || n || '-2', 'm' || n, 'Bob' from generate_series(31, 40) n;
    `)
  })

  afterAll(async () => {
    await db.close()
  })

  it('finds answers by their text, and none for an empty term', async () => {
    expect(
      (await ids(statement('answer', { term: 'alice', limit: 100 }))).sort()
    ).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 31}`))
    // The lookup that no longer runs: it never returned a row.
    expect(await ids(statement('answer', { term: '', limit: 100 }))).toEqual([])
  })

  it('finds no answers among market types that have none', async () => {
    expect(
      await ids(statement('answer', { term: 'alice', contractType: 'BINARY' }))
    ).toEqual([])
    expect(
      await ids(
        statement('answer', { term: 'alice', contractType: 'MULTIPLE_CHOICE' })
      )
    ).toHaveLength(10)
  })

  it.each([
    'score',
    'newest',
    'liquidity',
    'most-popular',
    'close-date',
    'daily-score',
    'last-updated',
    '24-hour-vol',
  ])('hands the merge the rows it had before, sorted by %s', async (sort) => {
    const args = { term: '', sort, limit: 15 }
    // Before: one statement per lookup, each run on its own.
    const before: Partial<Record<SearchTypes, string[]>> = {}
    for (const type of OLD_SEARCH_TYPES)
      before[type] = await ids(statement(type, args))

    // After: the distinct statements, shared between the lookups.
    const types = getLexicalSearchTypes('', listing.contractType)
    const { distinctStatements, resultIndexes } = dedupeStatements(
      types.map((type) => statement(type, args))
    )
    const distinctResults: string[][] = []
    for (const sql of distinctStatements) distinctResults.push(await ids(sql))
    const after = Object.fromEntries(
      types.map((type, i) => [type, distinctResults[resultIndexes[i]]])
    ) as Partial<Record<SearchTypes, string[]>>

    for (const type of OLD_SEARCH_TYPES)
      expect(after[type] ?? []).toEqual(before[type])
    if (sort !== '24-hour-vol') expect(after.prefix).toHaveLength(15)
    expect(after.prefix).not.toContain('resolved')
  })
})
