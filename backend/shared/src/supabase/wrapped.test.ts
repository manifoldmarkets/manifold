import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as pgPromise from 'pg-promise'

import { HOUSE_LIQUIDITY_PROVIDER_ID } from 'common/antes'
import { BOT_USERNAMES, BANNED_TRADING_USER_IDS } from 'common/envs/constants'
import { withWrappedPeers } from './wrapped-peers'
import { withCurrentMarkets } from './wrapped-markets'
import {
  hasWrappedActivity,
  tradingStyle,
  WrappedMatch,
  WrappedStats,
} from 'common/wrapped'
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
create table users (id text primary key, username text, created_time timestamptz, name text default 'Display', is_bot bool default false, data jsonb default '{}');
create table user_bans(user_id text,ban_type text,end_time timestamptz,ended_at timestamptz);
create table private_users(id text primary key,data jsonb);
create table contracts(id text primary key, token text default 'MANA', visibility text default 'public', deleted bool, created_time timestamptz default '2026-02-01Z', creator_id text default 'a', unique_bettor_count int default 2, resolution text default 'YES', resolution_time timestamptz default '2026-08-10Z', outcome_type text default 'BINARY', slug text default 'question', question text default 'Hello?');
create table contract_bets(user_id text, contract_id text, created_time timestamptz, amount numeric, outcome text default 'YES', prob_before numeric default 0.17, shares numeric default 100, bet_id text default 'b', is_api bool, is_redemption bool, data jsonb default '{}');
create table user_contract_metrics(contract_id text,user_id text,profit numeric, answer_id text, total_shares_yes numeric, total_shares_no numeric);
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
('a','yes','2026-01-01T08:00:00Z',12),('a','yes','2026-01-02T10:00:00Z',20),('a','no','2027-01-01T07:59:59.99999Z',-15),('a','yes','2026-01-02Z',0),('a','yes','2027-01-01T08:00:00Z',120),('a','private','2026-06-30Z',15),('a','yes','2025-12-31Z',10),('b','yes','2026-02-01Z',60);
insert into contract_bets(user_id,contract_id,created_time,amount,is_api,is_redemption,data) values
('a','yes','2026-01-05Z',5,true,false,'{}'),('a','yes','2026-01-05Z',6,false,true,'{}'),('a','yes','2026-01-05Z',5,false,false,'{"isAutoRedemption":true}');
insert into user_contract_metrics values ('yes','a',90,null),('yes','a',200,'1'),('yes','b',90,null),('yes','c',110,null),('no','a',-42,null),('private','a',10000,null),('cancel','a',-1000,null);
insert into leagues values ('a',2,100),('b',2,200),('c',2,100),('d',2,50),('a',3,1000);
insert into leagues_season_end_times values(2,'2026-03-01Z','complete'),(3,'2026-04-01Z','active');
insert into groups values('1','World'); insert into group_contracts values('yes','1'),('no','1');
insert into user_portfolio_history (user_id,ts,balance,investment_value,total_deposits) values ('a','2025-12-31',100,80,50),('a','2026-02-10',240,50,150),('a','2027-01-01 08:00:00',200,50,10);
insert into contract_comments values('yes','a','2026-01-01T08:00:00Z',5,'public','{}'), ('yes','a','2026-01-01T08:00:00Z',10,'public','{"hidden":true}');
insert into contract_bets(user_id,contract_id,created_time,amount,outcome,prob_before) values
  ('b','no','2026-01-02Z',1,'NO',.85),
  ('b','no','2026-01-03Z',2,'YES',.9),
  ('b','cancel','2026-02-01Z',1,'YES',.8);
insert into contract_comments values ('yes','writer','2026-04-02Z',8,'public','{}');
insert into social_posts values ('writer','2026-04-02Z',null,null,'mirror',null),('writer','2026-04-02Z',null,null,null,null);
insert into user_reactions values ('writer','like','2026-05-01Z');
insert into user_follows values ('writer','2026-01-01T08:00:00Z');
insert into contract_perp_events values ('writer','2026-01-01T08:00:00Z','yes','open','{}'),
  ('writer','2026-01-01T08:00:00Z','yes','close','{"reason":"flip"}');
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

async function recap(user: string, now = Date.UTC(2027, 0, 1, 8)) {
  return (await compute(user, 2026, now)).stats
}

