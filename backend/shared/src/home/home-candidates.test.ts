import { Extension, PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'

import { selectHomeMarkets } from 'api/get-home'
import { HIDE_FROM_NEW_USER_SLUGS } from 'common/envs/constants'
import {
  HOME_CANDIDATES_PER_RANKING,
  HOME_CARDS_PER_TAB,
  HOME_IMPORTANCE_BASE,
  HOME_MIN_TRADERS_TOTAL_MOVER,
  HOME_MOVER_BASE,
  HOME_TAB_GROUP_IDS,
} from 'common/home/home-config'
import { personalQuestionCases } from 'common/home/select-home.fixtures'
import { MANIFOLD_SPORTS_USER_IDS } from 'common/sports'
import type { SupabaseTransaction } from 'shared/supabase/init'
import {
  getHomeCandidates,
  getHomeContracts,
  getHomeTabFallback,
} from './home-candidates'

jest.mock('api/helpers/endpoint', () => ({}))
jest.mock('shared/utils', () => ({}))
jest.mock('shared/supabase/init', () => ({
  pgp: jest.requireActual('pg-promise')(),
}))
jest.setTimeout(60_000)

const end = Date.parse('2026-12-16T00:00:00Z')
const pgp = pgPromise()
let db: PGlite
let statement: string
const queries: Record<string, unknown>[] = []
async function queryRows(query: string, params: Record<string, unknown>) {
  queries.push(params)
  statement = pgp.as.format(query, params)
  return (await db.query(statement)).rows
}
const pg = {
  manyOrNone: queryRows,
  map: async (
    query: string,
    params: unknown[],
    convert: (row: unknown) => unknown
  ) => (await db.query(pgp.as.format(query, params))).rows.map(convert),
  one: async (query: string, params: Record<string, unknown>) =>
    (await queryRows(query, params))[0],
} as unknown as SupabaseTransaction

// Inspect the same CTEs before the pool limits can mask an overbroad base
// or a missing exclusion. renderSql starts the outer select on its own line.
async function classifications() {
  const ctes = statement.slice(0, statement.lastIndexOf('\nselect '))
  const { rows } = await db.query<{ id: string; reason: string | null }>(
    ctes + " select id, reason from classified where id not like 'global-%'"
  )
  return new Map(rows.map(({ id, reason }) => [id, reason]))
}

beforeAll(async () => {
  const { vector } = jest.requireActual<{ vector: Extension }>(
    '@electric-sql/pglite/vector'
  )
  db = new PGlite({
    extensions: { vector },
    // Match the numeric parsers in shared/supabase/init.
    parsers: { 20: Number, 1700: Number },
  })
  await db.exec(`
    create extension vector;
    create table contract_embeddings(contract_id text primary key, embedding vector(2) not null);
    create table contracts (
      id text primary key, visibility text default 'public', deleted boolean default false,
      token text default 'MANA', created_time timestamptz default '2026-01-01',
      resolution_time timestamptz, close_time timestamptz, creator_id text,
      data jsonb default '{}', question text, mechanism text, outcome_type text default 'BINARY',
      unique_bettor_count bigint default 0, importance_score numeric default 0,
      freshness_score numeric default 0, daily_score numeric default 0,
      conversion_score numeric, view_count bigint, boosted boolean,
      home_page_score_adjustment numeric, home_page_score_adjustment_expires_at timestamptz
    );
    create index contracts_importance_score on contracts(importance_score desc);
    create table answers(contract_id text, prob_change_day numeric, resolution text,
      id text, index int, prob numeric, text text);
    create index answer_contract_id on answers(contract_id);
    create table groups(id text primary key, slug text);
    create table group_contracts(group_id text, contract_id text, primary key(group_id, contract_id));
    create index group_contracts_contract_id on group_contracts(contract_id);
    create table users(id text primary key, is_bot boolean default false);
    insert into users select n, false from generate_series(1, 10000) n;
    insert into users values ('bot', true), ('a', false), ('b', false), ('c', false), ('d', false);
    analyze users;
    create table contract_perp_events(contract_id text, user_id text, ts timestamptz,
      event_type text, data jsonb);
    create table contract_bets(contract_id text, user_id text, amount numeric default 1,
      created_time timestamptz, is_api boolean default false, is_redemption boolean default false);
    create table audit_events(id bigint generated always as identity primary key,
      name text default 'admin update market home page score adjustment', contract_id text,
      created_time timestamptz, data jsonb);
  `)
})

beforeEach(async () => {
  queries.length = 0
  jest.spyOn(Date, 'now').mockReturnValue(end)
  await db.exec(
    'truncate contracts, answers, groups, group_contracts, contract_bets, contract_perp_events, audit_events, contract_embeddings'
  )
  await db.query(
    `insert into contracts (id, importance_score, daily_score, unique_bettor_count)
     select 'global-' || n, 1000 + n, n, 10 from generate_series(1, $1) n`,
    [HOME_IMPORTANCE_BASE]
  )
})

afterEach(() => jest.restoreAllMocks())
afterAll(async () => db.close())

it('ignores a trader whose only perp activity came from the API', async () => {
  await db.exec(`
    insert into contracts (id, outcome_type) values ('perp', 'PERP');
    insert into contract_perp_events values
      ('perp', 'a', '2026-12-15', 'open', '{"isApi":true}'),
      ('perp', 'a', '2026-12-15', 'add', '{"isApi":true}'),
      ('perp', 'a', '2026-12-15', 'close', '{"isApi":true}'),
      ('perp', 'b', '2026-12-15', 'close', '{"isApi":false}');
  `)
  const candidates = await getHomeCandidates(pg)
  expect(candidates.find((c) => c.id === 'perp')?.tradersToday).toBe(1)
})

it('counts distinct human trades, including perp actions and NULL API sells', async () => {
  await db.exec(`
    insert into contracts (id, outcome_type, unique_bettor_count, importance_score) values
      ('idle', 'PERP', 40, 8000), ('busy', 'PERP', 40, 5000),
      ('nine', 'BINARY', 40, 7000), ('ten', 'BINARY', 40, 6000);
    insert into contract_perp_events
      select 'busy', n, '2026-12-15', 'open', null from generate_series(1,20) n;
    insert into contract_perp_events values
      ('busy','1','2026-12-15','add',null),
      ('busy','bot','2026-12-15','close',null),
      ('busy','21','2026-12-15','close','{"reason":"resolve-market"}'),
      ('busy','22','2026-12-15','funding',null);
    insert into contract_bets (contract_id, user_id, created_time, amount, is_api)
      select id, n, '2026-12-15', -1, null from contracts cross join generate_series(1,9) n
      where id in ('nine','ten');
    insert into contract_bets (contract_id, user_id, created_time) values
      ('nine','bot','2026-12-15'), ('ten','10','2026-12-15');
    update contracts set data = '{"probChanges":{"day":-0.05}}' where id = 'ten';
    update contracts set outcome_type = 'MULTIPLE_CHOICE', mechanism = 'cpmm-multi-2',
      data = '{"answers":[{"prob":0.3,"probChanges":{"day":0.01}}]}'
      where id = 'nine';
    insert into answers values ('nine', -0.2, null), ('nine', 0.1, null),
      ('nine', 1, 'YES'), ('other', 0.9, null);
  `)
  const candidates = await getHomeCandidates(pg)
  expect(candidates.find((c) => c.id === 'nine')).toMatchObject({
    tradersToday: 9,
    dayChange: 0.2,
  })
  expect(candidates.find((c) => c.id === 'ten')).toMatchObject({
    tradersToday: 10,
    dayChange: -0.05,
  })
  const plan = JSON.stringify((await db.query('explain ' + statement)).rows)
  expect(plan).toContain('users_pkey')
  expect(plan).not.toContain('Seq Scan on users')
  const { featured, tabs } = await selectHomeMarkets(pg)
  // busy is a perpetual: it stays in its own tab, not Featured.
  expect(featured.slice(0, 2).map((c) => c.id)).toEqual(['ten', 'nine'])
  expect(
    tabs.find((t) => t.key === 'perpetuals')?.markets.map((c) => c.id)
  ).toContain('busy')
  expect(
    tabs.find((t) => t.key === 'perpetuals')?.markets.map((c) => c.tradersToday)
  ).toEqual([20, 0])
})

it('sends only open answers in index order with the moves used for selection', async () => {
  await db.exec(`
    insert into contracts (id, outcome_type, mechanism, data, daily_score, unique_bettor_count)
      values ('mc', 'MULTIPLE_CHOICE', 'cpmm-multi-2',
        '{"id":"mc","outcomeType":"MULTIPLE_CHOICE","mechanism":"cpmm-multi-2",
          "answers":[{"id":"a","prob":0.4,"probChanges":{"day":0.01}}]}', 9000, 30);
    insert into answers (contract_id, id, index, prob, prob_change_day, text, resolution) values
      ('mc', 'b', 2, 0.4, -0.1, 'Second', null),
      ('mc', 'resolved', 1, 1, 0.9, 'Resolved', 'YES'),
      ('mc', 'a', 0, 0.6, 0.20, 'First', null);
  `)
  const candidates = await getHomeCandidates(pg)
  expect(candidates.find((c) => c.id === 'mc')?.dayChange).toBe(0.2)
  const [contract] = await getHomeContracts(pg, ['mc'])
  expect(contract).toMatchObject({
    answers: [
      { id: 'a', prob: 0.6, probChanges: { day: 0.2 } },
      { id: 'b', prob: 0.4, probChanges: { day: -0.1 } },
    ],
  })
})

it('skips idle markets past the importance limit but classifies both push signs', async () => {
  await db.exec(`
    insert into contracts (id, home_page_score_adjustment, home_page_score_adjustment_expires_at) values
      ('outside', null, null), ('expired', 1, '2026-12-16 00:00Z'),
      ('down', -1, '2026-12-17 00:00Z'), ('up', 1, '2026-12-17 00:00Z');
    insert into contract_bets (contract_id, user_id, created_time, amount, is_api, is_redemption) values
      ('outside', 'a', '2026-12-15 00:00Z', 1, true, false),
      ('outside', 'b', '2026-12-15 00:00Z', 1, false, true),
      ('outside', 'c', '2026-12-15 00:00Z', 0, false, false),
      ('outside', 'd', '2026-12-16 00:00Z', 1, false, false);
  `)
  const candidates = await getHomeCandidates(pg)
  expect(await classifications()).toEqual(
    new Map([
      ['down', 'pushed down'],
      ['up', null],
    ])
  )
  expect(candidates).toHaveLength(HOME_CANDIDATES_PER_RANKING)
  expect(candidates.every((c) => c.id.startsWith('global-'))).toBe(true)
})

it('reserves importance slots for public mana markets open past the close cutoff', async () => {
  await db.exec(`
    insert into contracts (id, importance_score, close_time, visibility, token, deleted) values
      ('closing', 5000, '2026-12-16 12:00Z', 'public', 'MANA', false),
      ('open', 5000, '2026-12-16 12:00:00.001Z', 'public', 'MANA', false),
      ('private', 5000, null, 'private', 'MANA', false),
      ('deleted', 5000, null, 'public', 'MANA', true),
      ('cash', 5000, null, 'public', 'CASH', false);
    insert into contracts (id, importance_score) values ('last-slot', 1002.5);
  `)
  await getHomeCandidates(pg)
  expect(await classifications()).toEqual(
    new Map([
      ['open', null],
      ['last-slot', null],
    ])
  )
})

// Mutation checks: use case-sensitive ~, drop either word boundary, or
// return 'below threshold' instead of the personal question reason.
it('excludes personal questions from live pools and reports the reason in replay', async () => {
  await db.query(
    `insert into contracts (id, question, importance_score, unique_bettor_count, outcome_type)
     select q, q, 5000, 30, 'PERP' from unnest($1::text[]) q`,
    [personalQuestionCases.map(([question]) => question)]
  )
  await db.exec(`
    insert into contract_bets (contract_id, user_id, created_time)
      select id, n, '2026-12-15 01:00Z' from contracts cross join generate_series(1, 10) n
      where question is not null;
  `)
  const live = await getHomeCandidates(pg)
  const replay = await getHomeCandidates(pg, end)
  const liveIds = new Set(live.map((c) => c.id))
  const reasons = new Map(replay.map((c) => [c.question, c.ineligibleReason]))
  for (const [question, personal] of personalQuestionCases) {
    expect(liveIds.has(question)).toBe(!personal)
    expect(reasons.get(question)).toBe(personal ? 'personal question' : null)
  }
})

it('keeps qualifying activity, perps and the bounded mover pass independently', async () => {
  await db.query(
    `insert into contracts (id, unique_bettor_count, daily_score)
     select 'mover-' || n, $1, $3 + n from generate_series(1, $2) n`,
    [HOME_MIN_TRADERS_TOTAL_MOVER, HOME_MOVER_BASE + 1, HOME_IMPORTANCE_BASE]
  )
  await db.query("insert into groups values ('hidden', $1)", [
    HIDE_FROM_NEW_USER_SLUGS[0],
  ])
  await db.query("insert into group_contracts values ('hidden', $1)", [
    `mover-${HOME_MOVER_BASE + 1}`,
  ])
  await db.exec(`
    insert into contracts (id, outcome_type, unique_bettor_count) values ('perp', 'PERP', 0), ('active', 'BINARY', 10);
    insert into contract_bets (contract_id, user_id, created_time)
      select 'active', u, '2026-12-15 00:00Z' from unnest(array['a','a','b','c']) u;
  `)
  const candidates = await getHomeCandidates(pg)
  const classified = await classifications()
  expect(classified.size).toBe(HOME_MOVER_BASE + 2)
  expect(classified.has('mover-1')).toBe(false)
  expect(classified.get(`mover-${HOME_MOVER_BASE + 1}`)).toBe('hidden topic')
  expect(candidates.every((c) => !c.ineligibleReason)).toBe(true)
  expect(candidates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'perp', tradersToday: 0 }),
      expect.objectContaining({ id: 'active', tradersToday: 3 }),
      expect.objectContaining({
        id: `mover-${HOME_MOVER_BASE}`,
        tradersToday: 0,
      }),
    ])
  )
})

