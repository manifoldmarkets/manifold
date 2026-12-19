import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'

import { hasWrappedActivity, tradingStyle } from 'common/wrapped'
import type { SupabaseDirectClientTimeout } from './init'
import { getStoredWrapped } from './wrapped-store'
import {
  wrappedQuery,
  wrappedResult,
  WrappedResult,
  WrappedRow,
} from './wrapped'

jest.setTimeout(60000)
const pgp = pgPromise()
let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  // Minimal source tables, deliberately in a non-UTC session.
  await db.exec(`
set time zone 'America/Los_Angeles';
create table txns(to_id text, category text, amount numeric, token text, created_time timestamptz,
  to_type text default 'USER', from_type text default 'BANK');
insert into txns(to_id, category, amount, token, created_time) values
  ('a','BETTING_STREAK_BONUS',5,'M$','2026-01-02Z'),
  ('a','UNIQUE_BETTOR_BONUS',12.5,'M$','2026-01-03Z'),
  ('a','REFERRAL',10,'CASH','2026-01-03Z'),
  ('a','REFERRAL',20,'M$','2025-01-03Z');
create table users (id text primary key, username text, created_time timestamptz);
create table contracts(id text primary key, token text default 'MANA', visibility text default 'public', deleted bool, created_time timestamptz default '2026-02-01Z', creator_id text default 'a', unique_bettor_count int default 2, resolution text default 'YES', resolution_time timestamptz default '2026-08-10Z', outcome_type text default 'BINARY', slug text default 'question', question text default 'Hello?');
create table contract_bets(user_id text, contract_id text, created_time timestamptz, amount numeric, outcome text default 'YES', prob_before numeric default 0.17, shares numeric default 100, bet_id text default 'b', is_api bool, is_redemption bool, data jsonb default '{}');
create table user_contract_metrics(contract_id text,user_id text,profit numeric, answer_id text);
create table contract_comments(contract_id text, user_id text, created_time timestamptz,likes int, visibility text, data jsonb);
create table group_contracts(contract_id text, group_id text);
create table groups(id text primary key, name text);
create table social_posts(user_id text,created_time timestamptz, hidden_time timestamptz,deleted_time timestamptz, market_comment_id text, canonical_key text);
create table user_portfolio_history(user_id text, ts timestamp, balance numeric,investment_value numeric,total_deposits numeric, profit numeric, spice_balance numeric default 0);
create table leagues(user_id text,season int, mana_earned numeric);
create table leagues_season_end_times(season int,end_time timestamptz,status text);
create table user_follows(user_id text, created_time timestamptz);
create table user_reactions(user_id text, reaction_type text, created_time timestamptz);
create table contract_perp_events(user_id text, ts timestamptz,contract_id text,event_type text, data jsonb);
insert into users values('a','alice','2022-08-10Z'),('e','empty','2026-01-03Z');
insert into contracts(id,visibility) values('yes','public'),('no','public'),('private','unlisted'),('cancel','public');
update contracts set resolution='CANCEL' where id='cancel';
insert into contract_bets(user_id,contract_id,created_time,amount) values
('a','yes','2026-01-01T00:00:00Z',12),('a','yes','2026-01-02T02:00:00Z',20),('a','no','2026-12-31T23:59:59.99999Z',-15),('a','yes','2026-01-02Z',0),('a','yes','2027-01-01Z',120),('a','private','2026-06-30Z',15),('a','yes','2025-12-31Z',10),('b','yes','2026-02-01Z',60);
insert into contract_bets(user_id,contract_id,created_time,amount,is_api,is_redemption,data) values
('a','yes','2026-01-05Z',5,true,false,'{}'),('a','yes','2026-01-05Z',6,false,true,'{}'),('a','yes','2026-01-05Z',5,false,false,'{"isAutoRedemption":true}');
insert into user_contract_metrics values ('yes','a',90,null),('yes','a',200,'1'),('yes','b',90,null),('yes','c',110,null),('no','a',-42,null),('private','a',10000,null),('cancel','a',-1000,null);
insert into leagues values ('a',2,100),('b',2,200),('c',2,100),('d',2,50),('a',3,1000);
insert into leagues_season_end_times values(2,'2026-03-01Z','complete'),(3,'2026-04-01Z','active');
insert into groups values('1','World'); insert into group_contracts values('yes','1'),('no','1');
insert into user_portfolio_history (user_id,ts,balance,investment_value,total_deposits) values ('a','2025-12-31',100,80,50),('a','2026-02-10',240,50,150),('a','2027-01-01',200,50,10);
insert into contract_comments values('yes','a','2026-01-01Z',5,'public','{}'), ('yes','a','2026-01-01Z',10,'public','{"hidden":true}');
insert into contract_bets(user_id,contract_id,created_time,amount,outcome,prob_before) values
  ('b','no','2026-01-02Z',1,'NO',.85),
  ('b','no','2026-01-03Z',2,'YES',.9),
  ('b','cancel','2026-02-01Z',1,'YES',.8);
insert into contract_comments values ('yes','writer','2026-04-02Z',8,'public','{}');
insert into social_posts values ('writer','2026-04-02Z',null,null,'mirror',null),('writer','2026-04-02Z',null,null,null,null);
insert into user_reactions values ('writer','like','2026-05-01Z');
insert into user_follows values ('writer','2026-01-01Z');
insert into contract_perp_events values ('writer','2026-01-01Z','yes','open','{}'),
  ('writer','2026-01-01Z','yes','close','{"reason":"flip"}');
`)
  await db.exec(
    readFileSync(
      resolve(
        __dirname,
        '../../../supabase/migrations/2026121901_user_wrapped.sql'
      ),
      'utf8'
    )
  )
})
afterAll(async () => db.close())

