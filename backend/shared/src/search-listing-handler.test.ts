import { PGlite } from '@electric-sql/pglite'

jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
  pgp: jest.requireActual<typeof import('pg-promise')>('pg-promise')(),
}))

import { searchMarketsFull } from 'api/search-contracts'
import { fullSearchProps } from 'common/api/market-search-types'
import { convertContract } from 'common/supabase/contracts'
import {
  getSearchQueryPagination,
  getSearchResultPage,
  sortLikeSql,
} from 'shared/helpers/search-pagination'
import {
  createSupabaseDirectClient,
  SupabaseDirectClientTimeout,
} from 'shared/supabase/init'
import {
  getSearchContractSQL,
  getSearchSort,
  SearchTypes,
} from 'shared/supabase/search-contracts'

jest.setTimeout(60_000)

type SearchProps = Parameters<typeof searchMarketsFull>[0]
type ContractRow = Parameters<typeof convertContract>[0]
let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create text search configuration english_extended (copy = english);
    create text search configuration english_nostop_with_prefix (copy = english);
    create table contracts (
      id text primary key, data jsonb not null,
      importance_score double precision, unique_bettor_count int,
      home_page_score_adjustment numeric,
      home_page_score_adjustment_expires_at timestamptz,
      freshness_score numeric, conversion_score numeric, daily_score numeric,
      view_count bigint, boosted boolean default false,
      token text default 'CASH', outcome_type text default 'BINARY',
      visibility text default 'public', deleted boolean default false,
      group_slugs text[], created_time timestamptz, resolution_time timestamptz,
      close_time timestamptz, question_fts tsvector,
      question_nostop_fts tsvector, description_fts tsvector
    );
    create table answers (contract_id text, text_fts tsvector);

    -- Score and creation time put the same markets in different orders.
    insert into contracts (
      id, data, importance_score, unique_bettor_count, created_time,
      outcome_type, question_fts, question_nostop_fts, description_fts
    )
    select 'm' || n,
      jsonb_build_object('id', 'm' || n, 'createdTime', n * 1000,
                         'uniqueBettorCount', n),
      (n * 7) % 23, n, to_timestamp(n),
      case when n = 6 then 'MULTIPLE_CHOICE' else 'BINARY' end,
      -- A term needs title, answer and description matches to fill a page.
      case when n <= 5 then to_tsvector('english_extended', 'rate cut') end,
      case when n <= 5 then to_tsvector('english_nostop_with_prefix', 'rate cut') end,
      case when n between 7 and 10 then to_tsvector('english_extended', 'rate cut') end
    from generate_series(1, 22) n;
    insert into answers values ('m6', to_tsvector('english_extended', 'rate cut'));
  `)
})

afterAll(async () => {
  await db.close()
})

// Run the old five lookups independently, then merge their match tiers in
// the order the handler used before it started sharing identical results.
const oldPageIds = async (props: SearchProps) => {
  const lookup = async (searchType: SearchTypes) => {
    const sql = getSearchContractSQL({
      ...props,
      ...getSearchQueryPagination(props),
      term: props.term ?? '',
      isPrizeMarket: false,
      searchType,
    })
    const { rows } = await db.query<ContractRow>(sql)
    return rows.map((row) => ({ contract: convertContract(row), searchType }))
  }
  const [prefix, words, answers, exact, description] = await Promise.all([
    lookup('prefix'),
    lookup('without-stopwords'),
    lookup('answer'),
    lookup('with-stopwords'),
    lookup('description'),
  ])
  const ordering = getSearchSort(props.sort)
  const similar = sortLikeSql(
    [...words, ...answers, ...prefix],
    ordering,
    (match) => match.contract,
    (match) => (match.searchType === 'answer' ? 0.5 : 1)
  )
  return getSearchResultPage(
    [...exact, ...similar, ...description].map((match) => match.contract),
    { ...props, ordering }
  ).map((contract) => contract.id)
}

const search = async (props: SearchProps) => {
  let statementCount = 0
  const multi = jest.fn(async (sql: string) => {
    const results = await db.exec(sql)
    statementCount = results.length
    return results.map((result) => result.rows)
  })
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue({ multi } as unknown as SupabaseDirectClientTimeout)
  const response = await searchMarketsFull(
    props,
    undefined,
    {} as Parameters<typeof searchMarketsFull>[2]
  )
  expect(multi).toHaveBeenCalledTimes(1)
  const markets = Array.isArray(response) ? response : response.result
  return { ids: markets.map((market) => market.id), statementCount }
}

// The default MANA score feed uses basic search. A token filter sends both
// sorts through the handler's lexical search even when there is no term.
const listing = { token: 'CASH', filter: 'open', limit: 8 }

describe.each(['score', 'newest'])('signed-out listing by %s', (sort) => {
  it.each([0, listing.limit])(
    'sends one statement and preserves the page at offset %i',
    async (offset) => {
      const props = fullSearchProps.parse({ ...listing, sort, offset })
      const { ids, statementCount } = await search(props)
      expect(statementCount).toBe(1)
      expect(ids).toHaveLength(listing.limit)
      expect(ids).toEqual(await oldPageIds(props))
    }
  )
})

it('sends multiple statements for a search term', async () => {
  const props = fullSearchProps.parse({ ...listing, term: 'rate cut' })
  const { ids, statementCount } = await search(props)
  expect(statementCount).toBeGreaterThan(1)
  expect(ids).toHaveLength(listing.limit)
  expect(ids).toEqual(await oldPageIds(props))
})
