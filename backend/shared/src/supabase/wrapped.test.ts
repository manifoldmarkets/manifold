import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'
import { EPSILON } from 'common/util/math'
import {
  tradingCalendar,
  wrappedPeriod,
  hasWrappedActivity,
  tradingStyle,
} from 'common/wrapped'
import { WRAPPED_QUERY, WrappedRow } from './wrapped'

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
create table user_portfolio_history(user_id text, ts timestamp, balance numeric,investment_value numeric,total_deposits numeric);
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
insert into user_portfolio_history values ('a','2025-12-31',100,80,50),('a','2026-02-10',240,50,150),('a','2027-01-01',200,50,10);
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
})
afterAll(async () => db.close())

async function recap(user: string, now = Date.UTC(2027, 0)) {
  const year = 2026
  const period = wrappedPeriod(year, now)
  const sql = pgp.as.format(WRAPPED_QUERY, {
    user,
    ...period,
    epsilon: EPSILON,
  })
  const { daily, ...stats } = (await db.query<WrappedRow>(sql)).rows[0]
  return { ...stats, year, end: period.end, ...tradingCalendar(daily) }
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
  // PGlite returns numeric columns as strings. The API client parses them.
  expect(Number(s.volume)).toBe(47)
  expect(Number(s.portfolioChange)).toBe(10)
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
