// Trophy prizes: claiming a milestone pays its prize once. Mana and streak
// freezes are paid in the transaction that records the claim; free membership
// days are granted right after it, and retried until they land. Nightly
// titles last only while held and never pay or claim a milestone.
//
// Runs the claim, profile, membership grant and nightly rank SQL against
// in-memory PostgreSQL with the trophy and membership grant migrations and
// the achievement materialized views.
import { PGlite } from '@electric-sql/pglite'
import * as fs from 'fs'
import * as path from 'path'
import * as pgPromise from 'pg-promise'

const START = Date.UTC(2026, 11, 1)

jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('api/helpers/rate-limit', () => ({
  onlyUsersWhoCanPerformAction: (_action: string, handler: unknown) => handler,
}))
jest.mock('shared/supabase/init', () => {
  const pgp = jest.requireActual<typeof pgPromise>('pg-promise')()
  return {
    createSupabaseDirectClient: jest.fn(),
    pgp,
    SERIAL_MODE: new pgp.txMode.TransactionMode({
      tiLevel: pgp.txMode.isolationLevel.serializable,
    }),
    READ_ONLY_REPEATABLE_MODE: new pgp.txMode.TransactionMode({
      tiLevel: pgp.txMode.isolationLevel.repeatableRead,
      readOnly: true,
    }),
  }
})
jest.mock('shared/supabase/users', () => ({ broadcastUserUpdates: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedUser: jest.fn(),
  broadcastUpdatedPrivateUser: jest.fn(),
}))
// The scheduler asks the API to broadcast; nothing to call here.
jest.mock('shared/relay-membership-broadcast', () => ({
  relayMembershipBroadcast: jest.fn(),
}))
jest.mock('api/get-user-achievements', () => ({
  loadUserAchievements: jest.fn(),
}))
// Fix both the launch and the request time so this passes on either side of launch.
jest.mock('common/trophies', () => {
  const actual =
    jest.requireActual<typeof import('common/trophies')>('common/trophies')
  const start = Date.UTC(2026, 11, 1)
  return {
    ...actual,
    STARTER_TROPHIES_START_TIME: start,
    starterTrophiesLaunched: (at = start) =>
      actual.starterTrophiesLaunched(at, start),
    getAutomaticClaims: (createdTime: number, now = start) =>
      actual.getAutomaticClaims(createdTime, now, start),
    getNoPrizeMilestones: (createdTime: number) =>
      actual.getNoPrizeMilestones(createdTime, start),
  }
})

import { claimTrophy, clearClaimStatsCache } from 'api/claim-trophy'
import { loadUserAchievements } from 'api/get-user-achievements'
import { getUserTrophies } from 'api/get-user-trophies'
import { setPushToken } from 'api/push-token'
import { setShowcasePins } from 'api/set-showcase-pins'
import { unclaimTrophy } from 'api/unclaim-trophy'
import { APIResponse } from 'common/api/schema'
import { BANNED_TRADING_USER_IDS, ENV_CONFIG } from 'common/envs/constants'
import * as trophies from 'common/trophies'
import { previewMembershipPrize } from 'common/membership-prize'
import { readOwnerGrantView } from 'shared/supabase/membership-grants'
import { getUserEntitlements } from 'shared/supabase/entitlements'
import {
  RANKED_TROPHY_DEFINITIONS,
  getHeldTrophyTitles,
  getTrophyStatValue,
} from 'common/trophies'
import { backfillStarterTrophies } from 'shared/backfill-starter-trophies'
import {
  autoclaimLongHistoryStarterTrophies,
  getLongHistoryStarterCandidates,
} from 'shared/autoclaim-long-history-starter'
import * as membershipGrants from 'shared/membership-grants'
import { relayMembershipBroadcast } from 'shared/relay-membership-broadcast'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { broadcastUserUpdates } from 'shared/supabase/users'
import { broadcastUpdatedUser } from 'shared/websockets/helpers'
import { processMembershipGrants } from 'scheduler/jobs/process-membership-grants'
import { settleTrophyPrizes } from 'scheduler/jobs/settle-trophy-prizes'
import { updateTrophyRanks } from 'scheduler/jobs/update-trophy-ranks'

const { loadUserAchievements: loadLive } = jest.requireActual<
  typeof import('api/get-user-achievements')
>('api/get-user-achievements')

// Booting PGlite can pass jest's 5 s hook limit on a slow runner.
jest.setTimeout(30_000)
const pgp = pgPromise()
let db: PGlite
const parsers = {
  20: (value: string) => parseInt(value, 10),
  1700: parseFloat,
  1114: (value: string) => value,
  1184: (value: string) => value,
}

const rows = async (sql: string, params?: unknown) =>
  (await db.query(pgp.as.format(sql, params))).rows as any[]

// The parts of pg-promise the handlers use.
const client = {
  oneOrNone: async (sql: string, params?: unknown) =>
    (await rows(sql, params))[0] ?? null,
  one: async (sql: string, params?: unknown) => {
    const result = await rows(sql, params)
    if (result.length !== 1) throw new Error('No data returned from the query.')
    return result[0]
  },
  many: async (sql: string, params?: unknown) => rows(sql, params),
  manyOrNone: async (sql: string, params?: unknown) => rows(sql, params),
  result: async (sql: string, params?: unknown) => ({
    rowCount: (await db.query(pgp.as.format(sql, params))).affectedRows,
  }),
  // Like pg-promise: a statement run with none() must not return rows.
  none: async (sql: string, params?: unknown) => {
    if ((await rows(sql, params)).length) {
      throw new Error('No return data was expected.')
    }
  },
  multi: async (sql: string) => (await db.exec(sql)).map((r) => r.rows),
  tx: async (...args: unknown[]) => {
    const { mode } = args[0] as { mode?: unknown }
    await db.exec(
      mode instanceof pgp.txMode.TransactionMode ? mode.begin() : 'begin'
    )
    try {
      const result = await (
        args[args.length - 1] as (tx: unknown) => Promise<unknown>
      )(client)
      await db.exec('commit')
      return result
    } catch (error) {
      await db.exec('rollback')
      throw error
    }
  },
}

const MIGRATIONS = [
  '2026112210_trophy_milestones.sql',
  '2026112211_trophy_milestone_rewards.sql',
  '2026112501_user_reactions_comment_likes_idx.sql',
  '2026112502_trophy_ladders_v2.sql',
  '2026112503_membership_grants.sql',
  '2026112801_trophy_prizes.sql',
  '2026120210_trophy_starter_backfill.sql',
  '2026121410_membership_payments.sql',
  '2026121412_membership_upgrade_notices.sql',
]

beforeAll(async () => {
  db = new PGlite({ parsers })
  await db.exec(`
    create table users (
      id text primary key,
      username text,
      created_time timestamptz not null default now(),
      data jsonb not null default '{}',
      balance numeric not null default 0,
      cash_balance numeric not null default 0,
      total_deposits numeric not null default 0,
      total_cash_deposits numeric not null default 0,
      is_bot boolean not null default false
    );
    create table user_reactions (content_owner_id text, content_id text, content_type text, reaction_type text, user_id text);
    create table user_bans (
      id serial primary key,
      user_id text not null,
      ban_type text not null,
      reason text,
      created_at timestamptz not null default now(),
      created_by text,
      end_time timestamptz,
      ended_at timestamptz,
      ended_by text
    );
    create table user_portfolio_history_latest (
      user_id text primary key, balance numeric not null, investment_value numeric not null,
      spice_balance numeric default 0, total_deposits numeric default 0, last_calculated timestamptz not null default now()
    );
    create table user_stats (user_id text primary key, trades int);
    create table user_stats_baseline (user_id text primary key, trades int);
    create table user_referrals_profit (id text, total_referrals int, total_referred_profit numeric);
    create table contract_comments (comment_id text primary key, contract_id text not null, user_id text, data jsonb);
    create table old_posts (id text primary key, visibility text default 'public');
    create table old_post_comments (comment_id text, post_id text not null, user_id text, data jsonb);
    create table user_contract_metrics (user_id text, contract_id text, answer_id text, profit numeric, data jsonb);
    create table contracts (
      id text primary key, token text not null, creator_id text, resolution text,
      visibility text default 'public', deleted boolean, unique_bettor_count int, mechanism text, data jsonb, close_time timestamptz
    );
    create table answers (id text primary key, contract_id text, resolution text);
    create table charity_giveaway_tickets (
      id text primary key default md5(random()::text), giveaway_num int not null,
      charity_id text not null, user_id text not null, num_tickets numeric not null,
      mana_spent numeric not null, created_time timestamptz not null default now()
    );
    create table perp_orders (user_id text not null, created_time timestamptz not null);
    create table group_members (group_id text not null, member_id text not null);
    create table user_contract_views (
      user_id text, contract_id text not null,
      last_page_view_ts timestamptz, last_promoted_view_ts timestamptz,
      last_card_view_ts timestamptz
    );
    create table private_users (id text primary key, data jsonb not null);
    create table system_trading_status (token text primary key, status boolean not null);
    insert into system_trading_status values ('MANA', true), ('CASH', false);
    create table contract_bets (
      bet_id text primary key,
      user_id text not null,
      contract_id text not null,
      amount numeric not null,
      created_time timestamptz not null,
      data jsonb not null default '{}',
      is_redemption boolean,
      is_api boolean,
      is_filled boolean,
      is_cancelled boolean,
      expires_at timestamptz,
      answer_id text
    );
    create table txns (
      id text primary key default md5(random()::text),
      created_time timestamptz not null default now(),
      data jsonb,
      amount numeric not null,
      category text not null,
      from_id text not null,
      from_type text not null,
      to_id text not null,
      to_type text not null,
      token text not null
    );
    create table user_entitlements (
      user_id text not null,
      entitlement_id text not null,
      granted_time timestamptz not null default now(),
      expires_time timestamptz,
      enabled boolean not null default true,
      auto_renew boolean not null default false,
      metadata jsonb,
      primary key (user_id, entitlement_id)
    );
    create table leagues_season_end_times (
      season integer primary key,
      status text not null
    );
    create table leagues (
      season integer not null,
      division integer not null,
      cohort text not null,
      user_id text not null,
      mana_earned numeric,
      primary key (user_id, season)
    );
    insert into contracts (id, token, mechanism) values
      ('m1', 'MANA', 'cpmm-1'), ('m2', 'MANA', 'cpmm-1'), ('m3', 'MANA', 'cpmm-1'), ('cash1', 'CASH', 'cpmm-1');
    insert into leagues_season_end_times values (11, 'complete'), (12, 'active');
  `)
  const dir = path.resolve(__dirname, '../../supabase/migrations')
  await db.exec(
    fs.readFileSync(
      path.join(dir, '../achievement_materialized_views.sql'),
      'utf8'
    )
  )
  for (const file of MIGRATIONS) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8')
    // Single-connection PGlite can build the same partial index only offline.
    await db.exec(sql.replace('create index concurrently', 'create index'))
  }
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    ...client,
    task: (fn: (session: typeof client) => Promise<unknown>) => fn(client),
  } as unknown as ReturnType<typeof createSupabaseDirectClient>)
})

afterAll(async () => {
  await db.close()
})

let betId = 0
beforeEach(async () => {
  // Claims reuse stats for a minute, so a test can leave a queued mock unused.
  clearClaimStatsCache()
  jest.mocked(loadUserAchievements).mockReset()
  await db.exec(`
    delete from user_portfolio_history_latest;
    delete from trophy_rank_state;
    delete from user_reactions;
    delete from contract_comments;
    delete from old_post_comments;
    delete from old_posts;
    delete from user_stats;
    delete from user_stats_baseline;
    delete from user_contract_metrics;
    delete from user_contract_views;
    delete from group_members;
    delete from answers;
    delete from charity_giveaway_tickets;
    delete from contracts where creator_id is not null;
    delete from user_trophy_milestones;
    delete from user_trophy_rewards;
    delete from membership_grants;
    delete from membership_notice_deliveries;
    delete from user_showcase;
    delete from user_bans;
    delete from txns;
    delete from contract_bets;
    delete from perp_orders;
    delete from user_entitlements;
    delete from private_users;
    delete from users;
    delete from leagues;
    refresh materialized view mv_ach_txns_achievements;
  `)
  jest.mocked(broadcastUserUpdates).mockClear()
  jest.mocked(broadcastUpdatedUser).mockClear()
  jest.mocked(relayMembershipBroadcast).mockClear()
})

const DAY = 24 * 60 * 60 * 1000
// Noon UTC is 4 am Pacific, so each `day` is its own Pacific day.
const at = (day: number) => new Date(START + DAY * day + 12 * 60 * 60 * 1000)

const addUser = async (
  id: string,
  opts: { createdTime?: number; data?: object } = {}
) =>
  rows(`insert into users (id, created_time, data) values ($1, $2, $3)`, [
    id,
    new Date(opts.createdTime ?? START + 1000),
    opts.data ?? {},
  ])