async function compute(
  user: string,
  year: number,
  now: number,
  prior?: WrappedResult
) {
  const { sql, params } = wrappedQuery(user, year, now, prior)
  const row = (await db.query<WrappedRow>(pgp.as.format(sql, params))).rows[0]
  return wrappedResult(row, year, params.end)
}

async function recap(user: string, now = Date.UTC(2027, 0)) {
  return (await compute(user, 2026, now)).stats
}

it('uses UTC half-open windows, filled public orders, and the last portfolio mark at each boundary', async () => {
  const s = await recap('a')
  expect(s).toMatchObject({
    trades: 3,
    days: 3,
    previousTrades: 1,
    bonuses: {
      streak: 5,
      creator: 12.5,
      referral: 0,
      payments: 2,
      total: 17.5,
    },
    markets: 2,
    streak: 2,
    yes: 2,
    busiestDay: { day: '2026-01-01', trades: 1 },
    favorite: { trades: 2 },
    topics: [{ name: 'World', markets: 2 }],
    comments: 1,
    likesReceived: 5,
  })
  expect(s.months).toEqual([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  expect(s.volume).toBe(47)
  expect(s.portfolioChange).toBe(10)
  const partial = await recap('a', Date.UTC(2026, 4))
  expect(partial).toMatchObject({
    previousTrades: 0,
    trades: 2,
    best: null,
    picks: null,
  })
})

it('ranks whole markets and completed seasons, accounting for ties and excluding cancelled and hidden results', async () => {
  const s = await recap('a')
  expect(s).toMatchObject({
    wins: 1,
    losses: 1,
    best: { profit: 90, rank: 2, total: 3 },
    worst: { profit: -42 },
    longshot: { price: 0.12, side: 'YES' },
    league: { rank: 2, atOrAbove: 3, total: 4, score: 100, seasons: 1 },
  })
})

it('weights each first buy once, complements NO, and ignores later reversals and cancellations', async () => {
  const s = await recap('b')
  expect(s.picks).toEqual({ total: 2, correct: 1, expected: 0.16 })
})

it('supports non-bettors and does not double count mirrored comments or automatic perp closes', async () => {
  const writer = await recap('writer')
  expect(writer).toMatchObject({
    trades: 0,
    comments: 1,
    posts: 1,
    follows: 1,
    likesGiven: 1,
    perpTrades: 1,
  })
  expect(hasWrappedActivity(writer)).toBe(true)
  expect(tradingStyle(writer).name).toBe('The Debater')
  const empty = await recap('e')
  expect(empty).toMatchObject({
    trades: 0,
    topics: [],
    portfolioChange: null,
    league: null,
    busiestDay: null,
  })
  expect(hasWrappedActivity(empty)).toBe(false)
})

it('uses profile profit and includes spice for legacy marks', async () => {
  await db.exec(`
    insert into users values ('marks','marks','2021-01-01Z');
    insert into user_portfolio_history values
      ('marks','2025-12-31',100,80,50,null,12),
      ('marks','2026-07-01',240,50,150,175,15);
  `)
  expect((await recap('marks')).portfolioChange).toBe(33)
})

it('merges the half-open windows exactly, including leap day, late resolutions and a new favorite', async () => {
  await db.exec(`
    insert into users values ('delta','delta','2023-01-01Z');
    insert into contracts (id,slug,resolution_time) values
      ('first','first','2024-02-01Z'),('late','late','2024-11-01Z'),
      ('favorite','favorite','2024-12-31Z'),('tie','tie','2024-09-30Z');
    insert into group_contracts values ('first','1'),('favorite','1');
    insert into contract_bets(user_id,contract_id,created_time,amount,prob_before,bet_id) values
      ('delta','first','2023-02-28T23:59Z',1,.8,'prior'),
      ('delta','first','2023-03-01Z',1,.8,'prior2'),
      ('delta','first','2024-01-01Z',3.1,.1,'1'),
      ('delta','late','2024-02-28Z',1.2,.2,'2'),
      ('delta','late','2024-02-29Z',2.3,.8,'3'),
      ('delta','tie','2024-02-29T15:00Z',1.2,.3,'4'),
      ('delta','favorite','2024-03-01Z',2.4,.4,'5'),
      ('delta','favorite','2024-03-02Z',2.4,.5,'6'),
      ('delta','favorite','2024-10-01Z',2.4,.6,'7');
    insert into user_contract_metrics values
      ('first','delta',9,null),('late','delta',50,null),('late','a',60,null),
      ('favorite','delta',-3,null),('tie','delta',25,null);
    insert into txns(to_id,category,amount,token,created_time) values
      ('delta','REFERRAL',0.1,'M$','2024-02-28Z'),
      ('delta','REFERRAL',0.2,'M$','2024-10-01Z');
  `)
  const end = Date.UTC(2025, 0)
  const full = await compute('delta', 2024, end)
  expect(full.stats).toMatchObject({
    previousTrades: 2,
    trades: 7,
    volume: 15,
    picks: { correct: 4, total: 4, expected: 0.25 },
    best: { slug: 'late', rank: 2 },
    longshot: { slug: 'late', price: 0.012 },
    favorite: { slug: 'favorite', trades: 3 },
    bonuses: { total: 0.3, payments: 2 },
  })
  const splits = [
    Date.UTC(2024, 0),
    Date.UTC(2024, 1, 29),
    Date.UTC(2024, 1, 29, 14),
    Date.UTC(2024, 2),
    Date.UTC(2024, 9, 1),
    Date.UTC(2024, 10, 1),
    Date.UTC(2024, 11, 31),
    end,
  ]
  let prior: WrappedResult | undefined
  for (const t of splits) {
    const first = await compute('delta', 2024, t)
    const merged = await compute('delta', 2024, end, first)
    expect(merged).toEqual(full)
    prior = await compute('delta', 2024, t, prior)
    expect(prior).toEqual(first)
  }
})

it('refreshes old comments and carries a pick across the watermark even without metrics', async () => {
  const first = await compute('b', 2026, Date.UTC(2026, 4))
  await db.exec(
    "insert into contract_comments values ('yes','b','2026-01-02Z',3,'public','{}')"
  )
  const end = Date.UTC(2027, 0)
  const refreshed = await compute('b', 2026, end, first)
  expect(refreshed.stats.likesReceived).toBe(3)
  expect(refreshed).toEqual(await compute('b', 2026, end))
})

// Run the real migration, formatted pg-promise statements, locks and writes
// against PGlite. Only the pool and nested-transaction adapter are simulated.
function fixturePool(busy?: 'wrapped.user' | 'wrapped.full') {
  return {
    tx: async (run: (tx: unknown) => Promise<unknown>) =>
      db.transaction(async (connection) => {
        const query = async (sql: string, params?: unknown) => {
          if (Array.isArray(params) && busy && params[0] === busy)
            return { locked: false }
          return (
            (await connection.query(pgp.as.format(sql, params))).rows[0] ?? null
          )
        }
        const tx = {
          one: query,
          oneOrNone: query,
          none: query,
          tx: async (nested: (t: unknown) => Promise<unknown>) => {
            await connection.exec('savepoint compute')
            try {
              const value = await nested(tx)
              await connection.exec('release savepoint compute')
              return value
            } catch (error) {
              await connection.exec('rollback to savepoint compute')
              throw error
            }
          },
        }
        return run(tx)
      }),
  } as unknown as SupabaseDirectClientTimeout
}

async function readWithoutTxns(user: string) {
  await db.exec('alter table txns rename to unavailable')
  try {
    return await getStoredWrapped(fixturePool(), user, 2026)
  } finally {
    await db.exec('alter table unavailable rename to txns')
  }
}

it('guards the private store, retries failures and only finalizes once', async () => {
  const { rows } = await db.query(
    "select relrowsecurity from pg_class where relname='user_wrapped'"
  )
  expect(rows[0]).toMatchObject({ relrowsecurity: true })
  expect(
    (await db.query("select from pg_policies where tablename='user_wrapped'"))
      .rows
  ).toHaveLength(0)
  const pg = fixturePool()
  const start = Date.UTC(2026, 11, 31, 23, 58)
  const now = jest.spyOn(Date, 'now').mockReturnValue(start)
  try {
    for (const busy of ['wrapped.user', 'wrapped.full'] as const) {
      expect(await getStoredWrapped(fixturePool(busy), 'a', 2026)).toEqual({
        status: 'pending',
      })
    }
    expect(await getStoredWrapped(pg, 'a', 2026, 'sample')).toMatchObject({
      end: '2026-12-31T23:43:00.000Z',
      trades: 2,
    })
    expect(
      (await db.query("select from user_wrapped where user_id = 'a'")).rows
    ).toHaveLength(0)
    expect(await readWithoutTxns('a')).toMatchObject({ status: 'failed' })
    expect(await getStoredWrapped(pg, 'a', 2026)).toMatchObject({
      status: 'failed',
    })
    await db.exec(
      "update user_wrapped set retry_after = now() - interval '1 minute' where user_id = 'a'"
    )
    const first = await getStoredWrapped(pg, 'a', 2026)
    expect(first).toMatchObject({ trades: 2 })
    now.mockReturnValue(start + 60000)
    expect(await getStoredWrapped(pg, 'a', 2026)).toEqual(first)
    now.mockReturnValue(Date.UTC(2027, 0))
    expect(await getStoredWrapped(pg, 'a', 2026)).toEqual(first)
    now.mockReturnValue(Date.UTC(2027, 0, 1, 0, 14))
    expect(await getStoredWrapped(pg, 'a', 2026, 'backfill')).toEqual(first)
    expect(await getStoredWrapped(pg, 'a', 2026)).toMatchObject({
      end: '2026-12-31T23:59:00.000Z',
      trades: 2,
    })
    now.mockReturnValue(Date.UTC(2027, 0, 1, 0, 15))
    const final = await getStoredWrapped(fixturePool('wrapped.full'), 'a', 2026)
    expect(final).toEqual(await recap('a'))
    expect(final).toMatchObject({ trades: 3 })
    await db.exec(
      `update user_wrapped set stats = stats || '{"trades":99}'::jsonb where user_id = 'a'`
    )
    expect(await getStoredWrapped(pg, 'a', 2026)).toMatchObject({ trades: 99 })
    await db.exec("update user_wrapped set version=0 where user_id = 'a'")
    expect(await getStoredWrapped(pg, 'a', 2026)).toEqual(final)
  } finally {
    now.mockRestore()
  }
})

it('serves the stored snapshot on refresh failure and during cooldown, then retries', async () => {
  const pg = fixturePool()
  const now = jest
    .spyOn(Date, 'now')
    .mockReturnValue(Date.UTC(2026, 0, 1, 0, 5))
  try {
    const first = await getStoredWrapped(pg, 'e', 2026)
    expect(first).toMatchObject({ end: '2026-01-01T00:00:00.000Z' })
    now.mockReturnValue(Date.UTC(2026, 0, 1, 1))
    expect(await readWithoutTxns('e')).toEqual(first)
    expect(await getStoredWrapped(pg, 'e', 2026)).toEqual(first)
    await db.exec(
      "update user_wrapped set retry_after = now() where user_id = 'e'"
    )
    expect(await getStoredWrapped(pg, 'e', 2026)).toMatchObject({
      end: '2026-01-01T00:45:00.000Z',
    })
  } finally {
    now.mockRestore()
  }
})

it('counts a resolution, bet and bonus committed after the previous snapshot', async () => {
  await db.exec(`
    insert into users values ('lag','lag','2025-01-01Z');
    insert into contracts(id,resolution,resolution_time) values ('open',null,null);
    insert into contract_bets(user_id,contract_id,created_time,amount) values
      ('lag','open','2026-06-01T11:00Z',10);
  `)
  const pg = fixturePool()
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 5, 1, 12))
  try {
    const first = await getStoredWrapped(pg, 'lag', 2026, 'backfill')
    expect(first).toMatchObject({
      end: '2026-06-01T11:45:00.000Z',
      trades: 1,
      wins: 0,
      picks: null,
      bonuses: null,
    })
    // These transactions started before noon but were invisible at first read.
    await db.exec(`
      update contracts set resolution = 'YES', resolution_time = '2026-06-01T11:54Z' where id = 'open';
      insert into user_contract_metrics values ('open','lag',30,null);
      insert into contract_bets(user_id,contract_id,created_time,amount) values
        ('lag','yes','2026-06-01T11:45Z',5);
      insert into txns(to_id,category,amount,token,created_time) values
        ('lag','REFERRAL',7,'M$','2026-06-01T11:53Z');
    `)
    now.mockReturnValue(Date.UTC(2026, 5, 1, 12, 9))
    expect(await getStoredWrapped(pg, 'lag', 2026)).toEqual(first)
    now.mockReturnValue(Date.UTC(2026, 5, 1, 12, 10))
    const refreshed = await getStoredWrapped(pg, 'lag', 2026)
    expect(refreshed).toMatchObject({
      end: '2026-06-01T11:55:00.000Z',
      trades: 2,
      wins: 1,
      picks: { total: 1, correct: 1 },
      bonuses: { total: 7, payments: 1 },
    })
    expect(refreshed).toEqual(await recap('lag', Date.UTC(2026, 5, 1, 11, 55)))
  } finally {
    now.mockRestore()
  }
})
