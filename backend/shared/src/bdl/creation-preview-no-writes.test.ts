import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'
import { bdlEventId } from 'common/sports-ids'
import { manifoldSportsUserId } from 'common/sports'
import { DAY_MS } from 'common/util/time'
import { createBdlClient } from '../balldontlie-client'
import { createSportsContract } from '../sports-markets'
import { sportsCreator } from '../odds-markets'
import type { SupabaseDirectClient } from '../supabase/init'
import { runMajorCreation } from './create-major-markets'
import { fetchMajorGames, fetchMajorOdds, MajorGame } from './major-games'
import { runManualCreation } from './manual-creation'

// Sports Admin's preview of a league that is switched off runs the real
// creation path against a real Postgres (PGlite) and must leave every table
// exactly as it found it: no market, no ante, no switch or setting change.
// Only the provider reads are replaced, with a recorded-style slate.

const initial = Date.parse('2026-10-22T12:00:00Z')
jest.mock('../balldontlie-client', () => ({
  createBdlClient: jest.fn(() => ({})),
  bdlClock: () => ({
    now: () => Date.parse('2026-10-22T12:00:00Z'),
    sleep: async () => undefined,
  }),
}))
jest.mock('../supabase/init', () => ({
  pgp: jest.requireActual('pg-promise')(),
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('../sports-markets', () => ({
  createSportsContract: jest.fn(async () => {
    throw new Error('a preview must not create a market')
  }),
  flushSportsGroupEmbeddings: jest.fn(),
  SportsGameStartedError: class extends Error {},
  SportsMarketAlreadyExistsError: class extends Error {
    constructor(readonly contractId: string) {
      super(`market ${contractId} already exists`)
    }
  },
}))
jest.mock('../odds-markets', () => ({
  sportsCreator: jest.fn(async () => {
    throw new Error('a preview must not load the funding account')
  }),
}))
jest.mock('../tiptap', () => ({ anythingToRichText: (x: unknown) => x }))
jest.mock('../utils', () => ({
  isProd: () => false,
  log: Object.assign(jest.fn(), { error: jest.fn(), warn: jest.fn() }),
}))
jest.mock('./major-games', () => ({
  ...jest.requireActual('./major-games'),
  fetchMajorGames: jest.fn(),
  fetchMajorOdds: jest.fn(),
}))
jest.setTimeout(60_000)

const ddl = (name: string) =>
  readFileSync(resolve(__dirname, '../../../supabase', name), 'utf8')
const pgp = pgPromise()
let db: PGlite
const statements: string[] = []
const query = async (sql: string, values?: unknown) => {
  const text = pgp.as.format(sql, values)
  statements.push(text)
  return (await db.query<Record<string, unknown>>(text)).rows
}
const pg = {
  manyOrNone: query,
  any: query,
  map: async (
    sql: string,
    values: unknown,
    fn: (row: Record<string, unknown>) => unknown
  ) => (await query(sql, values)).map(fn),
  oneOrNone: async (sql: string, values?: unknown) =>
    (await query(sql, values))[0] ?? null,
  one: async (sql: string, values?: unknown) => {
    const rows = await query(sql, values)
    if (rows.length !== 1) throw new Error('expected one row')
    return rows[0]
  },
  none: async (sql: string, values?: unknown) => {
    await query(sql, values)
    return null
  },
  tx: async (fn: (tx: unknown) => Promise<unknown>) => {
    await db.exec('begin')
    try {
      const result = await fn(pg)
      await db.exec('commit')
      return result
    } catch (error) {
      await db.exec('rollback')
      throw error
    }
  },
} as unknown as SupabaseDirectClient

const house = manifoldSportsUserId(false)
const game = (id: number): MajorGame => ({
  id,
  home: { id: 10 + id, name: 'Home ' + id },
  away: { id: 20 + id, name: 'Away ' + id },
  startTime: new Date(initial + DAY_MS + id * 3_600_000).toISOString(),
  slateDate: '2026-10-23',
  status: 'scheduled',
  homeScore: null,
  awayScore: null,
  eligible: true,
  postseason: false,
  season: 2026,
})
const snapshot = async () =>
  Object.fromEntries(
    await Promise.all(
      [
        'select * from users order by id',
        'select * from contracts order by id',
        'select * from txns order by to_id',
        'select * from groups order by id',
        'select * from sports_creation_settings order by scope',
        'select * from sports_competition_switches order by competition_id, phase',
      ].map(async (sql) => [sql, (await db.query(sql)).rows] as const)
    )
  )

beforeAll(async () => {
  process.env.NEXT_PUBLIC_SPORTS_BDL_ENABLED = 'true'
  db = new PGlite()
  await db.exec(
    `create role anon; create role authenticated; create role service_role bypassrls;
     create table users(id text primary key, balance numeric not null default 0);
     create table groups(id text primary key, slug text, privacy_status text);
     create table contracts(id text primary key, creator_id text, token text, resolution text,
       deleted boolean, close_time timestamptz, data jsonb, mechanism text default 'cpmm-multi-2');
     create table txns(to_id text, from_id text, from_type text, to_type text, token text,
       category text, amount numeric not null, created_time timestamptz not null default now());`
  )
  await db.exec(ddl('sports_competition_switches.sql'))
  for (const migration of [
    '2026112102_sports_creation_settings.sql',
    '2026112901_optional_sports_ante_caps.sql',
    '2026112903_sports_league_automation.sql',
    '2026112906_esports_tournament_allowlists.sql',
    '2026112907_sports_base_ante_ceiling.sql',
    '2026113005_sports_kickoff_keep_amount.sql',
  ])
    await db.exec(ddl('migrations/' + migration))
  await db.query(pgp.as.format('insert into users values ($1, 50000)', [house]))
  await db.exec(`insert into groups values ('g-sports', 'sports', 'public')`)
  // Game 2 already has its official market.
  await db.query(
    pgp.as.format(
      `insert into contracts(id, creator_id, token, deleted, close_time, data)
       values ('existing', $1, 'MANA', false, now() + interval '3 days', $2::jsonb)`,
      [
        house,
        JSON.stringify({
          sportsProvider: 'bdl',
          sportsLeagueKey: 'nba',
          sportsLeague: 'NBA',
          sportsMarketType: 'moneyline',
          sportsEventId: bdlEventId('nba', 2),
          sportsHomeTeam: 'Home 2',
          sportsAwayTeam: 'Away 2',
          sportsHomeTeamId: '12',
          sportsAwayTeamId: '22',
          sportsStartTimestamp: game(2).startTime,
        }),
      ]
    )
  )
  await db.query(
    pgp.as.format(
      `insert into txns(to_id, from_id, from_type, to_type, token, category, amount)
       values ('existing', $1, 'USER', 'CONTRACT', 'M$', 'CREATE_CONTRACT_ANTE', 100)`,
      [house]
    )
  )
})
afterAll(async () => db.close())
beforeEach(() => {
  statements.length = 0
  jest.mocked(fetchMajorGames).mockResolvedValue([game(1), game(2)])
  jest.mocked(fetchMajorOdds).mockImplementation(
    async (_client, league, games) =>
      new Map(
        games.map((g) => [
          g.id,
          [
            {
              eventId: bdlEventId(league, g.id),
              vendor: 'polymarket',
              updatedAtMs: initial,
              outcomes: [
                {
                  outcome: { entrantId: String(g.away.id) },
                  americanOdds: -150,
                },
                {
                  outcome: { entrantId: String(g.home.id) },
                  americanOdds: 150,
                },
              ],
            },
          ],
        ])
      )
  )
})

it('previews a switched-off league with the real checks and writes nothing', async () => {
  const before = await snapshot()
  expect(
    before['select * from sports_creation_settings order by scope']
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ scope: 'nba', enabled: false }),
    ])
  )
  const preview = await runManualCreation(
    { league: 'nba', dryRun: true, role: 'dev' },
    { pg }
  )
  expect(preview).toMatchObject({ league: 'nba', wouldCreate: 1, created: 0 })
  expect(preview.log).toEqual([
    expect.objectContaining({
      eventId: bdlEventId('nba', 1),
      status: 'dry-run',
      ante: 100,
      startTime: Date.parse(game(1).startTime!),
    }),
    expect.objectContaining({
      eventId: bdlEventId('nba', 2),
      status: 'skipped',
      reason: 'market already exists',
    }),
  ])
  // The real budget query ran (and saw the existing ante) without debiting.
  expect(statements.some((s) => s.includes('CREATE_CONTRACT_ANTE'))).toBe(true)
  const writes = statements.filter((s) =>
    /^\s*(insert|update|delete|merge|alter|create|drop|truncate|copy|grant)\b/i.test(
      s
    )
  )
  expect(writes).toEqual([])
  expect(statements.some((s) => /\bfor\s+(update|share)\b/i.test(s))).toBe(
    false
  )
  expect(await snapshot()).toEqual(before)
  expect(createSportsContract).not.toHaveBeenCalled()
  expect(sportsCreator).not.toHaveBeenCalled()
  // The provider client is allowed for this league only, on this request.
  const client = jest.mocked(createBdlClient).mock.calls.at(-1)![0]!
  expect(client.role).toBe('dev')
  expect([...(client.enabledLeagues ?? [])]).toEqual(['nba'])
  expect(await client.isLeagueEnabled!('nba')).toBe(true)
  expect(await client.isLeagueEnabled!('nhl')).toBe(false)
})

it('the hourly run still creates nothing and asks the provider nothing for leagues that are off', async () => {
  jest.mocked(createBdlClient).mockClear()
  jest.mocked(fetchMajorGames).mockClear()
  const before = await snapshot()
  const result = await runMajorCreation(
    { role: 'dev' },
    {
      pg,
      clock: { now: () => initial, sleep: async () => undefined },
    }
  )
  expect(result).toEqual({
    created: 0,
    wouldCreate: 0,
    skipped: 0,
    errors: 0,
    log: [],
  })
  expect(createBdlClient).not.toHaveBeenCalled()
  expect(fetchMajorGames).not.toHaveBeenCalled()
  expect(await snapshot()).toEqual(before)
})

it('refuses "create now" for a league that is off before any provider or market work', async () => {
  jest.mocked(createBdlClient).mockClear()
  await expect(
    runManualCreation({ league: 'nba', dryRun: false, role: 'dev' }, { pg })
  ).rejects.toThrow('switched off')
  expect(createBdlClient).not.toHaveBeenCalled()
  expect(createSportsContract).not.toHaveBeenCalled()
})