const bet = (
  userId: string,
  contractId: string,
  amount: number,
  day: number,
  extra: { isRedemption?: boolean; isApi?: boolean } = {}
) =>
  rows(
    `insert into contract_bets
      (bet_id, user_id, contract_id, amount, created_time, is_redemption, is_api)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      `bet-${betId++}`,
      userId,
      contractId,
      amount,
      at(day),
      extra.isRedemption ?? false,
      extra.isApi ?? null,
    ]
  )

// The handlers return plain responses; their type also allows { result,
// continue }, which these never use.
const claim = async (
  uid: string,
  trophyId: string,
  milestoneId: string,
  profileUserId = uid
) =>
  (await claimTrophy(
    { userId: profileUserId, trophyId, milestoneId },
    { uid } as never,
    {} as never
  )) as APIResponse<'claim-trophy'>

// As a signed-out visitor, unless a viewer is given.
const trophiesOf = async (userId: string, viewerId?: string) =>
  (await getUserTrophies(
    { userId },
    (viewerId ? { uid: viewerId } : undefined) as never,
    {} as never
  )) as APIResponse<'get-user-trophies'>

const unclaim = async (adminId: string, userId: string, trophyId: string) =>
  (await unclaimTrophy(
    { trophyId, userId },
    { uid: adminId } as never,
    {} as never
  )) as APIResponse<'unclaim-trophy'>

const balance = async (uid: string) =>
  (
    await rows(`select balance, total_deposits from users where id = $1`, [uid])
  )[0]

const rewardTxns = async (uid: string) =>
  rows(
    `select * from txns where to_id = $1 and category = 'TROPHY_REWARD' order by created_time`,
    [uid]
  )

const rewardRows = async (uid: string) =>
  rows(
    `select milestone_id, txn_id from user_trophy_rewards where user_id = $1 order by milestone_id`,
    [uid]
  )

const claimRows = async (uid: string) =>
  rows(`select * from user_trophy_milestones where user_id = $1`, [uid])

// What each prize row recorded, by milestone id.
const prizeRows = async (uid: string, trophyId: string) =>
  Object.fromEntries(
    (
      await rows(
        `select milestone_id, mana, freezes, effective_tier as tier, membership_tier as m_tier,
           membership_days as days, membership_status as status,
           membership_outcome as outcome, membership_granted_ms as granted_ms
         from user_trophy_rewards where user_id = $1 and trophy_id = $2`,
        [uid, trophyId]
      )
    ).map(({ milestone_id, ...row }) => [milestone_id as string, row])
  )

const grantRows = async (uid: string) =>
  rows(
    `select tier, duration_ms, source, source_id, status
     from membership_grants where user_id = $1 order by id`,
    [uid]
  )

const freezesOf = async (uid: string) =>
  (
    await rows(
      `select (data->>'streakForgiveness')::int as freezes from users where id = $1`,
      [uid]
    )
  )[0].freezes

const pg = () =>
  createSupabaseDirectClient() as Parameters<
    typeof membershipGrants.grantMembershipDays
  >[0]

const snapshotSource = (snapshot: Pick<PGlite, 'query'>) => {
  const read = async (sql: string, params?: unknown) =>
    (await snapshot.query(pgp.as.format(sql, params))).rows[0] ?? null
  return { one: read } as Parameters<typeof backfillStarterTrophies>[2]
}

describe('the trophy launch backfill', () => {
  const nothing = { mana: 0, freezes: 0, membership: [] }

  const expectZeroReceipts = async (uid: string) => {
    expect(
      await rows(
        `select distinct mana, freezes, membership_tier, membership_days, membership_status, txn_id
         from user_trophy_rewards where user_id = $1`,
        [uid]
      )
    ).toEqual([
      {
        mana: 0,
        freezes: 0,
        membership_tier: null,
        membership_days: null,
        membership_status: 'none',
        txn_id: null,
      },
    ])
  }

  const addSeasons = (uid: string) =>
    rows(
      `insert into leagues (season, division, cohort, user_id, mana_earned) values
        (11, 5, 'c', $1, 3000), (12, 6, 'c', $1, 50000)`,
      [uid]
    )

  it('holds the launch streak and league milestones and pays only the next streak step', async () => {
    await addUser('old', {
      createdTime: START - 365 * DAY,
      data: { longestBettingStreak: 120, currentBettingStreak: 20 },
    })
    await addSeasons('old')
    expect(await loadLive('old')).toMatchObject({
      longestBettingStreak: 120,
      leagueLevel: 5,
      bestSeasonEarnings: 3000,
    })
    const snapshot = await db.clone()
    const source = snapshotSource(snapshot)
    try {
      // Changes after the copy but before this account's turn must still pay.
      await rows(
        `update users set data = data || '{"currentBettingStreak":200}' where id = 'old'`
      )
      await rows(`update leagues set division = 6, mana_earned = 5000
        where user_id = 'old' and season = 11`)

      const preview = await backfillStarterTrophies(pg(), 'old', source, false)
      expect(await claimRows('old')).toEqual([])
      expect(await rewardRows('old')).toEqual([])
      expect((await trophiesOf('old', 'old')).starter).toBeNull()
      const recorded = await backfillStarterTrophies(pg(), 'old', source, true)
      expect(new Set(recorded)).toEqual(new Set(preview))
      expect(preview).toHaveLength(15)
      expect(recorded).toHaveLength(15)
      await expectZeroReceipts('old')
      const ids = (trophyId: string) =>
        recorded
          ?.filter((r) => r.trophyId === trophyId)
          .map((r) => r.milestoneId)
          .sort()
      expect(ids('prediction-streak')).toEqual([
        'blaze',
        'bonfire',
        'ember',
        'flame',
        'kindling',
        'spark',
      ])
      expect(ids('leagues')).toEqual([
        'contender',
        'diamond-season',
        'gold-season',
        'platinum-season',
        'silver-season',
      ])
      expect(ids('best-season')).toEqual([
        'big-month',
        'good-month',
        'payday',
        'solid-season',
      ])
      const profile = await trophiesOf('old', 'old')
      expect(profile.starter).not.toBeNull()
      expect(new Set(profile.rewarded)).toEqual(new Set(recorded))
      expect(await claimRows('old')).toHaveLength(15)
      for (const ref of recorded!) {
        expect(profile.claims).toContainEqual(expect.objectContaining(ref))
        expect(profile.paidPrizes).toContainEqual({ ...ref, prize: nothing })
      }
    } finally {
      await snapshot.close()
    }

    expect((await claim('old', 'prediction-streak', 'blaze')).prize).toEqual(
      nothing
    )
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    const wildfire = () => claim('old', 'prediction-streak', 'wildfire')
    const result = await wildfire()
    expect(result.newlyClaimed.map((c) => c.milestoneId)).toEqual(['wildfire'])
    expect(result.prize).toEqual({
      mana: 0,
      freezes: 2,
      membership: [
        {
          tier: 'plus',
          days: 3,
          grantedDays: 3,
          outcome: 'started',
          benefit: {
            kind: 'free',
            tier: 'plus',
            durationMs: 3 * DAY,
            startsNow: true,
          },
        },
      ],
    })
    expect((await wildfire()).prize).toEqual(nothing)
    expect(await freezesOf('old')).toBe(2)
    expect(await grantRows('old')).toEqual([
      expect.objectContaining({ source_id: 'prediction-streak/wildfire' }),
    ])
    expect(await rewardTxns('old')).toEqual([])

    // Leagues and Best Season: only the step reached after the copy pays.
    for (const [trophyId, milestoneId, freezes] of [
      ['leagues', 'challenger', 1],
      ['best-season', 'breakout', 0],
    ] as const) {
      jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
      const later = await claim('old', trophyId, milestoneId)
      expect(later.newlyClaimed.map((c) => c.milestoneId)).toEqual([
        milestoneId,
      ])
      expect(later.prize).toMatchObject({
        mana: 0,
        freezes,
        membership: [expect.objectContaining({ tier: 'basic', days: 5 })],
      })
    }
    expect(await freezesOf('old')).toBe(3)
    expect(await rewardTxns('old')).toEqual([])
  })

  it('pays every reached streak and league step for a new account without a marker', async () => {
    await addUser('new', { data: { currentBettingStreak: 200 } })
    await addSeasons('new')
    expect(await backfillStarterTrophies(pg(), 'new', pg(), true)).toBeNull()
    for (const [trophyId, milestoneId, count] of [
      ['prediction-streak', 'wildfire', 7],
      ['leagues', 'contender', 5],
      ['best-season', 'big-month', 4],
    ] as const) {
      jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
      const result = await claim('new', trophyId, milestoneId)
      expect(result.newlyClaimed).toHaveLength(count)
      const profile = await trophiesOf('new', 'new')
      const prizes = profile.paidPrizes.filter((p) => p.trophyId === trophyId)
      expect(prizes).toHaveLength(count)
      for (const { prize } of prizes) expect(prize).not.toEqual(nothing)
    }
  })

  const oldSignup = Math.min(START, Date.now()) - 60 * DAY
  const fillWindow = async () => {
    await addUser('old', { createdTime: oldSignup })
    // All 500 buys were in one market on one day, with no limit orders.
    await rows(
      `insert into contract_bets (bet_id, user_id, contract_id, amount, created_time)
       select 'buy-' || n, 'old', 'm1', 1, $1 from generate_series(1, 500) n`,
      [at(-1)]
    )
    await rows(`insert into user_stats_baseline values ('old', 500)`)
  }

  it('uses raw bets at launch and pays Limit Order once at 500 counted trades', async () => {
    await fillWindow()
    expect(await trophiesOf('old', 'old')).not.toHaveProperty(
      'starterTradeStatsUntracked'
    )
    expect(await backfillStarterTrophies(pg(), 'old', pg(), true)).toEqual([
      { trophyId: 'starter-trades', milestoneId: 'first-trade' },
    ])
    const own = await trophiesOf('old', 'old')
    expect(own.starter?.starterLimitOrders).toBe(1)
    expect(own.starterTradeStatsUntracked).toBe(true)
    for (const viewer of ['visitor', undefined]) {
      expect(await trophiesOf('old', viewer)).not.toHaveProperty(
        'starterTradeStatsUntracked'
      )
    }

    const claimLimitOrder = () =>
      claim('old', 'starter-limit-orders', 'limit-order')
    expect((await claimLimitOrder()).prize).toMatchObject({
      mana: 0,
      freezes: 0,
      membership: [{ tier: 'basic', days: 1, grantedDays: 1 }],
    })
    expect((await claimLimitOrder()).prize).toEqual(nothing)
    expect(await grantRows('old')).toHaveLength(1)

    // After an admin unclaim the rule still reaches it, but the receipt
    // stays, so claiming it again records it and pays nothing.
    await unclaim(ENV_CONFIG.adminIds[0], 'old', 'starter-limit-orders')
    // The autoclaim must leave a paid receipt without a claim alone too.
    await autoclaimLongHistoryStarterTrophies(pg(), 'old', true)
    const again = await claimLimitOrder()
    expect(again.newlyClaimed.map((c) => c.milestoneId)).toEqual([
      'limit-order',
    ])
    expect(again.prize).toEqual(nothing)
    expect(await grantRows('old')).toHaveLength(1)
  })

  describe('the one-off autoclaim at 500 trades', () => {
    const run = (apply: boolean) =>
      autoclaimLongHistoryStarterTrophies(pg(), 'old', apply)

    // PGlite has one connection. Commit the trade after the pre-read, just
    // before the transaction that locks the account starts.
    const runWithTradeBeforeLock = async (
      apply: boolean,
      trade: () => Promise<unknown>
    ) => {
      const transaction = jest
        .spyOn(pg(), 'tx')
        .mockImplementationOnce(async (...args) => {
          await trade()
          return client.tx(...args)
        })
      try {
        return await run(apply)
      } finally {
        transaction.mockRestore()
      }
    }

    it.each([false, true])(
      'sets timeouts only inside the locking transaction (apply=%s)',
      async (apply) => {
        await fillWindow()
        const timeouts = () =>
          client.one(`select current_setting('lock_timeout') as lock_timeout,
            current_setting('statement_timeout') as statement_timeout`)
        const before = await timeouts()
        const oneOrNone = client.oneOrNone
        const lock = jest
          .spyOn(client, 'oneOrNone')
          .mockImplementationOnce(async (sql, params) => {
            expect(sql).toContain('for no key update')
            expect(await timeouts()).toEqual({
              lock_timeout: '5s',
              statement_timeout: '10s',
            })
            return oneOrNone(sql, params)
          })
        try {
          await run(apply)
          expect(lock).toHaveBeenCalled()
          expect(await timeouts()).toEqual(before)
        } finally {
          lock.mockRestore()
        }
      }
    )

    it.each([false, true])(
      'keeps a sale after the pre-read payable (apply=%s)',
      async (apply) => {
        await fillWindow()
        await backfillStarterTrophies(pg(), 'old', pg(), true)
        const recorded = await runWithTradeBeforeLock(apply, () =>
          bet('old', 'm1', -10, 0)
        )
        const ids = recorded.map((m) => m.milestoneId)
        expect(ids).toContain('limit-order')
        expect(ids).not.toContain('first-sale')
        if (!apply) expect(await rewardRows('old')).toHaveLength(1)
        const sale = await claim('old', 'starter-sells', 'first-sale')
        expect(sale.prize.mana).toBe(50)
      }
    )

    it.each([-2, 0])(
      'keeps a limit order filled after the pre-read payable (placed on day %i)',
      async (day) => {
        await fillWindow()
        // Day -2 is inside the first 500. Day 0 is outside, after launch.
        await rows(
          `insert into contract_bets (bet_id, user_id, contract_id, amount, created_time, data)
           values ('order', 'old', 'm1', 0, $1, '{"limitProb":0.4}')`,
          [at(day)]
        )
        await backfillStarterTrophies(pg(), 'old', pg(), true)
        const recorded = await runWithTradeBeforeLock(true, () =>
          rows(`update contract_bets set amount = 0.1 where bet_id = 'order'`)
        )
        const ids = recorded.map((m) => m.milestoneId)
        expect(ids).toContain('first-sale')
        expect(ids).not.toContain('limit-order')
        expect(
          (await claim('old', 'starter-limit-orders', 'limit-order')).prize
            .membership
        ).toMatchObject([{ tier: 'basic', days: 1, grantedDays: 1 }])
      }
    )

    it('only records missing steps, once, leaving raw progress payable', async () => {
      await addUser('old', { createdTime: oldSignup })
      await bet('old', 'm1', 10, -1)
      await backfillStarterTrophies(pg(), 'old', pg(), true)
      // Reach Hat Trick, Curious and Back Again after launch.
      await bet('old', 'm2', 10, 0)
      await bet('old', 'm3', 10, 0)
      await db.exec(`
        insert into user_stats_baseline values ('old', 300);
        insert into user_stats values ('old', 200);
      `)
      const preview = await run(false)
      expect(preview.map((m) => m.milestoneId).sort()).toEqual(
        [
          'high-five',
          'getting-going',
          'in-the-groove',
          'explorer',
          'globetrotter',
          'cartographer',
          'three-days',
          'five-days',
          'full-week',
          'ten-days',
          'first-sale',
          'limit-order',
        ].sort()
      )
      expect(await claimRows('old')).toHaveLength(1)
      expect(await rewardRows('old')).toHaveLength(1)

      expect(new Set(await run(true))).toEqual(new Set(preview))
      expect(await claimRows('old')).toHaveLength(1 + preview.length)
      expect(await rewardRows('old')).toHaveLength(1 + preview.length)
      await expectZeroReceipts('old')
      expect(await run(true)).toEqual([])
      expect(await run(false)).toEqual([])
      expect((await claim('old', 'starter-days', 'ten-days')).prize).toEqual(
        nothing
      )
      expect(await grantRows('old')).toEqual([])
      expect((await claim('old', 'starter-trades', 'hat-trick')).prize).toEqual(
        {
          ...nothing,
          mana: 50,
        }
      )
    })

    it('pays for a limit order and a split Pacific-day sale beyond the window', async () => {
      await fillWindow()
      await backfillStarterTrophies(pg(), 'old', pg(), true)
      // The order is exactly at launch. The sale straddles UTC midnight.
      await rows(
        `insert into contract_bets (bet_id, user_id, contract_id, amount, created_time, data)
         values ('order', 'old', 'm1', 0.1, $1, '{"limitProb":0.4}'),
                ('sell1', 'old', 'm1', -5, $1::timestamptz + interval '23 hours', '{}'),
                ('sell2', 'old', 'm1', -4.99999999999999, $1::timestamptz + interval '25 hours', '{}')`,
        [new Date(START)]
      )
      const recorded = await run(true)
      expect(recorded.some((m) => m.milestoneId === 'limit-order')).toBe(false)
      expect(recorded.some((m) => m.milestoneId === 'first-sale')).toBe(false)
      expect((await claim('old', 'starter-sells', 'first-sale')).prize).toEqual(
        {
          ...nothing,
          mana: 50,
        }
      )
      expect(
        (await claim('old', 'starter-limit-orders', 'limit-order')).prize
          .membership
      ).toMatchObject([{ tier: 'basic', days: 1, grantedDays: 1 }])
    })

    it('ignores ineligible orders, redemptions and sales across markets or Pacific days', async () => {
      await fillWindow()
      await rows(
        `insert into contract_bets (bet_id, user_id, contract_id, amount, created_time, data, is_api, is_redemption)
         values ('early', 'old', 'm1', 2, $1::timestamptz - interval '1 second', '{"limitProb":0.4}', false, false),
                ('earlySale', 'old', 'm1', -10, $1::timestamptz - interval '1 second', '{}', false, false),
                ('silent', 'old', 'm1', 1, $1, '{"limitProb":0.4,"silent":true}', false, false),
                ('empty', 'old', 'm1', 0, $1, '{"limitProb":0.4}', false, false),
                ('api', 'old', 'm1', 10, $1, '{"limitProb":0.4}', true, false),
                ('cash', 'old', 'cash1', 1, $1, '{"limitProb":0.4}', false, false),
                ('redeem', 'old', 'm1', 1, $1, '{"limitProb":0.4}', false, true),
                ('auto', 'old', 'm1', -10, $1, '{"isAutoRedemption":true}', false, false),
                ('sell1', 'old', 'm1', -5, $1::timestamptz + interval '7 hours', '{}', false, false),
                ('sell2', 'old', 'm1', -5, $1::timestamptz + interval '8 hours', '{}', false, false),
                ('sell3', 'old', 'm2', -5, $1::timestamptz + interval '8 hours', '{}', false, false)`,
        [new Date(START)]
      )
      await bet('old', 'm1', -10, 0, { isApi: true })
      await bet('old', 'm1', -10, 0, { isRedemption: true })
      await bet('old', 'cash1', -10, 0)
      expect(await run(true)).toEqual(
        expect.arrayContaining([
          { trophyId: 'starter-limit-orders', milestoneId: 'limit-order' },
          { trophyId: 'starter-sells', milestoneId: 'first-sale' },
        ])
      )
    })

    it('leaves a 9-day-old account alone even if it joined before launch', async () => {
      // Move the mocked launch so only the age guard excludes this account.
      const config = jest.requireMock<{ STARTER_TROPHIES_START_TIME: number }>(
        'common/trophies'
      )
      config.STARTER_TROPHIES_START_TIME = Date.now() - DAY
      try {
        await addUser('old', { createdTime: Date.now() - 9 * DAY })
        await rows(`insert into user_stats values ('old', 500)`)
        expect(await getLongHistoryStarterCandidates(pg())).toEqual([])
        expect(await run(true)).toEqual([])
        expect(await claimRows('old')).toEqual([])
        expect(await rewardRows('old')).toEqual([])
      } finally {
        config.STARTER_TROPHIES_START_TIME = START
      }
    })

    it('selects active accounts first, includes bots and rechecks eligibility per account', async () => {
      await addUser('old', {
        createdTime: oldSignup,
        data: { lastBetTime: 20 },
      })
      await addUser('bot', {
        createdTime: oldSignup,
        data: { lastBetTime: 100 },
      })
      await addUser('under', { createdTime: oldSignup })
      await addUser('new', { createdTime: START + 1 })
      await addUser('deleted', {
        createdTime: oldSignup,
        data: { userDeleted: true },
      })
      await db.exec(`
        update users set is_bot = true where id = 'bot';
        insert into user_stats select id, 499 from users;
        insert into user_stats_baseline select id, 1 from users where id <> 'under';
      `)
      expect(await getLongHistoryStarterCandidates(pg())).toEqual([
        { id: 'bot' },
        { id: 'old' },
      ])
      expect(await getLongHistoryStarterCandidates(pg(), 1)).toEqual([
        { id: 'bot' },
      ])
      for (const id of ['under', 'new', 'deleted']) {
        expect(
          await autoclaimLongHistoryStarterTrophies(pg(), id, true)
        ).toEqual([])
        expect(await claimRows(id)).toEqual([])
        expect(await rewardRows(id)).toEqual([])
      }
      expect(
        (await autoclaimLongHistoryStarterTrophies(pg(), 'bot', true)).length
      ).toBeGreaterThan(0)
      await expectZeroReceipts('bot')
    })

    it('pays the usual prize when the account crosses 500 after the run', async () => {
      await addUser('old', { createdTime: oldSignup })
      await backfillStarterTrophies(pg(), 'old', pg(), true)
      await rows(`insert into user_stats_baseline values ('old', 499)`)
      expect(await run(true)).toEqual([])
      await bet('old', 'm1', 1, 0)
      await rows(`insert into user_stats values ('old', 1)`)
      expect((await claim('old', 'starter-sells', 'first-sale')).prize).toEqual(
        {
          ...nothing,
          mana: 50,
        }
      )
    })
  })

  it('records reached steps without paying and never consumes later progress on a retry', async () => {
    await addUser('old', { createdTime: START - 10 * DAY })
    for (const day of [-3, -2, -1]) await bet('old', 'm1', 10, day)
    await rows(
      `insert into private_users values ('old', '{"pushToken":"ExponentPushToken[device]"}')`
    )
    const run = (apply: boolean) =>
      backfillStarterTrophies(pg(), 'old', pg(), apply)
    const preview = await run(false)
    expect(preview).toHaveLength(5)
    expect(await claimRows('old')).toEqual([])
    expect(await rewardRows('old')).toEqual([])
    expect((await trophiesOf('old', 'old')).starter).toBeNull()
    expect(new Set(await run(true))).toEqual(new Set(preview))
    const profile = await trophiesOf('old')
    const starterClaims = profile.claims.filter((c) =>
      c.trophyId.startsWith('starter-')
    )
    // Push is private. Only the owner sees its receipt until they claim.
    expect(starterClaims).toHaveLength(4)
    expect(starterClaims.map((c) => c.trophyId)).not.toContain('starter-push')
    expect(profile.rewarded).toHaveLength(4)
    expect(profile.rewarded.map((r) => r.trophyId)).not.toContain(
      'starter-push'
    )
    const own = await trophiesOf('old', 'old')
    expect(own.rewarded).toHaveLength(5)
    expect(own.rewarded).toEqual(expect.arrayContaining(preview!))
    await expectZeroReceipts('old')
    expect((await claim('old', 'starter-days', 'three-days')).prize).toEqual(
      nothing
    )
    expect(
      (await claim('old', 'starter-push', 'stay-in-the-loop')).prize
    ).toEqual(nothing)
    expect(await balance('old')).toEqual({ balance: 0, total_deposits: 0 })
    expect(await freezesOf('old')).toBeNull()
    expect(await grantRows('old')).toEqual([])
    expect(await rewardTxns('old')).toEqual([])
    await bet('old', 'm1', 10, 0)
    await bet('old', 'm1', 10, 1)
    expect(await run(true)).toBeNull()
    expect((await claim('old', 'starter-trades', 'high-five')).prize).toEqual({
      mana: 50,
      freezes: 0,
      membership: [],
    })
    expect((await claim('old', 'starter-trades', 'high-five')).prize).toEqual(
      nothing
    )
  })

  it('records every other reached starter step, with claims only for public stats', async () => {
    await addUser('old', { createdTime: START - 60 * DAY })
    await db.exec(`
      insert into contracts (id, token, creator_id, resolution, mechanism)
        select 'won-' || i, 'MANA', 'other', 'YES', 'cpmm-1' from generate_series(1, 50) i;
      insert into user_contract_metrics (user_id, contract_id, profit)
        select 'old', 'won-' || i, 10 from generate_series(1, 3) i;
      insert into contracts (id, token, creator_id, visibility, unique_bettor_count, mechanism)
        values ('question', 'MANA', 'old', 'public', 5, 'cpmm-1');
      insert into group_members select 'g' || i, 'old' from generate_series(1, 3) i;
      insert into private_users values ('old', '{"pushToken":"ExponentPushToken[device]","learnSteps":["quests","loan-chest"]}');
    `)
    await rows(
      `insert into contract_bets (bet_id, user_id, contract_id, amount, created_time, data)
       select 'buy-' || i, 'old', 'won-' || i, 10, $1::timestamptz - i * interval '1 day',
         '{"limitProb":0.5}' from generate_series(1, 50) i`,
      [at(-1)]
    )
    await bet('old', 'won-1', -10, -1)
    await rows(
      `insert into user_contract_views (user_id, contract_id, last_page_view_ts)
       select 'old', 'won-' || i, $1 from generate_series(1, 50) i`,
      [at(-1)]
    )

    const expected = trophies.TROPHY_DEFINITIONS.filter(
      (d) =>
        d.category === 'starter' &&
        d.id !== 'starter-membership' &&
        d.id !== 'starter-referrals' &&
        d.id !== 'starter-quests' &&
        d.id !== 'starter-loan-chest'
    ).flatMap((d) =>
      d.milestones.map((m) => ({ trophyId: d.id, milestoneId: m.id }))
    )
    const recorded = await backfillStarterTrophies(pg(), 'old', pg(), true)
    expect(new Set(recorded)).toEqual(new Set(expected))
    const publicSteps = expected.filter(
      (r) => r.trophyId !== 'starter-push' && r.trophyId !== 'starter-views'
    )
    const stored = (await claimRows('old')).map((r) => ({
      trophyId: r.trophy_id,
      milestoneId: r.milestone_id,
    }))
    expect(new Set(stored)).toEqual(new Set(publicSteps))
  })

  it.each([0, 1])(
    'leaves Bring a Friend open until a referral joins %i ms after launch',
    async (offset) => {
      await addUser('old', { createdTime: START - DAY })
      const data = { referredByUserId: 'old' }
      await addUser('earlier', { createdTime: START - 1, data })
      await rows("insert into user_stats values ('earlier', 10)")
      expect((await loadLive('old')).referredTraders).toBe(1)
      expect(await backfillStarterTrophies(pg(), 'old', pg(), false)).toEqual(
        []
      )
      expect(await backfillStarterTrophies(pg(), 'old', pg(), true)).toEqual([])
      expect(await claimRows('old')).toEqual([])
      expect(await rewardRows('old')).toEqual([])
      expect((await trophiesOf('old', 'old')).starter?.starterReferrals).toBe(0)
      const invite = () => claim('old', 'starter-referrals', 'bring-a-friend')
      await expect(invite()).rejects.toMatchObject({ code: 403 })

      await addUser('friend', { createdTime: START + offset, data })
      expect((await trophiesOf('old', 'old')).starter?.starterReferrals).toBe(1)
      expect((await invite()).prize.membership).toEqual([
        {
          tier: 'basic',
          days: 3,
          grantedDays: 3,
          outcome: 'started',
          benefit: expect.objectContaining({ kind: 'free' }),
        },
      ])
      expect((await invite()).prize).toEqual(nothing)
    }
  )

  it('keeps a referral that joined before the live backfill reached the account', async () => {
    await addUser('old', { createdTime: START - DAY })
    await addUser('friend', {
      createdTime: START + 1,
      data: { referredByUserId: 'old' },
    })
    expect(await backfillStarterTrophies(pg(), 'old', pg(), false)).toEqual([])
    expect(await backfillStarterTrophies(pg(), 'old', pg(), true)).toEqual([])
    const result = await claim('old', 'starter-referrals', 'bring-a-friend')
    expect(result.newlyClaimed).toHaveLength(1)
    expect(result.prize.membership).toEqual([
      {
        tier: 'basic',
        days: 3,
        grantedDays: 3,
        outcome: 'started',
        benefit: expect.objectContaining({ kind: 'free' }),
      },
    ])
  })

  it('keeps market views private: a receipt, but no public claim', async () => {
    await addUser('old', { createdTime: START - DAY })
    await rows(
      `insert into user_contract_views (user_id, contract_id, last_page_view_ts)
       select 'old', 'v' || i, now() - interval '2 days' from generate_series(1, 3) i`
    )
    expect(await backfillStarterTrophies(pg(), 'old', pg(), true)).toEqual([
      { trophyId: 'starter-views', milestoneId: 'look-around' },
    ])
    expect(await claimRows('old')).toEqual([])
    expect((await trophiesOf('old')).rewarded).toEqual([])
    // The owner can still claim the badge, for nothing.
    const result = await claim('old', 'starter-views', 'look-around')
    expect(result.newlyClaimed.map((c) => c.milestoneId)).toEqual([
      'look-around',
    ])
    expect(result.prize).toEqual(nothing)
  })

  it('rolls back claims and leaves the account gated if a receipt cannot be written', async () => {
    await addUser('old', { createdTime: START - DAY })
    await bet('old', 'm1', 10, -1)
    // The bonus is the only surviving evidence of a three-day streak.
    await rows(`insert into txns (amount, category, from_id, from_type, to_id, to_type, token, data)
      values (10, 'BETTING_STREAK_BONUS', 'BANK', 'BANK', 'old', 'USER', 'M$',
        '{"data":{"currentBettingStreak":3}}')`)
    await rows(
      `alter table user_trophy_rewards add constraint fail_receipt check (trophy_id <> 'prediction-streak')`
    )
    try {
      await expect(
        backfillStarterTrophies(pg(), 'old', pg(), true)
      ).rejects.toThrow('fail_receipt')
    } finally {
      await rows(`alter table user_trophy_rewards drop constraint fail_receipt`)
    }
    expect(await claimRows('old')).toEqual([])
    expect(await rewardRows('old')).toEqual([])
    expect((await trophiesOf('old', 'old')).starter).toBeNull()
    const retry = await backfillStarterTrophies(pg(), 'old', pg(), true)
    expect(new Set(retry)).toEqual(
      new Set([
        { trophyId: 'starter-trades', milestoneId: 'first-trade' },
        { trophyId: 'prediction-streak', milestoneId: 'kindling' },
      ])
    )
    await expectZeroReceipts('old')
  })

  it('keeps an existing prize and skips accounts created at the launch instant', async () => {
    await addUser('old', { createdTime: START - DAY })
    await bet('old', 'm1', 10, -1)
    await rows(`insert into user_trophy_rewards (user_id, trophy_id, milestone_id, mana, freezes, txn_id)
      values ('old', 'starter-trades', 'first-trade', 50, 1, 'prior-txn')`)
    expect(await backfillStarterTrophies(pg(), 'old', pg(), false)).toEqual([])
    expect(await backfillStarterTrophies(pg(), 'old', pg(), true)).toEqual([])
    expect(await claimRows('old')).toHaveLength(1)
    expect(
      await rows(`select mana, freezes, txn_id from user_trophy_rewards`)
    ).toEqual([{ mana: 50, freezes: 1, txn_id: 'prior-txn' }])
    await addUser('new', { createdTime: START })
    await bet('new', 'm1', 10, 0)
    expect(await backfillStarterTrophies(pg(), 'new', pg(), true)).toBeNull()
    expect(await rows(`select user_id from trophy_starter_backfill`)).toEqual([
      { user_id: 'old' },
    ])
    expect(
      (await claim('new', 'starter-trades', 'first-trade')).rewardAmount
    ).toBe(50)
  })

  it('pays for push enabled between launch and processing, and waives an old push bonus', async () => {
    for (const id of ['old', 'already-paid'])
      await addUser(id, { createdTime: START - DAY })
    await rows(`insert into txns (amount, category, from_id, from_type, to_id, to_type, token)
      values (1000, 'PUSH_NOTIFICATION_BONUS', 'BANK', 'BANK', 'already-paid', 'USER', 'M$')`)
    const snapshot = await db.clone()
    const source = snapshotSource(snapshot)
    try {
      await rows(`insert into private_users values ('old', '{}')`)
      await setPushToken(
        { pushToken: 'ExponentPushToken[after-launch]' },
        { uid: 'old' } as never,
        {} as never
      )
      expect(
        await rows(
          `select 1 from txns where category = 'PUSH_NOTIFICATION_BONUS' and to_id = 'old'`
        )
      ).toEqual([])
      await backfillStarterTrophies(pg(), 'old', source, true)
      await backfillStarterTrophies(pg(), 'already-paid', source, true)
      await addUser('finishing-signup', { createdTime: START - 1 })
      expect(
        await backfillStarterTrophies(pg(), 'finishing-signup', source, true)
      ).toEqual([])
      expect(
        (await trophiesOf('finishing-signup', 'finishing-signup')).starter
      ).toEqual(trophies.EMPTY_STARTER_STATS)
    } finally {
      await snapshot.close()
    }
    const push = (id: string) => claim(id, 'starter-push', 'stay-in-the-loop')
    expect((await push('old')).prize).toEqual({
      mana: 500,
      freezes: 1,
      membership: [],
    })
    expect((await push('old')).prize).toEqual(nothing)
    expect((await push('already-paid')).prize).toEqual(nothing)
    expect(await rewardTxns('old')).toHaveLength(1)
    expect(await rewardTxns('already-paid')).toEqual([])
    expect(await freezesOf('already-paid')).toBeNull()
  })
})

describe('starter stats', () => {
  it('count market-days whose buys add up to M10 in mana markets', async () => {
    await addUser('u')
    await bet('u', 'm1', 10, 0)
    await bet('u', 'm1', 25, 0) // same market and day: counts once
    await bet('u', 'm1', 10, 1) // same market, next day
    await bet('u', 'm2', 50, 1)
    await bet('u', 'm3', 9.99, 2) // under M10 on its own
    await bet('u', 'm3', -40, 2) // a sell
    await bet('u', 'm3', 30, 2, { isApi: true })
    await bet('u', 'm3', 30, 2, { isRedemption: true })
    await bet('u', 'cash1', 30, 2) // not a mana market

    const own = await trophiesOf('u', 'u')
    expect(own).not.toHaveProperty('starterTradeStatsUntracked')
    expect(own.starter).toEqual({
      ...trophies.EMPTY_STARTER_STATS,
      starterTrades: 3,
      starterMarkets: 2,
      starterDays: 2,
      starterSells: 1,
    })
  })

  it('add up a purchase split across answers', async () => {
    await addUser('u')
    await bet('u', 'm1', 5, 0)
    await bet('u', 'm1', 5, 0)
    expect((await trophiesOf('u', 'u')).starter).toEqual({
      ...trophies.EMPTY_STARTER_STATS,
      starterTrades: 1,
      starterMarkets: 1,
      starterDays: 1,
    })
  })

  it('count split legs whose float amounts sum to just under M10', async () => {
    await addUser('u')
    await bet('u', 'm1', 4.999999999999993, 0)
    await bet('u', 'm1', 4.999999999999993, 0)
    expect((await trophiesOf('u', 'u')).starter?.starterTrades).toBe(1)
  })

  it('are hidden for a pre-launch account until its backfill commits', async () => {
    await addUser('old', { createdTime: START - 1 })
    await bet('old', 'm1', 100, 0)
    expect((await trophiesOf('old', 'old')).starter).toBeNull()
    await backfillStarterTrophies(pg(), 'old', pg(), true)
    expect((await trophiesOf('old', 'old')).starter?.starterTrades).toBe(1)
  })

  it('keeps starter stats private even after an unrelated claim', async () => {
    await addUser('u')
    await addUser('visitor')
    await bet('u', 'm1', 10, 0)
    await db.exec(`
      insert into private_users (id, data) values ('u', '{"pushToken": "ExponentPushToken[device]"}');
      insert into membership_payments (user_id, rail, tier, kind, amount_mana, period_start, period_end, external_id)
        values ('u', 'mana', 'basic', 'start', 500, now(), now() + interval '30 days', 'payment');
    `)
    const own = (await trophiesOf('u', 'u')).starter
    expect(own).toMatchObject({
      starterTrades: 1,
      pushEnabled: 1,
      paidMembership: 1,
    })
    await claim('u', 'starter-push', 'stay-in-the-loop')
    for (const viewer of ['visitor', undefined]) {
      const profile = await trophiesOf('u', viewer)
      expect(profile.starter).toBeNull()
      expect(profile.memberMonths).toBeUndefined()
      expect(profile.claims).toContainEqual(
        expect.objectContaining({ trophyId: 'starter-push' })
      )
    }
    expect((await trophiesOf('u', 'u')).starter).toEqual(own)
  })
})

describe('claiming a starter milestone', () => {
  it('keeps lessons private until claimed, records each once and pays nothing', async () => {
    await addUser('u')
    const before = await balance('u')
    await expect(
      claim('u', 'starter-quests', 'open-quests')
    ).rejects.toMatchObject({ code: 403 })
    await rows(`insert into private_users (id, data) values
      ('u','{"learnSteps":["quests","loan-chest"]}')`)
    expect((await trophiesOf('u')).claims).toEqual([])
    expect((await trophiesOf('u')).starter).toBeNull()
    for (const [id, step] of [
      ['starter-quests', 'open-quests'],
      ['starter-loan-chest', 'loan-chest'],
    ]) {
      const first = await claim('u', id, step)
      expect(first.newlyClaimed).toHaveLength(1)
      expect(first.prize).toEqual({ mana: 0, freezes: 0, membership: [] })
      expect((await claim('u', id, step)).newlyClaimed).toEqual([])
    }
    expect((await trophiesOf('u')).claims).toHaveLength(2)
    expect(await claimRows('u')).toHaveLength(2)
    expect(await rewardRows('u')).toEqual([])
    expect(await grantRows('u')).toEqual([])
    expect(await rows('select category from txns')).toEqual([])
    expect(await balance('u')).toEqual(before)
  })

  it('cannot claim the chest early even with progress saved by an old client', async () => {
    await addUser('u', { createdTime: Date.now() })
    await rows(`insert into private_users (id, data) values
      ('u','{"learnSteps":["quests","loan-chest"]}')`)
    const fresh = (await trophiesOf('u', 'u')).starter
    expect(fresh?.questsOpened).toBe(1)
    expect(fresh?.loanChestViewed).toBeUndefined()
    await expect(
      claim('u', 'starter-loan-chest', 'loan-chest')
    ).rejects.toMatchObject({ code: 403 })
    expect(await claimRows('u')).toEqual([])
  })

  it('pays the reward of it and every lower milestone once', async () => {
    await addUser('u')
    for (const [m, day] of [
      ['m1', 0],
      ['m2', 0],
      ['m3', 1],
    ] as const)
      await bet('u', m, 10, day)

    const first = await claim('u', 'starter-trades', 'hat-trick')
    expect(first.newlyClaimed.map((c) => c.milestoneId).sort()).toEqual([
      'first-trade',
      'hat-trick',
    ])
    expect(first.rewardAmount).toBe(100) // 50 + 50, free tier
    expect(await balance('u')).toEqual({ balance: 100, total_deposits: 100 })

    const [txn] = await rewardTxns('u')
    expect(txn).toMatchObject({
      amount: 100,
      from_type: 'BANK',
      to_type: 'USER',
      token: 'M$',
    })
    expect(txn.data.data).toMatchObject({
      trophyId: 'starter-trades',
      milestoneIds: ['first-trade', 'hat-trick'],
      baseAmount: 100,
      multiplier: 1,
    })
    expect(await rewardRows('u')).toEqual([
      { milestone_id: 'first-trade', txn_id: txn.id },
      { milestone_id: 'hat-trick', txn_id: txn.id },
    ])
    expect(broadcastUserUpdates).toHaveBeenCalledTimes(1)
    const paidRefs = [
      { trophyId: 'starter-trades', milestoneId: 'first-trade' },
      { trophyId: 'starter-trades', milestoneId: 'hat-trick' },
    ]
    expect(first.rewarded).toEqual(expect.arrayContaining(paidRefs))
    expect((await trophiesOf('u')).rewarded).toEqual(
      expect.arrayContaining(paidRefs)
    )
    // What each milestone paid goes to the owner only, for the cards.
    const fifty = { mana: 50, freezes: 0, membership: [] }
    expect((await trophiesOf('u', 'u')).paidPrizes).toEqual(
      expect.arrayContaining(paidRefs.map((r) => ({ ...r, prize: fifty })))
    )
    expect((await trophiesOf('u')).paidPrizes).toEqual([])

    // Claiming again records and pays nothing.
    const again = await claim('u', 'starter-trades', 'hat-trick')
    expect(again.newlyClaimed).toEqual([])
    expect(again.rewardAmount).toBe(0)
    expect(await balance('u')).toEqual({ balance: 100, total_deposits: 100 })
    expect(await rewardTxns('u')).toHaveLength(1)
  })

  it('pays only the newly reached milestones when a higher one follows', async () => {
    await addUser('u')
    await bet('u', 'm1', 10, 0)
    expect(
      (await claim('u', 'starter-trades', 'first-trade')).rewardAmount
    ).toBe(50)
    await bet('u', 'm2', 10, 0)
    await bet('u', 'm3', 10, 0)
    expect((await claim('u', 'starter-trades', 'hat-trick')).rewardAmount).toBe(
      50
    )
    expect((await balance('u')).balance).toBe(100)
    expect(await rewardTxns('u')).toHaveLength(2)
  })

  it('refuses a milestone not reached yet and pays nothing', async () => {
    await addUser('u')
    await bet('u', 'm1', 10, 0)
    await expect(
      claim('u', 'starter-trades', 'getting-going')
    ).rejects.toMatchObject({ code: 403 })
    await expect(claim('u', 'starter-membership', 'member')).rejects.toThrow(
      /needs 1 month$/
    )
    expect(await rewardTxns('u')).toHaveLength(0)
    expect(await claimRows('u')).toHaveLength(0)
  })

  it("refuses a claim for another account's profile", async () => {
    await addUser('u')
    await addUser('other')
    await bet('u', 'm1', 10, 0)
    await expect(
      claim('u', 'starter-trades', 'first-trade', 'other')
    ).rejects.toMatchObject({ code: 403 })
    expect(await claimRows('u')).toHaveLength(0)
    expect(await claimRows('other')).toHaveLength(0)
    expect(await rewardTxns('u')).toHaveLength(0)
  })

  it('gates starter and held ladders only while a pre-launch account awaits processing', async () => {
    await addUser('old', {
      createdTime: START - 1,
      data: { streakFreezesUsed: 1 },
    })
    for (const trophyId of [
      'starter-trades',
      ...trophies.PRELAUNCH_HELD_LADDER_IDS,
    ]) {
      const first = trophies.getTrophyDefinition(trophyId)!.milestones[0]
      await expect(claim('old', trophyId, first.id)).rejects.toMatchObject({
        code: 409,
        message: expect.stringContaining('being set up'),
      })
    }
    expect(await claimRows('old')).toEqual([])
    expect(await rewardRows('old')).toEqual([])
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    expect(
      (await claim('old', 'streak-saves', 'close-call')).prize.freezes
    ).toBe(1)
  })

  it('leaves a flagged account unpaid, and pays it once unflagged', async () => {
    await addUser('flagged', {
      data: { bonusEligibility: 'requires_verification' },
    })
    await bet('flagged', 'm1', 10, 0)
    const result = await claim('flagged', 'starter-trades', 'first-trade')
    expect(result.newlyClaimed).toHaveLength(1)
    expect(result.rewardAmount).toBe(0)
    expect(await rewardTxns('flagged')).toHaveLength(0)
    expect(await rewardRows('flagged')).toEqual([])

    await rows(
      `update users set data = '{"bonusEligibility": "verified"}' where id = 'flagged'`
    )
    const later = await claim('flagged', 'starter-trades', 'first-trade')
    expect(later.newlyClaimed).toEqual([])
    expect(later.rewardAmount).toBe(50)
    expect(await rewardTxns('flagged')).toHaveLength(1)
  })

  it('pays nothing to a bot account', async () => {
    await addUser('bot')
    await rows(`update users set is_bot = true where id = 'bot'`)
    await bet('bot', 'm1', 10, 0)
    const result = await claim('bot', 'starter-trades', 'first-trade')
    expect(result.rewardAmount).toBe(0)
    expect(await rewardTxns('bot')).toHaveLength(0)
  })

  it('re-checks bans and deletion under the lock', async () => {
    await addUser('banned')
    await bet('banned', 'm1', 10, 0)
    await rows(
      `insert into user_bans (user_id, ban_type) values ('banned', 'trading')`
    )
    await expect(
      claim('banned', 'starter-trades', 'first-trade')
    ).rejects.toMatchObject({ code: 403 })
    expect(await claimRows('banned')).toHaveLength(0)

    await addUser('deleted', { data: { userDeleted: true } })
    await bet('deleted', 'm1', 10, 0)
    await expect(
      claim('deleted', 'starter-trades', 'first-trade')
    ).rejects.toMatchObject({ code: 403 })
    expect(await rewardTxns('deleted')).toHaveLength(0)
  })

  it('ignores a ban that has ended or expired', async () => {
    await addUser('u')
    await bet('u', 'm1', 10, 0)
    await rows(
      `insert into user_bans (user_id, ban_type, ended_at) values ('u', 'trading', now())`
    )
    await rows(
      `insert into user_bans (user_id, ban_type, end_time) values ('u', 'posting', now() - interval '1 day')`
    )
    expect(
      (await claim('u', 'starter-trades', 'first-trade')).rewardAmount
    ).toBe(50)
  })

  it.each([
    ['basic', 'eligible'],
    ['premium', 'eligible'],
  ] as const)(
    'pays a %s member M50 once for First Trade (%s)',
    async (tier, bonusEligibility) => {
      await addUser('member', { data: { bonusEligibility } })
      await rows(
        `insert into user_entitlements (user_id, entitlement_id, expires_time, auto_renew)
       values ('member', $1, now() + interval '10 days', true)`,
        [`supporter-${tier}`]
      )
      await bet('member', 'm1', 10, 0)
      const firstTrade = () => claim('member', 'starter-trades', 'first-trade')
      expect((await firstTrade()).rewardAmount).toBe(50)
      expect((await firstTrade()).rewardAmount).toBe(0)
      expect((await balance('member')).balance).toBe(50)
      expect(await rewardTxns('member')).toMatchObject([
        {
          amount: 50,
          data: {
            data: { baseAmount: 50, effectiveTier: tier, multiplier: 1 },
          },
        },
      ])
    }
  )

  // Tod, 29 Nov: a flagged or bonus-blocked account claims, but its prize
  // waits until its standing clears, even while it pays for a membership.
  it.each([
    ['ineligible', null],
    ['requires_verification', null],
    ['requires_verification', 'premium'],
  ] as const)(
    'holds the First Trade prize of a %s account (membership: %s) until it clears',
    async (bonusEligibility, tier) => {
      await addUser('held', { data: { bonusEligibility } })
      if (tier)
        await rows(
          `insert into user_entitlements (user_id, entitlement_id, expires_time, auto_renew)
           values ('held', $1, now() + interval '10 days', true)`,
          [`supporter-${tier}`]
        )
      await bet('held', 'm1', 10, 0)
      const firstTrade = () => claim('held', 'starter-trades', 'first-trade')
      const held = await firstTrade()
      expect(held.newlyClaimed.map((c) => c.milestoneId)).toEqual([
        'first-trade',
      ])
      expect(held.rewardAmount).toBe(0)
      expect(await rewardRows('held')).toEqual([])
      expect(await rewardTxns('held')).toEqual([])

      await rows(
        `update users set data = data - 'bonusEligibility' where id = 'held'`
      )
      expect((await firstTrade()).rewardAmount).toBe(50)
      expect((await balance('held')).balance).toBe(50)
    }
  )

  it('rolls back the claim when the payout fails', async () => {
    await addUser('u')
    await bet('u', 'm1', 10, 0)
    // Make the payout fail inside the transaction.
    await rows(
      `alter table txns add constraint no_rewards check (category <> 'TROPHY_REWARD')`
    )
    try {
      await expect(
        claim('u', 'starter-trades', 'first-trade')
      ).rejects.toThrow()
      expect(await claimRows('u')).toHaveLength(0)
      expect(await rewardRows('u')).toEqual([])
      expect((await balance('u')).balance).toBe(0)
    } finally {
      await rows(`alter table txns drop constraint no_rewards`)
    }
    // With the payout working again, the claim pays as usual.
    expect(
      (await claim('u', 'starter-trades', 'first-trade')).rewardAmount
    ).toBe(50)
  })
})

describe('Newcomer rewards', () => {
  beforeEach(() => {
    jest
      .mocked(loadUserAchievements)
      .mockResolvedValue({ accountAgeYears: 2 } as never)
  })

  it.each([false, true])(
    'pays M50 once for Newcomer (member %s)',
    async (member) => {
      await addUser('u')
      if (member) {
        await rows(
          `insert into user_entitlements (user_id, entitlement_id) values ('u', 'supporter-basic')`
        )
      }
      const paid = await claim('u', 'account-age', 'newcomer')
      expect(paid.rewardAmount).toBe(50)
      expect(paid.prize).toEqual({ mana: 50, freezes: 0, membership: [] })
      expect(paid.rewarded).toEqual([
        { trophyId: 'account-age', milestoneId: 'newcomer' },
      ])
      expect((await trophiesOf('u')).rewarded).toEqual(paid.rewarded)
      const again = await claim('u', 'account-age', 'newcomer')
      expect(again.newlyClaimed).toEqual([])
      expect(again.rewardAmount).toBe(0)
      expect(await rewardRows('u')).toHaveLength(1)
      expect(await rewardTxns('u')).toHaveLength(1)
      expect((await balance('u')).balance).toBe(50)
    }
  )

  it('collects an unpaid Newcomer reward once through a higher Account Age claim', async () => {
    await addUser('flagged', {
      data: { bonusEligibility: 'requires_verification' },
    })
    const unpaid = await claim('flagged', 'account-age', 'newcomer')
    expect(unpaid.newlyClaimed.map((c) => c.milestoneId)).toEqual(['newcomer'])
    expect(unpaid.rewardAmount).toBe(0)
    expect(await rewardRows('flagged')).toEqual([])
    expect(await rewardTxns('flagged')).toHaveLength(0)

    await rows(
      `update users set data = '{"bonusEligibility": "verified"}' where id = 'flagged'`
    )
    const paid = await claim('flagged', 'account-age', 'established')
    expect(paid.newlyClaimed.map((c) => c.milestoneId)).toEqual([
      'settling-in',
      'committed',
      'half-year',
      'established',
    ])
    // Newcomer's M50. The rest of Account Age pays freezes and Plus days.
    expect(paid.rewardAmount).toBe(50)
    expect(paid.prize.freezes).toBe(4)

    const retry = await claim('flagged', 'account-age', 'newcomer')
    expect(retry.rewardAmount).toBe(0)
    expect(retry.prize).toEqual({ mana: 0, freezes: 0, membership: [] })
    const txns = await rewardTxns('flagged')
    expect(txns).toHaveLength(1)
    expect(txns[0].amount).toBe(50)
    expect(await rewardRows('flagged')).toEqual([
      { milestone_id: 'committed', txn_id: null },
      { milestone_id: 'established', txn_id: null },
      { milestone_id: 'half-year', txn_id: null },
      { milestone_id: 'newcomer', txn_id: txns[0].id },
      { milestone_id: 'settling-in', txn_id: null },
    ])
    expect(await balance('flagged')).toEqual({
      balance: 50,
      total_deposits: 50,
    })
    expect(await freezesOf('flagged')).toBe(4)
  })

  // Tod, 4 Dec: an older account holds the Account Age milestones it reached
  // before launch, unclaimed and unpaid. Later anniversaries pay as usual.
  it('pays an older account nothing for Newcomer, and records nothing', async () => {
    await addUser('old', { createdTime: START - 1 })
    for (const viewer of [undefined, 'old']) {
      const profile = await trophiesOf('old', viewer)
      expect(profile.claims).toEqual([
        {
          trophyId: 'account-age',
          milestoneId: 'newcomer',
          claimedTime: START - 1,
        },
      ])
      expect(profile.rewarded).toEqual([])
    }
    const result = await claim('old', 'account-age', 'newcomer')
    expect(result.newlyClaimed).toEqual([])
    expect(result.claims.map((c) => c.milestoneId)).toEqual(['newcomer'])
    expect(result.prize).toEqual({ mana: 0, freezes: 0, membership: [] })
    expect(await claimRows('old')).toEqual([])
    expect(await rewardRows('old')).toEqual([])
  })

  it('pays an older account for anniversaries after launch only', async () => {
    // Newcomer and Settling In fall before launch; Committed after it.
    await addUser('old', { createdTime: START - 40 * DAY })
    const result = await claim('old', 'account-age', 'committed')
    // It already held the two below, so only Committed is new to it.
    expect(result.newlyClaimed.map((c) => c.milestoneId)).toEqual(['committed'])
    // Account Age pays a freeze at every tier, and no mana.
    expect(result.prize.mana).toBe(0)
    expect(result.prize.freezes).toBe(1)
    expect(await rewardRows('old')).toEqual([
      { milestone_id: 'committed', txn_id: null },
    ])
    expect(await rewardTxns('old')).toEqual([])
    expect(await freezesOf('old')).toBe(1)
    // The stored claims replace the automatic ones, once each.
    const ids = (await trophiesOf('old')).claims.map((c) => c.milestoneId)
    expect(ids.sort()).toEqual(['committed', 'newcomer', 'settling-in'])
    // Collecting again pays nothing more.
    expect((await claim('old', 'account-age', 'committed')).prize).toEqual({
      mana: 0,
      freezes: 0,
      membership: [],
    })
    expect(await freezesOf('old')).toBe(1)
  })

  it('claims a held milestone without its stat', async () => {
    jest.mocked(loadUserAchievements).mockResolvedValue({} as never)
    await addUser('old', { createdTime: START - 40 * DAY })
    const result = await claim('old', 'account-age', 'settling-in')
    expect(result.newlyClaimed).toEqual([])
    expect(result.prize).toEqual({ mana: 0, freezes: 0, membership: [] })
    expect(await claimRows('old')).toEqual([])
  })

  it('unclaims only what came after launch, keeping held Account Age and its pin', async () => {
    await addUser('old', { createdTime: START - 40 * DAY })
    await claim('old', 'account-age', 'committed')
    await rows(
      `insert into user_showcase (user_id, pins) values ('old', array['trophy-account-age'])`
    )
    const { claims } = await unclaim(
      ENV_CONFIG.adminIds[0],
      'old',
      'account-age'
    )
    expect(claims.map((c) => c.milestoneId).sort()).toEqual([
      'newcomer',
      'settling-in',
    ])
    expect(await claimRows('old')).toEqual([])
    expect(
      (await rows(`select pins from user_showcase where user_id = 'old'`))[0]
        .pins
    ).toEqual(['trophy-account-age'])
    // The receipt stays, so claiming again pays nothing.
    expect((await claim('old', 'account-age', 'committed')).prize.freezes).toBe(
      0
    )
  })

  it('records Newcomer without payment for a starter bot', async () => {
    await addUser('bot')
    await rows(`update users set is_bot = true where id = 'bot'`)
    const result = await claim('bot', 'account-age', 'newcomer')
    expect(result.newlyClaimed).toHaveLength(1)
    expect(result.rewardAmount).toBe(0)
    expect(await rewardRows('bot')).toEqual([])
    expect(await rewardTxns('bot')).toEqual([])
  })
})

describe('other trophies', () => {
  it('refuses Networker for a legacy self-referral with ten trades', async () => {
    await addUser('u', { data: { referredByUserId: 'u' } })
    await rows("insert into user_stats values ('u', 10)")
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    await expect(claim('u', 'referrals', 'networker')).rejects.toMatchObject({
      code: 403,
    })
  })

  it('claims Close Call once a streak freeze has saved the streak', async () => {
    await addUser('u', { createdTime: START - 1 })
    expect((await loadLive('u')).streakFreezesUsed).toBe(0)
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    await expect(
      claim('u', 'streak-saves', 'close-call')
    ).rejects.toMatchObject({ code: 403 })

    await rows(
      `update users set data = data || '{"streakFreezesUsed": 2}' where id = 'u'`
    )
    expect((await loadLive('u')).streakFreezesUsed).toBe(2)
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    const { newlyClaimed } = await claim('u', 'streak-saves', 'close-call')
    expect(newlyClaimed.map((c) => c.milestoneId)).toEqual(['close-call'])
  })

  it('claims Charity Giveaways from mana spent on entries across giveaways', async () => {
    await addUser('u', { createdTime: START - 1 })
    // A string keeps the exact numeric: a JavaScript number would round it.
    const buy = (giveawayNum: number, manaSpent: number | string) =>
      rows(
        `insert into charity_giveaway_tickets (giveaway_num, charity_id, user_id, num_tickets, mana_spent)
         values ($1, 'c', 'u', 1, $2)`,
        [giveawayNum, manaSpent]
      )
    await buy(1, 600)
    await buy(2, 399.5)
    expect((await loadLive('u')).charityGiveawayMana).toBe(999)
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    await expect(
      claim('u', 'charity-giveaways', 'big-heart')
    ).rejects.toMatchObject({ code: 403 })

    await buy(2, 0.5)
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    const result = await claim('u', 'charity-giveaways', 'big-heart')
    // Entry Holder's M100 and freeze, then teal to indigo by colour: two more
    // freezes, M50 and three days of Plus.
    expect(result.newlyClaimed.map((c) => c.milestoneId)).toEqual([
      'entry-holder',
      'good-cause',
      'giving-back',
      'big-heart',
    ])
    expect(result.rewardAmount).toBe(150)
    expect(await freezesOf('u')).toBe(3)

    // Just short of Saint in exact numeric, which a float would round up to
    // 100,000: the claim and the nightly rank both see 99,999.
    await buy(3, '98999.999999999999')
    expect((await loadLive('u')).charityGiveawayMana).toBe(99_999)
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    await expect(
      claim('u', 'charity-giveaways', 'saint')
    ).rejects.toMatchObject({ code: 403 })
    // Ranked at that whole-mana score, as a Guardian Angel.
    await updateTrophyRanks()
    expect((await trophiesOf('u')).ranks).toEqual([
      { trophyId: 'charity-giveaways', rank: 1, value: 99_999 },
    ])
  })

  it('claims Best Season from finished seasons only, paying membership days', async () => {
    await addUser('u', { createdTime: START - 1 })
    await backfillStarterTrophies(pg(), 'u', pg(), true)
    // Season 11 is finished; season 12 is still running and doesn't count.
    // A NaN in a finished season doesn't hide the real best.
    await rows(`insert into leagues_season_end_times values (10, 'complete')
      on conflict do nothing`)
    await rows(
      `insert into leagues (season, division, cohort, user_id, mana_earned) values
        (10, 2, 'c1', 'u', 'NaN'), (11, 2, 'c1', 'u', 999.9), (12, 3, 'c1', 'u', 50000)`
    )
    expect((await loadLive('u')).bestSeasonEarnings).toBe(999)
    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    await expect(claim('u', 'best-season', 'good-month')).rejects.toMatchObject(
      { code: 403 }
    )

    jest.mocked(loadUserAchievements).mockImplementationOnce(loadLive)
    const result = await claim('u', 'best-season', 'solid-season')
    expect(result.newlyClaimed.map((c) => c.milestoneId)).toEqual([
      'payday',
      'solid-season',
    ])
    // Membership days only: a day of Plus for each.
    expect(result.prize.mana).toBe(0)
    expect(result.prize.freezes).toBe(0)
    expect(result.prize.membership.map((m) => m.tier)).toEqual(
      result.prize.membership.map(() => 'basic')
    )
    expect(result.prize.membership.reduce((sum, m) => sum + m.days, 0)).toBe(2)
    // No freezes paid: the account still has none set.
    expect(await freezesOf('u')).toBeNull()

    await updateTrophyRanks()
    expect((await trophiesOf('u')).ranks).toContainEqual({
      trophyId: 'best-season',
      rank: 1,
      value: 999,
    })
  })

  it('crosses Account Age thresholds on the UTC calendar anniversary', async () => {
    await addUser('u')
    // now() is fixed within a transaction. PostgreSQL interval addition
    // supplies the expected boundary, including for short months and leap days.
    await client.tx(async () => {
      for (const months of [1, 3, 6, 12, 18, 24, 36, 48, 60]) {
        for (const offset of [-1, 0, 1]) {
          const [signup] = await rows(
            `update users set created_time = (now() at time zone 'UTC'
               - make_interval(months => $1) + $2 * interval '1 millisecond') at time zone 'UTC'
             where id = 'u'
             returning (created_time at time zone 'UTC') + make_interval(months => $1)
               <= (now() at time zone 'UTC') as reached`,
            [months, offset]
          )
          const { accountAgeYears } = await loadLive('u')
          expect(accountAgeYears >= months / 12).toBe(signup.reached)
        }
      }
    })
  })

  it('refuses a Net Worth claim backed only by a stored peak', async () => {
    await addUser('u')
    await rows("insert into user_net_worth_peaks values ('u', 20000, now())")
    await expect(claim('u', 'net-worth', 'goldfish')).rejects.toMatchObject({
      code: 403,
    })
    expect(await claimRows('u')).toEqual([])
  })

  it('checks the latest snapshot on every claim and pays the Net Worth prize only once', async () => {
    await addUser('u')
    await rows(
      "insert into user_portfolio_history_latest (user_id, balance, investment_value) values ('u', 2499, 1)"
    )
    const first = await claim('u', 'net-worth', 'minnow')
    expect(first.newlyClaimed.map((c) => c.milestoneId)).toEqual(['minnow'])
    // Minnow is green: one streak freeze.
    expect(first.prize).toEqual({ mana: 0, freezes: 1, membership: [] })
    expect(await freezesOf('u')).toBe(1)
    await rows(
      "update user_portfolio_history_latest set investment_value = 0 where user_id = 'u'"
    )
    await expect(claim('u', 'net-worth', 'minnow')).rejects.toMatchObject({
      code: 403,
    })
    expect(await trophiesOf('u')).toMatchObject({
      claims: first.claims,
      storedPeakNetWorth: 2500,
    })
    await rows(
      "update user_portfolio_history_latest set investment_value = 1 where user_id = 'u'"
    )
    const retry = await claim('u', 'net-worth', 'minnow')
    expect(retry.newlyClaimed).toEqual([])
    expect(retry.prize).toEqual({ mana: 0, freezes: 0, membership: [] })
    expect(await freezesOf('u')).toBe(1)
    expect(Object.keys(await prizeRows('u', 'net-worth'))).toEqual(['minnow'])
  })

  it('leaves mana other accounts sent in the last 7 days out of Net Worth', async () => {
    await addUser('u')
    await addUser('lender')
    const snapshot = (balance: number, age = '1 minute') =>
      rows(
        `insert into user_portfolio_history_latest (user_id, balance, investment_value, last_calculated)
         values ('u', ${balance}, 0, now() - interval '${age}')
         on conflict (user_id) do update set balance = excluded.balance,
           last_calculated = excluded.last_calculated`
      )
    const send = (
      category: string,
      from: string,
      to: string,
      amount: number,
      age = '1 day',
      token = 'M$'
    ) =>
      rows(`insert into txns (amount, category, from_id, from_type, to_id, to_type, token, created_time)
        values (${amount}, '${category}', '${from}', 'USER', '${to}', 'USER', '${token}',
          now() - interval '${age}')`)
    // Own 2,000, plus 1,000 lent by managram, manalink, bounty award and a
    // cancelled bounty someone else topped up.
    await snapshot(3000)
    await send('MANA_PAYMENT', 'lender', 'u', 400)
    await send('MANALINK', 'lender', 'u', 200)
    await send('BOUNTY_AWARDED', 'bounty-market', 'u', 250)
    await send('BOUNTY_CANCELED', 'bounty-market', 'u', 150)
    // Not left out: an old gift still held, other tokens, self-sends, other categories.
    await send('MANA_PAYMENT', 'lender', 'u', 5000, '8 days')
    await send('MANA_PAYMENT', 'lender', 'u', 5000, '1 day', 'CASH')
    await send('MANA_PAYMENT', 'u', 'u', 5000)
    await send('BETTING_STREAK_BONUS', 'lender', 'u', 5000)
    await expect(claim('u', 'net-worth', 'minnow')).rejects.toMatchObject({
      code: 403,
    })
    expect(await loadLive('u')).toMatchObject({ netWorth: 2000 })

    // Sending the loan back doesn't cancel it, whether or not a snapshot
    // has caught up with the send.
    await send('MANA_PAYMENT', 'u', 'lender', 1000, '1 minute')
    expect(await loadLive('u')).toMatchObject({ netWorth: 2000 })
    await expect(claim('u', 'net-worth', 'minnow')).rejects.toMatchObject({
      code: 403,
    })
    await snapshot(2000)
    expect(await loadLive('u')).toMatchObject({ netWorth: 1000 })
    await expect(claim('u', 'net-worth', 'minnow')).rejects.toMatchObject({
      code: 403,
    })

    // A snapshot over 72 hours old can't pay, even at the tier. It looks back
    // 10 days, so the 8-day-old gift is left out too.
    await snapshot(9000, '73 hours')
    expect(await loadLive('u')).toMatchObject({ netWorth: 3000 })
    await expect(claim('u', 'net-worth', 'minnow')).rejects.toMatchObject({
      code: 409,
    })
    // Fresh again: 7,500 less the 1,000 received this week.
    await snapshot(7500)
    expect(await loadLive('u')).toMatchObject({ netWorth: 6500 })
    const { newlyClaimed } = await claim('u', 'net-worth', 'minnow')
    expect(newlyClaimed.map((c) => c.milestoneId)).toEqual(['minnow'])
  })

  it('counts a received gift only once a snapshot taken 7 days and an hour after it exists', async () => {
    await addUser('u')
    await addUser('lender')
    const snapshot = (age: string) =>
      rows(
        `insert into user_portfolio_history_latest (user_id, balance, investment_value, last_calculated)
         values ('u', 4000, 0, now() - interval '${age}')
         on conflict (user_id) do update set last_calculated = excluded.last_calculated`
      )
    const receive = (amount: number, age: string) =>
      rows(`insert into txns (amount, category, from_id, from_type, to_id, to_type, token, created_time)
        values (${amount}, 'MANA_PAYMENT', 'lender', 'USER', 'u', 'USER', 'M$', now() - interval '${age}')`)
    await receive(3000, '7 days 3 hours')
    await receive(1000, '7 days 31 minutes')
    // Taken 6 days 23 hours after the first gift: both left out.
    await snapshot('4 hours')
    expect(await loadLive('u')).toMatchObject({ netWorth: 0 })
    await expect(claim('u', 'net-worth', 'minnow')).rejects.toMatchObject({
      code: 403,
    })
    // A snapshot stamped in the future counts back from now.
    await snapshot('-2 days')
    expect(await loadLive('u')).toMatchObject({ netWorth: 3000 })
    // The first gift counts; the second, 7 days 30 minutes before the
    // stamp, is inside the extra hour the read can take.
    await snapshot('1 minute')
    expect(await loadLive('u')).toMatchObject({ netWorth: 3000 })
    const { newlyClaimed } = await claim('u', 'net-worth', 'minnow')
    expect(newlyClaimed.map((c) => c.milestoneId)).toEqual(['minnow'])
  })
})

describe('showcase pins', () => {
  const pin = async (uid: string, pins: string[], profileUserId = uid) =>
    (await setShowcasePins(
      { userId: profileUserId, pins },
      { uid } as never,
      {} as never
    )) as APIResponse<'set-showcase-pins'>
  const savedPins = async (userId: string) =>
    (
      await rows(`select pins from user_showcase where user_id = $1`, [userId])
    )[0]?.pins

  it('saves pins of claimed trophies, and refuses others', async () => {
    await addUser('u')
    await bet('u', 'm1', 10, 0)
    await claim('u', 'starter-trades', 'first-trade')
    expect(await pin('u', ['trophy-starter-trades'])).toEqual({
      pins: ['trophy-starter-trades'],
    })
    expect(await savedPins('u')).toEqual(['trophy-starter-trades'])
    await expect(pin('u', ['trophy-starter-days'])).rejects.toMatchObject({
      code: 400,
    })
    expect(await savedPins('u')).toEqual(['trophy-starter-trades'])
  })

  it("returns the current season's league with the pins", async () => {
    await addUser('u')
    await addUser('newcomer')
    await rows(
      `insert into leagues (season, division, cohort, user_id) values
        (11, 4, 'c1', 'u'), (12, 2, 'c2', 'u'), (11, 3, 'c3', 'newcomer')`
    )
    expect((await trophiesOf('u')).league).toEqual({ season: 12, division: 2 })
    // A league last season only: none this season.
    expect((await trophiesOf('newcomer')).league).toBeNull()
    // The season the league was read for, even without one.
    expect((await trophiesOf('newcomer')).season).toBe(12)
  })

  it("refuses pins for another account's profile", async () => {
    await addUser('u')
    await addUser('other')
    await expect(pin('u', [], 'other')).rejects.toMatchObject({ code: 403 })
    expect(await savedPins('other')).toBeUndefined()
    expect(await savedPins('u')).toBeUndefined()
  })
})

describe('admin unclaim', () => {
  const admin = ENV_CONFIG.adminIds[0]

  it('removes the claims and pin, but a paid milestone never pays again', async () => {
    await addUser('u')
    await bet('u', 'm1', 10, 0)
    await claim('u', 'starter-trades', 'first-trade')
    await rows(
      `insert into user_showcase (user_id, pins) values ('u', array['trophy-starter-trades', 'league'])`
    )

    const { claims } = await unclaim(admin, 'u', 'starter-trades')
    expect(claims).toEqual([])
    expect(
      (await rows(`select pins from user_showcase where user_id = 'u'`))[0].pins
    ).toEqual(['league'])

    const again = await claim('u', 'starter-trades', 'first-trade')
    expect(again.newlyClaimed.map((c) => c.milestoneId)).toEqual([
      'first-trade',
    ])
    expect(again.rewardAmount).toBe(0)
    expect(await rewardTxns('u')).toHaveLength(1)
    expect((await balance('u')).balance).toBe(50)
  })
})

describe('nightly trophy ranks', () => {
  const publisherLocks = () =>
    rows(
      `select granted from pg_locks where locktype = 'advisory' and mode = 'ExclusiveLock'
       and objid = hashtext('update-trophy-ranks')::oid`
    )

  it('publishes an empty ranking when an active user has no portfolio snapshot', async () => {
    await addUser('u', { data: { lastBetTime: Date.now() - DAY } })
    await rows("update users set balance = 600000 where id = 'u'")
    expect(await loadLive('u')).toMatchObject({ netWorth: 0, peakNetWorth: 0 })
    expect(await trophiesOf('u')).toMatchObject({
      ranksComputedTime: null,
      storedPeakNetWorth: null,
    })
    await updateTrophyRanks()
    expect(await rows('select * from trophy_ranks')).toEqual([])
    expect(await rows('select * from user_net_worth_peaks')).toEqual([])
    expect(Number.isFinite((await trophiesOf('u')).ranksComputedTime)).toBe(
      true
    )
  })

  it('keeps sale proceeds out of the previous portfolio snapshot', async () => {
    await addUser('seller', { data: { lastBetTime: Date.now() - DAY } })
    await db.exec(`
      update users set balance = 100000 where id = 'seller';
      insert into user_portfolio_history_latest (user_id, balance, investment_value, last_calculated)
        values ('seller', 100000, 300000, now() - interval '71 hours');
      update users set balance = balance + 300000 where id = 'seller';
    `)
    expect(await loadLive('seller')).toMatchObject({
      netWorth: 400000,
      peakNetWorth: 400000,
    })
    await updateTrophyRanks()
    expect(
      await rows('select peak_net_worth from user_net_worth_peaks')
    ).toEqual([{ peak_net_worth: 400000 }])
    // Ranked on the snapshot too, not the balance with the proceeds.
    expect((await trophiesOf('seller')).ranks).toEqual([
      { trophyId: 'net-worth', rank: 1, value: 400000 },
    ])
  })

  it("leaves this week's managrams, manalinks and cancelled bounties out of nightly peaks and ranks", async () => {
    await addUser('u', { data: { lastBetTime: Date.now() - DAY } })
    await addUser('lender')
    await db.exec(`
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        values ('u', 400000, 0);
      insert into txns (amount, category, from_id, from_type, to_id, to_type, token, created_time)
      values
        (100000, 'MANA_PAYMENT', 'lender', 'USER', 'u', 'USER', 'M$', now() - interval '1 day'),
        (20000, 'MANALINK', 'lender', 'USER', 'u', 'USER', 'M$', now() - interval '1 day'),
        (30000, 'BOUNTY_CANCELED', 'm1', 'CONTRACT', 'u', 'USER', 'M$', now() - interval '1 day'),
        (10000, 'BOUNTY_AWARDED', 'm1', 'CONTRACT', 'u', 'USER', 'M$', now() - interval '1 day'),
        (50000, 'MANA_PAYMENT', 'lender', 'USER', 'u', 'USER', 'M$', now() - interval '8 days'),
        (40000, 'MANA_PAYMENT', 'u', 'USER', 'lender', 'USER', 'M$', now() - interval '1 hour');
    `)
    await updateTrophyRanks()
    // 400,000 less 150,000 received this week. Bounty awards are left out of
    // the nightly sum only, and what was sent on is never added back.
    expect(
      await rows(
        "select peak_net_worth from user_net_worth_peaks where user_id = 'u'"
      )
    ).toEqual([{ peak_net_worth: 250000 }])
    expect((await trophiesOf('u')).ranks).toEqual([
      { trophyId: 'net-worth', rank: 1, value: 250000 },
    ])
  })

  it('reports an old snapshot without paying, raising the stored peak or qualifying for a rank', async () => {
    await addUser('stale', { data: { lastBetTime: Date.now() - DAY } })
    await db.exec(`
      insert into user_portfolio_history_latest (user_id, balance, investment_value, last_calculated)
        values ('stale', 400000, 200000, now() - interval '73 hours');
      insert into user_net_worth_peaks values ('stale', 500000, now() - interval '4 days');
    `)
    expect(await loadLive('stale')).toMatchObject({
      netWorth: 600000,
      peakNetWorth: 500000,
    })
    await expect(claim('stale', 'net-worth', 'whale')).rejects.toMatchObject({
      code: 409,
    })
    expect(await claimRows('stale')).toEqual([])
    await updateTrophyRanks()
    expect(
      await rows('select peak_net_worth from user_net_worth_peaks')
    ).toEqual([{ peak_net_worth: 500000 }])
    expect((await trophiesOf('stale')).ranks).toEqual([])
  })

  it('keeps the peak verified by a Whale claim when the snapshot drops before the nightly run', async () => {
    await addUser('whale')
    await rows(`insert into user_portfolio_history_latest (user_id, balance, investment_value)
      values ('whale', 300000, 300000)`)
    const { newlyClaimed } = await claim('whale', 'net-worth', 'whale')
    expect(newlyClaimed.map((c) => c.milestoneId)).toContain('whale')
    await rows(`update user_portfolio_history_latest set investment_value = 20000
      where user_id = 'whale'`)
    expect(await loadLive('whale')).toMatchObject({
      netWorth: 320000,
      peakNetWorth: 600000,
    })
    expect(await trophiesOf('whale')).toMatchObject({
      ranks: [],
      storedPeakNetWorth: 600000,
    })
  })

  it('publishes the sampled rank and preserves a higher claim made before the nightly peak write', async () => {
    await addUser('u', { data: { lastBetTime: Date.now() - DAY + 0.5 } })
    await db.exec(`
      insert into user_net_worth_peaks values ('u', 400000, now());
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        values ('u', 510000, 0);
    `)
    // PGlite has one connection. Interleave the claim after the snapshot
    // closes and before publication begins, with the publisher lock still held.
    const tx = client.tx
    const publication = jest
      .spyOn(client, 'tx')
      .mockImplementationOnce(async (...args) => {
        expect(await publisherLocks()).toEqual([{ granted: true }])
        const result = await tx(...args)
        expect(await publisherLocks()).toEqual([{ granted: true }])
        expect(await trophiesOf('u')).toMatchObject({
          ranks: [],
          ranksComputedTime: null,
          storedPeakNetWorth: 400000,
        })
        await rows(
          "update user_portfolio_history_latest set balance = 600000 where user_id = 'u'"
        )
        await claim('u', 'net-worth', 'whale')
        return result
      })
    try {
      await updateTrophyRanks()
      expect(await trophiesOf('u')).toMatchObject({
        ranks: [{ trophyId: 'net-worth', rank: 1, value: 510000 }],
        ranksComputedTime: expect.any(Number),
        storedPeakNetWorth: 600000,
      })
      expect(await publisherLocks()).toEqual([])
    } finally {
      publication.mockRestore()
    }
  })

  it('rolls back the peak when the snapshot falls short of the claimed tier', async () => {
    await addUser('u')
    await rows(`insert into user_portfolio_history_latest (user_id, balance, investment_value)
      values ('u', 320000, 0)`)
    await expect(claim('u', 'net-worth', 'whale')).rejects.toMatchObject({
      code: 403,
    })
    expect(await rows('select * from user_net_worth_peaks')).toEqual([])
    expect(await claimRows('u')).toEqual([])
  })

  it('uses whole mana for live stats, claims and nightly ranks at the Whale boundary', async () => {
    await addUser('u', { data: { lastBetTime: Date.now() - DAY } })
    // This exact numeric rounds up to 500000 if parsed as a JavaScript number.
    await rows(`insert into user_portfolio_history_latest (user_id, balance, investment_value)
      values ('u', 499999, 0.99999999999)`)
    expect(await loadLive('u')).toMatchObject({
      netWorth: 499999,
      peakNetWorth: 499999,
    })
    await expect(claim('u', 'net-worth', 'whale')).rejects.toMatchObject({
      code: 403,
    })
    await claim('u', 'net-worth', 'orca')
    expect(
      await rows('select peak_net_worth from user_net_worth_peaks')
    ).toEqual([{ peak_net_worth: 499999 }])
    // Ranked as an Orca: whole mana in the nightly score too.
    await updateTrophyRanks()
    expect((await trophiesOf('u')).ranks).toEqual([
      { trophyId: 'net-worth', rank: 1, value: 499999 },
    ])

    await rows(
      `update user_portfolio_history_latest set balance = 500000 where user_id = 'u'`
    )
    await updateTrophyRanks()
    expect((await trophiesOf('u')).ranks).toEqual([
      { trophyId: 'net-worth', rank: 1, value: 500000 },
    ])
    expect(
      await rows('select peak_net_worth from user_net_worth_peaks')
    ).toEqual([{ peak_net_worth: 500000 }])
    await claim('u', 'net-worth', 'whale')
  })

  it('floors a fractional peak for history and refuses a claim without a snapshot', async () => {
    await addUser('u')
    await rows(
      `insert into user_net_worth_peaks values ('u', 499999.99999999999, now())`
    )
    expect((await loadLive('u')).peakNetWorth).toBe(499999)
    expect((await trophiesOf('u')).storedPeakNetWorth).toBe(499999)
    await expect(claim('u', 'net-worth', 'whale')).rejects.toMatchObject({
      code: 403,
    })
  })

  it('counts a recent filled order but excludes both forms of redemption with a stale lastBetTime', async () => {
    for (const id of ['maker', 'redemption', 'auto-redemption'])
      await addUser(id, { data: { lastBetTime: Date.now() - 91 * DAY } })
    await db.exec(`
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        select id, 500000, 0 from users;
      insert into contract_bets (bet_id, user_id, contract_id, amount, created_time, is_filled, is_cancelled, is_redemption, data)
        values ('filled', 'maker', 'm1', 10, now() - interval '7 days', true, false, null, '{}'),
               ('redeem', 'redemption', 'm1', 10, now(), null, null, true, '{}'),
               ('auto', 'auto-redemption', 'm1', 10, now(), null, null, false, '{"isAutoRedemption":true}');
    `)
    await updateTrophyRanks()
    expect((await trophiesOf('maker')).ranks).toEqual([
      { trophyId: 'net-worth', rank: 1, value: 500000 },
    ])
    expect((await trophiesOf('redemption')).ranks).toEqual([])
    expect((await trophiesOf('auto-redemption')).ranks).toEqual([])
  })

  it('counts perpetuals orders placed in the last 90 days with a stale lastBetTime', async () => {
    for (const id of ['recent', 'old', 'future'])
      await addUser(id, { data: { lastBetTime: Date.now() - 91 * DAY } })
    await db.exec(`
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        select id, 500000, 0 from users;
      insert into perp_orders (user_id, created_time) values
        ('recent', now() - interval '89 days'),
        ('old', now() - interval '91 days'),
        ('future', now() + interval '1 day');
    `)
    await updateTrophyRanks()
    expect(
      await rows(
        "select user_id from trophy_ranks where trophy_id = 'net-worth'"
      )
    ).toEqual([{ user_id: 'recent' }])
  })

  it('requires an executable limit order when the last trade was placed over 90 days ago', async () => {
    await db.exec(`
      insert into contracts (id, token, creator_id, mechanism, resolution, close_time, deleted) values
        ('resolved', 'MANA', 'creator', 'cpmm-1', 'YES', null, false),
        ('closed', 'MANA', 'creator', 'cpmm-1', null, now() - interval '1 day', false),
        ('deleted', 'MANA', 'creator', 'cpmm-1', null, null, true),
        ('poll', 'MANA', 'creator', 'none', null, null, false),
        ('multi', 'MANA', 'creator', 'cpmm-multi-1', null, now() + interval '1 day', false);
      insert into answers values ('done', 'multi', 'NO'), ('open', 'multi', null);
      insert into contract_bets
        (bet_id, user_id, contract_id, amount, created_time, is_filled, is_cancelled, answer_id, expires_at)
        select holder, holder, market, 0, now() - interval '91 days', false, false, answer_id, expires_at
        from (values
          ('resolved-market', 'resolved', null, null),
          ('closed-market', 'closed', null, null),
          ('deleted-market', 'deleted', null, null),
          ('poll-market', 'poll', null, null),
          ('paused-token', 'cash1', null, null),
          ('expired', 'm1', null, now() - interval '1 hour'),
          ('resolved-answer', 'multi', 'done', null),
          ('missing-answer', 'multi', 'missing', null),
          ('unfunded', 'm1', null, null),
          ('live-market', 'm1', null, null),
          ('live-answer', 'multi', 'open', now() + interval '1 hour')
        ) orders(holder, market, answer_id, expires_at);
      insert into users (id, balance, data)
        select user_id, case when user_id = 'unfunded' then 0 else 1 end,
          jsonb_build_object('lastBetTime', (extract(epoch from created_time) * 1000)::bigint)
        from contract_bets;
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        select id, 500000, 0 from users;
    `)
    await updateTrophyRanks()
    expect(
      await rows(
        "select user_id from trophy_ranks where trophy_id = 'net-worth' order by user_id"
      )
    ).toEqual([{ user_id: 'live-answer' }, { user_id: 'live-market' }])
  })

  it('rolls back the sampled peaks and ranks together when publication fails', async () => {
    await addUser('u', { data: { lastBetTime: Date.now() - DAY } })
    await db.exec(`
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        values ('u', 510000, 0);
      alter table trophy_rank_state add constraint reject_publication check (false);
    `)
    try {
      await expect(updateTrophyRanks()).rejects.toMatchObject({ code: '23514' })
      expect(await trophiesOf('u')).toMatchObject({
        ranks: [],
        ranksComputedTime: null,
        storedPeakNetWorth: null,
      })
      expect(await publisherLocks()).toEqual([])
    } finally {
      await db.exec(
        'alter table trophy_rank_state drop constraint reject_publication'
      )
    }
  })

  it('retries only the write transaction after a serialization failure or deadlock', async () => {
    const none = client.none
    const codes = ['40001', '40P01']
    const transactions = jest.spyOn(client, 'tx')
    const writes = jest
      .spyOn(client, 'none')
      .mockImplementation(async (sql, params) => {
        if (sql.includes('insert into trophy_rank_state')) {
          expect(await publisherLocks()).toEqual([{ granted: true }])
          const code = codes.shift()
          if (code)
            throw Object.assign(new Error('publication conflict'), { code })
        }
        return none(sql, params)
      })
    try {
      await updateTrophyRanks()
      expect(
        transactions.mock.calls.map(([options]) =>
          (options as { mode: { begin(): string } }).mode.begin()
        )
      ).toEqual([
        'begin isolation level repeatable read read only',
        'begin isolation level read committed read write',
        'begin isolation level read committed read write',
        'begin isolation level read committed read write',
      ])
      expect(
        writes.mock.calls.filter(([sql]) =>
          sql.includes('delete from trophy_ranks')
        )
      ).toHaveLength(3)
      expect(await rows('select id from trophy_rank_state')).toEqual([
        { id: true },
      ])
    } finally {
      writes.mockRestore()
      transactions.mockRestore()
    }
  })

  it('counts Silver and higher divisions in live League levels', async () => {
    await addUser('u')
    for (const [division, level] of [
      [1, 0],
      [2, 1],
      [3, 2],
      [4, 3],
      [5, 4],
      [6, 5],
    ]) {
      await rows(
        "insert into leagues (season, division, cohort, user_id) values ($1, $1, 'c', 'u')",
        [division]
      )
      expect((await loadLive('u')).leagueLevel).toBe(level)
    }
  })

  it('agrees with the live achievement stats for every ranked trophy', async () => {
    await addUser('maker', {
      data: {
        lastBetTime: Date.now() - 91 * DAY,
        currentBettingStreak: 1001,
        creatorTraders: { allTime: 12001 },
      },
    })
    const bannedId = BANNED_TRADING_USER_IDS[0]
    await addUser(bannedId, {
      data: { referredByUserId: 'maker', creatorTraders: { allTime: 15000 } },
    })
    await addUser('liker', { data: { referredByUserId: 'maker' } })
    await addUser('second-liker')
    await addUser('invalid', { data: { lastBetTime: Date.now() - DAY } })
    await db.exec(`
      update users set balance = 1 where id in ('maker', 'liker');
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        values ('maker', 510000, 0), ('liker', 510000, 5000), ('invalid', 'NaN', 0);
      insert into user_net_worth_peaks values ('maker', 2000000, now() - interval '1 day');
      insert into contract_bets (bet_id, user_id, contract_id, amount, created_time, is_filled, is_cancelled)
      values ('open', 'maker', 'm1', 0, now(), false, false),
             ('ordinary', 'liker', 'm1', 10, now() - interval '91 days', null, null),
             ('filled', 'liker', 'm1', 10, now() - interval '91 days', true, false),
             ('cancelled', 'liker', 'm1', 0, now() - interval '91 days', false, true);

      insert into contracts (id, creator_id, token, mechanism, resolution, visibility, unique_bettor_count)
        select 'market-' || i, 'maker', 'MANA', 'cpmm-1', 'YES', 'public',
          case when i <= 250 then 10 else 9 end
        from generate_series(1, 2002) i;
      insert into contracts (id, creator_id, token, mechanism, visibility, unique_bettor_count)
        values ('poll', 'maker', 'MANA', 'none', 'public', 10),
               ('bounty', 'maker', 'MANA', 'none', 'public', 10);
      insert into contracts (id, creator_id, token, mechanism, resolution, visibility, unique_bettor_count, deleted)
        values ('deleted', 'maker', 'MANA', 'cpmm-1', 'YES', 'public', 10, true),
               ('break-even', 'maker', 'MANA', 'cpmm-1', 'YES', 'public', 1, false);
      insert into user_contract_metrics (user_id, contract_id, profit)
        select 'maker', id, case id when 'market-2001' then 'NaN'::numeric
          when 'market-2002' then 'Infinity'::numeric
          when 'break-even' then ((0.1::float8 + 0.2::float8) - 0.3::float8)::numeric
          else 1 end
        from contracts where resolution = 'YES';

      insert into contract_comments
        select 'comment-' || i, 'm1', 'maker', '{}'::jsonb from generate_series(1, 997) i;
      insert into contract_comments values
        ('deleted-comment', 'm1', 'maker', '{"deleted":true}'), ('hidden-comment', 'm1', 'maker', '{"hidden":true}'),
        ('other-market-comment', 'm1', 'other-author', '{}'),
        ('deleted-market-comment', 'deleted', 'maker', '{}'), ('missing-market-comment', 'missing', 'maker', '{}');
      insert into old_posts values ('post');
      insert into old_post_comments
        select 'post-comment-' || i, 'post', 'maker', '{}'::jsonb from generate_series(1, 3) i;
      -- Likes on unlisted markets and posts don't count.
      insert into contracts (id, creator_id, token, mechanism, visibility)
        values ('unlisted-market', 'other-author', 'MANA', 'cpmm-1', 'unlisted');
      insert into contract_comments values ('unlisted-market-comment', 'unlisted-market', 'maker', '{}');
      insert into old_posts values ('unlisted-post', 'unlisted');
      insert into old_post_comments values ('unlisted-post-comment', 'unlisted-post', 'maker', '{}');
      insert into old_post_comments values
        ('hidden-post-comment', 'post', 'maker', '{"hidden":true}'), ('deleted-post-comment', 'post', 'maker', '{"deleted":true}'),
        ('other-post-comment', 'post', 'other-author', '{}'), ('missing-parent-comment', 'missing', 'maker', '{}');
      insert into user_reactions (content_owner_id, content_id, content_type, reaction_type, user_id)
        select 'maker', comment_id, 'comment', 'like', 'liker' from contract_comments
        union all
        select 'maker', comment_id, 'comment', 'like', 'liker' from old_post_comments
        union all
        select 'maker', 'orphan', 'comment', 'like', 'liker';
      insert into contract_comments values ('banned-like', 'm1', 'maker', '{}');
      insert into user_reactions values
        ('maker', 'comment-1', 'comment', 'like', 'second-liker'),
        ('maker', 'banned-like', 'comment', 'like', 'maker');

      -- Eight finished Masters seasons; the best earned M300k. The running
      -- season's bigger number doesn't count for Best Season.
      insert into leagues_season_end_times
        select i, 'complete' from generate_series(1, 8) i on conflict do nothing;
      insert into leagues (season, division, cohort, user_id, mana_earned)
        select i, 6, 'c1', 'maker', case when i = 3 then 300000.7 else 1000 end
        from generate_series(1, 8) i;
      insert into leagues (season, division, cohort, user_id, mana_earned)
        values (12, 6, 'c1', 'maker', 900000);
      -- Two giveaways add up past the top tier; below it, no rank.
      insert into charity_giveaway_tickets (giveaway_num, charity_id, user_id, num_tickets, mana_spent)
        values (1, 'c', 'maker', 10, 60000), (2, 'c', 'maker', 10, 40000.5),
               (2, 'c', 'liker', 10, 99999);
      refresh materialized view mv_ach_txns_achievements;
    `)
    await rows("insert into user_stats values ('liker', 10), ($1, 10)", [
      bannedId,
    ])
    await rows(
      "insert into charity_giveaway_tickets (giveaway_num, charity_id, user_id, num_tickets, mana_spent) values (1, 'c', $1, 10, 500000)",
      [bannedId]
    )
    await rows(
      "insert into user_reactions values ('maker', 'banned-like', 'comment', 'like', $1)",
      [bannedId]
    )
    await updateTrophyRanks()
    const live = await loadLive('maker')
    expect(live).toMatchObject({
      netWorth: 510000,
      peakNetWorth: 2000000,
      longestBettingStreak: 1001,
      creatorTraders: 12001,
      marketsCreatedWithTraders: 250,
      resolvedProfitableMarkets: 2000,
      profitableMarketsCount: 2004,
      likedComments: 1000,
      referredTraders: 1,
      leagueLevel: 13,
      charityGiveawayMana: 100000,
      bestSeasonEarnings: 300000,
    })
    expect((await loadLive('liker')).charityGiveawayMana).toBe(99999)
    const { ranks } = await trophiesOf('maker')
    expect(ranks).toHaveLength(RANKED_TROPHY_DEFINITIONS.length)
    for (const def of RANKED_TROPHY_DEFINITIONS) {
      expect(ranks).toContainEqual({
        trophyId: def.id,
        rank: 1,
        value: getTrophyStatValue(def, live),
      })
    }
    // Below the top tier still ranks: Guardian Angel, second to the maker.
    expect((await trophiesOf('liker')).ranks).toEqual([
      { trophyId: 'charity-giveaways', rank: 2, value: 99999 },
    ])
    expect((await trophiesOf(bannedId)).ranks).toEqual([])
    expect(await loadLive('liker')).toMatchObject({
      netWorth: 515000,
      peakNetWorth: 515000,
    })
    expect((await trophiesOf('invalid')).ranks).toEqual([])
    expect((await loadLive('invalid')).netWorth).toBe(0)
    expect(
      await rows("select * from user_net_worth_peaks where user_id = 'invalid'")
    ).toEqual([])
  })

  it('looks up trading only at or above the 25th recent eligible Net Worth, counting no bots', async () => {
    const recent = { data: { lastBetTime: Date.now() - DAY } }
    const stale = { data: { lastBetTime: Date.now() - 100 * DAY } }
    const snapshot = (id: string, netWorth: number) =>
      rows(
        `insert into user_portfolio_history_latest (user_id, balance, investment_value) values ($1, $2, 0)`,
        [id, netWorth]
      )
    for (let i = 1; i <= 24; i++) {
      await addUser(`r${i}`, recent)
      await snapshot(`r${i}`, 100_000 + i * 1_000)
    }
    await addUser('bot', recent)
    await rows("update users set is_bot = true where id = 'bot'")
    await snapshot('bot', 1_000_000)
    // Active only through a bet: lastBetTime is stale.
    for (const [id, netWorth] of [
      ['late', 100_500],
      ['top', 200_000],
    ] as const) {
      await addUser(id, stale)
      await snapshot(id, netWorth)
      await rows(
        `insert into contract_bets (bet_id, user_id, contract_id, amount, created_time)
         values ($1, $2, 'm1', 10, now() - interval '1 day')`,
        [`${id}-bet`, id]
      )
    }
    const rankOf = async (id: string) =>
      (await trophiesOf(id)).ranks.find((r) => r.trophyId === 'net-worth')?.rank

    // 1,000 richer accounts that haven't traded in 90 days: a cap on the
    // richest candidates would look up only them and miss everyone above.
    await db.exec(`
      insert into users (id, created_time, data)
        select 'idle-' || g, now() - interval '1 year',
          jsonb_build_object('lastBetTime', (extract(epoch from now() - interval '100 days') * 1000)::bigint)
        from generate_series(1, 1000) g;
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        select 'idle-' || g, 300000 + g, 0 from generate_series(1, 1000) g;
    `)

    // 'top' and the 24 recent people rank above 'late', which is 26th.
    await updateTrophyRanks()
    expect(await rankOf('top')).toBe(1)
    expect(await rankOf('bot')).toBeUndefined()
    expect(await rankOf('late')).toBeUndefined()

    // Without 'top', 'late' is 25th. Only 24 eligible people have a recent
    // lastBetTime (the bot doesn't count), so everyone is looked up.
    await rows(
      "delete from user_portfolio_history_latest where user_id = 'top'"
    )
    await updateTrophyRanks()
    expect(await rankOf('late')).toBe(25)

    // A 25th recent person above it: 'late' can't make the top 25.
    await addUser('r25', recent)
    await snapshot('r25', 125_500)
    await updateTrophyRanks()
    expect(await rankOf('late')).toBeUndefined()
    expect(await rankOf('r25')).toBe(1)
  })

  // Tod, 29 Nov: ties share a number and skip the next (1, 1, 3, 3, 5, 6),
  // so there can be two crowns or more than five Megas.
  it('awards current titles for tied ranks without claims or payouts', async () => {
    const recent = { data: { lastBetTime: Date.now() - DAY } }
    const scores = [
      ['p1', 900_000],
      ['p2', 900_000],
      ['p3', 800_000],
      ['p4', 800_000],
      ['p5', 700_000],
      ['p6', 600_000],
    ] as const
    for (const [id, netWorth] of scores) {
      await addUser(id, { createdTime: START - 1, ...recent })
      await rows(
        `insert into user_portfolio_history_latest (user_id, balance, investment_value) values ($1, $2, 0)`,
        [id, netWorth]
      )
    }
    await updateTrophyRanks()
    const ranks: Record<string, number | undefined> = {}
    for (const [id] of scores)
      ranks[id] = (await trophiesOf(id)).ranks.find(
        (r) => r.trophyId === 'net-worth'
      )?.rank
    expect(ranks).toEqual({ p1: 1, p2: 1, p3: 3, p4: 3, p5: 5, p6: 6 })
    // Two crowns, then Mega down to the tie-free fifth place.
    const titles = scores.map(([id, value]) =>
      getHeldTrophyTitles([{ trophyId: 'net-worth', rank: ranks[id]!, value }])
        .map((h) => h.title)
        .join()
    )
    expect(titles).toEqual([
      '#1 Whale',
      '#1 Whale',
      'Mega Whale',
      'Mega Whale',
      'Mega Whale',
      'Super Whale',
    ])
    expect(await rows('select * from user_trophy_milestones')).toEqual([])
    expect(await rows('select * from user_trophy_rewards')).toEqual([])
    expect(await rows('select * from membership_grants')).toEqual([])
    expect(relayMembershipBroadcast).not.toHaveBeenCalled()
  })

  it('replaces held titles each night and keeps net worth peaks', async () => {
    const active = { data: { lastBetTime: Date.now() - DAY } }
    for (const id of ['a', 'b', 'house', 'bot', 'banned'])
      await addUser(id, active)
    await addUser('inactive', { data: { lastBetTime: Date.now() - 91 * DAY } })
    await addUser('deleted', { data: { ...active.data, userDeleted: true } })
    await db.exec(`
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
        select id, 450000, 50000 from users;
      update users set is_bot = true where id = 'bot';
      insert into user_bans (user_id, ban_type) values ('banned', 'trading'), ('a', 'modAlert');
      insert into trophy_rank_exclusions (user_id, reason) values ('house', 'Organisation');
    `)
    await updateTrophyRanks()
    const first = await trophiesOf('a')
    expect(first.ranks).toEqual([
      { trophyId: 'net-worth', value: 500000, rank: 1 },
    ])
    expect(getHeldTrophyTitles(first.ranks)[0].tier).toBe('crown')
    expect(Number.isFinite(first.ranksComputedTime)).toBe(true)
    expect(
      await rows('select user_id, rank from trophy_ranks order by user_id')
    ).toEqual([
      { user_id: 'a', rank: 1 },
      { user_id: 'b', rank: 1 },
    ])
    // Below Whale it still ranks, a place lower.
    await db.exec(
      "update user_portfolio_history_latest set balance = 400000 where user_id = 'a'"
    )
    await updateTrophyRanks()
    const lower = await trophiesOf('a')
    expect(lower.ranks).toEqual([
      { trophyId: 'net-worth', value: 450000, rank: 2 },
    ])
    expect(getHeldTrophyTitles(lower.ranks)[0].tier).toBe('mega')
    // Below the first tier (Minnow) it can't rank at all.
    await db.exec(
      "update user_portfolio_history_latest set balance = 1000, investment_value = 1000 where user_id = 'a'"
    )
    await updateTrophyRanks()
    const next = await trophiesOf('a')
    expect(next.ranks).toEqual([])
    expect(getHeldTrophyTitles(next.ranks)).toEqual([])
    expect(
      await rows(
        "select peak_net_worth from user_net_worth_peaks where user_id = 'a'"
      )
    ).toEqual([{ peak_net_worth: 500000 }])
  })
})

describe('trophy prizes', () => {
  const NOTHING = { mana: 0, freezes: 0, membership: [] }
  // Created before the starter cutoff: an existing account.
  const addOldUser = (id: string, data: object = {}) =>
    addUser(id, { createdTime: START - 1, data })
  const withTrades = (totalTradesCount: number) =>
    jest
      .mocked(loadUserAchievements)
      .mockResolvedValue({ totalTradesCount, accountAgeYears: 0 } as never)
  const setEligibility = (uid: string, bonusEligibility: string) =>
    rows(
      `update users set data = data || jsonb_build_object('bonusEligibility', $2::text) where id = $1`,
      [uid, bonusEligibility]
    )
  // Trades Placed, up to Enthusiast: green and teal pay a freeze each, blue a
  // freeze and a day of Plus, indigo M50 and two days of Plus.
  const enthusiast = (uid: string) => claim(uid, 'total-trades', 'enthusiast')
  const allFour = ['rookie', 'dabbler', 'regular', 'enthusiast'].map(
    (milestoneId) => ({ trophyId: 'total-trades', milestoneId })
  )

  beforeEach(() => {
    withTrades(250)
  })

  it('can read a granted legacy reward without blocking a current milestone', async () => {
    await addOldUser('old')
    await db.exec(`
      insert into user_trophy_rewards
        (user_id, trophy_id, milestone_id, mana, freezes, membership_tier, membership_days,
         membership_status, membership_outcome, membership_granted_ms, membership_settled_time)
      values ('old', 'net-worth', 'legacy:retired', 0, 0, 'plus', 14,
              'granted', 'started', 14 * 86400000, now());
      insert into user_portfolio_history_latest (user_id, balance, investment_value)
      values ('old', 2500, 0);
    `)
    const profile = await trophiesOf('old', 'old')
    expect(profile.ranks).toEqual([])
    expect(profile.paidPrizes).not.toContainEqual(
      expect.objectContaining({ milestoneId: 'minnow' })
    )
    expect((await claim('old', 'net-worth', 'minnow')).prize.freezes).toBe(1)
    expect(await grantRows('old')).toEqual([])
  })

  it('reuses claim stats from the last minute only when they reach the milestone', async () => {
    const rookie = trophies.TROPHY_DEFINITIONS.find(
      (d) => d.id === 'total-trades'
    )!.milestones[0].threshold
    await addOldUser('old')
    await claim('old', 'total-trades', 'rookie')
    await claim('old', 'total-trades', 'dabbler')
    expect(loadUserAchievements).toHaveBeenCalledTimes(1)

    await addOldUser('low')
    withTrades(rookie)
    await claim('low', 'total-trades', 'rookie')
    withTrades(250)
    const result = await enthusiast('low')
    expect(result.newlyClaimed.map((c) => c.milestoneId)).toEqual([
      'dabbler',
      'regular',
      'enthusiast',
    ])
    expect(loadUserAchievements).toHaveBeenCalledTimes(3)
  })

  it('pays an existing account mana, freezes and membership days, once', async () => {
    await addOldUser('old')
    const result = await enthusiast('old')
    expect(result.newlyClaimed.map((c) => c.milestoneId)).toEqual(
      allFour.map((r) => r.milestoneId)
    )
    expect(result.rewardAmount).toBe(50)
    // The two-day grant goes first and starts; the other waits behind it.
    expect(result.prize).toEqual({
      mana: 50,
      freezes: 3,
      membership: [
        {
          tier: 'basic',
          days: 1,
          grantedDays: 1,
          outcome: 'banked',
          benefit: expect.objectContaining({ kind: 'free' }),
        },
        {
          tier: 'basic',
          days: 2,
          grantedDays: 2,
          outcome: 'started',
          benefit: expect.objectContaining({ kind: 'free' }),
        },
      ],
    })
    expect(await balance('old')).toEqual({ balance: 50, total_deposits: 50 })
    expect(await freezesOf('old')).toBe(3)

    const [txn] = await rewardTxns('old')
    expect(txn).toMatchObject({ amount: 50, from_type: 'BANK', token: 'M$' })
    expect(txn.data.data).toEqual({
      trophyId: 'total-trades',
      milestoneIds: ['enthusiast'],
      baseAmount: 50,
      effectiveTier: 'free',
      multiplier: 1,
      freezes: 3,
      membership: [
        { milestoneId: 'regular', tier: 'basic', days: 1 },
        { milestoneId: 'enthusiast', tier: 'basic', days: 2 },
      ],
    })
    const none = { m_tier: null, days: null, status: 'none', outcome: null }
    expect(await prizeRows('old', 'total-trades')).toEqual({
      rookie: { mana: 0, freezes: 1, tier: 'free', ...none, granted_ms: null },
      dabbler: { mana: 0, freezes: 1, tier: 'free', ...none, granted_ms: null },
      regular: {
        mana: 0,
        freezes: 1,
        tier: 'free',
        m_tier: 'basic',
        days: 1,
        status: 'granted',
        outcome: 'banked',
        granted_ms: DAY,
      },
      enthusiast: {
        mana: 50,
        freezes: 0,
        tier: 'free',
        m_tier: 'basic',
        days: 2,
        status: 'granted',
        outcome: 'started',
        granted_ms: 2 * DAY,
      },
    })
    expect(await rewardRows('old')).toEqual([
      { milestone_id: 'dabbler', txn_id: null },
      { milestone_id: 'enthusiast', txn_id: txn.id },
      { milestone_id: 'regular', txn_id: null },
      { milestone_id: 'rookie', txn_id: null },
    ])
    expect(await grantRows('old')).toEqual([
      {
        tier: 'basic',
        duration_ms: 2 * DAY,
        source: 'trophy',
        source_id: 'total-trades/enthusiast',
        status: 'active',
      },
      {
        tier: 'basic',
        duration_ms: DAY,
        source: 'trophy',
        source_id: 'total-trades/regular',
        status: 'banked',
      },
    ])
    // The free days own the supporter row while they run.
    expect(
      await rows(
        `select entitlement_id, metadata->>'membershipGrantId' is not null as free
         from user_entitlements where user_id = 'old'`
      )
    ).toEqual([{ entitlement_id: 'supporter-basic', free: true }])

    // Balance and freezes are announced once the payout has committed.
    expect(broadcastUserUpdates).toHaveBeenCalledTimes(1)
    expect(broadcastUpdatedUser).toHaveBeenCalledWith({
      id: 'old',
      streakForgiveness: 3,
    })
    // Paid milestones are reported for every account, not only new ones.
    expect(result.rewarded).toEqual(expect.arrayContaining(allFour))
    expect(result.rewarded).toHaveLength(4)
    expect((await trophiesOf('old')).rewarded).toEqual(
      expect.arrayContaining(allFour)
    )

    // Claiming again, now as a member on free days, pays nothing more.
    const again = await enthusiast('old')
    expect(again.newlyClaimed).toEqual([])
    expect(again.rewardAmount).toBe(0)
    expect(again.prize).toEqual(NOTHING)
    expect(await balance('old')).toEqual({ balance: 50, total_deposits: 50 })
    expect(await freezesOf('old')).toBe(3)
    expect(await rewardTxns('old')).toHaveLength(1)
    expect(await grantRows('old')).toHaveLength(2)
  })

  it('pays only the milestones above those already paid', async () => {
    await addOldUser('old')
    withTrades(25)
    expect((await claim('old', 'total-trades', 'dabbler')).prize).toEqual({
      mana: 0,
      freezes: 2,
      membership: [],
    })
    withTrades(250)
    expect((await enthusiast('old')).prize).toEqual({
      mana: 50,
      freezes: 1,
      membership: [
        {
          tier: 'basic',
          days: 1,
          grantedDays: 1,
          outcome: 'banked',
          benefit: expect.objectContaining({ kind: 'free' }),
        },
        {
          tier: 'basic',
          days: 2,
          grantedDays: 2,
          outcome: 'started',
          benefit: expect.objectContaining({ kind: 'free' }),
        },
      ],
    })
    expect(await freezesOf('old')).toBe(3)
    expect((await balance('old')).balance).toBe(50)
  })

  // Two tabs claiming at once: the second transaction waits for the user's
  // row, then finds the first one's reward rows and pays only what is left.
  it('pays nothing for a milestone another claim has already recorded', async () => {
    await addOldUser('old')
    await rows(
      `insert into user_trophy_rewards (user_id, trophy_id, milestone_id, mana, freezes)
       values ('old', 'total-trades', 'rookie', 0, 1), ('old', 'total-trades', 'enthusiast', 50, 0)`
    )
    const result = await enthusiast('old')
    expect(result.newlyClaimed).toHaveLength(4)
    expect(result.prize).toEqual({
      mana: 0,
      freezes: 2,
      membership: [
        {
          tier: 'basic',
          days: 1,
          grantedDays: 1,
          outcome: 'started',
          benefit: expect.objectContaining({ kind: 'free' }),
        },
      ],
    })
    expect(await freezesOf('old')).toBe(2)
    expect((await balance('old')).balance).toBe(0)
    expect(await rewardTxns('old')).toEqual([])
    expect(await grantRows('old')).toHaveLength(1)
  })

  it('adds freezes above the limit the shop sells up to', async () => {
    await addOldUser('old', { streakForgiveness: 10 })
    expect((await enthusiast('old')).prize.freezes).toBe(3)
    expect(await freezesOf('old')).toBe(13)
    expect(broadcastUpdatedUser).toHaveBeenCalledWith({
      id: 'old',
      streakForgiveness: 13,
    })
  })

  // Tod, 29 Nov: trophies fill freezes up to 30 held, on every trophy.
  it('fills freezes up to 30 held, lowest milestone first, and never pays the rest', async () => {
    await addOldUser('old', { streakForgiveness: 29 })
    const result = await enthusiast('old')
    expect(result.prize).toMatchObject({ mana: 50, freezes: 1 })
    expect(await freezesOf('old')).toBe(30)
    const recorded = await prizeRows('old', 'total-trades')
    expect(
      ['rookie', 'dabbler', 'regular'].map((id) => recorded[id].freezes)
    ).toEqual([1, 0, 0])
    expect((await rewardTxns('old'))[0].data.data.freezes).toBe(1)

    // Using freezes later doesn't make the trimmed ones payable again.
    await rows(
      `update users set data = data || '{"streakForgiveness": 0}' where id = 'old'`
    )
    await enthusiast('old')
    expect(await freezesOf('old')).toBe(0)
  })

  it('pays no freeze to an account holding more than 30, and takes none away', async () => {
    await addOldUser('stocked', { streakForgiveness: 31 })
    const result = await enthusiast('stocked')
    expect(result.prize).toMatchObject({ mana: 50, freezes: 0 })
    expect(await freezesOf('stocked')).toBe(31)
  })

  it('holds Getting Started freezes to the same limit', async () => {
    await addUser('u', { data: { streakForgiveness: 30 } })
    await rows(
      `insert into private_users (id, data) values ('u', '{"pushToken": "ExponentPushToken[token]"}')`
    )
    const result = await claim('u', 'starter-push', 'stay-in-the-loop')
    expect(result.prize).toMatchObject({ mana: 500, freezes: 0 })
    expect(await freezesOf('u')).toBe(30)
  })

  // Tod, 29 Nov: a bonus block holds the prize like a flag, rather than
  // paying part of it for good.
  it('leaves a bonus-blocked account unpaid, and pays the whole prize once it clears', async () => {
    await addOldUser('blocked', { bonusEligibility: 'ineligible' })
    const unpaid = await enthusiast('blocked')
    expect(unpaid.newlyClaimed).toHaveLength(4)
    expect(unpaid.prize).toEqual(NOTHING)
    expect(unpaid.rewarded).toEqual([])
    expect(await prizeRows('blocked', 'total-trades')).toEqual({})
    expect(await rewardTxns('blocked')).toEqual([])

    await setEligibility('blocked', 'verified')
    const paid = await enthusiast('blocked')
    expect(paid.prize).toMatchObject({ mana: 50, freezes: 3 })
    expect(paid.prize.membership).toHaveLength(2)
    expect((await balance('blocked')).balance).toBe(50)
  })

  it('leaves a flagged account unpaid, and pays the whole prize once it is unflagged', async () => {
    await addOldUser('flagged', { bonusEligibility: 'requires_verification' })
    const unpaid = await enthusiast('flagged')
    expect(unpaid.newlyClaimed).toHaveLength(4)
    expect(unpaid.prize).toEqual(NOTHING)
    expect(unpaid.rewarded).toEqual([])
    expect(await prizeRows('flagged', 'total-trades')).toEqual({})
    expect(await freezesOf('flagged')).toBeNull()
    expect(await grantRows('flagged')).toEqual([])

    await setEligibility('flagged', 'verified')
    const paid = await enthusiast('flagged')
    expect(paid.newlyClaimed).toEqual([])
    expect(paid.prize).toMatchObject({ mana: 50, freezes: 3 })
    expect(paid.prize.membership).toHaveLength(2)
    expect(paid.rewarded).toHaveLength(4)
    expect((await balance('flagged')).balance).toBe(50)
  })

  // Prizes pay free membership days. Those must not lift a flag, or a flagged
  // account holding some would collect in full and keep itself topped up.
  describe('free membership days and standing', () => {
    const gift = (uid: string, tier: 'basic' | 'premium') =>
      membershipGrants.grantMembershipDays(pg(), {
        userId: uid,
        tier,
        durationMs: 5 * DAY,
        source: 'admin',
        sourceId: 'gift',
      })

    it('pay a flagged account holding only free days nothing', async () => {
      await addOldUser('flagged', {
        bonusEligibility: 'requires_verification',
      })
      await gift('flagged', 'basic')
      const result = await enthusiast('flagged')
      expect(result.newlyClaimed).toHaveLength(4)
      expect(result.prize).toEqual(NOTHING)
      expect(await prizeRows('flagged', 'total-trades')).toEqual({})
      expect(await grantRows('flagged')).toHaveLength(1)
      expect((await balance('flagged')).balance).toBe(0)
    })

    it('pay a bonus-blocked account holding only free days nothing', async () => {
      await addOldUser('blocked', { bonusEligibility: 'ineligible' })
      await gift('blocked', 'basic')
      expect((await enthusiast('blocked')).prize).toEqual(NOTHING)
      expect(await rewardTxns('blocked')).toEqual([])
      expect(await grantRows('blocked')).toHaveLength(1)
    })

    // Tod, 29 Nov: unlike other bonuses, a paid membership doesn't lift a
    // flag for trophies.
    it('pay a flagged account nothing while it pays for a membership, and in full once cleared', async () => {
      await addOldUser('member', { bonusEligibility: 'requires_verification' })
      await rows(
        `insert into user_entitlements (user_id, entitlement_id, expires_time)
         values ('member', 'supporter-basic', now() + interval '10 days')`
      )
      expect((await enthusiast('member')).prize).toEqual(NOTHING)
      expect(await prizeRows('member', 'total-trades')).toEqual({})

      await setEligibility('member', 'verified')
      const paid = await enthusiast('member')
      expect(paid.prize).toMatchObject({ mana: 50, freezes: 3 })
      expect((await rewardTxns('member'))[0].data.data).toMatchObject({
        effectiveTier: 'basic',
        multiplier: 1,
      })
    })

    it('pay an unflagged account holding free days in full', async () => {
      await addOldUser('old')
      await gift('old', 'basic')
      expect((await enthusiast('old')).prize).toMatchObject({
        mana: 50,
        freezes: 3,
      })
    })
  })

  it.each([true, false])(
    'matches both converted prize parts and the final expiry with starts enabled = %s',
    async (enabled) => {
      await addOldUser('old')
      await rows(
        `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
         values ('old','supporter-plus',now()+interval '10 days',true)`
      )
      const entitlements = await getUserEntitlements(pg(), 'old')
      const preview = previewMembershipPrize(
        [
          { tier: 'basic', days: 1 },
          { tier: 'basic', days: 2 },
        ],
        {
          entitlements,
          grants: {
            active: null,
            banked: [],
            paid: null,
            startsDisabled: !enabled,
          },
          standing: trophies.getTrophyPrizeStanding('free'),
        },
        Date.now()
      )
      const setEnabled = (value: boolean) =>
        rows(
          "update system_trading_status set status = $1 where token = 'MEMBERSHIP_GRANTS'",
          [value]
        )
      await setEnabled(enabled)
      try {
        const { prize } = await enthusiast('old')
        expect(prize.membership.map((p) => p.benefit)).toEqual(preview)
        expect(preview.map((p) => p.kind)).toEqual(
          enabled ? ['extension', 'extension'] : ['saved', 'saved']
        )
      } finally {
        await setEnabled(true)
      }
    }
  )

  it.each([
    [null, false, 'free', 'started'],
    [null, true, 'free', 'banked'],
    ['basic', false, 'upgrade', 'started'],
    ['basic', true, 'upgrade', 'banked'],
    ['plus', false, 'extension', 'applied'],
    ['plus', true, 'extension', 'applied'],
    ['premium', false, 'extension', 'applied'],
  ] as const)(
    'matches the Pro preview on paid %s with running days %s',
    async (paid, running, kind, outcome) => {
      await addUser('u')
      if (paid)
        await rows(
          `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
       values ('u',$1,now()+interval '10 days',true)`,
          [`supporter-${paid}`]
        )
      if (running)
        await membershipGrants.grantMembershipDays(pg(), {
          userId: 'u',
          tier: 'premium',
          durationMs: DAY,
          source: 'admin',
          sourceId: 'gift',
        })
      const entitlements = await getUserEntitlements(pg(), 'u')
      const [preview] = previewMembershipPrize(
        [{ tier: 'plus', days: 3 }],
        {
          entitlements,
          standing: trophies.getTrophyPrizeStanding('free'),
        },
        Date.now()
      )
      expect(preview.kind).toBe(kind)
      for (let day = 0; day < 25; day++) await bet('u', 'm1', 10, day)
      const { prize } = await claim('u', 'starter-trades', 'in-the-groove')
      expect(prize.membership).toEqual([
        {
          tier: 'plus',
          days: 3,
          grantedDays: 3,
          outcome,
          benefit: preview,
        },
      ])
      const history = (await trophiesOf('u', 'u')).paidPrizes
      const recorded = history.find((r) => r.milestoneId === 'in-the-groove')
      expect(recorded?.prize.membership[0].benefit).toEqual(preview)
      expect((await trophiesOf('u')).paidPrizes).toEqual([])
      if (preview.kind === 'extension') {
        const after = await getUserEntitlements(pg(), 'u')
        expect(
          after.find((row) => !row.metadata?.membershipGrantId)?.expiresTime
        ).toBe(preview.expiresTime)
      }
    }
  )

  it('holds every milestone of a bonus-blocked account, membership days included, until it clears', async () => {
    await addUser('u', { data: { bonusEligibility: 'ineligible' } })
    // 25 market-days: In the Groove, which pays three days of Pro.
    for (let day = 0; day < 25; day++) await bet('u', 'm1', 10, day)
    const first = await claim('u', 'starter-trades', 'in-the-groove')
    expect(first.newlyClaimed.map((c) => c.milestoneId)).toContain(
      'in-the-groove'
    )
    expect(first.prize).toEqual(NOTHING)
    expect(await prizeRows('u', 'starter-trades')).toEqual({})

    await setEligibility('u', 'verified')
    const later = await claim('u', 'starter-trades', 'in-the-groove')
    expect(later.newlyClaimed).toEqual([])
    expect(later.prize.mana).toBe(250) // M50 x3 and M100
    expect(later.prize.membership).toEqual([
      {
        tier: 'plus',
        days: 3,
        grantedDays: 3,
        outcome: 'started',
        benefit: expect.objectContaining({ kind: 'free' }),
      },
    ])
    expect(await grantRows('u')).toEqual([
      {
        tier: 'plus',
        duration_ms: 3 * DAY,
        source: 'trophy',
        source_id: 'starter-trades/in-the-groove',
        status: 'active',
      },
    ])
  })

  it('pays a bot nothing', async () => {
    await addOldUser('bot')
    await rows(`update users set is_bot = true where id = 'bot'`)
    const result = await enthusiast('bot')
    expect(result.newlyClaimed).toHaveLength(4)
    expect(result.prize).toEqual(NOTHING)
    expect(await prizeRows('bot', 'total-trades')).toEqual({})
    expect(await grantRows('bot')).toEqual([])
  })

  // These accounts were banned from trading before user_bans existed and
  // have no ban row.
  it('pays an account on the old trading ban list nothing, like a bot', async () => {
    const banned = BANNED_TRADING_USER_IDS[0]
    await addOldUser(banned)
    expect(await rows(`select 1 from user_bans`)).toEqual([])
    const result = await enthusiast(banned)
    // The claim is still recorded.
    expect(result.newlyClaimed).toHaveLength(4)
    expect(result.prize).toEqual(NOTHING)
    expect(result.rewarded).toEqual([])
    expect(await prizeRows(banned, 'total-trades')).toEqual({})
    expect(await rewardTxns(banned)).toEqual([])
    expect(await balance(banned)).toEqual({ balance: 0, total_deposits: 0 })
    expect(await freezesOf(banned)).toBeNull()
    expect(await grantRows(banned)).toEqual([])
    // Nor on a second try.
    expect((await enthusiast(banned)).prize).toEqual(NOTHING)
  })

  // Someone who claimed before prizes existed sees Collect on the milestone.
  // The stat it was claimed on may have dropped since.
  describe('collecting on a milestone claimed earlier', () => {
    it('pays without checking the stat again', async () => {
      await addOldUser('old', { bonusEligibility: 'requires_verification' })
      // Claimed, and left unpaid.
      expect((await enthusiast('old')).prize).toEqual(NOTHING)
      await setEligibility('old', 'verified')
      // Since then the count has dropped, say with deleted markets.
      withTrades(0)
      const checks = jest.mocked(loadUserAchievements).mock.calls.length

      const paid = await enthusiast('old')
      expect(paid.newlyClaimed).toEqual([])
      expect(paid.prize).toMatchObject({ mana: 50, freezes: 3 })
      expect(paid.prize.membership).toHaveLength(2)
      expect(paid.rewarded).toHaveLength(4)
      expect((await balance('old')).balance).toBe(50)
      expect(jest.mocked(loadUserAchievements).mock.calls).toHaveLength(checks)
      // Once.
      expect((await enthusiast('old')).prize).toEqual(NOTHING)
      expect((await balance('old')).balance).toBe(50)
    })

    it('still checks the stat for a milestone not claimed yet', async () => {
      await addOldUser('old')
      withTrades(25)
      await claim('old', 'total-trades', 'dabbler')
      withTrades(0)
      await expect(
        claim('old', 'total-trades', 'regular')
      ).rejects.toMatchObject({ code: 403 })
      expect(
        (await claimRows('old')).map((c) => c.milestone_id).sort()
      ).toEqual(['dabbler', 'rookie'])
      expect(
        Object.keys(await prizeRows('old', 'total-trades')).sort()
      ).toEqual(['dabbler', 'rookie'])
    })

    it('pays only the claimed milestones at or below it, never an unclaimed one', async () => {
      await addOldUser('old')
      // Claims from before prizes, with a gap where Dabbler joined the ladder.
      await rows(
        `insert into user_trophy_milestones (user_id, trophy_id, milestone_id)
         values ('old', 'total-trades', 'rookie'), ('old', 'total-trades', 'regular'),
           ('old', 'total-trades', 'enthusiast')`
      )
      withTrades(0)
      const result = await claim('old', 'total-trades', 'regular')
      expect(result.newlyClaimed).toEqual([])
      // Rookie's freeze and Regular's freeze and day of Plus. Not Dabbler,
      // which was never claimed, nor Enthusiast, which is above.
      expect(result.prize).toEqual({
        mana: 0,
        freezes: 2,
        membership: [
          {
            tier: 'basic',
            days: 1,
            grantedDays: 1,
            outcome: 'started',
            benefit: expect.objectContaining({ kind: 'free' }),
          },
        ],
      })
      expect(
        Object.keys(await prizeRows('old', 'total-trades')).sort()
      ).toEqual(['regular', 'rookie'])
      expect(
        (await claimRows('old')).map((c) => c.milestone_id).sort()
      ).toEqual(['enthusiast', 'regular', 'rookie'])
      // Dabbler needs a claim of its own, and the stat to back it.
      await expect(
        claim('old', 'total-trades', 'dabbler')
      ).rejects.toMatchObject({ code: 403 })
    })

    it('refuses if the claim was removed while the request was on its way', async () => {
      await addOldUser('old', { bonusEligibility: 'requires_verification' })
      await enthusiast('old')
      await setEligibility('old', 'verified')
      withTrades(0)
      // An admin unclaims between the first read and the user's row lock.
      const real = createSupabaseDirectClient()
      jest.mocked(createSupabaseDirectClient).mockReturnValueOnce({
        ...real,
        tx: async (...args: unknown[]) => {
          await rows(`delete from user_trophy_milestones where user_id = 'old'`)
          return (real.tx as (...a: unknown[]) => Promise<unknown>)(...args)
        },
      } as never)
      await expect(enthusiast('old')).rejects.toMatchObject({ code: 409 })
      expect(await claimRows('old')).toEqual([])
      expect(await prizeRows('old', 'total-trades')).toEqual({})
      expect((await balance('old')).balance).toBe(0)
    })

    it('keeps the current-value check for Net Worth', async () => {
      await addOldUser('old', { bonusEligibility: 'requires_verification' })
      await rows(
        `insert into user_portfolio_history_latest (user_id, balance, investment_value) values ('old', 2500, 0)`
      )
      expect(
        (await claim('old', 'net-worth', 'minnow')).newlyClaimed
      ).toHaveLength(1)
      await setEligibility('old', 'verified')
      await rows(
        `update user_portfolio_history_latest set balance = 2499 where user_id = 'old'`
      )
      await expect(claim('old', 'net-worth', 'minnow')).rejects.toMatchObject({
        code: 403,
      })
      expect(await prizeRows('old', 'net-worth')).toEqual({})
      // Back at the tier, the prize can be collected.
      await rows(
        `update user_portfolio_history_latest set balance = 2500 where user_id = 'old'`
      )
      expect((await claim('old', 'net-worth', 'minnow')).prize).toEqual({
        mana: 0,
        freezes: 1,
        membership: [],
      })
    })
  })

  // Stay in the Loop replaces the push notification bonus older accounts got.
  describe('Stay in the Loop', () => {
    const stayInTheLoop = (uid: string) =>
      claim(uid, 'starter-push', 'stay-in-the-loop')
    const oldPushBonus = (uid: string) =>
      rows(
        `insert into txns (amount, category, from_id, from_type, to_id, to_type, token)
         values (1000, 'PUSH_NOTIFICATION_BONUS', 'BANK', 'BANK', $1, 'USER', 'M$')`,
        [uid]
      )
    const pushOn = (uid: string) =>
      rows(
        `insert into private_users (id, data) values ($1, '{"pushToken": "ExponentPushToken[device]"}')`,
        [uid]
      )

    it('pays M500 and a freeze for turning push on', async () => {
      await addUser('u')
      await pushOn('u')
      expect((await stayInTheLoop('u')).prize).toEqual({
        mana: 500,
        freezes: 1,
        membership: [],
      })
      expect((await balance('u')).balance).toBe(500)
    })

    it('pays the freeze but no mana to an account already paid the old push bonus', async () => {
      await addUser('u')
      await oldPushBonus('u')
      const result = await stayInTheLoop('u')
      expect(result.newlyClaimed).toHaveLength(1)
      expect(result.rewardAmount).toBe(0)
      expect(result.prize).toEqual({ mana: 0, freezes: 1, membership: [] })
      expect(await rewardTxns('u')).toEqual([])
      expect(await balance('u')).toEqual({ balance: 0, total_deposits: 0 })
      expect(await freezesOf('u')).toBe(1)
      // Recorded as paid, so the mana can't be collected later either: not
      // with push on as well, and not on another try.
      expect(await prizeRows('u', 'starter-push')).toMatchObject({
        'stay-in-the-loop': { mana: 0, freezes: 1, status: 'none' },
      })
      await pushOn('u')
      expect((await stayInTheLoop('u')).prize).toEqual(NOTHING)
      expect((await balance('u')).balance).toBe(0)
      expect(await freezesOf('u')).toBe(1)
    })

    it('holds the mana back however late the account collects', async () => {
      // Claimed while flagged, so nothing was paid or recorded.
      await addUser('u', {
        data: { bonusEligibility: 'requires_verification' },
      })
      await oldPushBonus('u')
      expect((await stayInTheLoop('u')).prize).toEqual(NOTHING)
      expect(await prizeRows('u', 'starter-push')).toEqual({})
      await setEligibility('u', 'verified')
      expect((await stayInTheLoop('u')).prize).toEqual({
        mana: 0,
        freezes: 1,
        membership: [],
      })
      expect((await balance('u')).balance).toBe(0)
    })

    it('leaves every other prize of that account alone', async () => {
      await addUser('u')
      await addUser('other')
      await oldPushBonus('u')
      await pushOn('other')
      await bet('u', 'm1', 10, 0)
      expect(
        (await claim('u', 'starter-trades', 'first-trade')).prize.mana
      ).toBe(50)
      // Someone else's old bonus changes nothing for this account.
      expect((await stayInTheLoop('other')).prize.mana).toBe(500)
    })
  })

  it('rolls back the claim, mana and freezes together when the payout fails', async () => {
    await addOldUser('old')
    await rows(
      `alter table users add constraint no_freezes check (coalesce((data->>'streakForgiveness')::int, 0) = 0)`
    )
    try {
      await expect(enthusiast('old')).rejects.toThrow()
      expect(await claimRows('old')).toEqual([])
      expect(await prizeRows('old', 'total-trades')).toEqual({})
      expect(await rewardTxns('old')).toEqual([])
      expect((await balance('old')).balance).toBe(0)
      expect(await grantRows('old')).toEqual([])
      expect(broadcastUserUpdates).not.toHaveBeenCalled()
      expect(broadcastUpdatedUser).not.toHaveBeenCalled()
    } finally {
      await rows(`alter table users drop constraint no_freezes`)
    }
    expect((await enthusiast('old')).prize).toMatchObject({
      mana: 50,
      freezes: 3,
    })
  })

  describe('membership days', () => {
    const regular = (uid: string) => claim(uid, 'total-trades', 'regular')
    const pending = {
      tier: 'basic',
      days: 1,
      grantedDays: 0,
      outcome: 'pending',
    }
    const started = {
      tier: 'basic',
      days: 1,
      grantedDays: 1,
      outcome: 'started',
      benefit: expect.objectContaining({ kind: 'free' }),
    }
    let grantSpy: jest.SpyInstance | undefined
    const failGrantOnce = () =>
      (grantSpy = jest
        .spyOn(membershipGrants, 'runQueuedGrantTransition')
        .mockRejectedValueOnce(new Error('Bet queue full')))
    // Old enough for the sweep, and past any wait a failed pass set.
    const ageRewards = (uid: string) =>
      rows(
        `update user_trophy_rewards set created_time = now() - interval '2 minutes',
           membership_next_attempt_time = now() - interval '1 second'
         where user_id = $1`,
        [uid]
      )
    afterEach(() => {
      grantSpy?.mockRestore()
      grantSpy = undefined
    })

    it('flags unsettled parts in the owner view only until a grant receipt exists', async () => {
      await addOldUser('old')
      failGrantOnce()
      await regular('old')
      const owner = () =>
        pg().tx((tx) => readOwnerGrantView(tx, 'old', Date.now()))
      expect(await owner()).toMatchObject({
        hasPendingRewards: true,
        pendingRewards: [
          { sourceId: 'total-trades/regular', tier: 'basic', days: 1 },
        ],
      })
      await membershipGrants.grantMembershipDays(pg(), {
        userId: 'old',
        tier: 'basic',
        durationMs: DAY,
        source: 'trophy',
        sourceId: 'total-trades/regular',
      })
      expect(await owner()).toMatchObject({
        hasPendingRewards: false,
        pendingRewards: [],
      })
    })

    it('stay pending when the grant fails, and the next claim grants them', async () => {
      await addOldUser('old')
      const grant = failGrantOnce()
      const result = await regular('old')
      // The rest of the prize is paid; only the days wait.
      expect(result.prize).toEqual({
        mana: 0,
        freezes: 3,
        membership: [pending],
      })
      expect(await freezesOf('old')).toBe(3)
      expect((await prizeRows('old', 'total-trades')).regular).toMatchObject({
        m_tier: 'basic',
        days: 1,
        status: 'pending',
        outcome: null,
      })
      expect(await grantRows('old')).toEqual([])
      expect(result.rewarded).toHaveLength(3)

      // Any later claim retries what is pending before it answers, even one
      // of a milestone held automatically, which pays nothing.
      const next = await claim('old', 'account-age', 'newcomer')
      expect(next.prize).toEqual({ mana: 0, freezes: 0, membership: [] })
      expect(grant).toHaveBeenCalledTimes(2)
      expect((await prizeRows('old', 'total-trades')).regular).toMatchObject({
        status: 'granted',
        outcome: 'started',
        granted_ms: DAY,
      })
      expect(await grantRows('old')).toEqual([
        {
          tier: 'basic',
          duration_ms: DAY,
          source: 'trophy',
          source_id: 'total-trades/regular',
          status: 'active',
        },
      ])
      // Nothing is pending now, so nothing more is granted.
      await claim('old', 'account-age', 'newcomer')
      expect(grant).toHaveBeenCalledTimes(2)
    })

    it.each([false, true])(
      'broadcast the membership after a scheduler retry (paid %p)',
      async (paid) => {
        await addOldUser('old')
        const grant = failGrantOnce()
        expect((await regular('old')).prize.membership).toEqual([pending])

        // Too fresh: the request that wrote them may still be granting.
        await settleTrophyPrizes()
        expect(grant).toHaveBeenCalledTimes(1)
        expect((await prizeRows('old', 'total-trades')).regular.status).toBe(
          'pending'
        )

        if (paid)
          await rows(`insert into user_entitlements(user_id, entitlement_id, expires_time)
          values ('old', 'supporter-plus', now() + interval '3 days')`)
        await ageRewards('old')
        await settleTrophyPrizes()
        expect(grant).toHaveBeenCalledTimes(2)
        expect((await prizeRows('old', 'total-trades')).regular).toMatchObject({
          status: 'granted',
          outcome: paid ? 'applied' : 'started',
        })
        expect(await grantRows('old')).toHaveLength(1)
        // The scheduler asks the API to announce the new membership.
        expect(relayMembershipBroadcast).toHaveBeenCalledTimes(1)
        expect(relayMembershipBroadcast).toHaveBeenCalledWith('old')

        await settleTrophyPrizes()
        expect(grant).toHaveBeenCalledTimes(2)
        expect(await grantRows('old')).toHaveLength(1)
      }
    )

    it('recovers an announcement after settlement has already marked the trophy granted', async () => {
      await addOldUser('old')
      failGrantOnce()
      await regular('old')
      await rows(`insert into user_entitlements(user_id, entitlement_id, expires_time)
        values ('old', 'supporter-plus', now() + interval '30 days')`)
      await ageRewards('old')
      const announce = jest
        .spyOn(membershipGrants, 'writeCurrentExpiryNotice')
        .mockRejectedValueOnce(new Error('notice failed'))
      try {
        await settleTrophyPrizes()
        expect(announce).toHaveBeenCalledTimes(1)
        expect((await prizeRows('old', 'total-trades')).regular).toMatchObject({
          status: 'granted',
          outcome: 'applied',
        })
        expect(
          await rows('select * from membership_notice_deliveries')
        ).toEqual([])
        await settleTrophyPrizes()
        await processMembershipGrants()
        expect(
          await rows('select * from membership_notice_deliveries')
        ).toHaveLength(0)
        await rows(
          "update membership_grants set applied_time = now() - interval '11 minutes'"
        )
        await processMembershipGrants()
        await processMembershipGrants()
        expect(
          await rows('select * from membership_notice_deliveries')
        ).toHaveLength(1)
        expect(await grantRows('old')).toHaveLength(1)
      } finally {
        announce.mockRestore()
      }
    })

    it('wait longer after each failed pass, but not when the account claims', async () => {
      await addOldUser('old')
      const grant = (grantSpy = jest
        .spyOn(membershipGrants, 'runQueuedGrantTransition')
        .mockRejectedValue(new Error('Bet queue full')))
      const waits = async () =>
        (
          await rows(
            `select membership_attempts as attempts,
               extract(epoch from membership_next_attempt_time - now()) / 60 as minutes
             from user_trophy_rewards where user_id = 'old' and milestone_id = 'regular'`
          )
        )[0]
      expect((await regular('old')).prize.membership).toEqual([pending])
      expect(await waits()).toMatchObject({ attempts: 1 })
      expect((await waits()).minutes).toBeGreaterThan(1.9)
      expect((await waits()).minutes).toBeLessThanOrEqual(2)

      // A minute old, but put off: the sweep leaves it alone.
      await rows(
        `update user_trophy_rewards set created_time = now() - interval '2 minutes' where user_id = 'old'`
      )
      await settleTrophyPrizes()
      expect(grant).toHaveBeenCalledTimes(1)

      await ageRewards('old')
      await settleTrophyPrizes()
      expect(grant).toHaveBeenCalledTimes(2)
      expect(await waits()).toMatchObject({ attempts: 2 })
      expect((await waits()).minutes).toBeGreaterThan(3.9)
      expect((await waits()).minutes).toBeLessThanOrEqual(4)
      expect(relayMembershipBroadcast).not.toHaveBeenCalled()

      // The account's own claim doesn't wait.
      grant.mockRestore()
      await claim('old', 'account-age', 'newcomer')
      expect((await prizeRows('old', 'total-trades')).regular).toMatchObject({
        status: 'granted',
        outcome: 'started',
      })
      expect(await grantRows('old')).toHaveLength(1)
    })

    // The days can be granted minutes or hours after the prize was judged.
    describe('for an account that can no longer be paid', () => {
      const banFrom = (type: string) => (uid: string) =>
        rows(`insert into user_bans (user_id, ban_type) values ($1, $2)`, [
          uid,
          type,
        ])
      const skippedRow = {
        m_tier: 'basic',
        days: 1,
        status: 'skipped',
        outcome: null,
        granted_ms: null,
      }

      it.each([
        [
          'became a bot',
          (uid: string) =>
            rows(`update users set is_bot = true where id = $1`, [uid]),
          (uid: string) =>
            rows(`update users set is_bot = false where id = $1`, [uid]),
        ],
        [
          'was deleted',
          (uid: string) =>
            rows(
              `update users set data = data || '{"userDeleted": true}' where id = $1`,
              [uid]
            ),
          (uid: string) =>
            rows(`update users set data = data - 'userDeleted' where id = $1`, [
              uid,
            ]),
        ],
        [
          'was banned from trading',
          banFrom('trading'),
          () => rows(`delete from user_bans`),
        ],
        [
          'was banned from posting',
          banFrom('posting'),
          () => rows(`delete from user_bans`),
        ],
      ])(
        'are skipped, not granted, when it %s before they were granted',
        async (_, change, undo) => {
          await addOldUser('old')
          const grant = failGrantOnce()
          expect((await regular('old')).prize.membership).toEqual([pending])
          await change('old')
          await ageRewards('old')
          await settleTrophyPrizes()
          // The grant was asked for, and refused in its own transaction.
          expect(grant).toHaveBeenCalledTimes(2)
          expect(
            (await prizeRows('old', 'total-trades')).regular
          ).toMatchObject(skippedRow)
          expect(await grantRows('old')).toEqual([])
          expect(relayMembershipBroadcast).not.toHaveBeenCalled()

          // Skipped is final, even once the account can be paid again.
          await undo('old')
          await ageRewards('old')
          await settleTrophyPrizes()
          await claim('old', 'account-age', 'newcomer')
          expect(grant).toHaveBeenCalledTimes(2)
          expect(
            (await prizeRows('old', 'total-trades')).regular
          ).toMatchObject(skippedRow)
          expect(await grantRows('old')).toEqual([])
        }
      )

      // Tod, 29 Nov: a flag or a bonus block holds the days, rather than
      // losing them for good.
      it.each([
        ['was flagged', 'requires_verification'],
        ['was bonus-blocked', 'ineligible'],
      ] as const)(
        'wait, not skipped, when it %s before they were granted, and are granted once it clears',
        async (_, eligibility) => {
          await addOldUser('old')
          const grant = failGrantOnce()
          expect((await regular('old')).prize.membership).toEqual([pending])
          await setEligibility('old', eligibility)
          await ageRewards('old')
          await settleTrophyPrizes()
          expect(grant).toHaveBeenCalledTimes(2)
          expect(
            (await prizeRows('old', 'total-trades')).regular
          ).toMatchObject({ status: 'pending' })
          expect(await grantRows('old')).toEqual([])

          await setEligibility('old', 'verified')
          await ageRewards('old')
          await settleTrophyPrizes()
          expect(grant).toHaveBeenCalledTimes(3)
          expect(
            (await prizeRows('old', 'total-trades')).regular
          ).toMatchObject({ status: 'granted', outcome: 'started' })
          expect(await grantRows('old')).toHaveLength(1)
        }
      )

      it('are skipped for an account on the old trading ban list', async () => {
        const banned = BANNED_TRADING_USER_IDS[0]
        await addOldUser(banned)
        // Its claims pay nothing now. A part owed from before must not pay.
        await rows(
          `insert into user_trophy_rewards
             (user_id, trophy_id, milestone_id, mana, freezes,
              membership_tier, membership_days, membership_status)
           values ($1, 'total-trades', 'regular', 0, 1, 'basic', 1, 'pending')`,
          [banned]
        )
        await ageRewards(banned)
        await settleTrophyPrizes()
        expect((await prizeRows(banned, 'total-trades')).regular).toMatchObject(
          skippedRow
        )
        expect(await grantRows(banned)).toEqual([])
      })

      it("are not granted by a bot's later claim", async () => {
        await addOldUser('old')
        failGrantOnce()
        expect((await regular('old')).prize.membership).toEqual([pending])
        await rows(`update users set is_bot = true where id = 'old'`)
        // The claim settles what is pending, after paying the bot nothing.
        const next = await claim('old', 'account-age', 'newcomer')
        expect(next.prize).toEqual(NOTHING)
        expect((await prizeRows('old', 'total-trades')).regular).toMatchObject(
          skippedRow
        )
        expect(await grantRows('old')).toEqual([])
      })

      // The check is made in the grant's transaction, not before it: what
      // lands while the grant waits for the user's queue slot still counts.
      it('are skipped when a ban lands while the grant waits in the queue', async () => {
        await addOldUser('old')
        const real = membershipGrants.runQueuedGrantTransition
        grantSpy = jest
          .spyOn(membershipGrants, 'runQueuedGrantTransition')
          .mockImplementation(async (uid, commit) => {
            await banFrom('trading')(uid)
            return real(uid, commit)
          })
        const result = await regular('old')
        // The rest of the prize was paid before the ban.
        expect(result.prize).toEqual({
          mana: 0,
          freezes: 3,
          membership: [
            { tier: 'basic', days: 1, grantedDays: 0, outcome: 'skipped' },
          ],
        })
        expect((await prizeRows('old', 'total-trades')).regular).toMatchObject(
          skippedRow
        )
        expect(await grantRows('old')).toEqual([])
        expect(
          await rows(`select * from user_entitlements where user_id = 'old'`)
        ).toEqual([])
      })

      it('checks the whole batch after acquiring the queue slot', async () => {
        await addOldUser('old')
        const real = membershipGrants.runQueuedGrantTransition
        grantSpy = jest
          .spyOn(membershipGrants, 'runQueuedGrantTransition')
          .mockImplementation(async (uid, commit) => {
            await banFrom('posting')(uid)
            return real(uid, commit)
          })
        const result = await enthusiast('old')
        expect(result.prize.membership.map((p) => p.outcome)).toEqual([
          'skipped',
          'skipped',
        ])
        expect(grantSpy).toHaveBeenCalledTimes(1)
        expect(await grantRows('old')).toEqual([])
      })

      it('are still recorded when the grant was made before the change', async () => {
        await addOldUser('old')
        expect((await regular('old')).prize.membership).toEqual([started])
        // As if the process died after the grant and before recording it.
        await rows(
          `update user_trophy_rewards set membership_status = 'pending', membership_outcome = null,
             membership_granted_ms = null, membership_grant_id = null, membership_settled_time = null
           where user_id = 'old' and milestone_id = 'regular'`
        )
        await rows(`update users set is_bot = true where id = 'old'`)
        await ageRewards('old')
        await settleTrophyPrizes()
        expect((await prizeRows('old', 'total-trades')).regular).toMatchObject({
          status: 'granted',
          outcome: 'started',
          granted_ms: DAY,
        })
        expect(await grantRows('old')).toHaveLength(1)
      })

      it.each(['modAlert', 'marketControl'])(
        'are still granted under a %s ban, which does not stop a claim',
        async (type) => {
          await addOldUser('old')
          const grant = failGrantOnce()
          expect((await regular('old')).prize.membership).toEqual([pending])
          await banFrom(type)('old')
          await ageRewards('old')
          await settleTrophyPrizes()
          expect(grant).toHaveBeenCalledTimes(2)
          expect(
            (await prizeRows('old', 'total-trades')).regular
          ).toMatchObject({ status: 'granted', outcome: 'started' })
        }
      )
    })

    describe('grantMembershipDays with a precondition', () => {
      const input = {
        userId: 'old',
        tier: 'basic' as const,
        durationMs: 2 * DAY,
        source: 'test',
        sourceId: 'gift',
      }

      it('writes nothing and says so when the precondition fails', async () => {
        await addOldUser('old')
        const precondition = jest.fn(async () => false)
        expect(
          await membershipGrants.grantMembershipDays(pg(), {
            ...input,
            precondition,
          })
        ).toEqual({ grant: null, outcome: 'ineligible' })
        expect(precondition).toHaveBeenCalledTimes(1)
        expect(await grantRows('old')).toEqual([])
        expect(
          await rows(`select * from user_entitlements where user_id = 'old'`)
        ).toEqual([])
        // Nothing was recorded, so the same source can be granted later.
        expect(
          (await membershipGrants.grantMembershipDays(pg(), input)).outcome
        ).toBe('started')
      })

      it('asks inside the transaction that makes the grant', async () => {
        await addOldUser('old')
        const seen: unknown[] = []
        const result = await membershipGrants.grantMembershipDays(pg(), {
          ...input,
          precondition: async (tx) => {
            // Asked before the grant is written.
            seen.push(
              await tx.manyOrNone(
                `select source_id from membership_grants where user_id = 'old'`
              )
            )
            return true
          },
        })
        expect(seen).toEqual([[]])
        expect(result.outcome).toBe('started')
        expect(await grantRows('old')).toHaveLength(1)

        // What it writes is undone with the grant's transaction when it fails.
        await expect(
          membershipGrants.grantMembershipDays(pg(), {
            ...input,
            sourceId: 'another',
            precondition: async (tx) => {
              await tx.none(
                `insert into user_bans (user_id, ban_type) values ('old', 'modAlert')`
              )
              throw new Error('Precondition failed to read')
            },
          })
        ).rejects.toThrow('Precondition failed to read')
        expect(await rows(`select 1 from user_bans`)).toEqual([])
        expect(await grantRows('old')).toHaveLength(1)
      })

      it('returns an existing grant without asking', async () => {
        await addOldUser('old')
        await membershipGrants.grantMembershipDays(pg(), input)
        const precondition = jest.fn(async () => false)
        expect(
          await membershipGrants.grantMembershipDays(pg(), {
            ...input,
            precondition,
          })
        ).toMatchObject({ outcome: 'duplicate', grant: { status: 'active' } })
        expect(precondition).not.toHaveBeenCalled()
        expect(await grantRows('old')).toHaveLength(1)
      })
    })

    it('are granted once when a retry finds the grant already made', async () => {
      await addOldUser('old')
      expect((await regular('old')).prize.membership).toEqual([started])
      // As if the process died after the grant and before recording it.
      await rows(
        `update user_trophy_rewards set membership_status = 'pending', membership_outcome = null,
           membership_granted_ms = null, membership_grant_id = null, membership_settled_time = null
         where user_id = 'old' and milestone_id = 'regular'`
      )
      await ageRewards('old')
      await settleTrophyPrizes()
      expect((await prizeRows('old', 'total-trades')).regular).toMatchObject({
        status: 'granted',
        outcome: 'started',
        granted_ms: DAY,
      })
      expect(await grantRows('old')).toHaveLength(1)
      // The same again through a claim: still one grant.
      await rows(
        `update user_trophy_rewards set membership_status = 'pending', membership_outcome = null
         where user_id = 'old' and milestone_id = 'regular'`
      )
      await claim('old', 'account-age', 'newcomer')
      expect(await grantRows('old')).toHaveLength(1)
      expect((await prizeRows('old', 'total-trades')).regular).toMatchObject({
        status: 'granted',
        outcome: 'started',
      })
    })

    // Tod, 29 Nov: trophy days queue in full, past the 30-day holding cap.
    it.each([
      ['added to a paid Premium membership', true],
      ['already running', false],
    ])(
      'grant the days in full with 30 free days %s',
      async (_, paidPremium) => {
        await addOldUser('old')
        if (paidPremium) {
          await rows(
            `insert into user_entitlements (user_id, entitlement_id, expires_time)
             values ('old', 'supporter-premium', now() + interval '60 days')`
          )
        }
        await membershipGrants.grantMembershipDays(pg(), {
          userId: 'old',
          tier: 'basic',
          durationMs: 30 * DAY,
          source: 'admin',
          sourceId: 'gift',
        })
        const outcome = paidPremium ? 'applied' : 'banked'
        const result = await enthusiast('old')
        expect(result.prize).toEqual({
          mana: 50,
          freezes: 3,
          membership: [
            {
              tier: 'basic',
              days: 1,
              grantedDays: 1,
              outcome,
              benefit: expect.objectContaining({
                kind: paidPremium ? 'extension' : 'free',
              }),
            },
            {
              tier: 'basic',
              days: 2,
              grantedDays: 2,
              outcome,
              benefit: expect.objectContaining({
                kind: paidPremium ? 'extension' : 'free',
              }),
            },
          ],
        })
        expect(await prizeRows('old', 'total-trades')).toMatchObject({
          regular: { status: 'granted', outcome, granted_ms: DAY },
          enthusiast: {
            status: 'granted',
            outcome,
            granted_ms: 2 * DAY,
          },
        })
        expect(await grantRows('old')).toEqual([
          expect.objectContaining({
            source: 'admin',
            status: paidPremium ? 'applied' : 'active',
          }),
          // Settled larger first.
          expect.objectContaining({ duration_ms: 2 * DAY, status: outcome }),
          expect.objectContaining({ duration_ms: DAY, status: outcome }),
        ])
      }
    )

    it('record the grant when the cap was reached by the grant itself', async () => {
      await addOldUser('old')
      // Reconcile legacy zero-length receipts left by the capped writer.
      await db.exec(`insert into membership_grants
        (user_id, tier, duration_ms, granted_ms, source, source_id, status, ended_time) values
        ('old','basic',0,0,'trophy','total-trades/regular','used',now()),
        ('old','basic',0,0,'trophy','total-trades/enthusiast','used',now())`)
      const result = await enthusiast('old')
      // Mana and freezes are not affected by the cap.
      expect(result.prize).toEqual({
        mana: 50,
        freezes: 3,
        membership: [
          { tier: 'basic', days: 1, grantedDays: 0, outcome: 'capped' },
          { tier: 'basic', days: 2, grantedDays: 0, outcome: 'capped' },
        ],
      })
      expect(await prizeRows('old', 'total-trades')).toMatchObject({
        regular: { status: 'granted', outcome: 'capped', granted_ms: 0 },
        enthusiast: { status: 'granted', outcome: 'capped', granted_ms: 0 },
      })
      // Kept as used receipts, so the same prize can't be granted later.
      expect(await grantRows('old')).toEqual([
        expect.objectContaining({ duration_ms: 0, status: 'used' }),
        expect.objectContaining({ duration_ms: 0, status: 'used' }),
      ])
    })

    it('grant trophy days in full when the holding cap has room for part', async () => {
      await addOldUser('old')
      await membershipGrants.grantMembershipDays(pg(), {
        userId: 'old',
        tier: 'basic',
        durationMs: 29.5 * DAY,
        source: 'admin',
        sourceId: 'gift',
      })
      const [part] = (await regular('old')).prize.membership
      expect(part).toEqual({
        tier: 'basic',
        days: 1,
        grantedDays: 1,
        outcome: 'banked',
        benefit: {
          kind: 'free',
          tier: 'basic',
          durationMs: DAY,
          startsNow: false,
        },
      })
    })
  })

  // Member pays seven days of the membership the account pays for.
  describe('days of the paid tier', () => {
    const payment = (time: Date) =>
      rows(
        `insert into membership_payments (user_id, rail, tier, kind, amount_mana, period_start, period_end, external_id)
         values ('u', 'mana', 'basic', 'start', 500, $1, $1::timestamptz + interval '30 days', $1::text)`,
        [time]
      )
    const skipped = {
      tier: 'paid-tier',
      days: 7,
      grantedDays: 0,
      outcome: 'skipped',
      benefit: { kind: 'subscribe', durationMs: 7 * DAY },
    }
    const claimMember = () => claim('u', 'starter-membership', 'member')
    const subscribe = (tier: string, expires: string) =>
      rows(
        `insert into user_entitlements (user_id, entitlement_id, expires_time, auto_renew)
         values ('u', $1, now() + $2::interval, false)`,
        [`supporter-${tier}`, expires]
      )
    const gift = (tier: 'basic' | 'premium', days: number) =>
      membershipGrants.grantMembershipDays(pg(), {
        userId: 'u',
        tier,
        durationMs: days * DAY,
        source: 'admin',
        sourceId: 'gift',
      })

    beforeEach(async () => {
      await addUser('u', { createdTime: START - 20 * DAY })
      await payment(at(-10))
    })

    const backfill = async () => {
      expect(await backfillStarterTrophies(pg(), 'u', pg(), false)).toEqual([])
      expect(await backfillStarterTrophies(pg(), 'u', pg(), true)).toEqual([])
      expect(await claimRows('u')).toEqual([])
      expect(await rewardRows('u')).toEqual([])
      expect((await trophiesOf('u', 'u')).starter?.paidMembership).toBe(1)
      expect((await trophiesOf('u')).memberMonths).toBeUndefined()
    }

    it('publishes live months only while Member is claimed, even if a receipt remains', async () => {
      await payment(at(20))
      await subscribe('plus', '10 days')
      expect(await backfillStarterTrophies(pg(), 'u', pg(), true)).toEqual([])
      expect((await trophiesOf('u', 'u')).starter?.paidMembership).toBe(2)
      expect((await trophiesOf('u')).memberMonths).toBeUndefined()
      const paid = await claimMember()
      expect(paid.prize.membership).toEqual([
        expect.objectContaining({ tier: 'plus', days: 7 }),
      ])
      expect((await trophiesOf('u')).memberMonths).toBe(2)
      await payment(at(50))
      await payment(at(80))
      for (const viewer of ['visitor', undefined]) {
        expect(await trophiesOf('u', viewer)).toMatchObject({
          starter: null,
          memberMonths: 4,
          paidPrizes: [],
        })
      }
      await unclaim(ENV_CONFIG.adminIds[0], 'u', 'starter-membership')
      expect(await rewardRows('u')).toHaveLength(1)
      const publicProfile = await trophiesOf('u')
      expect(publicProfile.memberMonths).toBeUndefined()
      expect(publicProfile.rewarded).toEqual([])
      expect((await trophiesOf('u', 'u')).starter?.paidMembership).toBe(4)
    })

    it('pays a current pre-launch member seven days of their paid tier once', async () => {
      await subscribe('plus', '10 days')
      await backfill()
      const paid = await claimMember()
      expect(paid.newlyClaimed.map((c) => c.milestoneId)).toEqual(['member'])
      expect(paid.prize.membership).toEqual([
        {
          tier: 'plus',
          days: 7,
          grantedDays: 7,
          outcome: 'applied',
          benefit: expect.objectContaining({ kind: 'extension' }),
        },
      ])
      expect((await claimMember()).prize).toEqual(NOTHING)
      expect(await grantRows('u')).toEqual([
        expect.objectContaining({ tier: 'plus', duration_ms: 7 * DAY }),
      ])
    })

    it('lets a lapsed pre-launch member claim now and collect after a new payment', async () => {
      await subscribe('plus', '-2 days')
      await backfill()
      const first = await claimMember()
      expect(first.newlyClaimed).toHaveLength(1)
      expect((await trophiesOf('u')).memberMonths).toBe(1)
      expect(first.prize).toEqual({
        mana: 0,
        freezes: 0,
        membership: [skipped],
      })
      expect(await prizeRows('u', 'starter-membership')).toEqual({})
      expect(first.rewarded).toEqual([])
      expect(await grantRows('u')).toEqual([])

      // Shop checkout replaces the old supporter row, even if it has expired.
      await rows("delete from user_entitlements where user_id = 'u'")
      await payment(at(1))
      await subscribe('basic', '10 days')
      const paid = await claimMember()
      expect(paid.newlyClaimed).toEqual([])
      expect(paid.prize.membership).toEqual([
        {
          tier: 'basic',
          days: 7,
          grantedDays: 7,
          outcome: 'applied',
          benefit: expect.objectContaining({ kind: 'extension' }),
        },
      ])
      expect(await prizeRows('u', 'starter-membership')).toMatchObject({
        member: { m_tier: 'basic', days: 7, status: 'granted' },
      })
      expect(await grantRows('u')).toEqual([
        {
          tier: 'basic',
          duration_ms: 7 * DAY,
          source: 'trophy',
          source_id: 'starter-membership/member',
          status: 'applied',
        },
      ])
      expect(
        await rows(
          "select paused_paid from membership_grants where user_id = 'u'"
        )
      ).toEqual([{ paused_paid: null }])
      expect((await claimMember()).prize).toEqual(NOTHING)
      expect(await grantRows('u')).toHaveLength(1)
    })

    it('do not count free membership days as a paid membership', async () => {
      await backfill()
      await gift('basic', 5)
      expect(
        await rows(
          `select metadata->>'membershipGrantId' is not null as free from user_entitlements where user_id = 'u'`
        )
      ).toEqual([{ free: true }])
      expect((await claimMember()).prize.membership).toEqual([skipped])
      expect(await prizeRows('u', 'starter-membership')).toEqual({})
      expect(await grantRows('u')).toHaveLength(1)
    })

    it('do not count a membership that has run out', async () => {
      await subscribe('plus', '-2 days')
      await backfill()
      expect((await claimMember()).prize.membership).toEqual([skipped])
      expect(await prizeRows('u', 'starter-membership')).toEqual({})
    })

    it('keeps Member collectable outside grace and pays once access resumes within grace', async () => {
      await subscribe('plus', '-8 days')
      await rows('update user_entitlements set auto_renew = true')
      await backfill()
      expect((await claimMember()).prize.membership).toEqual([skipped])
      expect(await rewardRows('u')).toEqual([])
      expect(await grantRows('u')).toEqual([])
      await rows(
        "update user_entitlements set expires_time = now() - interval '24 hours'"
      )
      expect((await claimMember()).prize.membership).toMatchObject([
        {
          outcome: 'applied',
          benefit: { paidTier: 'plus', appliedMs: 7 * DAY },
        },
      ])
      expect((await claimMember()).prize).toEqual(NOTHING)
    })

    it('keeps Member collectable when access lapses between payout and settlement', async () => {
      await subscribe('basic', '1 day')
      await backfill()
      const real = membershipGrants.runQueuedGrantTransition
      const queue = jest
        .spyOn(membershipGrants, 'runQueuedGrantTransition')
        .mockImplementationOnce(async (id, commit) => {
          await rows(
            "update user_entitlements set auto_renew = true, expires_time = now() - interval '8 days'"
          )
          return real(id, commit)
        })
      const first = await claimMember().finally(() => queue.mockRestore())
      const owner = () =>
        pg().tx((tx) => readOwnerGrantView(tx, 'u', Date.now()))
      expect(await owner()).toMatchObject({
        hasPendingRewards: true,
        pendingRewards: [],
      })
      expect(first.prize.membership).toMatchObject([
        { outcome: 'pending', benefit: skipped.benefit },
      ])
      expect(first.rewarded).toEqual([])
      expect(await grantRows('u')).toEqual([])
      expect(await trophiesOf('u', 'u')).toMatchObject({
        rewarded: [],
        paidPrizes: [],
      })
      await rows(
        "update user_entitlements set entitlement_id = 'supporter-plus', expires_time = now() + interval '1 day'"
      )
      expect((await owner()).pendingRewards).toEqual([
        { sourceId: 'starter-membership/member', tier: 'plus', days: 7 },
      ])
      expect((await claimMember()).prize.membership).toMatchObject([
        {
          tier: 'plus',
          outcome: 'applied',
          benefit: { paidTier: 'plus', appliedMs: 7 * DAY },
        },
      ])
      expect((await claimMember()).prize).toEqual(NOTHING)
      expect(await grantRows('u')).toHaveLength(1)
    })

    it('extend the paid tier even after a higher-tier award', async () => {
      await subscribe('plus', '10 days')
      await backfill()
      await gift('premium', 5)
      expect(
        await rows(
          `select entitlement_id from user_entitlements where user_id = 'u' order by entitlement_id`
        )
      ).toEqual([
        { entitlement_id: 'supporter-plus' },
        { entitlement_id: 'supporter-premium' },
      ])
      expect((await claimMember()).prize.membership).toEqual([
        {
          tier: 'plus',
          days: 7,
          grantedDays: 7,
          outcome: 'applied',
          benefit: expect.objectContaining({ kind: 'extension' }),
        },
      ])
      expect(await prizeRows('u', 'starter-membership')).toMatchObject({
        member: { m_tier: 'plus', days: 7, outcome: 'applied' },
      })
    })
  })
})
