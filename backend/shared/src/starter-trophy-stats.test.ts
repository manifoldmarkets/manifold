// Live stats behind the "Getting started" trophies and Close Call: the
// starter counts and the streak freeze count.
//
// Runs the real SQL against in-memory PostgreSQL.
import { PGlite } from '@electric-sql/pglite'
import * as pgPromise from 'pg-promise'

const START = Date.UTC(2026, 11, 1)

// claim-trophy.test.ts covers a configured launch time.
jest.mock('common/trophies', () => ({
  ...jest.requireActual<typeof import('common/trophies')>('common/trophies'),
  STARTER_TROPHIES_START_TIME: null,
}))

jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({ log: jest.fn() }))
jest.mock('shared/create-notification', () => ({
  createStreakFreezeUsedNotification: jest.fn(),
}))

import {
  STARTER_STATS_BET_LIMIT,
  STARTER_STATS_ROW_LIMIT,
  assertStarterStatsReadable,
  getStarterStats,
  getStarterStatsWithTracking,
} from 'shared/starter-trophy-stats'
import {
  EMPTY_STARTER_STATS,
  STARTER_TRADE_STAT_KEYS,
  StarterStats,
  getStarterStatCap,
} from 'common/trophies'
import { createStreakFreezeUsedNotification } from 'shared/create-notification'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { resetBettingStreaksInternal } from 'scheduler/jobs/reset-betting-streaks'

// Booting PGlite can pass jest's 5 s hook limit on a slow runner.
jest.setTimeout(30_000)
const pgp = pgPromise()
let db: PGlite
const parsers = {
  20: (value: string) => parseInt(value, 10),
  1700: parseFloat,
}

type Row = Record<string, unknown>
const rows = async <T extends Row = Row>(sql: string, params?: unknown) =>
  (await db.query<T>(pgp.as.format(sql, params))).rows

// The parts of pg-promise the code under test uses.
const client = {
  one: async (sql: string, params?: unknown) => {
    const result = await rows(sql, params)
    if (result.length !== 1) throw new Error('No data returned from the query.')
    return result[0]
  },
  manyOrNone: async (sql: string, params?: unknown) => rows(sql, params),
  // Like pg-promise: a statement run with none() must not return rows.
  none: async (sql: string, params?: unknown) => {
    if ((await rows(sql, params)).length) {
      throw new Error('No return data was expected.')
    }
  },
}
type Pg = Parameters<typeof getStarterStats>[0]
const pg = client as unknown as Pg

beforeAll(async () => {
  db = new PGlite({ parsers })
  await db.exec(`
    create table users (
      id text primary key,
      created_time timestamptz not null default now(),
      data jsonb not null default '{}',
      is_bot boolean not null default false
    );
    create table private_users (id text primary key, data jsonb not null);
    create table user_stats (user_id text primary key, trades int);
    create table user_stats_baseline (user_id text primary key, trades int);
    create table user_bans (
      user_id text not null, ban_type text not null,
      end_time timestamptz, ended_at timestamptz
    );
    create table contracts (
      id text primary key, token text not null, creator_id text, resolution text,
      visibility text, deleted boolean, unique_bettor_count int, mechanism text
    );
    create table contract_bets (
      bet_id text primary key,
      user_id text not null,
      contract_id text not null,
      amount numeric,
      created_time timestamptz not null,
      data jsonb not null default '{}',
      is_redemption boolean,
      is_api boolean
    );
    create index contract_bets_user_id_created_time
      on contract_bets (user_id, created_time desc);
    create table user_contract_metrics (
      user_id text, contract_id text, answer_id text, profit numeric
    );
    create table group_members (
      group_id text not null, member_id text not null,
      primary key (group_id, member_id)
    );
    create table user_contract_views (
      user_id text, contract_id text not null,
      last_page_view_ts timestamptz, last_promoted_view_ts timestamptz,
      last_card_view_ts timestamptz
    );
    create table membership_payments (
      id integer generated always as identity primary key,
      user_id text, status text, kind text, amount_mana int, amount_cents int,
      period_start timestamptz not null, period_end timestamptz not null,
      created_time timestamptz not null default now()
    );
    create index membership_payments_user_end on membership_payments (user_id, period_end);
    create table membership_grants (
      user_id text, status text, duration_ms bigint, applied_from timestamptz, applied_to timestamptz
    );
    create table txns (
      id text primary key default md5(random()::text),
      category text not null, from_id text not null, to_id text not null,
      amount numeric not null
    );
    create function ts_to_millis(ts timestamptz) returns bigint
      language sql immutable as $$ select (extract(epoch from ts) * 1000)::bigint $$;
    insert into contracts (id, token, mechanism) values
      ('m1', 'MANA', 'cpmm-1'), ('m2', 'MANA', 'cpmm-1'), ('cash1', 'CASH', 'cpmm-1');
  `)
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createSupabaseDirectClient>
    )
})