it('reserves a full pool by importance for each activity tier after the trader minimum', async () => {
  // Global markets fill the Featured and mover pools. In each tab pass,
  // the highest score has only nine traders and the lowest is freshest.
  const limit = HOME_CANDIDATES_PER_RANKING
  for (const today of [2, 3]) {
    await db.query(
      `with markets as (
         insert into contracts (id, importance_score, freshness_score, unique_bettor_count)
         select $1::int || '-' || n, n, -n, case when n > $2 then 9 else 10 end
         from generate_series(0, $2 + 1) n returning id
       )
       insert into contract_bets (contract_id, user_id, created_time)
       select id, u, '2026-12-15 01:00Z' from markets cross join generate_series(1, $1) u`,
      [today, limit]
    )
  }
  await db.query(
    `insert into group_contracts select $1, id from contracts where id not like 'global-%'`,
    [HOME_TAB_GROUP_IDS.politics[0]]
  )
  const candidates = await getHomeCandidates(pg)
  const members = candidates.filter((c) => c.tabKeys.includes('politics'))
  const expected = [2, 3].flatMap((today) =>
    Array.from({ length: limit }, (_, i) => `${today}-${i + 1}`)
  )
  expect(new Set(members.map((c) => c.id))).toEqual(new Set(expected))
})

