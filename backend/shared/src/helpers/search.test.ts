// Topic search against real SQL: an apostrophe must neither break the query nor
// hide the topics whose name has one.
const mockDb: { pg?: unknown } = {}
jest.mock('shared/supabase/init', () => ({
  ...jest.requireActual('shared/supabase/init'),
  createSupabaseDirectClient: () => mockDb.pg,
}))
jest.mock('shared/utils', () => ({ log: jest.fn() }))

import { PGlite } from '@electric-sql/pglite'
import type { LiteGroup } from 'common/group'
import { searchGroups } from 'api/search-groups'

const NAMES = ["'90s Music", "Rock 'n' Roll", "Children's Books", 'Rockets']

const db = new PGlite()

beforeAll(async () => {
  await db.exec(`
    -- Stands in for pg_trgm; only the order of results uses it.
    create function similarity(text, text) returns real language sql
      as 'select 1::real';
    create table groups (
      id text, name text, slug text, total_members int, privacy_status text,
      creator_id text, importance_score numeric default 1,
      name_fts tsvector generated always as (to_tsvector('english', name)) stored
    )`)
  for (const name of NAMES)
    await db.query('insert into groups (id, name) values ($1, $1)', [name])
  mockDb.pg = {
    map: async (sql: string, _: unknown, convert: (row: unknown) => unknown) =>
      (await db.query(sql)).rows.map(convert),
  }
}, 30_000)
afterAll(() => db.close())

const search = async (term: string) => {
  const props = { term, limit: 10, offset: 0, type: 'lite' as const }
  const found = await searchGroups(props as never, undefined, {} as never)
  return (found as { lite: LiteGroup[] }).lite.map((g) => g.name)
}

it.each([
  ["'90s", ["'90s Music"]],
  ["rock 'n' roll", ["Rock 'n' Roll"]],
  ["rock 'n", ["Rock 'n' Roll"]],
  ["children's b", ["Children's Books"]],
  // Only the part-of-name match finds this one: no word starts with "ildren".
  ["ildren's", ["Children's Books"]],
])('finds the topic for %s', async (term, expected) => {
  expect(await search(term)).toEqual(expected)
})

it('answers a lone apostrophe', async () => {
  expect((await search("'")).sort()).toEqual(
    NAMES.filter((name) => name.includes("'")).sort()
  )
})

it('still matches the start of the last word', async () => {
  expect((await search('rock')).sort()).toEqual(["Rock 'n' Roll", 'Rockets'])
})