afterAll(async () => {
  await db.close()
})

let betId = 0
beforeEach(async () => {
  await db.exec(`
    delete from contract_bets;
    delete from user_stats;
    delete from user_stats_baseline;
    delete from user_contract_metrics;
    delete from contracts where id not in ('m1', 'm2', 'cash1');
    delete from group_members;
    delete from user_contract_views;
    delete from private_users;
    delete from user_bans;
    delete from txns;
    delete from membership_payments;
    delete from membership_grants;
    delete from users;
  `)
  jest.mocked(createStreakFreezeUsedNotification).mockClear()
})

const DAY = 24 * 60 * 60 * 1000
// Noon UTC is 4 am Pacific, so each `day` is its own Pacific day.
const at = (day: number) => new Date(START + DAY * day + 12 * 60 * 60 * 1000)

const addUser = (
  id: string,
  opts: { createdTime?: number; data?: object; isBot?: boolean } = {}
) =>
  rows(
    `insert into users (id, created_time, data, is_bot) values ($1, $2, $3, $4)`,
    [
      id,
      new Date(opts.createdTime ?? START + 1000),
      opts.data ?? {},
      opts.isBot ?? false,
    ]
  )

const bet = (
  userId: string,
  contractId: string,
  amount: number,
  day: number | Date,
  extra: { isRedemption?: boolean; isApi?: boolean; data?: object } = {}
) =>
  rows(
    `insert into contract_bets
      (bet_id, user_id, contract_id, amount, created_time, is_redemption, is_api, data)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      `bet-${betId++}`,
      userId,
      contractId,
      amount,
      typeof day === 'number' ? at(day) : day,
      extra.isRedemption ?? false,
      extra.isApi ?? null,
      extra.data ?? {},
    ]
  )

const market = (
  id: string,
  opts: {
    token?: string
    creatorId?: string
    resolution?: string | null
    visibility?: string
    deleted?: boolean
    traders?: number
    mechanism?: string
  } = {}
) =>
  rows(
    `insert into contracts
      (id, token, creator_id, resolution, visibility, deleted, unique_bettor_count, mechanism)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      opts.token ?? 'MANA',
      opts.creatorId ?? 'someone-else',
      opts.resolution ?? null,
      opts.visibility ?? 'public',
      opts.deleted ?? false,
      opts.traders ?? 0,
      opts.mechanism ?? 'cpmm-1',
    ]
  )

const metric = (
  userId: string,
  contractId: string,
  profit: number | string,
  answerId: string | null = null
) =>
  rows(
    `insert into user_contract_metrics (user_id, contract_id, answer_id, profit)
     values ($1, $2, $3, $4::numeric)`,
    [userId, contractId, answerId, profit]
  )

const txn = (category: string, fromId: string, toId: string, amount = 100) =>
  rows(
    `insert into txns (category, from_id, to_id, amount) values ($1, $2, $3, $4)`,
    [category, fromId, toId, amount]
  )

const statsOf = (userId: string) => getStarterStats(pg, userId)
const expectStats = async (userId: string, expected: Partial<StarterStats>) =>
  expect(await statsOf(userId)).toEqual({ ...EMPTY_STARTER_STATS, ...expected })