it('leaves sparse topics out of the live base and limits the separate pass to distinct members', async () => {
  await db.query(
    `insert into contracts (id, importance_score, unique_bettor_count)
     select 'tab-' || n, n, 10 from generate_series(1, $1) n`,
    [HOME_CANDIDATES_PER_RANKING + 1]
  )
  await db.query(
    `insert into group_contracts
     select g, id from contracts cross join unnest($1::text[]) g where id like 'tab-%'`,
    [HOME_TAB_GROUP_IDS.politics.slice(0, 2)]
  )
  const candidates = await getHomeCandidates(pg)
  const base = statement.slice(
    statement.indexOf('base as materialized'),
    statement.indexOf('classified as')
  )
  expect(base).not.toMatch(/group_contracts|topics|lateral/i)
  expect(await classifications()).toEqual(new Map())
  expect(candidates.some((c) => c.tabKeys.includes('politics'))).toBe(false)

  const fallback = await getHomeTabFallback(pg, 'politics', end, [])
  const ids = new Set(fallback.candidates.map((c) => c.id))
  expect(ids.size).toBe(HOME_CANDIDATES_PER_RANKING)
  expect(ids.has('tab-1')).toBe(false)
  expect(ids.has('tab-2')).toBe(true)
})

it('keeps each distinct tab membership for a market in the live base', async () => {
  await db.query(
    `insert into group_contracts select g, 'global-1' from unnest($1::text[]) g`,
    [[...HOME_TAB_GROUP_IDS.politics.slice(0, 2), HOME_TAB_GROUP_IDS.ai[0]]]
  )
  const candidates = await getHomeCandidates(pg)
  expect(candidates.find((c) => c.id === 'global-1')?.tabKeys).toEqual([
    'ai',
    'politics',
  ])
})

