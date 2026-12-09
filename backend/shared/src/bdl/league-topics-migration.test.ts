import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { AUTOMATION_SCOPES } from 'common/bdl/league-automation'
jest.setTimeout(30000)

const ddl = (name: string) =>
  readFileSync(resolve(__dirname, '../../../supabase', name), 'utf8')
const TOPICS = ddl('migrations/2026120102_sports_league_topics.sql')

let db: PGlite
const slugsOf = async () =>
  Object.fromEntries(
    (
      await db.query<{ scope: string; group_slugs: string[] }>(
        `select scope, group_slugs from sports_creation_settings
         where base_ante is not null order by scope`
      )
    ).rows.map((r) => [r.scope, r.group_slugs])
  )
const addTopics = async (slugs: string[], privacy = 'public') => {
  for (const slug of slugs)
    await db.query(
      `insert into groups (id, slug, privacy_status) values ($1, $1, $2)`,
      [slug, privacy]
    )
}

beforeEach(async () => {
  db = new PGlite()
  await db.exec(
    `create role anon; create role authenticated; create role service_role bypassrls;
     create table groups (id text primary key, slug text unique not null, privacy_status text);`
  )
  await db.exec(ddl('migrations/2026112102_sports_creation_settings.sql'))
  await db.exec(ddl('migrations/2026112901_optional_sports_ante_caps.sql'))
  await db.exec(ddl('migrations/2026112903_sports_league_automation.sql'))
  await db.exec(ddl('migrations/2026112907_sports_base_ante_ceiling.sql'))
})
afterEach(async () => db.close())

it('gives every seeded league the topics that exist here, in order, and is safe to rerun', async () => {
  await addTopics([
    'sports-default',
    'nba',
    'basketball',
    'soccer',
    'premiere-league',
    'esports',
    'cs2',
  ])
  // A private topic never tags a market.
  await addTopics(['dota-2'], 'private')
  await db.exec(TOPICS)
  const first = await slugsOf()
  expect(first.nba).toEqual(['sports-default', 'nba', 'basketball'])
  // Missing topics are left out rather than holding creation.
  expect(first.wnba).toEqual(['sports-default', 'basketball'])
  expect(first.nhl).toEqual(['sports-default'])
  expect(first.epl).toEqual(['sports-default', 'soccer', 'premiere-league'])
  expect(first.laliga).toEqual(['sports-default', 'soccer'])
  expect(first.cs).toEqual(['sports-default', 'esports', 'cs2'])
  expect(first.dota).toEqual(['sports-default', 'esports'])
  // Every automatic league is covered: none keeps the generic seed.
  for (const scope of AUTOMATION_SCOPES)
    expect(first[scope]).not.toEqual(['sports'])
  // Rerunning changes nothing, even after more topics appear: only rows
  // still at the seed are rewritten.
  await addTopics(['hockey', 'nhl'])
  await db.exec(TOPICS)
  expect(await slugsOf()).toEqual(first)
})

it('keeps topics an admin set, and keeps the seed where none of a league’s topics exist', async () => {
  await db.exec(
    `update sports_creation_settings set group_slugs = array['nba', 'sports'] where scope = 'nba'`
  )
  await db.exec(TOPICS)
  const slugs = await slugsOf()
  expect(slugs.nba).toEqual(['nba', 'sports'])
  // No public topic at all: the seed stays, as it was before.
  expect(slugs.mlb).toEqual(['sports'])
})