describe('starter bet stats', () => {
  it('are all zero for an account with no activity, or no account at all', async () => {
    await addUser('u')
    await expectStats('u', {})
    await expectStats('nobody', {})
  })

  it('count market-days whose sells add up to M10 in mana markets', async () => {
    await addUser('u')
    await bet('u', 'm1', 100, 0)
    await bet('u', 'm1', -10, 0) // a sale
    await bet('u', 'm1', -25, 0) // same market and day: counts once
    await bet('u', 'm1', -9.99, 1) // under M10 on its own
    await bet('u', 'm2', -5, 1) // two legs of one sale add up
    await bet('u', 'm2', -5, 1)
    await bet('u', 'm2', -40, 2, { isRedemption: true })
    await bet('u', 'm2', -40, 2, { isApi: true })
    await bet('u', 'cash1', -40, 2) // not a mana market
    // The sell legs redeem-shares writes when it redeems a full set.
    await bet('u', 'm2', -20, 3, { data: { isAutoRedemption: true } })
    await bet('u', 'm2', -20, 3, { data: { isAutoRedemption: true } })
    await expectStats('u', {
      starterTrades: 1,
      starterMarkets: 1,
      starterDays: 1,
      starterSells: 2,
    })
  })

  it('groups bets by the Pacific day, not the UTC day', async () => {
    await addUser('u')
    // 3 pm and 5 pm Pacific, either side of midnight UTC: one day, twice.
    await bet('u', 'm1', 6, new Date('2026-12-01T23:00:00Z'))
    await bet('u', 'm1', 6, new Date('2026-12-02T01:00:00Z'))
    await bet('u', 'm2', 6, new Date('2026-12-05T23:00:00Z'))
    await bet('u', 'm2', 6, new Date('2026-12-06T01:00:00Z'))
    // 11 pm and 1 am Pacific on one UTC day: two days, M6 on each.
    await market('m3')
    await bet('u', 'm3', 6, new Date('2026-12-03T07:00:00Z'))
    await bet('u', 'm3', 6, new Date('2026-12-03T09:00:00Z'))
    await expectStats('u', {
      starterTrades: 2,
      starterMarkets: 2,
      starterDays: 2,
    })
  })

  it('count sale legs whose float amounts sum to just under M10', async () => {
    await addUser('u')
    await bet('u', 'm1', -4.999999999999993, 0)
    await bet('u', 'm1', -4.999999999999993, 0)
    await expectStats('u', { starterSells: 1 })
  })

  // Tod, 29 Nov: an order counts once any of it has filled; unfilled orders
  // count for nothing. A fill updates the order row's amount.
  it('count limit orders once any of them has filled', async () => {
    await addUser('u')
    const order = (orderAmount: number, more: object = {}) => ({
      data: { limitProb: 0.4, orderAmount, ...more },
    })
    await bet('u', 'm1', 0, 0, order(10)) // resting, nothing filled yet
    await bet('u', 'm1', 0, 0, order(100, { isCancelled: true })) // never filled
    // A slippage-protected buy: a silent limit order that expires at once.
    await bet('u', 'm1', 50, 1, order(50, { silent: true }))
    await bet('u', 'm2', 20, 1, { data: { orderAmount: 20 } }) // a market buy
    await bet('u', 'm2', 30, 1, {
      isApi: true,
      data: { limitProb: 0.4, orderAmount: 100 },
    })
    await bet('u', 'cash1', 30, 1, order(100))
    await expectStats('u', {
      starterTrades: 2,
      starterMarkets: 2,
      starterDays: 1,
      starterLimitOrders: 0,
    })
    // M2 filled so far: it counts as a limit order, not as a trade.
    await bet('u', 'm1', 2, 2, order(100))
    // Filled before it was cancelled.
    await bet('u', 'm2', 12, 3, order(100, { isCancelled: true }))
    expect(await statsOf('u')).toMatchObject({
      starterTrades: 3,
      starterLimitOrders: 2,
    })
  })

  it('does not spend the bet limit on arbitrage legs and redemptions', async () => {
    await addUser('u')
    // 60 purchases in 60 markets whose 40 answers sum to one: each writes the
    // bet and 39 legs saved as redemptions (2,400 rows in all).
    await rows(
      `insert into contracts (id, token, mechanism)
       select 'multi-' || n, 'MANA', 'cpmm-multi-1' from generate_series(1, 60) n`
    )
    await rows(
      `insert into contract_bets
        (bet_id, user_id, contract_id, amount, created_time, is_redemption)
       select 'leg-' || n || '-' || leg, 'u', 'multi-' || n,
         case when leg = 1 then 10 else 0 end,
         $1::timestamptz + n * interval '1 minute', leg > 1
       from generate_series(1, 60) n, generate_series(1, 40) leg`,
      [at(0)]
    )
    await expectStats('u', {
      starterTrades: 60,
      starterMarkets: 60,
      starterDays: 1,
    })
  })

  it('reads only the first bets, in order of placement', async () => {
    await addUser('u')
    // The limit's worth of M1 bets in one market on one day, then one more.
    await rows(
      `insert into contract_bets
        (bet_id, user_id, contract_id, amount, created_time, is_redemption)
       select 'early-' || n, 'u', 'm1', 1,
         $1::timestamptz + n * interval '1 second', false
       from generate_series(1, $2) n`,
      [at(0), STARTER_STATS_BET_LIMIT]
    )
    await bet('u', 'm2', 100, 1)
    await bet('u', 'm2', -100, 1)
    await expectStats('u', {
      starterTrades: 1,
      starterMarkets: 1,
      starterDays: 1,
    })
    // With one early bet fewer, the M100 purchase is inside the limit, and
    // the sale after it is not.
    await rows(`delete from contract_bets where bet_id = 'early-1'`)
    await expectStats('u', {
      starterTrades: 2,
      starterMarkets: 2,
      starterDays: 2,
    })
  })

  it('does not spend the bet limit on automatic redemptions', async () => {
    await addUser('u')
    await rows(
      `insert into contract_bets
        (bet_id, user_id, contract_id, amount, created_time, is_redemption, data)
       select 'auto-' || n, 'u', 'm1', -1,
         $1::timestamptz + n * interval '1 second', false,
         '{"isAutoRedemption": true}'
       from generate_series(1, $2) n`,
      [at(0), STARTER_STATS_BET_LIMIT]
    )
    await bet('u', 'm2', 100, 1)
    await expectStats('u', {
      starterTrades: 1,
      starterMarkets: 1,
      starterDays: 1,
    })
  })

  it('stops reading at the row limit', async () => {
    await addUser('u')
    await rows(
      `insert into contract_bets
        (bet_id, user_id, contract_id, amount, created_time, is_redemption)
       select 'red-' || n, 'u', 'm1', 0,
         $1::timestamptz + n * interval '1 second', true
       from generate_series(1, $2) n`,
      [at(0), STARTER_STATS_ROW_LIMIT]
    )
    await bet('u', 'm1', 100, 1)
    await expectStats('u', {})
    await rows(`delete from contract_bets where bet_id = 'red-1'`)
    await expectStats('u', {
      starterTrades: 1,
      starterMarkets: 1,
      starterDays: 1,
    })
  })
})