it('stops the fallback at 20,000 open markets with ten traders even when the topic is still short', async () => {
  await db.query(
    `insert into contracts (id, importance_score, unique_bettor_count)
     select 'extra-' || n, -n, 10 from generate_series(1, $1) n`,
    [20_001 - HOME_IMPORTANCE_BASE]
  )
  await db.exec(`
    insert into contracts (id, importance_score, unique_bettor_count) values ('thin', 5000, 9);
  `)
  await db.query(
    `insert into group_contracts
     select $1, id from contracts order by importance_score limit 2`,
    [HOME_TAB_GROUP_IDS.culture[0]]
  )
  const { candidates } = await getHomeTabFallback(pg, 'culture', end, [])
  expect(candidates.map((c) => c.id)).toEqual([
    `extra-${20_000 - HOME_IMPORTANCE_BASE}`,
  ])
})

it('applies all exclusions before taking the top 36 eligible topic markets', async () => {
  await db.query("insert into groups values ('hidden', $1)", [
    HIDE_FROM_NEW_USER_SLUGS[0],
  ])
  await db.query(
    `insert into contracts (id, importance_score, creator_id, data)
     values ('game', 100, $1, '{"sportsEventId":"odds:league:game","sportsMarketType":"moneyline"}')`,
    [MANIFOLD_SPORTS_USER_IDS[0]]
  )
  await db.exec(`
    insert into contracts (id, importance_score) values ('hidden-topic', 100);
    insert into contracts (id, importance_score, question) values ('personal', 100, 'Will my friend get in?');
    insert into group_contracts values ('hidden', 'hidden-topic');
    insert into contracts (id, importance_score, home_page_score_adjustment, home_page_score_adjustment_expires_at)
      values ('down', 100, -1, '2026-12-17 00:00Z'), ('expired', 100, -1, '2026-12-16 00:00Z');
    insert into contracts (id, importance_score, close_time) values
      ('soon', 100, '2026-12-16 05:00Z'), ('cutoff', 100, '2026-12-16 12:00Z'),
      ('open', 100, '2026-12-16 12:00:00.001Z');
    insert into contracts (id, importance_score, resolution_time, visibility, token, deleted) values
      ('resolved', 100, '2026-12-15 00:00Z', 'public', 'MANA', false),
      ('private', 100, null, 'private', 'MANA', false),
      ('cash', 100, null, 'public', 'CASH', false),
      ('deleted', 100, null, 'public', 'MANA', true);
  `)
  await db.query(
    `insert into contracts (id, importance_score)
     select 'eligible-' || n, n from generate_series(1, $1) n`,
    [HOME_CANDIDATES_PER_RANKING]
  )
  await db.exec(`
    update contracts set unique_bettor_count = 10 where id not like 'global-%';
    insert into contracts (id, importance_score, unique_bettor_count) values ('thin', 100, 9);
  `)
  await db.query(
    `insert into group_contracts select $1, id from contracts where id not like 'global-%'`,
    [HOME_TAB_GROUP_IDS.culture[0]]
  )
  const fallback = await getHomeTabFallback(pg, 'culture', end, [])
  expect(new Set(fallback.candidates.map((c) => c.id))).toEqual(
    new Set([
      'expired',
      'open',
      ...Array.from(
        { length: HOME_CANDIDATES_PER_RANKING - 2 },
        (_, i) => `eligible-${i + 3}`
      ),
    ])
  )
})