it('uses LA half-open windows, filled public orders, and the last portfolio mark at each boundary', async () => {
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
      ('delta','first','2024-01-01T08:00Z',3.1,.1,'1'),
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
  const end = Date.UTC(2025, 0, 1, 8)
  const full = await compute('delta', 2024, end)
  expect(full.stats).toMatchObject({
    previousTrades: 2,
    trades: 7,
    volume: 15,
    picks: { correct: 4, total: 4, expected: 0.25 },
    best: { contractId: 'late', rank: 2 },
    longshot: { contractId: 'late', price: 0.012 },
    favorite: { contractId: 'favorite', trades: 3 },
    bonuses: { total: 0.3, payments: 2 },
  })
  // Stored highlights carry the id only: no question, slug or creator name.
  const { favorite, best, worst, longshot, biggestCreation } = full.stats
  for (const market of [favorite, best, worst, longshot, biggestCreation])
    for (const key of ['question', 'slug', 'creatorUsername'])
      expect(market ?? {}).not.toHaveProperty(key)
  const splits = [
    Date.UTC(2024, 0, 1, 8),
    Date.UTC(2024, 1, 29, 8),
    Date.UTC(2024, 1, 29, 14),
    Date.UTC(2024, 2, 1, 8),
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
  const end = Date.UTC(2027, 0, 1, 8)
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
  const start = Date.UTC(2027, 0, 1, 7, 58)
  const now = jest.spyOn(Date, 'now').mockReturnValue(start)
  try {
    for (const busy of ['wrapped.user', 'wrapped.full'] as const) {
      expect(await getStoredWrapped(fixturePool(busy), 'a', 2026)).toEqual({
        status: 'pending',
      })
    }
    expect(await getStoredWrapped(pg, 'a', 2026, 'sample')).toMatchObject({
      end: '2027-01-01T07:43:00.000Z',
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
    now.mockReturnValue(Date.UTC(2027, 0, 1, 8))
    expect(await getStoredWrapped(pg, 'a', 2026)).toEqual(first)
    now.mockReturnValue(Date.UTC(2027, 0, 1, 8, 14))
    expect(await getStoredWrapped(pg, 'a', 2026, 'backfill')).toEqual(first)
    expect(await getStoredWrapped(pg, 'a', 2026)).toMatchObject({
      end: '2027-01-01T07:59:00.000Z',
      trades: 2,
    })
    now.mockReturnValue(Date.UTC(2027, 0, 1, 8, 15))
    // The last count is a full one, so it waits for a slot like the first.
    expect(
      await getStoredWrapped(fixturePool('wrapped.full'), 'a', 2026)
    ).toEqual({ status: 'pending' })
    const final = await getStoredWrapped(pg, 'a', 2026)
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
    .mockReturnValue(Date.UTC(2026, 0, 1, 8, 5))
  try {
    const first = await getStoredWrapped(pg, 'e', 2026)
    expect(first).toMatchObject({ end: '2026-01-01T08:00:00.000Z' })
    now.mockReturnValue(Date.UTC(2026, 0, 1, 9))
    expect(await readWithoutTxns('e')).toEqual(first)
    expect(await getStoredWrapped(pg, 'e', 2026)).toEqual(first)
    await db.exec(
      "update user_wrapped set retry_after = now() where user_id = 'e'"
    )
    expect(await getStoredWrapped(pg, 'e', 2026)).toMatchObject({
      end: '2026-01-01T08:45:00.000Z',
    })
  } finally {
    now.mockRestore()
  }
})

it('starts over for the last count, so late limit order fills are in it', async () => {
  const fill = (id: string, amount: number) =>
    db.query('update contract_bets set amount = $1 where bet_id = $2', [
      amount,
      id,
    ])
  await db.exec(`
    insert into users values ('late-fill','late-fill','2025-01-01Z');
    insert into contract_bets(user_id,contract_id,created_time,amount,bet_id) values
      ('late-fill','no','2026-12-01Z',50,'filled'),
      ('late-fill','no','2026-12-10Z',0,'resting'),
      ('late-fill','no','2026-12-11Z',40,'partly-filled');
  `)
  const pg = fixturePool()
  const now = jest
    .spyOn(Date, 'now')
    .mockReturnValue(Date.UTC(2026, 11, 20, 12))
  try {
    expect(
      await getStoredWrapped(pg, 'late-fill', 2026, 'backfill')
    ).toMatchObject({ trades: 2, volume: 90, days: 2 })
    await fill('resting', 1000)
    await fill('partly-filled', 500)

    // One minute before the last count, a refresh still adds to the snapshot.
    now.mockReturnValue(Date.UTC(2027, 0, 1, 8, 14))
    const before = await getStoredWrapped(pg, 'late-fill', 2026)
    expect(before).toMatchObject({
      end: '2027-01-01T07:59:00.000Z',
      trades: 2,
    })

    // A failed recount keeps showing the snapshot and is tried again later.
    now.mockReturnValue(Date.UTC(2027, 0, 1, 8, 15))
    expect(await readWithoutTxns('late-fill')).toEqual(before)
    expect(await getStoredWrapped(pg, 'late-fill', 2026)).toEqual(before)
    await db.exec(
      "update user_wrapped set retry_after = now() where user_id = 'late-fill'"
    )
    const final = await getStoredWrapped(pg, 'late-fill', 2026)
    expect(final).toMatchObject({ trades: 3, volume: 1550, days: 3 })
    expect(final).toEqual(await recap('late-fill'))

    // Once is enough: a finished year is only read from storage.
    await fill('resting', 2000)
    now.mockReturnValue(Date.UTC(2027, 0, 9))
    expect(await getStoredWrapped(pg, 'late-fill', 2026)).toEqual(final)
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

async function makeMatchMarkets(viewer: string, n: number) {
  // The viewer alternates YES and NO, winning two out of each three. These
  // positions have no trades in the year and no profit, but still qualify.
  await db.query(
    `
    insert into users(id,username) values ($1,$1)`,
    [viewer]
  )
  await db.query(
    `
    insert into contracts (id,resolution,resolution_time)
    select $1 || i, case when (i%2=0) = (i%3<>0) then 'YES' else 'NO' end,
      '2026-01-01 08:00Z'::timestamptz + (i-1)*interval '1 day'
    from generate_series(1,$2::int) i`,
    [viewer, n]
  )
  await addPositions(viewer, viewer, n, 0)
}

async function addPositions(
  viewer: string,
  id: string,
  together: number,
  against: number
) {
  await db.query(
    'insert into users(id,username) values ($1,$1) on conflict do nothing',
    [id]
  )
  await db.query(
    `
    insert into user_contract_metrics(contract_id,user_id,profit,total_shares_yes,total_shares_no)
    select $1||i, $2, 0, case when (i%2=0)=(i<=$3::int) then 5 else 2 end,
      case when (i%2=0)=(i<=$3::int) then 2 else 5 end
    from generate_series(1,$4::int) i`,
    [viewer, id, together, together + against]
  )
}

it('ranks by net agreement, breaks ties by count then id, and matches stored refreshes', async () => {
  await makeMatchMarkets('viewer', 24)
  await addPositions('viewer', 'buddy', 12, 1)
  await addPositions('viewer', 'less', 11, 0)
  await addPositions('viewer', 'frequent', 14, 6)
  await addPositions('viewer', 'rival2', 1, 11)
  await addPositions('viewer', 'rival1', 1, 11)
  await addPositions('viewer', 'often', 6, 14)
  const end = Date.UTC(2027, 0, 1, 8)
  const full = await compute('viewer', 2026, end)
  expect(full.stats.ally).toEqual({ userId: 'buddy', markets: 12, wins: 8 })
  expect(full.stats.rival).toEqual({ userId: 'rival1', markets: 11, wins: 7 })
  expect(hasWrappedActivity(full.stats)).toBe(true)
  expect(Object.keys(full.state.positions)).toHaveLength(24)
  for (const day of [9, 10, 12, 13, 20, 25]) {
    const first = await compute('viewer', 2026, Date.UTC(2026, 0, day + 1, 8))
    if (day === 9)
      expect(first.stats).toMatchObject({ ally: null, rival: null })
    if (day === 10) expect(first.stats.ally?.markets).toBe(10)
    expect(await compute('viewer', 2026, end, first)).toEqual(full)
  }
  const pg = fixturePool()
  const clock = jest
    .spyOn(Date, 'now')
    .mockReturnValue(Date.UTC(2026, 0, 13, 8, 15))
  try {
    await getStoredWrapped(pg, 'viewer', 2026, 'backfill')
    clock.mockReturnValue(end + 900000)
    expect(await getStoredWrapped(pg, 'viewer', 2026)).toEqual(full.stats)
    const row = (
      await db.query(
        "select stats,state from user_wrapped where user_id='viewer'"
      )
    ).rows[0]
    expect(row).toEqual(full)
  } finally {
    clock.mockRestore()
  }
})

it('requires ten qualifying net positions and skips tied, answer-level and out-of-period rows', async () => {
  await makeMatchMarkets('threshold', 20)
  await addPositions('threshold', 'same', 20, 0)
  await addPositions('threshold', 'opposite', 0, 20)
  await db.exec(`
    update contracts set visibility='unlisted' where id='threshold11';
    update contracts set token='CASH' where id='threshold12';
    update contracts set outcome_type='MULTIPLE_CHOICE' where id='threshold13';
    update contracts set resolution='CANCEL' where id='threshold14';
    update contracts set resolution_time='2026-01-01 07:59:59Z' where id='threshold15';
    update contracts set resolution_time='2027-01-01 08:00Z' where id='threshold16';
    update contracts set deleted=true where id='threshold17';
    update user_contract_metrics set total_shares_no=total_shares_yes where contract_id='threshold18' and user_id='threshold';
    update user_contract_metrics set total_shares_no=total_shares_yes where contract_id='threshold19' and user_id<>'threshold';
    update user_contract_metrics set answer_id='1' where contract_id='threshold20' and user_id<>'threshold';
  `)
  const s = await recap('threshold')
  expect(s.ally).toEqual({ userId: 'same', markets: 10, wins: 7 })
  expect(s.rival).toEqual({ userId: 'opposite', markets: 10, wins: 7 })
  await db.exec("update contracts set resolution='MKT' where id='threshold10'")
  expect(await recap('threshold')).toMatchObject({ ally: null, rival: null })
})

it('requires a positive net even when both sides reach ten markets', async () => {
  await makeMatchMarkets('split', 21)
  await addPositions('split', 'even', 10, 11)
  expect(await recap('split', Date.UTC(2026, 0, 21, 8))).toMatchObject({
    ally: null,
    rival: null,
  })
  expect(await recap('split')).toMatchObject({
    ally: null,
    rival: { userId: 'even', markets: 11 },
  })
})

it('checks API share on only the most recent 200 qualifying period bets', async () => {
  await makeMatchMarkets('sample', 10)
  await addPositions('sample', 'switcher', 10, 0)
  await db.exec(`
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api)
    select 'switcher','sample1','2026-01-02Z'::timestamptz + i * interval '1 minute',1,i <= 300
    from generate_series(1,500) i;
  `)
  expect((await recap('sample')).ally?.userId).toBe('switcher')
  await db.exec(
    "update contract_bets set is_api = not is_api where user_id = 'switcher'"
  )
  expect((await recap('sample')).ally).toBeNull()
})

it('allows exactly half API bets after filtering and limiting the sample', async () => {
  await makeMatchMarkets('half', 10)
  await addPositions('half', 'mixed', 0, 10)
  // The newest 100 are API, the next 100 are human and the 201st is API.
  await db.exec(`
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api)
    select 'mixed','half1','2026-01-02Z'::timestamptz + i * interval '1 minute',1,i = 1 or i > 101
    from generate_series(1,201) i;
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api,is_redemption,data) values
      ('mixed','half1','2026-01-03Z',0,true,false,'{}'),
      ('mixed','half1','2026-01-03Z','Infinity',true,false,'{}'),
      ('mixed','half1','2026-01-03Z',1,true,true,'{}'),
      ('mixed','half1','2026-01-03Z',1,true,false,'{"isAutoRedemption":true}');
  `)
  expect((await recap('half')).rival?.userId).toBe('mixed')
})

it('reads at most the newest 1,000 period rows for the API check', async () => {
  await makeMatchMarkets('window', 10)
  await addPositions('window', 'resting', 10, 0)
  // 300 older API trades, hidden behind 1,000 newer unfilled orders.
  await db.exec(`
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api,bet_id)
    select 'resting','window1','2026-01-02Z'::timestamptz + i * interval '1 minute',1,true,'old'||i
    from generate_series(1,300) i;
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api,bet_id)
    select 'resting','window1','2026-01-05Z'::timestamptz + i * interval '1 minute',0,true,'open'||i
    from generate_series(1,1000) i;
  `)
  expect((await recap('window')).ally?.userId).toBe('resting')
  await db.exec("delete from contract_bets where bet_id = 'open1'")
  expect((await recap('window')).ally).toBeNull()
})

it('breaks created_time ties in the API sample by bet id', async () => {
  await makeMatchMarkets('ties', 10)
  await addPositions('ties', 'tied', 10, 0)
  // Newest 100 API and next 99 human trades. The 200th sampled bet is one of
  // two at the same time: the higher bet id is taken.
  await db.exec(`
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api,bet_id)
    select 'tied','ties1','2026-01-03Z'::timestamptz + i * interval '1 minute',1,i > 99,'t'||lpad(i::text,3,'0')
    from generate_series(1,199) i;
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api,bet_id) values
      ('tied','ties1','2026-01-02Z',1,false,'tie-a'),
      ('tied','ties1','2026-01-02Z',1,true,'tie-b');
  `)
  expect((await recap('ties')).ally).toBeNull()
  await db.exec(
    "update contract_bets set is_api = not is_api where bet_id in ('tie-a','tie-b')"
  )
  expect((await recap('ties')).ally?.userId).toBe('tied')
})

it('checks at most 25 eligible profiles, skipping bots before the cutoff', async () => {
  await makeMatchMarkets('cutoff', 11)
  for (let i = 1; i <= 26; i++) {
    await addPositions('cutoff', `heavy${i}`, 11, 0)
  }
  await addPositions('cutoff', 'manual', 10, 0)
  await db.exec(`
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api)
    select 'heavy'||i,'cutoff1','2026-01-02Z',1,true from generate_series(1,26) i;
  `)
  expect((await recap('cutoff')).ally).toBeNull()
  await db.exec("update users set is_bot = true where id = 'heavy1'")
  expect((await recap('cutoff')).ally).toBeNull()
  await db.exec("update users set is_bot = true where id = 'heavy2'")
  expect((await recap('cutoff')).ally?.userId).toBe('manual')
})

it('skips ineligible leaders and rechecks identities, blocks and bans on a stored read', async () => {
  const viewer = 'exclude'
  await makeMatchMarkets(viewer, 15)
  const excluded = [
    HOUSE_LIQUIDITY_PROVIDER_ID,
    BANNED_TRADING_USER_IDS[0],
    'botflag',
    'legacybot',
    'knownbot',
    'apiuser',
    'banned',
    'oldban',
    'deleted',
    'anonymous',
    'blocked',
    'blockedby',
  ]
  for (const id of excluded) await addPositions(viewer, id, 15, 0)
  await addPositions(viewer, 'human', 10, 0)
  await addPositions(viewer, 'other', 0, 10)
  await db.query("update users set username=$1 where id='knownbot'", [
    BOT_USERNAMES[0].toUpperCase(),
  ])
  await db.exec(`
    update users set is_bot=true where id='botflag';
    update users set data='{"isBot":true}' where id='legacybot';
    update users set data='{"userDeleted":true}' where id='deleted';
    update users set username='deleted_Ab3dE7gH' where id='anonymous';
    update users set data='{"isBannedFromPosting":true}' where id='oldban';
    update users set data='{"avatarUrl":"avatar.png"}' where id='human';
    insert into user_bans values ('banned','trading',null,null),('human','modAlert',null,null),
      ('human','posting','2020-01-01Z',null),('other','trading',null,now());
    insert into private_users values ('exclude','{"blockedUserIds":["blocked"],"blockedByUserIds":["blockedby"]}');
    insert into contract_bets(user_id,contract_id,created_time,amount,is_api) values
      ('apiuser','exclude1','2026-01-01 08:00Z',10,true),
      ('apiuser','exclude1','2026-01-04Z',10,true),
      ('apiuser','exclude1','2026-01-05Z',10,false),
      ('apiuser','exclude1','2026-01-01 07:59Z',10,false),
      ('human','exclude1','2026-01-04Z',10,true),
      ('human','exclude1','2026-01-05Z',10,false),
      ('human','exclude1','2027-01-01 08:00Z',10,true);
  `)
  const stats = await recap(viewer)
  expect(stats.ally).toEqual({ userId: 'human', markets: 10, wins: 7 })
  expect(stats.rival).toEqual({ userId: 'other', markets: 10, wins: 7 })
  const pool = {
    manyOrNone: async (sql: string, params: unknown) =>
      (await db.query(pgp.as.format(sql, params))).rows,
  } as unknown as SupabaseDirectClientTimeout
  const read = () => withWrappedPeers(pool, viewer, stats)
  await db.exec(
    "update users set username='renamed',name='New Name' where id='human'"
  )
  expect((await read()).ally).toMatchObject({
    username: 'renamed',
    name: 'New Name',
    avatarUrl: 'avatar.png',
  })
  await db.exec(
    `update private_users set data='{"blockedByUserIds":["human"],"blockedUserIds":["other"]}'`
  )
  expect(await read()).toMatchObject({ ally: null, rival: null })
  await db.exec(`
    update private_users set data='{}';
    update users set data='{"userDeleted":true}' where id='human';
    insert into user_bans values ('other','posting',null,null);
  `)
  expect(await read()).toMatchObject({ ally: null, rival: null })
})

it('reads market questions and creators fresh and drops markets that left public', async () => {
  await db.exec(`
    insert into users(id,username) values ('maker','maker');
    insert into contracts(id,slug,question,creator_id,visibility,deleted) values
      ('fresh1','fresh-one','Old question?','maker','public',false),
      ('fresh2','fresh-two','Two?','maker','public',false),
      ('fresh3','fresh-three','Three?','maker','public',false),
      ('fresh4','','Empty slug?','maker','public',false),
      ('fresh5','constructor','Odd slug?','maker','public',false),
      ('fresh6','fresh-one','Same slug, other market?','maker','public',false);
  `)
  const market = (contractId: string) => ({
    contractId,
    question: 'Stored?',
    slug: 'stored',
    creatorUsername: 'maker',
  })
  const stats = {
    year: 2026,
    ally: null,
    rival: null,
    favorite: { ...market('fresh1'), trades: 3 },
    best: { ...market('fresh2'), profit: 5, rank: 1, total: 2 },
    worst: { ...market('fresh3'), profit: -5 },
    longshot: { ...market('fresh4'), price: 0.02 },
    biggestCreation: { ...market('fresh5'), traders: 4 },
  } as unknown as WrappedStats<WrappedMatch>
  const pool = {
    manyOrNone: async (sql: string, params: unknown) =>
      (await db.query(pgp.as.format(sql, params))).rows,
  } as unknown as SupabaseDirectClientTimeout
  await db.exec(`
    update users set username='deleted_Zz9yX8wV' where id='maker';
    update contracts set question='New question?', slug='renamed' where id='fresh1';
    update contracts set visibility='unlisted' where id='fresh2';
    update contracts set deleted=true where id='fresh3';
  `)
  const read = await withCurrentMarkets(pool, stats)
  expect(read.favorite).toEqual({
    contractId: 'fresh1',
    question: 'New question?',
    slug: 'renamed',
    creatorUsername: 'deleted_Zz9yX8wV',
    trades: 3,
  })
  expect(read.biggestCreation).toMatchObject({
    slug: 'constructor',
    creatorUsername: 'deleted_Zz9yX8wV',
  })
  expect(read).toMatchObject({ best: null, worst: null, longshot: null })
  // A highlight with no market id (never stored by v2) is dropped, and so is
  // one whose market is gone, even when no other highlight needs a lookup.
  const legacy = { ...stats.favorite, contractId: undefined }
  expect(
    await withCurrentMarkets(pool, {
      ...stats,
      favorite: legacy,
      best: null,
      worst: null,
      longshot: null,
      biggestCreation: null,
    } as unknown as WrappedStats<WrappedMatch>)
  ).toMatchObject({ favorite: null })
  expect(
    await withCurrentMarkets(pool, {
      ...stats,
      favorite: { ...stats.favorite!, contractId: 'missing' },
    })
  ).toMatchObject({ favorite: null })
})