describe('starter bet stats at 500 counted trades', () => {
  const topMilestones = Object.fromEntries(
    STARTER_TRADE_STAT_KEYS.map((key) => [key, getStarterStatCap(key)])
  )
  const addTrader = (ageDays = 60) =>
    rows(
      `insert into users (id, created_time) values ('u', now() - $1 * interval '1 day')`,
      [ageDays]
    )
  const addBuys = (count: number, days = 1) =>
    rows(
      `insert into contract_bets (bet_id, user_id, contract_id, amount, created_time)
       select 'buy-' || n, 'u', 'm1', 10, $1::timestamptz + (n % $3) * interval '1 day'
       from generate_series(1, $2) n`,
      [at(0), count, days]
    )

  it('keeps the raw stats at 499 counted trades', async () => {
    await addTrader()
    await addBuys(499)
    await bet('u', 'm2', 10, 1, { isApi: true }) // fills the window
    await db.exec(`
      insert into user_stats values ('u', 300);
      insert into user_stats_baseline values ('u', 199), ('other', 500);
    `)
    expect(await getStarterStatsWithTracking(pg, 'u')).toEqual({
      stats: {
        ...EMPTY_STARTER_STATS,
        starterTrades: 1,
        starterMarkets: 1,
        starterDays: 1,
      },
      tradeStatsUntracked: false,
    })
  })

  it.each([
    [300, 200],
    [500, 0],
    [0, 500],
  ])(
    'unlocks only the five bet ladders with %i live and %i baseline trades',
    async (live, baseline) => {
      await addTrader()
      await addBuys(live + baseline)
      if (live) await rows(`insert into user_stats values ('u', $1)`, [live])
      if (baseline)
        await rows(`insert into user_stats_baseline values ('u', $1)`, [
          baseline,
        ])
      await rows(
        `insert into user_contract_views (user_id, contract_id, last_page_view_ts)
         values ('u', 'm1', now())`
      )
      await expectStats('u', { ...topMilestones, starterViews: 1 })
    }
  )

  it('reports exactly the caps even with 60 days of trades', async () => {
    await addTrader()
    await addBuys(501, 60)
    await rows(`insert into user_stats values ('u', 501)`)
    await expectStats('u', topMilestones)
  })

  it('still tracks the raw window at 9 days old with 500 trades', async () => {
    await addTrader(9)
    await addBuys(500)
    await rows(`insert into user_stats values ('u', 500)`)
    expect(await getStarterStatsWithTracking(pg, 'u')).toEqual({
      stats: {
        ...EMPTY_STARTER_STATS,
        starterTrades: 1,
        starterMarkets: 1,
        starterDays: 1,
      },
      tradeStatsUntracked: false,
    })
  })

  it('stops tracking at exactly 10 days and never reads contract_bets', async () => {
    // Keep now() fixed and make even an empty bet read fail.
    await db.exec('begin')
    try {
      await addTrader(10)
      await db.exec(`
        insert into user_stats values ('u', 500);
        alter table contract_bets rename to unreadable_bets;
      `)
      expect(await getStarterStatsWithTracking(pg, 'u')).toEqual({
        stats: { ...EMPTY_STARTER_STATS, ...topMilestones },
        tradeStatsUntracked: true,
      })
    } finally {
      await db.exec('rollback')
    }
  })

  it.each([
    ['API bets', 'm1', true],
    ['bets in another currency', 'cash1', null],
  ] as const)('spends the bet limit on %s', async (_, contractId, isApi) => {
    await addTrader()
    await rows(
      `insert into contract_bets
        (bet_id, user_id, contract_id, amount, created_time, is_redemption, is_api)
       select 'other-' || n, 'u', $3, 1,
         $1::timestamptz + n * interval '1 second', false, $4
       from generate_series(1, $2) n`,
      [at(0), STARTER_STATS_BET_LIMIT, contractId, isApi]
    )
    await expectStats('u', {})
    await bet('u', 'm2', 100, 1)
    await rows(`insert into user_stats values ('u', 1)`)
    await expectStats('u', {})
  })
})