async function fillTopics() {
  await db.query(
    `insert into group_contracts
     select distinct g, 'global-' || n from unnest($1::text[]) g cross join generate_series(1, $2) n`,
    [Object.values(HOME_TAB_GROUP_IDS).map((ids) => ids[0]), HOME_CARDS_PER_TAB]
  )
}

it('keeps thin markets available for Featured fill and Perpetuals only', async () => {
  await fillTopics()
  await db.exec(`
    insert into contracts (id, importance_score, unique_bettor_count, outcome_type)
      values ('fill', 5000, 9, 'BINARY'), ('perp', 500, 5, 'PERP');
    insert into contract_bets (contract_id, user_id, created_time)
      select 'perp', u, '2026-12-15 01:00Z' from generate_series(1, 3) u;
  `)
  await db.query(
    "insert into group_contracts values ($1, 'fill'), ($1, 'perp')",
    [HOME_TAB_GROUP_IDS.politics[0]]
  )
  const { featured, tabs } = await selectHomeMarkets(pg)
  expect(featured[0].id).toBe('fill')
  for (const { key, markets } of tabs) {
    if (key === 'perpetuals') expect(markets.map((c) => c.id)).toEqual(['perp'])
    else expect(markets.every((c) => c.tradersTotal >= 10)).toBe(true)
  }
})