describe('the launch backfill source', () => {
  const source = client as unknown as Parameters<
    typeof assertStarterStatsReadable
  >[0]
  it('is refused when row security hides rows from it', async () => {
    await expect(assertStarterStatsReadable(source)).resolves.toBeUndefined()
    await db.exec(`
      alter table user_contract_views enable row level security;
      create policy own_rows on user_contract_views for select using (false);
      create table leagues (user_id text);
      create table leagues_season_end_times (season int);
      alter table leagues enable row level security;
      alter table leagues_season_end_times enable row level security;
      create role copy_reader;
      grant select on all tables in schema public to copy_reader;
      set role copy_reader;
    `)
    try {
      await expect(assertStarterStatsReadable(source)).rejects.toThrow(
        /Row security hides rows of user_contract_views, leagues, leagues_season_end_times/
      )
    } finally {
      await db.exec(`
        reset role;
        drop table leagues, leagues_season_end_times;
        drop policy own_rows on user_contract_views;
        alter table user_contract_views disable row level security;
      `)
    }
  })
})

describe('starter account stats', () => {
  it('count markets whose page was opened, up to fifty', async () => {
    await addUser('u')
    const view = (userId: string, contractId: string, kind: string) =>
      rows(
        `insert into user_contract_views (user_id, contract_id, ${kind}) values ($1, $2, now())`,
        [userId, contractId]
      )
    await view('u', 'a', 'last_page_view_ts')
    await view('u', 'b', 'last_page_view_ts')
    // Opening a boosted market records a promoted view: counted.
    await view('u', 'd', 'last_promoted_view_ts')
    // Seen in a feed, or someone else's view: not counted.
    await view('u', 'c', 'last_card_view_ts')
    await view('someone-else', 'e', 'last_page_view_ts')
    await expectStats('u', { starterViews: 3 })
    for (let i = 0; i < 60; i++) await view('u', `m-${i}`, 'last_page_view_ts')
    await expectStats('u', { starterViews: 50 })
  })

  it('count resolved mana markets with a profit that the account did not create, up to three', async () => {
    await addUser('u')
    await market('won', { resolution: 'YES' })
    await metric('u', 'won', 12.5)
    await metric('u', 'won', 50, 'answer-1') // answer rows are not the summary

    await market('lost', { resolution: 'NO' })
    await metric('u', 'lost', -20)
    await market('open')
    await metric('u', 'open', 30)
    await market('cancelled', { resolution: 'CANCEL' })
    await metric('u', 'cancelled', 30)
    await market('own', { resolution: 'YES', creatorId: 'u' })
    await metric('u', 'own', 30)
    await market('deleted', { resolution: 'YES', deleted: true })
    await metric('u', 'deleted', 30)
    await market('cash', { resolution: 'YES', token: 'CASH' })
    await metric('u', 'cash', 30)
    await market('dust', { resolution: 'YES' })
    await metric('u', 'dust', 1e-9)
    await market('nan', { resolution: 'YES' })
    await metric('u', 'nan', 'NaN')
    // An answer id that is empty, not missing, is still an answer row.
    await market('blank-answer', { resolution: 'YES' })
    await metric('u', 'blank-answer', 30, '')
    // With no creator on record, nothing shows the account didn't create it.
    await market('no-creator', { resolution: 'YES' })
    await rows(`update contracts set creator_id = null where id = 'no-creator'`)
    await metric('u', 'no-creator', 30)
    await expectStats('u', { starterWins: 1 })

    await market('w2', { resolution: 'MKT' })
    await metric('u', 'w2', 0.01)
    await expectStats('u', { starterWins: 2 })
    for (const id of ['w3', 'w4', 'w5']) {
      await market(id, { resolution: 'NO' })
      await metric('u', id, 5)
    }
    await expectStats('u', { starterWins: 3 })
    // Someone else's wins are their own.
    await expectStats('someone-else', {})
  })

  it('count topics followed, up to three', async () => {
    await addUser('u')
    const follow = (groupId: string, memberId = 'u') =>
      rows(`insert into group_members (group_id, member_id) values ($1, $2)`, [
        groupId,
        memberId,
      ])
    await follow('g1')
    await follow('g2')
    await follow('g1', 'other')
    await expectStats('u', { topicsFollowed: 2 })
    await follow('g3')
    await follow('g4')
    await expectStats('u', { topicsFollowed: 3 })
  })

  it('see push notifications as on with an Expo push token, or the old bonus', async () => {
    await addUser('u')
    await expectStats('u', {})
    await rows(`insert into private_users values ('u', '{}')`)
    await expectStats('u', {})
    const setToken = (token: string) =>
      rows(
        `update private_users set data = jsonb_build_object('pushToken', '${token}')`
      )
    for (const token of [
      '',
      'token',
      'ExponentPushToken[abc',
      'xExponentPushToken[abc]',
      '12345678-1234-1234-1234-12345678901',
    ]) {
      await setToken(token)
      await expectStats('u', {})
    }
    for (const token of [
      'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      'ExpoPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
      'A1B2C3D4-1234-abcd-1234-123456789012',
    ]) {
      await setToken(token)
      await expectStats('u', { pushEnabled: 1 })
    }

    // Signing out removes the token; the bonus txn stays.
    await addUser('paid')
    await txn('PUSH_NOTIFICATION_BONUS', 'BANK', 'paid', 1000)
    await expectStats('paid', { pushEnabled: 1 })
    await expectStats('u', { pushEnabled: 1 })
    await rows(`update private_users set data = '{}'`)
    await expectStats('u', {})
  })

  it('count a public market the account created once it has five traders', async () => {
    await addUser('u')
    await market('four', { creatorId: 'u', traders: 4 })
    await market('unlisted', {
      creatorId: 'u',
      traders: 9,
      visibility: 'unlisted',
    })
    await market('gone', { creatorId: 'u', traders: 9, deleted: true })
    await market('poll', { creatorId: 'u', traders: 9, mechanism: 'none' })
    await market('cash', { creatorId: 'u', traders: 9, token: 'CASH' })
    await market('theirs', { creatorId: 'other', traders: 9 })
    await expectStats('u', {})
    await rows(`update contracts set unique_bettor_count = 5 where id = 'four'`)
    await expectStats('u', { starterPopularMarkets: 1 })
    await market('another', { creatorId: 'u', traders: 50 })
    await expectStats('u', { starterPopularMarkets: 1 })
  })

  it('count older referrals when no launch time is set', async () => {
    await addUser('old', { createdTime: START - DAY })
    await addUser('friend', {
      createdTime: START - 1,
      data: { referredByUserId: 'old' },
    })
    await expectStats('old', { starterReferrals: 1 })
  })

  it('count a person who signed up with the referral', async () => {
    await addUser('u', { data: { referredByUserId: 'u' } }) // a self-referral
    await addUser('bot', { data: { referredByUserId: 'u' }, isBot: true })
    await addUser('deleted', {
      data: { referredByUserId: 'u', userDeleted: true },
    })
    await addUser('banned', { data: { referredByUserId: 'u' } })
    await rows(`insert into user_bans values ('banned', 'trading', null, null)`)
    await addUser('elsewhere', { data: { referredByUserId: 'other' } })
    await expectStats('u', {})

    await addUser('friend', { data: { referredByUserId: 'u' } })
    // A warning is not a ban, and an ended ban is over.
    await rows(
      `insert into user_bans values
        ('friend', 'modAlert', null, null), ('friend', 'posting', null, now())`
    )
    await expectStats('u', { starterReferrals: 1 })
    await addUser('friend-2', { data: { referredByUserId: 'u' } })
    await expectStats('u', { starterReferrals: 1 })
  })
})

describe('paid membership months', () => {
  const payment = (
    kind: 'start' | 'change' | 'renewal',
    start: number,
    {
      userId = 'u',
      status = 'paid',
      mana = 500,
      days = 30,
    }: {
      userId?: string
      status?: 'paid' | 'refunded' | 'disputed'
      mana?: number | null
      days?: number
    } = {}
  ) =>
    rows(
      `insert into membership_payments
        (user_id, status, kind, amount_mana, amount_cents, period_start, period_end)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        userId,
        status,
        kind,
        mana,
        mana === null ? 500 : null,
        at(start),
        at(start + days),
      ]
    )

  it('counts only the user’s paid periods, including the first one in full', async () => {
    await addUser('u')
    await expectStats('u', { paidMembership: 0 })
    await payment('start', 0, { userId: 'other' })
    await payment('start', 30, { status: 'refunded' })
    await payment('renewal', 60, { status: 'disputed' })
    await expectStats('u', { paidMembership: 0 })
    await payment('start', 90, { mana: null }) // Stripe
    await expectStats('u', { paidMembership: 1 })
    await expectStats('other', { paidMembership: 1 })
  })

  it('counts a start and two renewals past the one-month milestone', async () => {
    await payment('start', 0)
    await payment('renewal', 30)
    await payment('renewal', 60)
    // A refunded change cannot cut the final paid period short.
    await payment('change', 65, { status: 'refunded' })
    await expectStats('u', { paidMembership: 3 })
  })

  it('rounds the total paid time after a mid-period change and renewal', async () => {
    await payment('start', 0)
    await payment('change', 20)
    // [0,20) + [20,50) = 50 days, rounded to 2 months.
    await expectStats('u', { paidMembership: 2 })
    await payment('renewal', 50)
    // [50,80) adds another 30 days. round(80 / 30) = 3 months.
    await expectStats('u', { paidMembership: 3 })
  })

  it('counts an M0 credit-funded change and drops the time it replaced', async () => {
    await payment('start', 0)
    await payment('change', 10, { mana: 0 })
    // 40 days rounds to 1. Counting both full periods would give 2.
    await expectStats('u', { paidMembership: 1 })
    await payment('change', 25, { mana: 0 })
    // 55 days rounds to 2. Ignoring M0 changes would still give 1.
    await expectStats('u', { paidMembership: 2 })
  })

  it('excludes free grants and gaps between paid periods, including applied extensions', async () => {
    await txn('SHOP_PURCHASE', 'u', 'BANK', 500)
    await txn('TROPHY_REWARD', 'BANK', 'u', 500)
    await rows(
      `insert into membership_grants values
       ('u', 'active', $1, null, null), ('u', 'applied', $1, $2, $3)`,
      [30 * DAY, at(30), at(60)]
    )
    await expectStats('u', { paidMembership: 0 })
    await payment('start', 0)
    await payment('renewal', 60)
    await expectStats('u', { paidMembership: 2 })
  })

  it('awards at least one month and rounds half a month up', async () => {
    await payment('start', 0, { days: 1 })
    await expectStats('u', { paidMembership: 1 })
    await payment('renewal', 1, { days: 44 })
    await expectStats('u', { paidMembership: 2 })
  })
})

describe('streak freezes used', () => {
  const user = async (id: string) =>
    (await rows<{ data: Row }>(`select data from users where id = $1`, [id]))[0]
      .data
  const addStreakUser = (id: string, data: object, lastBetDaysAgo: number) =>
    addUser(id, {
      data: { ...data, lastBetTime: Date.now() - lastBetDaysAgo * DAY },
    })

  it('counts each freeze the nightly job uses to save the streak', async () => {
    await addStreakUser(
      'saved',
      { currentBettingStreak: 5, streakForgiveness: 2 },
      2
    )
    await addStreakUser(
      'reset',
      { currentBettingStreak: 4, streakForgiveness: 0 },
      2
    )
    await addStreakUser(
      'active',
      { currentBettingStreak: 3, streakForgiveness: 1 },
      0
    )

    await resetBettingStreaksInternal()
    expect(await user('saved')).toMatchObject({
      currentBettingStreak: 5,
      streakForgiveness: 1,
      streakFreezesUsed: 1,
    })
    expect((await user('saved')).lastStreakFreezeTime).toBeGreaterThan(0)
    expect(await user('reset')).toMatchObject({
      currentBettingStreak: 0,
      longestBettingStreak: 4,
    })
    expect((await user('reset')).streakFreezesUsed).toBeUndefined()
    expect(await user('active')).toEqual({
      currentBettingStreak: 3,
      streakForgiveness: 1,
      lastBetTime: expect.any(Number),
    })
    expect(createStreakFreezeUsedNotification).toHaveBeenCalledWith(
      [{ id: 'saved', streak: 5, freezesRemaining: 1 }],
      expect.anything()
    )

    // The job has no memory of a night: run again with the last bet still
    // more than a day old, it uses the last freeze, and after that the streak
    // ends.
    await resetBettingStreaksInternal()
    expect(await user('saved')).toMatchObject({
      currentBettingStreak: 5,
      streakForgiveness: 0,
      streakFreezesUsed: 2,
    })
    await resetBettingStreaksInternal()
    expect(await user('saved')).toMatchObject({
      currentBettingStreak: 0,
      longestBettingStreak: 5,
      streakForgiveness: 0,
      streakFreezesUsed: 2,
    })
  })
})