it('re-picks only the short tab in one query, preserving old and new similarity matches', async () => {
  await fillTopics()
  // Four original members cover the same story. One new market repeats it
  // and two new ones cover another story. Overlapping IDs must count once.
  await db.exec(`
    insert into contracts (id, importance_score, unique_bettor_count) values
      ('new-1', 5, 10), ('new-2', 4, 10), ('new-3', 3, 10), ('new-4', 2, 10), ('new-5', 1, 10);
    insert into contract_embeddings
      select 'global-' || n, '[1,0]'::vector from generate_series(1, 4) n;
    insert into contract_embeddings values ('new-1', '[1,0]'), ('new-2', '[0,1]'), ('new-3', '[0,1]');
  `)
  // Give all other topics three more distinct stories.
  await db.query(
    `insert into group_contracts
     select distinct g, 'global-' || n from unnest($1::text[]) g cross join generate_series(13, 15) n`,
    [
      Object.entries(HOME_TAB_GROUP_IDS)
        .filter(([tab]) => tab !== 'culture')
        .map(([, ids]) => ids[0]),
    ]
  )
  await db.query(
    "insert into group_contracts select $1, id from contracts where id like 'new-%'",
    [HOME_TAB_GROUP_IDS.culture[0]]
  )

  const { tabs } = await selectHomeMarkets(pg)
  expect(queries).toHaveLength(3)
  expect(queries[2].tab).toBe('culture')
  const culture = tabs.find((t) => t.key === 'culture')!
  expect(culture.markets.map((c) => c.id)).toEqual([
    ...Array.from({ length: 9 }, (_, i) => `global-${12 - i}`),
    'new-2',
    'new-4',
    'new-5',
  ])
})

it('never runs the fallback for full topics or for short trending and perpetuals tabs', async () => {
  await fillTopics()
  await db.query('delete from contracts where importance_score > 1000 + $1', [
    HOME_CARDS_PER_TAB,
  ])
  const { tabs } = await selectHomeMarkets(pg)
  expect(queries).toHaveLength(2)
  for (const { key, markets } of tabs) {
    if (key === 'trending' || key === 'perpetuals')
      expect(markets.length).toBeLessThan(HOME_CARDS_PER_TAB)
    else expect(markets).toHaveLength(HOME_CARDS_PER_TAB)
  }
})

it('replays activity and pushes and fills by current importance among markets open at midnight', async () => {
  await db.exec(`
    insert into contracts (id, importance_score, resolution_time) values
      ('fallback', 5000, '2026-12-16 00:00Z'), ('resolved', 6000, '2026-12-15 02:00Z'),
      ('outside', 0, null), ('up', 0, null), ('down', 0, null), ('cleared', 0, null),
      ('resolved-idle', 6000, '2026-12-15 23:59Z');
    insert into contracts (id, importance_score, created_time) values
      ('future', 6000, '2026-12-16 00:00Z');
    insert into contract_bets (contract_id, user_id, created_time) values
      ('resolved', 'a', '2026-12-15 01:00Z'), ('down', 'b', '2026-12-15 01:00Z');
  `)
  await db.query(
    `insert into audit_events (contract_id, created_time, data)
     select id, created::timestamptz, jsonb_build_object(
       'homePageScoreAdjustment', adjustment, 'homePageScoreAdjustmentExpiresAt', $1::bigint)
     from (values ('up', '2026-12-15 03:00Z', 1), ('up', '2026-12-16 00:00Z', -1),
       ('down', '2026-12-15 03:00Z', -1), ('cleared', '2026-12-15 03:00Z', 1),
       ('cleared', '2026-12-15 03:00Z', 0)) a(id, created, adjustment)`,
    [end + 1]
  )
  const candidates = await getHomeCandidates(pg, end)
  expect(await classifications()).toEqual(
    new Map([
      ['fallback', null],
      ['resolved', 'resolved that day'],
      ['up', null],
      ['down', 'pushed down'],
    ])
  )
  expect(candidates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'fallback', tradersToday: 0 }),
      expect.objectContaining({ id: 'up', pushedUp: true }),
      expect.objectContaining({
        id: 'resolved',
        ineligibleReason: 'resolved that day',
      }),
      expect.objectContaining({ id: 'down', ineligibleReason: 'pushed down' }),
    ])
  )
})
