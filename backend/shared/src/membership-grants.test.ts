import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { join } from 'path'
import * as pgPromise from 'pg-promise'
import { APIError } from 'common/api/utils'
import { adminGrantMembershipDays } from 'api/admin-grant-membership-days'
import { getMembershipGrants } from 'api/get-membership-grants'
import { getMembershipHistory } from 'api/get-membership-history'
import { ENV_CONFIG } from 'common/envs/constants'
import { shopPurchase } from 'api/shop-purchase'
import { shopPurchaseMerch } from 'api/shop-purchase-merch'
import { cancelMerchOrder } from 'api/cancel-merch-order'
import * as checkout from 'api/helpers/shop-checkout'
import * as holidaySale from 'common/holiday-sale'
import { shopCancelSubscription } from 'api/shop-cancel-subscription'
import { relayMembershipBroadcast } from './relay-membership-broadcast'
import { processMembershipRenewals } from 'scheduler/jobs/process-membership-renewals'
import { processMembershipGrants } from 'scheduler/jobs/process-membership-grants'
import { checkSubscriptionExpiry } from 'scheduler/jobs/check-subscription-expiry'
import { createPushNotifications } from './create-push-notifications'
import { getNotifications } from 'api/get-notifications'
import { endActiveMembershipGrants } from '../../scripts/end-active-membership-grants'
import { getShopStats } from 'api/get-shop-stats'
import { getNotificationDestinationsForUser } from 'common/user-notification-preferences'
import {
  getSupporterEntitlement,
  getUserSupporterTier,
  SupporterTier,
  SUPPORTER_TIERS,
} from 'common/supporter-config'
import {
  freeDaysExpiryMessage,
  MembershipSubscriptionData,
} from 'common/notification'
import {
  formatMembershipDate,
  getPaidSupporterEntitlement,
} from 'common/membership-grants'
import { DAY_MS, HOUR_MS, MINUTE_MS } from 'common/util/time'
import * as membershipGrants from './membership-grants'
import {
  getTrophyMembershipResults,
  getPaidMilestonePrizes,
  settleTrophyMembershipPrizes,
} from './trophy-prizes'
import { formatMembershipResult } from 'common/trophies'
import { previewMembershipPrize } from 'common/membership-prize'
import { readOwnerGrantView } from './supabase/membership-grants'
import { getSupporterRows } from './supabase/entitlements'
import * as notifications from './supabase/notifications'
import {
  createSupabaseDirectClient,
  SERIAL_MODE,
  SupabaseDirectClientTimeout,
  SupabaseTransaction,
} from './supabase/init'
import { broadcastUpdatedUser } from './websockets/helpers'
import { broadcast } from './websockets/server'
import { betsQueue } from './helpers/fn-queue'
import { log } from './monitoring/log'
import { getUser } from './utils'

jest.mock('./relay-membership-broadcast', () => ({
  relayMembershipBroadcast: jest.fn(),
}))
jest.mock('../../scripts/run-script', () => ({ runScript: jest.fn() }))
jest.mock('shared/init-admin', () => ({ getLocalEnv: () => 'DEV' }))
jest.mock('./websockets/helpers', () => ({ broadcastUpdatedUser: jest.fn() }))
jest.mock('./supabase/init', () => ({
  pgp: jest.requireActual('pg-promise')(),
  SERIAL_MODE: { tiLevel: 'serializable' },
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('./monitoring/log', () => ({
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('shared/utils', () => ({
  log: jest.fn(),
  getPrivateUser: jest.fn(async () => ({ id: 'member' })),
  getUser: jest.fn((id: string, tx: SupabaseTransaction) =>
    tx.one(
      `select id, balance, (data->>'streakForgiveness')::int as "streakForgiveness"
      from users where id = $1`,
      [id]
    )
  ),
  isProd: () => true,
}))
jest.mock('shared/websockets/server', () => ({
  broadcast: jest.fn(),
}))
jest.mock('shared/create-push-notifications', () => ({
  createPushNotifications: jest.fn(),
}))
jest.mock('common/user-notification-preferences', () => ({
  getNotificationDestinationsForUser: jest.fn(() => ({
    sendToBrowser: true,
    sendToMobile: true,
  })),
}))

// Execute production SQL against the real migration. Match the direct client's
// text timestamps and int8 parser, and assert the retry wrapper's isolation level.
let db: PGlite
const pgp = pgPromise()
const rows = async <T = Record<string, unknown>>(
  sql: string,
  params?: unknown
) =>
  // A fresh PGlite instance connects to template1. Map the production database qualifier.
  (
    await db.query<T>(
      pgp.as.format(sql.replace('postgres.public.', 'public.'), params)
    )
  ).rows
const queries = {
  manyOrNone: rows,
  async multi(sql: string) {
    return (await db.exec(sql)).map((result) => result.rows)
  },
  async map(sql: string, params: unknown, fn: (row: unknown) => unknown) {
    return (await rows(sql, params)).map(fn)
  },
  async oneOrNone(sql: string, params?: unknown) {
    const result = await rows(sql, params)
    if (result.length > 1) throw new Error('Expected at most one row')
    return result[0] ?? null
  },
  async one(sql: string, params?: unknown) {
    const result = await rows(sql, params)
    if (result.length !== 1) throw new Error('Expected one row')
    return result[0]
  },
  async none(sql: string, params?: unknown) {
    expect(await rows(sql, params)).toHaveLength(0)
  },
}
const tx = {
  ...queries,
  async tx<T>(fn: (t: typeof queries) => Promise<T>): Promise<T> {
    await db.exec('savepoint purchase')
    try {
      const result = await fn(tx)
      await db.exec('release savepoint purchase')
      return result
    } catch (error) {
      await db.exec('rollback to savepoint purchase')
      throw error
    }
  },
}
const testClient = {
  ...tx,
  async tx(options: { mode: unknown }, fn: (t: typeof tx) => Promise<unknown>) {
    expect(options.mode).toBe(SERIAL_MODE)
    await db.exec('begin isolation level serializable')
    try {
      const result = await fn(tx)
      await db.exec('commit')
      return result
    } catch (err) {
      await db.exec('rollback')
      throw err
    }
  },
}
const pg = testClient as unknown as SupabaseDirectClientTimeout
const userId = 'member'
const input = {
  userId,
  tier: 'plus' as const,
  durationMs: 3 * DAY_MS,
  source: 'trophy',
  sourceId: 'whale',
}
type Handler = (
  props: Record<string, string>,
  auth: { uid: string }
) => Promise<unknown>
const purchase = shopPurchase as (
  props: Parameters<typeof shopPurchase>[0],
  auth: { uid: string }
) => Promise<unknown>
const issue = adminGrantMembershipDays as (
  props: Parameters<typeof adminGrantMembershipDays>[0],
  auth: { uid: string }
) => Promise<unknown>
const {
  grantMembershipDays,
  processUserMembershipGrants,
  writeCurrentExpiryNotice,
} = membershipGrants
const { runShopCheckout } = checkout
const cancel = shopCancelSubscription as Handler
const supporters = () =>
  getSupporterRows(tx as unknown as SupabaseTransaction, userId)
const supporter = async () => {
  const { paid, free } = await supporters()
  return free ?? paid
}
// Both purchase callbacks read the buyer immediately after settling grants.
function moveClockDuringPurchase(time: number) {
  const readUser = jest.mocked(getUser).getMockImplementation()!
  jest.mocked(getUser).mockImplementationOnce((...args) => {
    jest.spyOn(Date, 'now').mockReturnValue(time)
    return readUser(...args)
  })
}
const setStartsEnabled = (enabled: boolean) =>
  rows(
    `insert into system_trading_status (token, status) values ('MEMBERSHIP_GRANTS', $1)
     on conflict (token) do update set status = excluded.status`,
    [enabled]
  )

const migration = readFileSync(
  join(__dirname, '../../supabase/migrations/2026112503_membership_grants.sql'),
  'utf8'
)
const paymentsMigration = readFileSync(
  join(
    __dirname,
    '../../supabase/migrations/2026121410_membership_payments.sql'
  ),
  'utf8'
)
const upgradeMigration = readFileSync(
  join(
    __dirname,
    '../../supabase/migrations/2026121412_membership_upgrade_notices.sql'
  ),
  'utf8'
)
const paymentsBackfill = readFileSync(
  join(
    __dirname,
    '../../supabase/migrations/2026121411_membership_payments_backfill.sql'
  ),
  'utf8'
)
// PGlite has one backend and reports null lock PIDs. Inspect granted locks
// while the migration transaction is open, including a positive control.
async function checkMigrationLocks(
  sql: string,
  check: (locks: { table_name: string; mode: string }[]) => void
) {
  const body = sql.replace(/commit;\s*$/i, '')
  expect(body).not.toBe(sql)
  await db.exec(body)
  const locks = await rows<{ table_name: string; mode: string }>(
    `select relation::regclass::text as table_name, mode from pg_locks
     where granted and relation in ('users'::regclass, 'txns'::regclass, 'shop_orders'::regclass)`
  )
  check(locks)
  await db.exec('commit')
}
beforeAll(async () => {
  db = new PGlite({
    parsers: { 1184: (v: string) => v, 20: Number },
  })
  await db.exec(`create table users(id text primary key, is_bot boolean default false, balance integer default 100000, cash_balance integer default 0, total_deposits integer default 100000, total_cash_deposits integer default 0, data jsonb);
 create table user_bans(user_id text, ended_at timestamptz, end_time timestamptz);
 create table user_trophy_rewards (user_id text, trophy_id text, milestone_id text, created_time timestamptz);
 create table system_trading_status(token text primary key, status boolean not null);
 create table txns(id bigint generated always as identity primary key, created_time timestamptz default now(), amount integer, from_id text, from_type text, to_id text, to_type text, token text, category text, data jsonb);
 create table shop_orders(id uuid primary key default gen_random_uuid(), user_id text, item_id text, price_mana integer, txn_id bigint, status text, quantity integer default 1, created_time timestamptz default now(), metadata jsonb, printful_order_id text, printful_status text);
 create table merch_stock_status(item_id text primary key, out_of_stock boolean);
 insert into merch_stock_status values ('merch-wordmark-tshirt', false);
 create table user_notifications(user_id text, notification_id text, data jsonb, primary key(user_id,notification_id));
 create table user_entitlements(user_id text, entitlement_id text, granted_time timestamptz not null default now(), expires_time timestamptz, enabled boolean default true, auto_renew boolean default false, metadata jsonb, primary key(user_id,entitlement_id));
 insert into users values ('member');`)
  await db.exec(migration)
  expect(
    await rows(
      "select status from system_trading_status where token = 'MEMBERSHIP_GRANTS'"
    )
  ).toEqual([{ status: true }])
  await setStartsEnabled(false)
  await db.exec(
    `create role anon; create role authenticated;
     grant all on membership_grants, membership_notice_deliveries to anon, authenticated;
     grant all on sequence membership_grants_id_seq to anon, authenticated`
  )
  await db.exec(migration)
  await db.exec(
    readFileSync(
      join(__dirname, '../../supabase/migrations/2026112801_trophy_prizes.sql'),
      'utf8'
    )
  )
  await checkMigrationLocks(paymentsMigration, (locks) => {
    expect(locks).toContainEqual({
      table_name: 'users',
      mode: 'ShareRowExclusiveLock',
    })
    expect(locks.some(({ table_name }) => table_name === 'txns')).toBe(false)
  })
  await db.exec(upgradeMigration)
  await db.exec(`grant all on membership_payments, pending_membership_extensions, pending_membership_upgrades to anon, authenticated;
     grant all on sequence membership_payments_id_seq to anon, authenticated`)
  await db.exec(paymentsMigration)
  await db.exec(upgradeMigration)
  expect(
    await rows(`select relname from pg_class where relname = 'membership_payments'
    and (not relrowsecurity or has_table_privilege('anon', oid, 'SELECT') or has_table_privilege('authenticated', oid, 'INSERT'))`)
  ).toEqual([])
  expect(
    await rows(`select rolname from pg_roles where rolname in ('anon','authenticated') and
     has_sequence_privilege(rolname,'membership_payments_id_seq','SELECT, USAGE, UPDATE')`)
  ).toEqual([])
  expect(
    await rows(
      "select status from system_trading_status where token = 'MEMBERSHIP_GRANTS'"
    )
  ).toEqual([{ status: false }])
  expect(
    await rows(`select grantee from information_schema.role_table_grants where
    table_name in ('membership_grants','membership_notice_deliveries','pending_membership_extensions','pending_membership_upgrades') and grantee in ('anon','authenticated')`)
  ).toEqual([])
  expect(
    await rows(`select rolname from pg_roles where rolname in ('anon','authenticated')
      and has_sequence_privilege(rolname, 'membership_grants_id_seq', 'SELECT, USAGE, UPDATE')`)
  ).toEqual([])
  expect(
    await rows(
      "select relrowsecurity from pg_class where oid = 'membership_notice_deliveries'::regclass"
    )
  ).toEqual([{ relrowsecurity: true }])
  jest.mocked(createSupabaseDirectClient).mockReturnValue(pg)
}, 30000)
beforeEach(async () => {
  await setStartsEnabled(true)
  jest.clearAllMocks()
  // Wait for detached notification delivery in handler tests unless testing its timing.
  jest
    .spyOn(checkout, 'runShopCheckout')
    .mockImplementation(async (id, membership, buy, publish) => {
      let published: Promise<void> | undefined
      try {
        return await runShopCheckout(id, membership, buy, publish, (work) => {
          published = work
        })
      } finally {
        await published
      }
    })
  await db.exec(
    `truncate user_trophy_rewards, membership_grants, membership_notice_deliveries, membership_payments, user_entitlements, txns, shop_orders, user_notifications;
     update users set balance = 100000, total_deposits = 100000, data = null`
  )
})
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})
afterAll(async () => {
  await db.close()
})

// Seed an existing paused_paid snapshot, which production no longer creates.
async function legacyGrant(
  tier: SupporterTier = input.tier,
  durationMs = input.durationMs
) {
  const paid = (await supporter())!
  const started = Date.now()
  const pausedPaid = {
    tier: paid.entitlementId.slice('supporter-'.length),
    rail: 'mana',
    autoRenew: paid.autoRenew,
    remainingMs: paid.expiresTime! - started,
    originalExpiresTime: paid.expiresTimeText,
    grantedTime: paid.grantedTime,
    enabled: paid.enabled,
    metadata: paid.metadata,
  }
  const endsTime = started + durationMs
  const [{ id }] = await rows<{ id: string }>(
    `insert into membership_grants (user_id,tier,duration_ms,granted_ms,source,source_id,status,started_time,ends_time,paused_paid)
    values ($1,$2,$3,$3,'trophy',$4,'active',$5,$6,$7) returning id::text`,
    [
      userId,
      tier,
      durationMs,
      input.sourceId,
      new Date(started),
      new Date(endsTime),
      pausedPaid,
    ]
  )
  await rows(
    `update user_entitlements set entitlement_id=$2, auto_renew=false,
    expires_time=$3, metadata=$4 where user_id=$1`,
    [
      userId,
      SUPPORTER_TIERS[tier].id,
      new Date(endsTime),
      { membershipGrantId: id },
    ]
  )
  return { grant: { id, endsTime, pausedPaid } }
}

it('restores the exact overdue expiry after cancelling a legacy paused renewal', async () => {
  const now = Date.UTC(2026, 10, 25)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1,'supporter-basic','2026-11-24 23:59:59.654321+00',true)`,
    [userId]
  )
  const original = await rows('select expires_time from user_entitlements')
  const first = await legacyGrant()
  await cancel({}, { uid: userId })
  clock.mockReturnValue(first.grant.endsTime)
  await processUserMembershipGrants(pg, userId)
  expect(await rows('select expires_time from user_entitlements')).toEqual(
    original
  )
  expect((await supporter())?.autoRenew).toBe(false)
  expect(await rows('select * from txns')).toEqual([])
})

it('does not create a new paused snapshot for a lapsed non-renewing row', async () => {
  const now = Date.UTC(2026, 10, 25)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, granted_time, expires_time, enabled, auto_renew, metadata)
     values ($1,'supporter-premium','2026-09-01 12:00:00.123456+00','2026-10-01 12:00:00.654321+00',true,false,$2)`,
    [userId, { source: 'shop' }]
  )
  const first = await grantMembershipDays(pg, input)
  expect(first.outcome).toBe('started')
  const second = await grantMembershipDays(pg, { ...input, sourceId: 'next' })
  clock.mockReturnValue(first.grant.endsTime! + HOUR_MS)
  expect((await processUserMembershipGrants(pg, userId)).started).toBe(
    second.grant.id
  )
  clock.mockReturnValue(Date.now() + input.durationMs + HOUR_MS)
  await processUserMembershipGrants(pg, userId)
  expect(await supporter()).toBeNull()
  expect(await rows('select paused_paid from membership_grants')).toEqual([
    { paused_paid: null },
    { paused_paid: null },
  ])
  expect(await rows('select * from txns')).toEqual([])
})

it('starts the highest grant on failed renewal without saving the failed membership', async () => {
  const now = Date.UTC(2026, 10, 25)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows('update users set balance = 0 where id = $1', [userId])
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1,'supporter-premium','2026-11-24 23:59:59.654321+00',true)`,
    [userId]
  )
  await setStartsEnabled(false)
  await grantMembershipDays(pg, { ...input, tier: 'premium' })
  const second = await grantMembershipDays(pg, {
    ...input,
    sourceId: 'lower-tier',
  })
  await setStartsEnabled(true)
  await processMembershipRenewals()
  const first = await grantMembershipDays(pg, input)
  clock.mockReturnValue(first.grant.endsTime!)
  expect(await processUserMembershipGrants(pg, userId)).toEqual({
    ended: first.grant.id,
    extended: false,
    started: second.grant.id,
  })
  expect(
    await rows(
      "select paused_paid from membership_grants where status = 'active'"
    )
  ).toEqual([{ paused_paid: null }])
  clock.mockReturnValue(Date.now() + second.grant.durationMs)
  await processUserMembershipGrants(pg, userId)
  expect(await supporter()).toBeNull()
  expect(await rows('select * from txns')).toEqual([])
})

it('recovers the first pause for an already chained overdue legacy snapshot', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1,'supporter-basic',$2,true)`,
    [userId, new Date(now - HOUR_MS)]
  )
  const original = await rows('select expires_time from user_entitlements')
  const { grant } = await legacyGrant()
  clock.mockReturnValue(grant.endsTime)
  await rows(`update membership_grants set status='used', ended_time=ends_time`)
  await rows(`insert into membership_grants (user_id,tier,duration_ms,granted_ms,source,source_id,status,started_time,ends_time,paused_paid)
    select user_id,tier,duration_ms,granted_ms,source,'chain','active',ends_time,ends_time + interval '3 days',paused_paid
    from membership_grants`)
  await rows(`update user_entitlements set expires_time=expires_time + interval '3 days',
    metadata=jsonb_build_object('membershipGrantId',(select id::text from membership_grants where status='active'))`)
  await rows(
    "update membership_grants set paused_paid = paused_paid - 'originalExpiresTime'"
  )
  await cancel({}, { uid: userId })
  await db.exec(migration)
  clock.mockReturnValue(Date.now() + input.durationMs)
  await processUserMembershipGrants(pg, userId)
  expect(await rows('select expires_time from user_entitlements')).toEqual(
    original
  )
})

it('removes a free-only row without offering a paid cancellation', async () => {
  const issued = await grantMembershipDays(pg, input)
  expect(issued.grant.pausedPaid).toBeNull()
  await expect(cancel({}, { uid: userId })).rejects.toMatchObject({
    code: 404,
    message: expect.stringContaining('no paid membership'),
  })
  jest.spyOn(Date, 'now').mockReturnValue(issued.grant.endsTime!)
  await processUserMembershipGrants(pg, userId)
  expect(await supporter()).toBeNull()
})

it.each([
  ['grant', processMembershipGrants],
  ['renewal', processMembershipRenewals],
] as const)(
  'skips the %s relay if the scanned user is no longer due',
  async (_name, runJob) => {
    jest
      .spyOn(testClient, 'manyOrNone')
      .mockResolvedValueOnce([
        { user_id: userId, entitlement_id: 'supporter-basic' },
      ])
    await runJob()
    expect(relayMembershipBroadcast).not.toHaveBeenCalled()
  }
)

it('excludes a grant-owned row from mana renewals even with auto_renew set', async () => {
  await grantMembershipDays(pg, input)
  await rows(
    "update user_entitlements set auto_renew = true, expires_time = now() - interval '1 second'"
  )
  await processMembershipRenewals()
  expect(await rows('select * from txns')).toEqual([])
  expect((await supporter())?.autoRenew).toBe(true)
})

async function bankPlusBehindPremium(
  now: number,
  autoRenew: boolean,
  durationMs = input.durationMs
) {
  const expiry = now - 26 * HOUR_MS
  const clock = jest.spyOn(Date, 'now').mockReturnValue(expiry - DAY_MS)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, granted_time, expires_time, auto_renew)
     values ($1, 'supporter-premium', $2, $3, $4)`,
    [userId, new Date(expiry - 30 * DAY_MS), new Date(expiry), autoRenew]
  )
  await setStartsEnabled(false)
  const { outcome, grant } = await grantMembershipDays(pg, {
    ...input,
    tier: 'basic',
    durationMs,
  })
  expect(outcome).toBe('banked')
  await setStartsEnabled(true)
  clock.mockReturnValue(now)
  jest.mocked(broadcastUpdatedUser).mockClear()
  return { clock, grant }
}

it.each(['renewal first', 'grant first'])(
  'charges overdue Premium when banked Plus adds less than the overdue time (%s)',
  async (order) => {
    const now = Date.now()
    await bankPlusBehindPremium(now, true)
    const extra = order === 'renewal first' ? input.durationMs / 20 : 0
    if (order === 'grant first') await processMembershipGrants()
    await processMembershipRenewals()
    await processMembershipGrants()
    expect(await supporter()).toMatchObject({
      entitlementId: 'supporter-premium',
      autoRenew: true,
      expiresTime: now + 30 * DAY_MS + extra,
    })
    expect(
      await rows('select status, paused_paid from membership_grants')
    ).toEqual([{ status: 'applied', paused_paid: null }])
    expect(
      await rows(`select kind, tier, amount_mana, period_end = e.expires_time as matched
      from membership_payments p join txns t on t.id::text = p.external_id
      join user_entitlements e on e.user_id=p.user_id`)
    ).toEqual([
      { kind: 'renewal', tier: 'premium', amount_mana: 10000, matched: !extra },
    ])
    expect(relayMembershipBroadcast).toHaveBeenCalledTimes(2)
    expect(createPushNotifications).toHaveBeenCalledTimes(2)
  }
)

it('returns only the owner’s payments, newest first, without transaction references', async () => {
  const history = getMembershipHistory as Handler
  const auth = { uid: userId }
  await db.exec(`insert into users (id) values ('other-member');
    insert into membership_payments
    (user_id, tier, kind, amount_mana, external_id, rail, created_time, period_start, period_end)
    values
    ('member','plus','start',2500,'original','mana','2026-11-01Z','2026-11-01Z','2026-12-01Z'),
    ('member','basic','change',0,'credited','mana','2026-11-02Z','2026-11-02Z','2026-12-02Z'),
    ('other-member','plus','renewal',2500,'other','mana','2026-11-03Z','2026-11-03Z','2026-12-03Z')`)
  await expect(history({ userId: 'other-member' }, auth)).rejects.toMatchObject(
    {
      code: 403,
    }
  )
  expect(await history({ userId }, auth)).toEqual([
    {
      id: expect.any(Number),
      tier: 'basic',
      kind: 'change',
      rail: 'mana',
      amountMana: 0,
      status: 'paid',
      purchasedTime: Date.UTC(2026, 10, 2),
      periodStart: Date.UTC(2026, 10, 2),
      periodEnd: Date.UTC(2026, 11, 2),
    },
    expect.objectContaining({ tier: 'plus', kind: 'start', amountMana: 2500 }),
  ])
})

it('records tier changes at the price after credit, including fully credited changes', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.now())
  const auth = { uid: userId }
  await purchase({ itemId: 'supporter-basic' }, auth)
  await grantMembershipDays(pg, input)
  expect(await purchase({ itemId: 'supporter-plus' }, auth)).toMatchObject({
    upgradeCredit: 500,
  })
  const freeChange = await purchase({ itemId: 'supporter-basic' }, auth)
  expect(freeChange).toMatchObject({ upgradeCredit: 2750 })
  expect(
    await rows('select kind,amount_mana from membership_payments order by id')
  ).toEqual([
    { kind: 'start', amount_mana: 500 },
    { kind: 'change', amount_mana: 2000 },
    { kind: 'change', amount_mana: 0 },
  ])
  expect(
    await rows(`select p.amount_mana from membership_payments p
    join shop_orders o on p.external_id = 'shop-order:' || o.id
    where o.txn_id is null`)
  ).toEqual([{ amount_mana: 0 }])
  expect(await rows('select * from txns')).toHaveLength(2)
  expect(
    await rows('select status,paused_paid from membership_grants')
  ).toEqual([{ status: 'applied', paused_paid: null }])
  expect(await supporter()).toMatchObject({ entitlementId: 'supporter-basic' })
})

it.each([true, false])(
  'keeps the cancellation notice and starts newly eligible Pro after an unfunded renewal when enabled (%p)',
  async (enabled) => {
    const now = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(now)
    await rows('update users set balance = 0 where id = $1', [userId])
    await rows(
      `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
       values ($1,'supporter-premium',$2,true)`,
      [userId, new Date(now - HOUR_MS)]
    )
    await setStartsEnabled(false)
    const { grant, outcome } = await grantMembershipDays(pg, input)
    expect(outcome).toBe('banked')
    await setStartsEnabled(enabled)
    await processMembershipRenewals()
    expect(await supporter()).toMatchObject(
      enabled
        ? {
            entitlementId: 'supporter-plus',
            metadata: { membershipGrantId: grant.id },
          }
        : { entitlementId: 'supporter-premium', autoRenew: false }
    )
    expect(
      await rows('select status, paused_paid from membership_grants')
    ).toEqual([{ status: enabled ? 'active' : 'banked', paused_paid: null }])
    await processMembershipRenewals()
    expect(relayMembershipBroadcast).toHaveBeenCalledTimes(1)
    expect(relayMembershipBroadcast).toHaveBeenCalledWith(userId)
    expect(
      await rows(
        "select data->'data'->>'type' as type from user_notifications order by type"
      )
    ).toEqual([
      { type: 'cancelled' },
      ...(enabled ? [{ type: 'expiring_soon' }] : []),
    ])
    expect(createPushNotifications).toHaveBeenCalledTimes(enabled ? 2 : 1)
    expect(await rows('select * from txns')).toEqual([])
  }
)

it('starts paid time now and adds only the unserved milliseconds on a same-tier purchase', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  const { grant } = await grantMembershipDays(pg, input)
  clock.mockReturnValue(now + HOUR_MS)
  const result = await purchase({ itemId: 'supporter-plus' }, { uid: userId })
  const [payment] = await rows('select * from membership_payments')
  expect(result).toMatchObject({
    entitlement: {
      expiresTime: Date.now() + 30 * DAY_MS + input.durationMs - HOUR_MS,
    },
    upgradeCredit: 0,
  })
  expect(payment).toMatchObject({
    kind: 'start',
    tier: 'plus',
    amount_mana: 2500,
  })
  expect(await supporter()).toMatchObject({
    autoRenew: true,
    expiresTime: Date.now() + 30 * DAY_MS + input.durationMs - HOUR_MS,
    metadata: undefined,
  })
  expect(Date.parse(String(payment.period_end))).toBe(Date.now() + 30 * DAY_MS)
  expect(
    await rows(
      'select duration_ms,granted_ms,status,paused_paid from membership_grants'
    )
  ).toEqual([
    {
      duration_ms: grant.endsTime! - Date.now(),
      granted_ms: input.durationMs,
      status: 'applied',
      paused_paid: null,
    },
  ])
})

it.each(['price', 'balance', 'late refusal'])(
  'keeps free time intact on a %s refusal',
  async (reason) => {
    const { grant } = await grantMembershipDays(pg, input)
    await grantMembershipDays(pg, { ...input, sourceId: 'waiting' })
    if (reason === 'balance') await rows('update users set balance=0')
    if (reason === 'late refusal')
      jest
        .spyOn(tx, 'multi')
        .mockRejectedValueOnce(new APIError(403, 'Refused'))
    const before = await rows('select * from membership_grants')
    await expect(
      purchase(
        {
          itemId: 'supporter-basic',
          expectedPrice: reason === 'price' ? 499 : 500,
        },
        { uid: userId }
      )
    ).rejects.toMatchObject({ code: reason === 'price' ? 409 : 403 })
    expect(await rows('select * from membership_grants')).toEqual(before)
    expect((await supporter())?.metadata).toEqual({
      membershipGrantId: grant.id,
    })
    expect(await rows('select * from membership_payments')).toEqual([])
    expect(await rows('select * from txns')).toEqual([])
  }
)

it.each([
  { itemId: 'avatar-golden-border', price: 23750 },
  { itemId: 'streak-forgiveness', price: 142 },
])(
  'starts banked Pro before pricing or limiting $itemId',
  async ({ itemId, price }) => {
    const now = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(now)
    jest.spyOn(holidaySale, 'getActiveHolidaySale').mockReturnValue(undefined)
    await rows('update users set data = $1 where id = $2', [
      { streakForgiveness: 2 },
      userId,
    ])
    await rows(
      `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
      values ($1,'supporter-premium',$2,true)`,
      [userId, new Date(now - HOUR_MS)]
    )
    await setStartsEnabled(false)
    const { grant, outcome } = await grantMembershipDays(pg, input)
    expect(outcome).toBe('banked')
    await cancel({}, { uid: userId })
    await setStartsEnabled(true)
    await purchase({ itemId }, { uid: userId })
    expect((await supporter())?.metadata).toEqual({
      membershipGrantId: grant.id,
    })
    expect(await rows('select price_mana from shop_orders')).toEqual([
      { price_mana: price },
    ])
  }
)

it('prices cosmetics against the current row on a ledger mismatch and blocks membership checkout', async () => {
  jest.spyOn(holidaySale, 'getActiveHolidaySale').mockReturnValue(undefined)
  const { grant } = await grantMembershipDays(pg, input)
  await rows(
    "update user_entitlements set metadata = null, entitlement_id = 'supporter-premium', expires_time = now() + interval '10 days'"
  )
  jest.spyOn(Date, 'now').mockReturnValue(grant.endsTime!)
  await purchase({ itemId: 'avatar-golden-border' }, { uid: userId })
  expect(log.error).toHaveBeenCalledWith(
    'Membership grant and supporter row disagree',
    { userId }
  )
  await expect(
    purchase({ itemId: 'supporter-basic' }, { uid: userId })
  ).rejects.toThrow(/disagree/)
  expect(await rows('select amount from txns')).toEqual([{ amount: 22500 }])
  expect(await rows('select status from membership_grants')).toEqual([
    { status: 'active' },
  ])
})

it.each([
  { itemId: 'avatar-golden-border', price: 22500 },
  { itemId: 'streak-forgiveness', price: 135 },
])(
  'uses the Premium grant at settlement to price and limit $itemId',
  async ({ itemId, price }) => {
    const start = Date.UTC(2020, 0, 1)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
    await rows('update users set data = $1 where id = $2', [
      { streakForgiveness: 2 },
      userId,
    ])
    const { grant } = await grantMembershipDays(pg, {
      ...input,
      tier: 'premium',
    })
    const checkoutTime = grant.endsTime! - 1
    clock.mockReturnValue(checkoutTime)
    moveClockDuringPurchase(grant.endsTime!)
    const sale = jest.spyOn(holidaySale, 'getActiveHolidaySale')

    await purchase({ itemId }, { uid: userId })
    expect(await rows('select amount from txns')).toEqual([{ amount: price }])
    expect(sale).toHaveBeenCalledWith(
      checkoutTime,
      holidaySale.HOLIDAY_SALE_CHARGE_GRACE_MS
    )
    expect((await supporter())?.metadata).toEqual({
      membershipGrantId: grant.id,
    })
  }
)

function mockPrintful(
  order = async () => Response.json({ result: { id: 42, status: 'draft' } })
) {
  return jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('Unexpected Printful request'))
    .mockResolvedValueOnce(Response.json({ result: [{ rate: '1' }] }))
    .mockImplementationOnce(order)
}

async function buyMerch(expectedTotal?: number) {
  const buy = shopPurchaseMerch as (
    props: Parameters<typeof shopPurchaseMerch>[0],
    auth: { uid: string }
  ) => Promise<unknown>
  const previousToken = process.env.PRINTFUL_API_TOKEN
  process.env.PRINTFUL_API_TOKEN = 'test'
  try {
    return await buy(
      {
        itemId: 'merch-wordmark-tshirt',
        variantId: '69e70ad8bc1045',
        shippingCost: 100,
        shipping: {
          name: 'Buyer',
          address1: '1 Main',
          city: 'Oakland',
          state: 'CA',
          zip: '94612',
          country: 'US',
        },
        expectedTotal,
      },
      { uid: userId }
    )
  } finally {
    if (previousToken === undefined) delete process.env.PRINTFUL_API_TOKEN
    else process.env.PRINTFUL_API_TOKEN = previousToken
  }
}

it.each(['due at settlement', 'ledger mismatch', 'expires during pricing'])(
  'prices merch at the checkout Premium discount (%s)',
  async (scenario) => {
    const now = Date.UTC(2020, 0, 1)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    const sale = jest.spyOn(holidaySale, 'getActiveHolidaySale')
    await rows(
      `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1,'supporter-premium',$2,false)`,
      [userId, new Date(now + 10 * DAY_MS)]
    )
    const { grant } = await legacyGrant('premium')
    const checkoutTime =
      scenario === 'expires during pricing'
        ? grant.endsTime! - 1
        : grant.endsTime!
    clock.mockReturnValue(checkoutTime)
    if (scenario === 'expires during pricing')
      moveClockDuringPurchase(grant.endsTime!)
    if (scenario === 'ledger mismatch')
      await rows(
        'update user_entitlements set metadata = null, expires_time = $1',
        [new Date(Date.now() + DAY_MS)]
      )
    const fetch = mockPrintful()
    await expect(buyMerch()).resolves.toMatchObject({ success: true })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(sale).toHaveBeenCalledWith(
      checkoutTime,
      holidaySale.HOLIDAY_SALE_CHARGE_GRACE_MS
    )
    expect(await rows('select status from membership_grants')).toEqual([
      { status: scenario === 'due at settlement' ? 'used' : 'active' },
    ])
    expect(
      await rows('select price_mana, printful_order_id from shop_orders')
    ).toEqual([{ price_mana: 4600, printful_order_id: '42' }])
    expect(await rows('select amount from txns')).toEqual([{ amount: 4600 }])
  }
)

it.each([
  [23, 100000],
  [23, 0],
  [48, 100000],
  [0, 100000],
])(
  'settles a restored renewal %ih overdue immediately after the scan (balance %i)',
  async (hours, balance) => {
    const end = Date.now()
    const durationMs = 4 * DAY_MS
    const start = end - durationMs
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
    const remainingMs = 0 - hours * HOUR_MS
    await rows('update users set balance = $1 where id = $2', [balance, userId])
    await rows(
      `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
    values ($1,'supporter-plus',$2,true)`,
      [userId, new Date(start + remainingMs)]
    )
    const issued = await legacyGrant('plus', durationMs)
    expect(issued.grant.pausedPaid).toMatchObject({
      remainingMs,
      autoRenew: true,
    })
    clock.mockReturnValue(end)
    await processMembershipRenewals()
    expect(await rows('select * from txns')).toHaveLength(0)
    expect(await processUserMembershipGrants(pg, userId)).toEqual({
      ended: issued.grant.id,
      extended: false,
      started: null,
    })

    const price = SUPPORTER_TIERS.plus.price
    const funded = balance >= price
    const paid = await supporter()
    expect(paid).toMatchObject({
      entitlementId: 'supporter-plus',
      expiresTime: funded ? end + 30 * DAY_MS : start + remainingMs,
      autoRenew: funded,
      metadata: undefined,
    })
    expect(getSupporterEntitlement(paid ? [paid] : [], end)).toEqual(
      funded ? paid : null
    )
    expect(
      await rows("select data->'data'->>'type' as type from user_notifications")
    ).toEqual([{ type: funded ? 'renewed' : 'cancelled' }])
    expect(createPushNotifications).toHaveBeenCalledTimes(1)
    await processMembershipRenewals()
    await processUserMembershipGrants(pg, userId)
    expect(
      await rows('select balance from users where id = $1', [userId])
    ).toEqual([{ balance: funded ? balance - price : balance }])
    expect(await rows('select from_id, category, amount from txns')).toEqual(
      funded
        ? [{ from_id: userId, category: 'MEMBERSHIP_PAYMENT', amount: price }]
        : []
    )
    expect(createPushNotifications).toHaveBeenCalledTimes(1)
  }
)

it.each(['advance', 'end-active'] as const)(
  'keeps the Monday 07:00 paid expiry on an unfunded restoration in %s mode',
  async (mode) => {
    const expiry = Date.UTC(2026, 10, 23, 7)
    const start = expiry + HOUR_MS
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
    await rows('update users set balance = 0')
    await rows(
      `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
      values ($1, 'supporter-basic', $2, true)`,
      [userId, new Date(expiry)]
    )
    const { grant } = await legacyGrant()
    expect(grant.pausedPaid?.remainingMs).toBe(-HOUR_MS)
    const early = mode === 'end-active'
    clock.mockReturnValue(early ? start + DAY_MS : grant.endsTime!)
    await processUserMembershipGrants(pg, userId, mode)
    expect(await supporter()).toMatchObject({
      expiresTime: expiry,
      autoRenew: false,
    })
    expect(
      await rows('select status, duration_ms from membership_grants')
    ).toEqual([
      {
        status: early ? 'banked' : 'used',
        duration_ms: early ? 2 * DAY_MS : 3 * DAY_MS,
      },
    ])
    expect(await rows('select * from txns')).toEqual([])
  }
)

it('cancels a paid renewal beyond the 25-hour access grace period', async () => {
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
    values ($1,'supporter-basic',now() - interval '2 days',true)`,
    [userId]
  )
  await cancel({}, { uid: userId })
  await processMembershipRenewals()
  expect((await supporter())?.autoRenew).toBe(false)
  expect(await rows('select * from txns')).toEqual([])
})

it('renews a membership due at PostgreSQL microsecond precision when the scheduler clock lags', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 0.5)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1,'supporter-basic',now(),true)`,
    [userId]
  )
  // PGlite uses Date.now() at BEGIN. Its transaction timestamp stays fixed afterward.
  const transact = testClient.tx
  jest.spyOn(testClient, 'tx').mockImplementationOnce((options, fn) =>
    transact(options, (t) => {
      clock.mockReturnValue(now - 100)
      return fn(t)
    })
  )
  await processMembershipRenewals()
  expect(await rows('select amount from txns')).toEqual([
    { amount: SUPPORTER_TIERS.basic.price },
  ])
  expect((await supporter())?.expiresTime).toBe(now + 30 * DAY_MS)
})

it('publishes one debit and notice when a scheduled renewal retries after the debit', async () => {
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
    values ($1,'supporter-plus',now() - interval '23 hours',true)`,
    [userId]
  )
  jest
    .spyOn(tx, 'none')
    .mockRejectedValueOnce(
      Object.assign(new Error('retry expiry update'), { code: '40001' })
    )
  await processMembershipRenewals()
  expect(relayMembershipBroadcast).toHaveBeenCalledTimes(1)
  expect(relayMembershipBroadcast).toHaveBeenCalledWith(userId)
  const price = SUPPORTER_TIERS.plus.price
  expect(await rows('select amount from txns')).toEqual([{ amount: price }])
  expect(broadcastUpdatedUser).toHaveBeenCalledTimes(1)
  expect(broadcastUpdatedUser).toHaveBeenCalledWith(
    expect.objectContaining({ balance: 100000 - price })
  )
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
})

it('broadcasts the membership debit only for the committed checkout attempt', async () => {
  const insert = jest.spyOn(tx, 'none')
  insert.mockRejectedValueOnce(
    Object.assign(new Error('retry order insert'), { code: '40001' })
  )
  await purchase({ itemId: 'supporter-basic' }, { uid: userId })
  expect(await rows('select amount from txns')).toEqual([
    { amount: SUPPORTER_TIERS.basic.price },
  ])
  const debits = jest
    .mocked(broadcastUpdatedUser)
    .mock.calls.filter(([user]) => user.balance !== undefined)
  expect(debits).toHaveLength(1)
  expect(debits[0][0].balance).toBe(100000 - SUPPORTER_TIERS.basic.price)
})

it('allows starts by default and requires an explicit false switch for rollback apply', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  await rows(
    "delete from system_trading_status where token = 'MEMBERSHIP_GRANTS'"
  )
  const { grant, outcome } = await grantMembershipDays(pg, input)
  expect(outcome).toBe('started')
  expect(
    await rows(
      "select status from system_trading_status where token = 'MEMBERSHIP_GRANTS'"
    )
  ).toEqual([{ status: true }])
  await endActiveMembershipGrants(pg, false)
  await expect(endActiveMembershipGrants(pg, true)).rejects.toThrow(
    '--apply requires'
  )
  await setStartsEnabled(true)
  await expect(endActiveMembershipGrants(pg, true)).rejects.toThrow(
    '--apply requires'
  )
  expect((await supporter())?.metadata).toEqual({ membershipGrantId: grant.id })
  expect(relayMembershipBroadcast).not.toHaveBeenCalled()
  await setStartsEnabled(false)
  await endActiveMembershipGrants(pg, true)
  expect(relayMembershipBroadcast).toHaveBeenCalledTimes(1)
  expect(relayMembershipBroadcast).toHaveBeenCalledWith(userId, 'DEV')
  expect(await supporter()).toBeNull()
  expect(await rows('select status from membership_grants')).toEqual([
    { status: 'banked' },
  ])
})

it('previews and rolls back on database time when the operator clock is ten minutes slow', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  const output = jest.spyOn(console, 'log').mockImplementation(() => {})
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
    values ($1,'supporter-basic',$2,true)`,
    [userId, new Date(now + HOUR_MS)]
  )
  const active = await legacyGrant('plus', DAY_MS)
  await grantMembershipDays(pg, { ...input, sourceId: 'next' })
  await setStartsEnabled(false)
  const rollbackTime = now + 5 * MINUTE_MS
  const operatorTime = rollbackTime - 10 * MINUTE_MS
  const remainingMs = DAY_MS - 5 * MINUTE_MS
  // PGlite captures Date.now() at statement/transaction start. Keep a fractional
  // database millisecond and skew only the operator clock after each snapshot.
  clock.mockReturnValue(rollbackTime + 0.5)
  jest
    .spyOn(testClient, 'manyOrNone')
    .mockImplementationOnce(async (sql, params) => {
      const activeGrants = await rows(sql, params)
      clock.mockReturnValue(operatorTime)
      return activeGrants
    })
  await endActiveMembershipGrants(pg)
  expect(output).toHaveBeenCalledWith(
    `Grant ${active.grant.id} for ${userId} would re-bank ${remainingMs} ms.`
  )
  clock.mockReturnValue(rollbackTime + 0.5)
  const transact = testClient.tx
  jest.spyOn(testClient, 'tx').mockImplementationOnce((options, fn) =>
    transact(options, (t) => {
      clock.mockReturnValue(operatorTime)
      return fn(t)
    })
  )
  expect(await processUserMembershipGrants(pg, userId, 'end-active')).toEqual({
    ended: active.grant.id,
    extended: false,
    started: null,
  })
  expect(await processUserMembershipGrants(pg, userId, 'end-active')).toEqual({
    ended: null,
    extended: false,
    started: null,
  })
  await processMembershipGrants()
  expect(await supporter()).toMatchObject({
    entitlementId: 'supporter-basic',
    expiresTime: rollbackTime + HOUR_MS,
    autoRenew: true,
    metadata: undefined,
  })
  expect(await grantMembershipDays(pg, input)).toMatchObject({
    outcome: 'duplicate',
    grant: {
      id: active.grant.id,
      status: 'banked',
      durationMs: remainingMs,
      startedTime: null,
      endsTime: null,
      pausedPaid: null,
      endedTime: null,
      note: expect.stringContaining('Ended early'),
    },
  })
  expect(
    await rows('select status, duration_ms from membership_grants order by id')
  ).toEqual([
    { status: 'banked', duration_ms: remainingMs },
    { status: 'banked', duration_ms: input.durationMs },
  ])
})

it('shows the disabled switch for running days even with an empty bank', async () => {
  const auth = { uid: userId }
  await grantMembershipDays(pg, input)
  await setStartsEnabled(false)
  const view = getMembershipGrants as Handler
  expect(await view({}, auth)).toMatchObject({
    startsDisabled: true,
    active: { tier: 'plus' },
    banked: [],
  })
  await purchase({ itemId: 'supporter-basic' }, auth)
  expect(await view({}, auth)).toMatchObject({
    startsDisabled: true,
    active: null,
    banked: [{ tier: 'plus' }],
  })
  await setStartsEnabled(true)
  expect(await view({}, auth)).toMatchObject({ startsDisabled: false })
})

it('keeps an eligible award banked through issuance, the grant job and checkout while starts are disabled', async () => {
  await setStartsEnabled(false)
  expect(await grantMembershipDays(pg, input)).toMatchObject({
    outcome: 'banked',
  })
  await processMembershipGrants()
  expect(await supporter()).toBeNull()
  await purchase({ itemId: 'supporter-basic' }, { uid: userId })
  expect(await rows('select amount from txns')).toEqual([
    { amount: SUPPORTER_TIERS.basic.price },
  ])
  expect(await supporter()).toMatchObject({
    entitlementId: 'supporter-basic',
    autoRenew: true,
    metadata: undefined,
  })
  expect(await rows('select status from membership_grants')).toEqual([
    { status: 'banked' },
  ])
})

it('renews paid time with an eligible banked grant while starts are disabled', async () => {
  const now = Date.now()
  await bankPlusBehindPremium(now, true)
  await setStartsEnabled(false)
  await processMembershipRenewals()
  expect(await rows('select amount from txns')).toEqual([
    { amount: SUPPORTER_TIERS.premium.price },
  ])
  expect(await supporter()).toMatchObject({
    entitlementId: 'supporter-premium',
    expiresTime: now + 30 * DAY_MS,
  })
  expect(await rows('select status from membership_grants')).toEqual([
    { status: 'banked' },
  ])
})

it('restores legacy paid time without chaining when starts are disabled', async () => {
  const end = Date.now() - HOUR_MS
  const start = end - input.durationMs
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
  await rows(
    "insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew) values ($1, 'supporter-basic', $2, true)",
    [userId, new Date(start + DAY_MS)]
  )
  await legacyGrant()
  await setStartsEnabled(false)
  await grantMembershipDays(pg, { ...input, sourceId: 'next' })
  clock.mockReturnValue(end)
  await processMembershipGrants()
  expect(await supporter()).toMatchObject({
    entitlementId: 'supporter-basic',
    expiresTime: end + DAY_MS,
    metadata: undefined,
  })
  expect(
    await rows('select status from membership_grants order by id')
  ).toEqual([{ status: 'used' }, { status: 'banked' }])
})

it.each([
  { path: 'owner view', enabled: true },
  { path: 'owner view', enabled: false },
  { path: 'checkout', enabled: true },
  { path: 'checkout', enabled: false },
])(
  'settles a due grant on owner read and rolls it back on refusal ($path, enabled = $enabled)',
  async ({ path, enabled }) => {
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await rows(
      `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1,'supporter-basic',$2,true)`,
      [userId, new Date(now + 5 * DAY_MS)]
    )
    const first = await legacyGrant('premium')
    await grantMembershipDays(pg, { ...input, sourceId: 'next' })
    const end = first.grant.endsTime!
    clock.mockReturnValue(end)
    await setStartsEnabled(enabled)
    if (path === 'owner view') {
      expect(
        await (getMembershipGrants as Handler)({}, { uid: userId })
      ).toMatchObject({
        active: enabled ? { tier: 'plus' } : null,
      })
    } else {
      const before = await supporter()
      await expect(
        purchase({ itemId: 'supporter-basic' }, { uid: userId })
      ).rejects.toMatchObject({
        code: 409,
      })
      expect(await supporter()).toEqual(before)
      expect(
        await rows('select status from membership_grants order by id')
      ).toEqual([{ status: 'active' }, { status: 'banked' }])
      expect(await rows('select * from membership_notice_deliveries')).toEqual(
        []
      )
      expect(await rows('select * from txns')).toEqual([])
      expect(await rows('select * from shop_orders')).toEqual([])
      return
    }
    expect((await supporters()).paid).toMatchObject({
      entitlementId: 'supporter-basic',
      expiresTime: end + 5 * DAY_MS,
      autoRenew: true,
      metadata: undefined,
    })
    expect(
      await rows('select status from membership_grants order by id')
    ).toEqual([{ status: 'used' }, { status: enabled ? 'active' : 'banked' }])
    expect(await rows('select * from shop_orders')).toEqual([])
  }
)

async function expireGrantOverPaidMembership(
  remaining: number,
  autoRenew = false,
  tier: SupporterTier = input.tier
) {
  const start = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1, 'supporter-basic', $2, $3)`,
    [userId, new Date(start + remaining), autoRenew]
  )
  const { grant } = await legacyGrant(tier, 4 * DAY_MS)
  const end = grant.endsTime!
  clock.mockReturnValue(end)
  return end
}

function setApiClockSkew(dbNow: number, skewMs: number) {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(dbNow + skewMs)
  const transact = testClient.tx
  jest.spyOn(testClient, 'tx').mockImplementation((options, fn) => {
    // PGlite captures Date.now() at BEGIN. Move only the API clock afterward.
    clock.mockReturnValue(dbNow)
    return transact(options, (t) => {
      clock.mockReturnValue(dbNow + skewMs)
      return fn(t)
    })
  })
}

it.each(['owner view', 'checkout', 'grant issuance'])(
  'keeps the last 30 seconds of a grant in %s when the API clock is a minute fast',
  async (path) => {
    const end = await expireGrantOverPaidMembership(0, true)
    setApiClockSkew(end - 30_000, MINUTE_MS)

    if (path === 'owner view') {
      const queue = jest.spyOn(betsQueue, 'enqueueFn')
      await expect(
        (getMembershipGrants as Handler)({}, { uid: userId })
      ).resolves.toMatchObject({ active: { endsTime: end } })
      expect(queue).not.toHaveBeenCalled()
    } else if (path === 'checkout') {
      await expect(
        purchase(
          { itemId: 'supporter-premium', expectedPrice: 0 },
          { uid: userId }
        )
      ).rejects.toMatchObject({ code: 409 })
    } else {
      await expect(
        grantMembershipDays(pg, { ...input, sourceId: 'next' })
      ).resolves.toMatchObject({ outcome: 'banked' })
    }

    expect(
      await rows('select status from membership_grants where source_id = $1', [
        input.sourceId,
      ])
    ).toEqual([{ status: 'active' }])
    expect(await rows('select amount from txns')).toEqual([])
    expect(
      await rows('select balance from users where id = $1', [userId])
    ).toEqual([{ balance: 100000 }])
  }
)

it('settles the queued owner view at database expiry when the API clock lags', async () => {
  const end = await expireGrantOverPaidMembership(0, true)
  setApiClockSkew(end, -MINUTE_MS)

  await expect(
    (getMembershipGrants as Handler)({}, { uid: userId })
  ).resolves.toMatchObject({ active: null })
  expect(await rows('select amount from txns')).toEqual([
    { amount: SUPPORTER_TIERS.basic.price },
  ])
})

const ceilingCases = [
  {
    item: 'cosmetic',
    price: 25000,
    confirmed: 22500,
    buy: (expectedPrice: number) =>
      purchase(
        { itemId: 'avatar-golden-border', expectedPrice },
        { uid: userId }
      ),
  },
  { item: 'merch', price: 5100, confirmed: 4600, buy: buyMerch },
]

it.each(ceilingCases)(
  'refuses a higher $item price while committing the grant restoration',
  async ({ item, price, confirmed, buy }) => {
    jest.spyOn(holidaySale, 'getActiveHolidaySale').mockReturnValue(undefined)
    const end = await expireGrantOverPaidMembership(DAY_MS, false, 'premium')
    const clock = jest
      .spyOn(Date, 'now')
      .mockReturnValue(item === 'merch' ? end - 1 : end)
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('Unexpected Printful request'))
      .mockImplementationOnce(async () => {
        // The buyer still had Premium when the shipping-rate check started.
        clock.mockReturnValue(end)
        return Response.json({ result: [{ rate: '1' }] })
      })
    await expect(buy(confirmed)).rejects.toMatchObject({
      code: 409,
      details: item === 'merch' ? { total: price } : { price },
      message: `The price changed to M$${price.toLocaleString(
        'en-US'
      )}. Please check and confirm again.`,
    })
    expect(await supporter()).toMatchObject({
      entitlementId: 'supporter-basic',
      expiresTime: end + DAY_MS,
      metadata: undefined,
    })
    expect(await rows('select status from membership_grants')).toEqual([
      { status: 'used' },
    ])
    expect(await rows('select * from shop_orders')).toEqual([])
    expect(await rows('select * from txns')).toEqual([])
    expect(
      await rows('select balance from users where id = $1', [userId])
    ).toEqual([{ balance: 100000 }])
    expect(fetch).toHaveBeenCalledTimes(item === 'merch' ? 1 : 0)
  }
)

describe.each(ceilingCases)('$item checkout', ({ price, buy }) => {
  it.each([0, 500])(
    'charges the computed price with a ceiling %i mana above it',
    async (extra) => {
      jest.spyOn(holidaySale, 'getActiveHolidaySale').mockReturnValue(undefined)
      mockPrintful()
      await expect(buy(price + extra)).resolves.toMatchObject({ success: true })
      expect(await rows('select price_mana from shop_orders')).toEqual([
        { price_mana: price },
      ])
      expect(await rows('select amount from txns')).toEqual([{ amount: price }])
      expect(
        await rows('select balance from users where id = $1', [userId])
      ).toEqual([{ balance: 100000 - price }])
    }
  )
})

it.each(['FAILED', 'CANCELLED'])(
  'refunds a merch order exactly once when Printful fails (final status %s)',
  async (status) => {
    jest.spyOn(holidaySale, 'getActiveHolidaySale').mockReturnValue(undefined)
    const error = new Error('Printful unavailable')
    mockPrintful(async () => {
      if (status === 'CANCELLED') {
        const { id } = await pg.one<{ id: string }>(
          'select id from shop_orders'
        )
        await (cancelMerchOrder as Handler)(
          { orderId: id },
          { uid: ENV_CONFIG.adminIds[0] }
        )
      }
      throw error
    })

    await expect(buyMerch(5100)).rejects.toBe(error)
    expect(await rows('select status from shop_orders')).toEqual([{ status }])
    expect(
      await rows('select from_id, to_id, amount from txns order by id')
    ).toEqual([
      { from_id: userId, to_id: 'BANK', amount: 5100 },
      { from_id: 'BANK', to_id: userId, amount: 5100 },
    ])
    expect(
      await rows('select balance from users where id = $1', [userId])
    ).toEqual([{ balance: 100000 }])
    expect(
      jest.mocked(broadcastUpdatedUser).mock.calls.map(([u]) => u.balance)
    ).toEqual([94900, 100000])
  }
)

it('only broadcasts the committed charge when the merch refund status update fails', async () => {
  jest.spyOn(holidaySale, 'getActiveHolidaySale').mockReturnValue(undefined)
  mockPrintful(async () => new Response('order failed', { status: 500 }))
  jest.spyOn(console, 'error').mockImplementation(() => {})
  await db.exec(
    "alter table shop_orders add constraint reject_failed_status check (status <> 'FAILED')"
  )
  try {
    await expect(buyMerch(5100)).rejects.toThrow(/reject_failed_status/)
    expect(
      await rows('select balance from users where id = $1', [userId])
    ).toEqual([{ balance: 94900 }])
    expect(await rows('select amount from txns')).toEqual([{ amount: 5100 }])
    expect(await rows('select status from shop_orders')).toEqual([
      { status: 'PENDING_FULFILLMENT' },
    ])
    expect(broadcastUpdatedUser).toHaveBeenCalledTimes(1)
    expect(broadcastUpdatedUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: userId, balance: 94900 })
    )
  } finally {
    await db.exec(
      'alter table shop_orders drop constraint reject_failed_status'
    )
  }
})

it('commits a natural restoration and notice when a non-membership order is refused', async () => {
  const end = await expireGrantOverPaidMembership(DAY_MS)
  const refusal = new APIError(403, 'Insufficient balance')
  const publisher = { broadcast: jest.fn(), notify: jest.fn() }
  await expect(
    checkout.runShopCheckout(
      userId,
      false,
      async (savepoint) => {
        await savepoint.none('update users set balance = 0 where id = $1', [
          userId,
        ])
        throw refusal
      },
      publisher
    )
  ).rejects.toBe(refusal)
  expect(
    await rows('select balance from users where id = $1', [userId])
  ).toEqual([{ balance: 100000 }])
  expect(await rows('select status from membership_grants')).toEqual([
    { status: 'used' },
  ])
  expect(await supporter()).toMatchObject({
    entitlementId: 'supporter-basic',
    expiresTime: end + DAY_MS,
    autoRenew: false,
  })
  expect(
    await rows(`select data->'data'->>'expiryReason' as reason from user_notifications
    join membership_notice_deliveries on notification_id = notice_key`)
  ).toEqual([{ reason: 'cancelled' }])
  expect(publisher.broadcast).not.toHaveBeenCalled()
  expect(publisher.notify).not.toHaveBeenCalled()
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
})

it.each([
  {
    itemId: 'supporter-basic',
    remaining: DAY_MS,
    resubscribes: true,
    retry: false,
  },
  {
    itemId: 'avatar-golden-border',
    remaining: 2.5 * DAY_MS,
    resubscribes: false,
    retry: false,
  },
  {
    itemId: 'avatar-golden-border',
    remaining: DAY_MS,
    resubscribes: false,
    retry: true,
  },
])(
  'revalidates the restored paid expiry in the purchase of $itemId (retry inbox insert = $retry)',
  async ({ itemId, remaining, resubscribes, retry }) => {
    const end = await expireGrantOverPaidMembership(remaining)
    const transactions = jest.spyOn(testClient, 'tx')
    if (retry) {
      jest
        .spyOn(notifications, 'insertNotificationRow')
        .mockRejectedValueOnce(
          Object.assign(new Error('retry inbox insert'), { code: '40001' })
        )
    } else {
      moveClockDuringPurchase(end + HOUR_MS)
    }
    await purchase({ itemId }, { uid: userId })
    expect(transactions).toHaveBeenCalledTimes(retry ? 2 : 1)
    expect(getUser).toHaveBeenCalledTimes(retry ? 2 : 1)
    expect(await rows('select item_id from shop_orders')).toEqual([
      { item_id: itemId },
    ])
    expect(await rows('select amount from txns')).toHaveLength(1)
    expect(await supporter()).toMatchObject({
      autoRenew: resubscribes,
      expiresTime: resubscribes ? end + 30 * DAY_MS : end + remaining,
    })
    const expected = resubscribes ? [] : [{ reason: 'cancelled', created: end }]
    const notices = () =>
      rows(`select data->'data'->>'expiryReason' as reason,
    data->'createdTime' as created from user_notifications`)
    expect(await notices()).toEqual(expected)
    expect(createPushNotifications).toHaveBeenCalledTimes(expected.length)
    await checkSubscriptionExpiry()
    expect(await notices()).toEqual(expected)
    expect(
      await rows('select notice_key from membership_notice_deliveries')
    ).toHaveLength(expected.length)
    expect(createPushNotifications).toHaveBeenCalledTimes(expected.length)
  }
)

it('broadcasts before checkout returns and continues delivery after a notification fails', async () => {
  await bankPlusBehindPremium(Date.now(), false, 4 * HOUR_MS)
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const error = new Error('transition notification failed')
  jest
    .spyOn(membershipGrants, 'notifyGrantTransition')
    .mockImplementationOnce(async () => {
      await pending
      throw error
    })
  const broadcastError = new Error('transition broadcast failed')
  jest.mocked(broadcastUpdatedUser).mockImplementationOnce(() => {
    throw broadcastError
  })
  const publisher = { broadcast: jest.fn(), notify: jest.fn() }
  let published: Promise<void> | undefined
  try {
    expect(
      await runShopCheckout(
        userId,
        false,
        async () => 'purchased',
        publisher,
        (work) => {
          published = work
        }
      )
    ).toBe('purchased')
    expect(publisher.broadcast).toHaveBeenCalledWith('purchased')
    expect(publisher.notify).not.toHaveBeenCalled()
    expect(createPushNotifications).not.toHaveBeenCalled()
  } finally {
    release()
    await published
  }
  expect(log.error).toHaveBeenCalledWith(
    'Failed to publish shop checkout notification',
    { userId, error }
  )
  expect(log.error).toHaveBeenCalledWith(
    'Failed to broadcast shop user state',
    { userId, error: broadcastError }
  )
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  expect(publisher.notify).toHaveBeenCalledWith('purchased')
  expect(
    jest.mocked(createPushNotifications).mock.invocationCallOrder[0]
  ).toBeLessThan(publisher.notify.mock.invocationCallOrder[0])
})

it('broadcasts the renewal and purchase balances in order before returning with a push pending', async () => {
  await expireGrantOverPaidMembership(-HOUR_MS, true)
  jest.mocked(broadcastUpdatedUser).mockClear()
  jest.spyOn(holidaySale, 'getActiveHolidaySale').mockReturnValue(undefined)
  jest.mocked(getNotificationDestinationsForUser).mockReturnValueOnce({
    sendToBrowser: false,
    sendToMobile: true,
    sendToEmail: false,
    urlToManageThisNotification: '',
  })
  let release!: () => void
  const pending = new Promise<number>((resolve) => {
    release = () => resolve(1)
  })
  jest.mocked(createPushNotifications).mockReturnValueOnce(pending)
  let published: Promise<void> | undefined
  jest
    .mocked(checkout.runShopCheckout)
    .mockImplementation((id, membership, buy, publisher) =>
      runShopCheckout(id, membership, buy, publisher, (work) => {
        published = work
      })
    )
  try {
    await purchase({ itemId: 'avatar-golden-border' }, { uid: userId })
    const afterRenewal = 100000 - SUPPORTER_TIERS.basic.price
    const broadcasts = jest.mocked(broadcastUpdatedUser).mock
    expect(
      broadcasts.calls.flatMap(([u]) =>
        u.balance === undefined ? [] : [u.balance]
      )
    ).toEqual([afterRenewal, afterRenewal - 25000])
    expect(createPushNotifications).toHaveBeenCalledTimes(1)
    expect(
      broadcasts.invocationCallOrder[broadcasts.calls.length - 1]
    ).toBeLessThan(
      jest.mocked(createPushNotifications).mock.invocationCallOrder[0]
    )
  } finally {
    release()
    await published
  }
})

it.each(['owner view', 'admin grant'])(
  'broadcasts the %s renewal before a concurrent cosmetic checkout takes the user slot',
  async (path) => {
    await expireGrantOverPaidMembership(-HOUR_MS, true)
    await setStartsEnabled(false)
    jest.spyOn(holidaySale, 'getActiveHolidaySale').mockReturnValue(undefined)
    jest.mocked(broadcastUpdatedUser).mockClear()
    const balances = () =>
      jest
        .mocked(broadcastUpdatedUser)
        .mock.calls.flatMap(([u]) =>
          u.balance === undefined ? [] : [u.balance]
        )

    // Start checkout after the renewal commits but before its transaction
    // promise returns to the handler that broadcasts the new balance.
    let cosmetic: Promise<unknown> | undefined
    let balancesAtCheckout: number[] | undefined
    const transact = testClient.tx.bind(testClient)
    const transactions = jest.spyOn(testClient, 'tx')
    transactions.mockImplementation(async (...args) => {
      const result = await transact(...args)
      if (
        (await rows("select 1 from txns where category = 'MEMBERSHIP_PAYMENT'"))
          .length
      ) {
        transactions.mockImplementationOnce((...next) => {
          balancesAtCheckout = balances()
          return transact(...next)
        })
        cosmetic = purchase({ itemId: 'avatar-golden-border' }, { uid: userId })
      }
      return result
    })
    if (path === 'owner view') {
      await (getMembershipGrants as Handler)({}, { uid: userId })
    } else {
      await issue(
        {
          userId,
          tier: 'basic',
          days: 1,
          key: 'admin-ticket',
          note: 'test grant',
        },
        { uid: ENV_CONFIG.adminIds[0] }
      )
    }
    await expect(cosmetic).resolves.toMatchObject({ success: true })
    expect(balancesAtCheckout).toEqual([99500])
    expect(balances()).toEqual([99500, 74500])
    expect(
      await rows('select balance from users where id = $1', [userId])
    ).toEqual([{ balance: balances().at(-1) }])
  }
)

it('uses the restored paid credit for a purchase made at the free expiry', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1,'supporter-basic',$2,false)`,
    [userId, new Date(now + 15 * DAY_MS)]
  )
  const { grant } = await legacyGrant()
  clock.mockReturnValue(grant.endsTime!)
  // Three days have elapsed since the stored expiry was captured.
  const credit = (SUPPORTER_TIERS.basic.price * 12) / 30
  expect(
    await purchase({ itemId: 'supporter-plus' }, { uid: userId })
  ).toMatchObject({
    success: true,
    upgradeCredit: credit,
    entitlement: { entitlementId: 'supporter-plus', autoRenew: true },
  })
  expect(await rows('select amount from txns')).toEqual([
    { amount: SUPPORTER_TIERS.plus.price - credit },
  ])
  expect(await rows('select status from membership_grants')).toEqual([
    { status: 'used' },
  ])
})

it('shows the next banked Pro grant in the notice and owner view', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await grantMembershipDays(pg, {
    ...input,
    tier: 'premium',
    durationMs: 4 * DAY_MS,
  })
  await grantMembershipDays(pg, { ...input, sourceId: 'banked-pro' })
  clock.mockReturnValue(now + DAY_MS)
  const next = { kind: 'free', tier: 'plus' }
  expect(
    await (getMembershipGrants as Handler)({}, { uid: userId })
  ).toMatchObject({ next })
  await checkSubscriptionExpiry()
  expect(
    await rows(
      "select data->'data'->'nextMembership' as next from user_notifications"
    )
  ).toEqual([{ next }])
  expect(jest.mocked(createPushNotifications).mock.calls[0][0][0][3]).toContain(
    'banked free Pro days start next'
  )
})

it('counts free access separately from live paid time and renewal choice', async () => {
  const stats = getShopStats as (p: { limitDays: number }) => Promise<unknown>
  await rows(
    `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
    values ($1,'supporter-basic',now()+interval '20 days',true)`,
    [userId]
  )
  await grantMembershipDays(pg, { ...input, tier: 'premium' })
  await rows("insert into users (id) values ('free-only')")
  await grantMembershipDays(pg, { ...input, userId: 'free-only' })
  expect(await stats({ limitDays: 1 })).toMatchObject({
    freeDayMembers: 2,
    subscribersByTier: [{ tier: 'basic', count: 1, autoRenewCount: 1 }],
  })
  await cancel({}, { uid: userId })
  expect(await stats({ limitDays: 1 })).toMatchObject({
    freeDayMembers: 2,
    subscribersByTier: [{ tier: 'basic', count: 1, autoRenewCount: 0 }],
  })
})

it('counts an exhausted paid row only while it can still renew', async () => {
  const stats = getShopStats as (p: { limitDays: number }) => Promise<unknown>
  await rows(
    `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
    values ($1,'supporter-basic',now()-interval '2 days',true)`,
    [userId]
  )
  const paid = [{ tier: 'basic', count: 1, autoRenewCount: 1 }]
  expect(await stats({ limitDays: 1 })).toMatchObject({
    freeDayMembers: 0,
    subscribersByTier: paid,
  })
  await setStartsEnabled(false)
  await grantMembershipDays(pg, input)
  await setStartsEnabled(true)
  expect(await stats({ limitDays: 1 })).toMatchObject({
    freeDayMembers: 0,
    subscribersByTier: paid,
  })
  await cancel({}, { uid: userId })
  await processMembershipGrants()
  expect(await stats({ limitDays: 1 })).toMatchObject({
    freeDayMembers: 1,
    subscribersByTier: [],
  })
})

it.each([
  {
    remaining: 2.5 * DAY_MS,
    autoRenew: false,
    balance: 100000,
    reason: 'cancelled',
  },
  {
    remaining: 3 * DAY_MS,
    autoRenew: true,
    balance: 0,
    reason: 'insufficient_balance',
  },
  { remaining: 1, autoRenew: false, balance: 100000, reason: 'cancelled' },
  { remaining: HOUR_MS, autoRenew: true, balance: 100000, reason: null },
  {
    remaining: HOUR_MS,
    autoRenew: false,
    balance: 0,
    optedOut: true,
    reason: null,
  },
  { remaining: 3 * DAY_MS + 1, autoRenew: false, balance: 0, reason: null },
  { remaining: 0, autoRenew: false, balance: 0, reason: null },
])(
  'checks restored paid expiry immediately ($remaining ms left, auto-renew $autoRenew, balance $balance)',
  async ({ remaining, autoRenew, balance, optedOut, reason }) => {
    const end = Date.UTC(2026, 10, 25, 18, 1) // 10:01 Pacific, after the daily scan.
    const durationMs = 4 * DAY_MS
    const start = end - durationMs
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
    await rows('update users set balance = $1 where id = $2', [balance, userId])
    await rows(
      "insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew) values ($1, 'supporter-basic', $2, $3)",
      [userId, new Date(start + remaining), autoRenew]
    )
    await legacyGrant('plus', durationMs)
    clock.mockReturnValue(end)
    if (optedOut)
      jest.mocked(getNotificationDestinationsForUser).mockReturnValueOnce({
        sendToBrowser: false,
        sendToMobile: false,
        sendToEmail: false,
        urlToManageThisNotification: '',
      })
    await processUserMembershipGrants(pg, userId)
    const notices = () =>
      rows(`select data->'data'->>'expiryReason' as reason from membership_notice_deliveries
      join user_notifications on notification_id = notice_key`)
    const expected = reason ? [{ reason }] : []
    expect(await notices()).toEqual(expected)
    await checkSubscriptionExpiry()
    expect(await notices()).toEqual(expected)
    expect(
      await rows('select notice_key from membership_notice_deliveries')
    ).toHaveLength(expected.length)
    expect(createPushNotifications).toHaveBeenCalledTimes(expected.length)
  }
)

it.each([true, false])(
  'sends one mobile-only paid expiry notice across reruns (auto-renew = %p)',
  async (autoRenew) => {
    // Both sides of midnight fall in the same 2?3 day warning window.
    const beforeMidnight = Date.UTC(2026, 10, 25, 23, 59)
    jest.useFakeTimers({
      now: beforeMidnight,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    })
    const prefs = jest.mocked(getNotificationDestinationsForUser)
    const mobileOnly = {
      sendToEmail: false,
      sendToBrowser: false,
      sendToMobile: true,
      urlToManageThisNotification: '',
    }
    prefs.mockReturnValueOnce(mobileOnly).mockReturnValueOnce(mobileOnly)
    await rows('update users set balance = 0')
    await rows(
      `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
    values ($1,'supporter-basic',$3,$2)`,
      [userId, autoRenew, new Date(beforeMidnight + 2.5 * DAY_MS)]
    )
    await checkSubscriptionExpiry()
    jest.setSystemTime(beforeMidnight + HOUR_MS)
    await checkSubscriptionExpiry()
    expect(createPushNotifications).toHaveBeenCalledTimes(1)
    expect(
      await rows('select notification_id from user_notifications')
    ).toHaveLength(0)
    expect(
      await rows('select user_id from membership_notice_deliveries')
    ).toEqual([{ user_id: userId }])
    const inbox = getNotifications as (
      p: { limit: number },
      auth: { uid: string }
    ) => Promise<unknown>
    expect(await inbox({ limit: 10 }, { uid: userId })).toEqual([])
  }
)

it.each(['initially immediate', 'initially deferred'])(
  'retries the notice after a failed inbox write or commit (%s)',
  async (timing) => {
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await grantMembershipDays(pg, { ...input, durationMs: 4 * DAY_MS })
    clock.mockReturnValue(now + 2 * DAY_MS)
    // The notice ID has no matching user. Exercise both INSERT and COMMIT failure.
    await db.exec(`alter table user_notifications add constraint fail_notice
      foreign key (notification_id) references users(id) deferrable ${timing}`)
    try {
      await checkSubscriptionExpiry()
      expect(await rows('select * from membership_notice_deliveries')).toEqual(
        []
      )
      expect(await rows('select * from user_notifications')).toEqual([])
      expect(broadcast).not.toHaveBeenCalled()
      expect(createPushNotifications).not.toHaveBeenCalled()
    } finally {
      await db.exec(
        'alter table user_notifications drop constraint fail_notice'
      )
    }
    await checkSubscriptionExpiry()
    await checkSubscriptionExpiry()
    expect(
      await rows(`select notice_key from membership_notice_deliveries
      join user_notifications on notice_key = notification_id`)
    ).toHaveLength(1)
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(createPushNotifications).toHaveBeenCalledTimes(1)
  }
)

it.each(['ownership', 'expiry', 'renewal'])(
  'skips a paid warning after a change of %s during the scan',
  async (change) => {
    const now = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(now)
    const durationMs = 2.5 * DAY_MS
    await rows(
      `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
    values ($1,'supporter-plus',$2,false)`,
      [userId, new Date(now + durationMs)]
    )
    jest
      .spyOn(testClient, 'manyOrNone')
      .mockImplementationOnce(async (sql, params) => {
        const batch = await rows(sql, params)
        if (change === 'ownership') {
          await rows('update user_entitlements set expires_time = now()')
          await grantMembershipDays(pg, { ...input, durationMs })
        } else if (change === 'expiry')
          await rows(
            "update user_entitlements set expires_time = expires_time + interval '1 microsecond'"
          )
        else {
          await rows('update users set balance = 0')
          await rows('update user_entitlements set auto_renew = true')
        }
        return batch
      })
    await checkSubscriptionExpiry()
    // Changing ownership activates a short grant with its own immediate notice.
    const reasons = change === 'ownership' ? [{ reason: 'free_days' }] : []
    expect(
      await rows(
        "select data->'data'->>'expiryReason' as reason from user_notifications"
      )
    ).toEqual(reasons)
    expect(
      await rows('select notice_key from membership_notice_deliveries')
    ).toHaveLength(reasons.length)
    expect(createPushNotifications).toHaveBeenCalledTimes(reasons.length)
  }
)

it('distinguishes separate paid expiry events for the same tier on the same day', async () => {
  await rows(
    `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
    values ($1,'supporter-plus',now()+interval '2.5 days',false)`,
    [userId]
  )
  await checkSubscriptionExpiry()
  await rows(
    "update user_entitlements set expires_time = expires_time + interval '1 microsecond'"
  )
  await checkSubscriptionExpiry()
  expect(
    await rows('select notice_key from membership_notice_deliveries')
  ).toHaveLength(2)
  expect(createPushNotifications).toHaveBeenCalledTimes(2)
})

it('delivers a cap-reduced four-hour grant notice at start and deduplicates a later scan', async () => {
  const now = Date.UTC(2026, 10, 25, 19) // 11:00 Pacific
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
     values ($1, 'supporter-premium', $2, true)`,
    [userId, new Date(now + 10 * DAY_MS)]
  )
  await setStartsEnabled(false)
  const held = await grantMembershipDays(pg, {
    ...input,
    durationMs: 30 * DAY_MS - 4 * HOUR_MS,
  })
  expect(held.outcome).toBe('banked')
  await setStartsEnabled(true)
  await rows(
    'update user_entitlements set auto_renew=false, expires_time=now()'
  )
  const { grant } = await grantMembershipDays(pg, {
    ...input,
    sourceId: 'short',
    tier: 'premium',
  })
  expect(grant).toMatchObject({
    status: 'active',
    durationMs: 4 * HOUR_MS,
    endsTime: now + 4 * HOUR_MS,
  })
  const noticeKey = `sub-expiry-grant-${grant.id}-${
    grant.endsTime! / 1000
  }.000000-free_days`
  expect(
    await rows(`select notice_key, data->'data' as payload from membership_notice_deliveries
    join user_notifications on notice_key = notification_id`)
  ).toEqual([
    {
      notice_key: noticeKey,
      payload: expect.objectContaining({
        expiryReason: 'free_days',
        grantEndsTime: grant.endsTime,
        nextMembership: { kind: 'free', tier: 'plus' },
      }),
    },
  ])
  expect(broadcast).toHaveBeenCalledTimes(1)
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  await checkSubscriptionExpiry()
  clock.mockReturnValue(now + DAY_MS)
  await checkSubscriptionExpiry()
  expect(
    await rows('select notice_key from membership_notice_deliveries')
  ).toHaveLength(1)
  expect(
    await rows('select notification_id from user_notifications')
  ).toHaveLength(1)
  expect(broadcast).toHaveBeenCalledTimes(1)
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
})

it.each([
  { duration: HOUR_MS + 1, immediate: true }, // Ends just after 10:00 Pacific.
  { duration: 3 * DAY_MS, immediate: true },
  { duration: 3 * DAY_MS + 1, immediate: false },
])(
  'checks the three-day warning window at activation for a grant lasting $duration ms',
  async ({ duration, immediate }) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 25, 17))
    await grantMembershipDays(pg, { ...input, durationMs: duration })
    expect(createPushNotifications).toHaveBeenCalledTimes(immediate ? 1 : 0)
  }
)

it.each([
  { remaining: 3 * DAY_MS + 1, eligible: false },
  { remaining: 3 * DAY_MS, eligible: true },
  { remaining: 1, eligible: true },
  { remaining: 0, eligible: false },
])(
  'checks the free notice window at $remaining ms remaining',
  async ({ remaining, eligible }) => {
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    const issued = await grantMembershipDays(pg, {
      ...input,
      durationMs: 4 * DAY_MS,
    })
    clock.mockReturnValue(issued.grant.endsTime! - remaining)
    await checkSubscriptionExpiry()
    expect(createPushNotifications).toHaveBeenCalledTimes(eligible ? 1 : 0)
  }
)

it('sends another notice when the same grant restarts with a new expiry', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  const issued = await grantMembershipDays(pg, { ...input, durationMs: DAY_MS })
  await checkSubscriptionExpiry()
  clock.mockReturnValue(now + HOUR_MS)
  await processUserMembershipGrants(pg, userId, 'end-active')
  clock.mockReturnValue(now + HOUR_MS + 1)
  expect((await processUserMembershipGrants(pg, userId)).started).toBe(
    issued.grant.id
  )
  await checkSubscriptionExpiry()
  await checkSubscriptionExpiry()
  expect(
    await rows(`select data->'data'->'grantEndsTime' as expiry from user_notifications
    order by expiry`)
  ).toEqual([{ expiry: now + DAY_MS }, { expiry: now + DAY_MS + 1 }])
  expect(
    await rows('select notice_key from membership_notice_deliveries')
  ).toHaveLength(2)
  expect(createPushNotifications).toHaveBeenCalledTimes(2)
})

it.each([false, true])(
  'sends a free-days expiry notice (paid membership paused = %p)',
  async (paid) => {
    const durationMs = (paid ? 2 : 1) * DAY_MS
    const endsTime = Date.UTC(2026, 10, 29, 2)
    jest.spyOn(Date, 'now').mockReturnValue(endsTime - durationMs)
    if (paid)
      await rows(
        "insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew) values ($1,'supporter-basic',$2,true)",
        [userId, new Date(endsTime + 20 * DAY_MS)]
      )
    const issued = paid
      ? await legacyGrant('plus', durationMs)
      : await grantMembershipDays(pg, { ...input, durationMs })
    await checkSubscriptionExpiry()
    await checkSubscriptionExpiry()
    expect(
      await rows('select notice_key from membership_notice_deliveries')
    ).toEqual([
      {
        notice_key: `sub-expiry-grant-${issued.grant.id}-${
          endsTime / 1000
        }.000000-free_days`,
      },
    ])
    expect(await rows('select data from user_notifications')).toEqual([
      {
        data: expect.objectContaining({
          sourceSlug: '/membership',
          data: expect.objectContaining({
            expiryReason: 'free_days',
            tierName: 'Pro',
            amount: 2500,
            grantEndsTime: issued.grant.endsTime,
            nextMembership: paid ? { kind: 'paid', tier: 'basic' } : null,
          }),
        }),
      },
    ])
    expect(createPushNotifications).toHaveBeenCalledTimes(1)
    const {
      rows: [inbox],
    } = await db.query<{ data: MembershipSubscriptionData }>(
      "select data->'data' as data from user_notifications"
    )
    const { tierName, grantEndsTime, amount, nextMembership } = inbox.data
    const inboxText = freeDaysExpiryMessage(
      tierName,
      grantEndsTime!,
      amount,
      nextMembership
    )
    expect(inboxText).toContain('Nov 28, 6:00 PM PT')
    expect(jest.mocked(createPushNotifications).mock.calls[0][0][0][3]).toBe(
      inboxText
    )
  }
)

it('restricts grants to admins and exposes the private ledger only through the owner view', async () => {
  const view = getMembershipGrants as Handler
  const request = {
    userId,
    tier: 'basic' as const,
    days: 2,
    note: 'internal support note',
    key: 'support-ticket-42',
  }
  await expect(issue(request, { uid: userId })).rejects.toMatchObject({
    code: 403,
  })
  expect(await issue(request, { uid: ENV_CONFIG.adminIds[0] })).toMatchObject({
    outcome: 'started',
  })
  expect(await issue(request, { uid: ENV_CONFIG.adminIds[0] })).toMatchObject({
    outcome: 'duplicate',
    grant: { sourceId: request.key },
  })
  expect(await rows('select id from membership_grants')).toHaveLength(1)
  await expect(view({ userId }, { uid: 'other' })).rejects.toMatchObject({
    code: 403,
  })
  const enqueue = jest.spyOn(betsQueue, 'enqueueFn')
  const result = await view({}, { uid: userId })
  expect(enqueue).not.toHaveBeenCalled()
  expect(result).toMatchObject({
    userId,
    active: { tier: 'basic', source: 'admin' },
    recentAdditions: [],
    remainingFreeMs: 0,
  })
  expect(JSON.stringify(result)).not.toContain(request.note)
  await db.exec(
    'create role grant_reader; grant select on membership_grants to grant_reader; set role grant_reader'
  )
  try {
    expect(await rows('select * from membership_grants')).toEqual([])
  } finally {
    await db.exec('reset role')
  }
})

it('persists the partial award and its note at the holding limit', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.now())
  await grantMembershipDays(pg, { ...input, durationMs: 29 * DAY_MS })
  const award = await grantMembershipDays(pg, {
    ...input,
    sourceId: 'second',
    note: 'Support adjustment',
  })
  expect(award).toMatchObject({
    outcome: 'banked',
    grant: {
      durationMs: DAY_MS,
      note: expect.stringContaining('Support adjustment Holding cap reduced'),
    },
  })
})

it('records a grant the holding cap cuts to nothing as a used receipt', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.now())
  await grantMembershipDays(pg, { ...input, durationMs: 30 * DAY_MS })
  const capped = await grantMembershipDays(pg, { ...input, sourceId: 'full' })
  expect(capped).toMatchObject({
    outcome: 'capped',
    grant: {
      status: 'used',
      durationMs: 0,
      note: expect.stringContaining('Holding cap reduced'),
    },
  })
  expect(
    await grantMembershipDays(pg, { ...input, sourceId: 'full' })
  ).toMatchObject({ outcome: 'duplicate', grant: { status: 'used' } })
})

// Tod, 29 Nov: trophy prizes queue in full rather than lose what's over.
it('banks the whole duration past the holding cap when uncapped', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.now())
  await grantMembershipDays(pg, { ...input, durationMs: 30 * DAY_MS })
  const queued = await grantMembershipDays(pg, {
    ...input,
    sourceId: 'queued',
    durationMs: 5 * DAY_MS,
    uncapped: true,
  })
  expect(queued).toMatchObject({
    outcome: 'banked',
    grant: { status: 'banked', durationMs: 5 * DAY_MS },
  })
  expect(queued.grant.note ?? '').not.toContain('Holding cap')
})

// Quiet activation defers delivery until the account batch commits.
it.each([false, true])(
  'sends an expiry notice as a short grant starts unless it starts quietly (%p)',
  async (quietStart) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 27, 2))
    await grantMembershipDays(pg, {
      ...input,
      durationMs: 2 * DAY_MS,
      quietStart,
    })
    expect(
      await rows('select notice_key from membership_notice_deliveries')
    ).toHaveLength(quietStart ? 0 : 1)
  }
)

it.each([
  ['one grant: warned', false, 1],
  ['another of the same tier queued behind it: not warned', true, 0],
])(
  'sends the notice for quiet grants once they are in (%s)',
  async (_, queued, notices) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 27, 2))
    await grantMembershipDays(pg, {
      ...input,
      durationMs: 2 * DAY_MS,
      quietStart: true,
    })
    if (queued)
      await grantMembershipDays(pg, {
        ...input,
        sourceId: 'next',
        durationMs: DAY_MS,
        uncapped: true,
        quietStart: true,
      })
    await writeCurrentExpiryNotice(pg, userId)
    await writeCurrentExpiryNotice(pg, userId)
    expect(
      await rows('select notice_key from membership_notice_deliveries')
    ).toHaveLength(notices)
  }
)

it('sends no free-days expiry notice when free days of the same tier start next', async () => {
  const endsTime = Date.UTC(2026, 10, 29, 2)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(endsTime - 10 * DAY_MS)
  // Ten days: too far off for a notice when it starts.
  await grantMembershipDays(pg, { ...input, durationMs: 10 * DAY_MS })
  await grantMembershipDays(pg, {
    ...input,
    sourceId: 'next',
    durationMs: 2 * DAY_MS,
    uncapped: true,
  })
  clock.mockReturnValue(endsTime - DAY_MS)
  await checkSubscriptionExpiry()
  expect(
    await rows('select notice_key from membership_notice_deliveries')
  ).toEqual([])
  expect(createPushNotifications).not.toHaveBeenCalled()
})

it.each([
  { ends: Date.UTC(2026, 10, 25), expected: 'Nov 24, 4:00 PM PT' },
  { ends: Date.UTC(2026, 6, 25), expected: 'Jul 24, 5:00 PM PT' },
])('formats the Pacific free-day expiry ($expected)', ({ ends, expected }) => {
  expect(formatMembershipDate(ends)).toBe(expected)
})

it('keeps schema rollout independent of history and supports old grant writers', async () => {
  await db.exec(`insert into txns (from_id,to_id,category,amount,data)
    values ('member','BANK','MEMBERSHIP_PAYMENT',500,'{"itemId":"supporter-basic"}')`)
  expect(await rows('select * from membership_payments')).toEqual([])
  await db.exec(`insert into membership_grants (user_id,tier,duration_ms,source,source_id,status)
    values ('member','basic',123,'admin','legacy','banked');
    insert into membership_grants (user_id,tier,duration_ms,granted_ms,source,source_id,status)
    values ('member','basic',123,456,'admin','current','banked');`)
  await checkMigrationLocks(paymentsBackfill, (locks) => {
    for (const table_name of ['users', 'txns', 'shop_orders'])
      expect(locks).toContainEqual({ table_name, mode: 'AccessShareLock' })
    expect(locks).not.toContainEqual({
      table_name: 'users',
      mode: 'ShareRowExclusiveLock',
    })
  })
  await db.exec(`insert into txns (from_id,to_id,category,amount,data)
    values ('member','BANK','MEMBERSHIP_PAYMENT',2500,'{"itemId":"supporter-plus"}')`)
  await db.exec(paymentsBackfill)
  expect(
    await rows('select kind from membership_payments order by id')
  ).toEqual([{ kind: 'start' }, { kind: 'change' }])
  expect(
    await rows('select granted_ms from membership_grants order by id')
  ).toEqual([{ granted_ms: 123 }, { granted_ms: 456 }])
})

it('resets Premium coverage at a fully credited Plus order before a return to Premium', async () => {
  await db.exec(`insert into txns (from_id,to_id,category,amount,created_time,data) values
    ('member','BANK','MEMBERSHIP_PAYMENT',10000,'2026-10-01','{"itemId":"supporter-premium"}'),
    ('member','BANK','MEMBERSHIP_PAYMENT',9517,'2026-10-12','{"itemId":"supporter-premium"}');
    insert into shop_orders(user_id,item_id,price_mana,status,created_time,txn_id) values
    ('member','supporter-basic',0,'COMPLETED','2026-10-11',null),
    ('member','supporter-basic',0,'CANCELLED','2026-10-13',null),
    ('member','supporter-basic',0,'COMPLETED','2026-10-13',123),
    ('member','other',0,'COMPLETED','2026-10-13',null)`)
  await db.exec(paymentsBackfill)
  await db.exec(paymentsBackfill)
  expect(
    await rows(`select tier, kind, amount_mana, period_start::date::text as start,
      period_end::date::text as finish, exists (select 1 from shop_orders
        where 'shop-order:' || id = external_id) as credited
      from membership_payments order by created_time`)
  ).toEqual([
    {
      tier: 'premium',
      kind: 'start',
      amount_mana: 10000,
      start: '2026-10-01',
      finish: '2026-10-31',
      credited: false,
    },
    {
      tier: 'basic',
      kind: 'change',
      amount_mana: 0,
      start: '2026-10-11',
      finish: '2026-11-10',
      credited: true,
    },
    {
      tier: 'premium',
      kind: 'change',
      amount_mana: 9517,
      start: '2026-10-12',
      finish: '2026-11-11',
      credited: false,
    },
  ])
  jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 20, 20))
  const stats = getShopStats as (p: { limitDays: number }) => Promise<unknown>
  expect(await stats({ limitDays: 0 })).toMatchObject({
    subscriptionsOverTime: [{ premiumCount: 0, totalCount: 0 }],
  })
})

it('excludes free extensions from a rollout purchase when repairing the latest expiry', async () => {
  await db.exec(paymentsBackfill)
  await db.exec(`insert into txns (from_id,to_id,category,amount,created_time,data)
    values ('member','BANK','MEMBERSHIP_PAYMENT',500,now()-interval '1 day','{"itemId":"supporter-basic"}');
    insert into user_entitlements(user_id,entitlement_id,granted_time,expires_time)
    values ('member','supporter-basic',now()-interval '1 day',now()+interval '29 days')`)
  for (const days of [10, 5])
    await grantMembershipDays(pg, {
      ...input,
      tier: 'basic',
      sourceId: String(days),
      durationMs: days * DAY_MS,
    })
  await db.exec(paymentsBackfill)
  await db.exec(paymentsBackfill)
  expect(
    await rows(`select period_end - period_start = interval '30 days' as purchased,
      expires_time - period_end = interval '15 days' as free
      from membership_payments join user_entitlements using (user_id)`)
  ).toEqual([{ purchased: true, free: true }])
})

it.each(['2026-10-25', '2026-11-03'])(
  'starts a rollout Plus renewal bought on %s after the seven free days',
  async (renewed) => {
    await db.exec(`insert into txns (from_id,to_id,category,amount,created_time,data)
      values ('member','BANK','MEMBERSHIP_PAYMENT',500,'2026-10-01','{"itemId":"supporter-basic"}');
      insert into user_entitlements(user_id,entitlement_id,granted_time,expires_time)
      values ('member','supporter-basic','2026-10-01','2026-10-31')`)
    await db.exec(paymentsBackfill)
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 20))
    await grantMembershipDays(pg, {
      ...input,
      tier: 'basic',
      durationMs: 7 * DAY_MS,
    })
    expect((await supporter())?.expiresTime).toBe(Date.UTC(2026, 10, 7))
    // The old checkout stacks 30 days without writing a payment receipt.
    await db.exec(`insert into txns (from_id,to_id,category,amount,created_time,data)
      values ('member','BANK','MEMBERSHIP_PAYMENT',500,'${renewed}','{"itemId":"supporter-basic"}');
      update user_entitlements set expires_time = expires_time + interval '30 days' where user_id = 'member'`)
    await db.exec(paymentsBackfill)
    expect(
      await rows(`select kind, period_start::date::text as start, period_end::date::text as finish
        from membership_payments order by created_time`)
    ).toEqual([
      { kind: 'start', start: '2026-10-01', finish: '2026-10-31' },
      { kind: 'renewal', start: '2026-11-07', finish: '2026-12-07' },
    ])
  }
)

it('reconstructs expired manual stacks, superseded tiers and both transaction layouts on rerun', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 14, 20))
  await db.exec(`insert into users(id) values ('stack'), ('changes');
    insert into txns (from_id,to_id,category,amount,created_time,data) values
    ('stack','BANK','MEMBERSHIP_PAYMENT',500,now()-interval '60 days','{"data":{"itemId":"supporter-basic"}}'),
    ('changes','BANK','MEMBERSHIP_PAYMENT',500,now()-interval '95 days','{"itemId":"supporter-basic"}'),
    ('stack','BANK','MEMBERSHIP_PAYMENT',500,now()-interval '70 days','{"itemId":"supporter-basic"}'),
    ('changes','BANK','MEMBERSHIP_PAYMENT',2100,now()-interval '90 days','{"data":{"itemId":"supporter-plus"}}'),
    ('changes','BANK','MEMBERSHIP_PAYMENT',10000,now()-interval '50 days','{"itemId":"supporter-premium","upgradeCredit":1}'),
    ('changes','BANK','MEMBERSHIP_PAYMENT',10000,now()-interval '19 days','{"data":{"itemId":"supporter-premium","isAutoRenewal":true}}');
    insert into user_entitlements(user_id,entitlement_id,expires_time) values
    ('changes','supporter-premium',now()+interval '40 days'),
    ('stack','supporter-basic',now()-interval '12 days')`)
  await db.exec(paymentsBackfill)
  await db.exec(paymentsBackfill)
  expect(
    await rows(`select user_id, kind, tier,
    extract(day from period_start - now())::int as start_day,
    extract(day from period_end - now())::int as end_day
    from membership_payments order by user_id, created_time`)
  ).toEqual([
    {
      user_id: 'changes',
      kind: 'start',
      tier: 'basic',
      start_day: -95,
      end_day: -65,
    },
    {
      user_id: 'changes',
      kind: 'change',
      tier: 'plus',
      start_day: -90,
      end_day: -60,
    },
    {
      user_id: 'changes',
      kind: 'start',
      tier: 'premium',
      start_day: -50,
      end_day: -20,
    },
    {
      user_id: 'changes',
      kind: 'renewal',
      tier: 'premium',
      start_day: -19,
      end_day: 40,
    },
    {
      user_id: 'stack',
      kind: 'start',
      tier: 'basic',
      start_day: -70,
      end_day: -40,
    },
    {
      user_id: 'stack',
      kind: 'renewal',
      tier: 'basic',
      start_day: -40,
      end_day: -10,
    },
  ])
})

it('charges only M500 when buying Plus over an overdue legacy Premium renewal', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id, entitlement_id, expires_time, auto_renew)
    values ($1, 'supporter-premium', now() - interval '1 hour', true)`,
    [userId]
  )
  await legacyGrant('premium', DAY_MS)
  clock.mockReturnValue(now + HOUR_MS)
  await expect(
    purchase({ itemId: 'supporter-basic', expectedPrice: 500 }, { uid: userId })
  ).resolves.toMatchObject({ upgradeCredit: 0 })
  expect(await rows('select amount from txns')).toEqual([{ amount: 500 }])
  expect(
    await rows('select tier, amount_mana from membership_payments')
  ).toEqual([{ tier: 'basic', amount_mana: 500 }])
  expect(await rows('select balance from users where id=$1', [userId])).toEqual(
    [{ balance: 99500 }]
  )
  expect(
    await rows('select status, duration_ms from membership_grants')
  ).toEqual([{ status: 'active', duration_ms: DAY_MS - HOUR_MS }])
})

it('rolls back an overdue legacy restoration at natural expiry on a price refusal', async () => {
  await expireGrantOverPaidMembership(-HOUR_MS, true)
  const before = await supporter()
  const grants = await rows('select * from membership_grants')
  await expect(
    purchase({ itemId: 'supporter-premium', expectedPrice: 0 }, { uid: userId })
  ).rejects.toMatchObject({ code: 409, details: { price: 10000 } })
  expect(await supporter()).toEqual(before)
  expect(await rows('select * from membership_grants')).toEqual(grants)
  for (const table of [
    'txns',
    'membership_payments',
    'shop_orders',
    'membership_notice_deliveries',
    'user_notifications',
  ])
    expect(await rows(`select * from ${table}`)).toEqual([])
  expect(createPushNotifications).not.toHaveBeenCalled()
})

it('requires a new confirmation when the last second of a full downgrade credit expires', async () => {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id,entitlement_id,expires_time)
    values ($1,'supporter-premium',$2)`,
    [userId, new Date(now + 7.5 * DAY_MS + 1000)]
  )
  clock.mockReturnValue(now + 2000)
  const itemId = 'supporter-plus'
  await expect(
    purchase(
      { itemId, expectedPrice: 0, expectedLostCredit: 0 },
      { uid: userId }
    )
  ).rejects.toMatchObject({ code: 409, details: { price: 1, lostCredit: 0 } })
  expect(await rows('select amount from txns')).toEqual([])
  await purchase({ itemId, expectedPrice: 1 }, { uid: userId })
  expect(await rows('select amount from txns')).toEqual([{ amount: 1 }])
})

it('reconfirms a lower price and increased forfeiture after seven free Pro days', async () => {
  const now = Date.now()
  jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id,entitlement_id,expires_time)
    values ($1,'supporter-plus',$2)`,
    [userId, new Date(now + 6 * DAY_MS - 1)]
  )
  const buy = (expectedPrice: number, expectedLostCredit: number) =>
    purchase(
      { itemId: 'supporter-basic', expectedPrice, expectedLostCredit },
      { uid: userId }
    )
  for (const price of [0, 2])
    await expect(buy(price, 0)).rejects.toMatchObject({
      code: 409,
      details: { price: 1, lostCredit: 0 },
    })
  await grantMembershipDays(pg, { ...input, durationMs: 7 * DAY_MS })
  const before = await supporter()
  const changed = { code: 409, details: { price: 0, lostCredit: 583 } }
  await expect(buy(1, 0)).rejects.toMatchObject(changed)
  await expect(buy(0, 582)).rejects.toMatchObject(changed)
  expect(await supporter()).toEqual(before)
  expect(await rows('select * from shop_orders')).toEqual([])
  expect(await rows('select * from membership_payments')).toEqual([])
  await expect(buy(0, 583)).resolves.toMatchObject({ upgradeCredit: 1083 })
  expect(await rows('select price_mana from shop_orders')).toEqual([
    { price_mana: 0 },
  ])
})

it.each([751, undefined])(
  'allows less lost credit or a legacy quote (expected loss %s)',
  async (expectedLostCredit) => {
    const now = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(now)
    await rows(
      `insert into user_entitlements(user_id,entitlement_id,expires_time)
      values ($1,'supporter-plus',$2)`,
      [userId, new Date(now + 15 * DAY_MS)]
    )
    await expect(
      purchase(
        { itemId: 'supporter-basic', expectedPrice: 0, expectedLostCredit },
        { uid: userId }
      )
    ).resolves.toMatchObject({ upgradeCredit: 1250 })
  }
)

it('uses only restored paid credit when subscribing before legacy free time ends', async () => {
  const now = Date.now()
  jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements (user_id,entitlement_id,expires_time) values ($1,'supporter-basic',$2)`,
    [userId, new Date(now + 15 * DAY_MS)]
  )
  await legacyGrant('premium')
  const auth = { uid: userId }
  await expect(
    purchase({ itemId: 'supporter-plus', expectedPrice: 2249 }, auth)
  ).rejects.toMatchObject({ code: 409 })
  expect(
    await rows(
      'select status,paused_paid is not null as paused from membership_grants'
    )
  ).toEqual([{ status: 'active', paused: true }])
  expect(
    await purchase({ itemId: 'supporter-plus', expectedPrice: 2250 }, auth)
  ).toMatchObject({ upgradeCredit: 250 })
  expect(
    await rows('select status,paused_paid,duration_ms from membership_grants')
  ).toEqual([
    { status: 'active', paused_paid: null, duration_ms: input.durationMs },
  ])
  expect(
    await rows('select kind,amount_mana from membership_payments')
  ).toEqual([{ kind: 'change', amount_mana: 2250 }])
})

it('replaces a stale free marker without stacking or crediting it', async () => {
  const now = Date.now()
  jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements (user_id,entitlement_id,expires_time,metadata)
     values ($1,'supporter-basic',now()+interval '1 week','{"membershipGrantId":"stale"}')`,
    [userId]
  )
  await purchase({ itemId: 'supporter-basic' }, { uid: userId })
  expect(await supporter()).toMatchObject({
    expiresTime: now + 30 * DAY_MS,
    metadata: undefined,
  })
  expect(
    await rows('select kind,amount_mana from membership_payments')
  ).toEqual([{ kind: 'start', amount_mana: 500 }])
})

it('clips future Plus grant coverage when Pro replaces it and free days start after Pro', async () => {
  const start = Date.UTC(2026, 10, 1, 20)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
  const auth = { uid: userId }
  await purchase({ itemId: 'supporter-basic' }, auth)
  await grantMembershipDays(pg, {
    ...input,
    tier: 'basic',
    durationMs: 15 * DAY_MS,
  }) // 15 Plus days after day 30.
  clock.mockReturnValue(start + DAY_MS)
  await purchase({ itemId: 'supporter-plus' }, auth)
  await cancel({}, auth)
  clock.mockReturnValue(start + 32 * DAY_MS)
  await grantMembershipDays(pg, { ...input, sourceId: 'free' })
  const stats = getShopStats as (p: { limitDays: number }) => Promise<unknown>
  expect(await stats({ limitDays: 2 })).toMatchObject({
    subscribersByTier: [],
    freeDayMembers: 1,
    subscriptionsOverTime: [
      { basicCount: 0, plusCount: 1, totalCount: 1 },
      { basicCount: 0, plusCount: 1, totalCount: 1 },
      { basicCount: 0, plusCount: 0, totalCount: 0 },
    ],
  })
})

it('counts a fully credited Plus replacement after Premium expires, without a sale', async () => {
  const start = Date.UTC(2026, 10, 1, 20)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
  const auth = { uid: userId }
  await purchase({ itemId: 'supporter-premium' }, auth)
  clock.mockReturnValue(start + 27 * DAY_MS)
  await purchase({ itemId: 'supporter-basic', expectedPrice: 0 }, auth)
  clock.mockReturnValue(start + 33 * DAY_MS)
  const stats = getShopStats as (p: { limitDays: number }) => Promise<unknown>
  expect(await stats({ limitDays: 0 })).toMatchObject({
    subscribersByTier: [{ tier: 'basic', count: 1 }],
    subscriptionsOverTime: [{ basicCount: 1, premiumCount: 0, totalCount: 1 }],
  })
  expect(await stats({ limitDays: 6 })).toMatchObject({ subscriptionSales: [] })
  expect(await rows('select amount from txns')).toEqual([{ amount: 10000 }])
})

it.each(['start', 'renewal'])(
  'rejects M0 %s payments in the ledger',
  async (kind) => {
    await expect(
      rows(
        `insert into membership_payments
    (user_id,rail,tier,kind,amount_mana,period_start,period_end,external_id)
    values ('member','mana','basic',$1,0,now(),now()+interval '30 days','invalid')`,
        [kind]
      )
    ).rejects.toMatchObject({ code: '23514' })
  }
)

it('preserves the paid start, extension and pending notice across a stacked repurchase', async () => {
  const now = Date.UTC(2026, 11, 14, 20)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  const auth = { uid: userId }
  const item = { itemId: 'supporter-basic' }
  await purchase(item, auth)
  await grantMembershipDays(pg, {
    ...input,
    tier: 'basic',
    durationMs: 15 * DAY_MS,
    quietStart: true,
  })
  await cancel({}, auth)
  clock.mockReturnValue(now + DAY_MS)
  await purchase(item, auth)
  expect(await supporter()).toMatchObject({
    grantedTime: now,
    expiresTime: now + 75 * DAY_MS,
  })
  expect(
    await rows(`select period_start = g.applied_to as stacked,
    period_end = g.applied_to + interval '30 days' as month
    from membership_payments p join membership_grants g using(user_id) where p.kind='renewal'`)
  ).toEqual([{ stacked: true, month: true }])
  expect(await (getMembershipGrants as Handler)({}, auth)).toMatchObject({
    remainingFreeMs: 15 * DAY_MS,
  })
  await writeCurrentExpiryNotice(pg, userId)
  expect(
    await rows('select notice_key from membership_notice_deliveries')
  ).toHaveLength(1)
  expect(jest.mocked(createPushNotifications).mock.calls[0][0][0][3]).toContain(
    '15 free days'
  )
})

it('counts manual renewals as sales and the two periods as one paid user, excluding free users', async () => {
  const now = Date.now()
  jest.spyOn(Date, 'now').mockReturnValue(now)
  const auth = { uid: userId }
  await purchase({ itemId: 'supporter-plus' }, auth)
  await cancel({}, auth)
  await purchase({ itemId: 'supporter-plus' }, auth)
  await rows("insert into users (id) values ('free-history')")
  await grantMembershipDays(pg, { ...input, userId: 'free-history' })
  expect(
    await rows(`select kind, period_end = e.expires_time as latest,
    period_end - period_start = interval '30 days' as month,
    period_start = lag(period_end) over (order by p.id) as contiguous from membership_payments p
    join user_entitlements e using(user_id) order by p.id`)
  ).toEqual([
    { kind: 'start', latest: false, month: true, contiguous: null },
    { kind: 'renewal', latest: true, month: true, contiguous: true },
  ])
  expect(await supporter()).toMatchObject({ expiresTime: now + 60 * DAY_MS })
  const stats = getShopStats as (p: { limitDays: number }) => Promise<unknown>
  expect(await stats({ limitDays: 0 })).toMatchObject({
    subscriptionSales: [
      { quantity: 2, revenue: 5000, itemId: 'supporter-plus' },
    ],
    subscriptionsOverTime: [
      { basicCount: 0, plusCount: 1, premiumCount: 0, totalCount: 1 },
    ],
    freeDayMembers: 1,
  })
})

it('extends at issuance, preserves cancellation, and never applies the same source twice', async () => {
  const now = Date.UTC(2026, 11, 14, 20)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await purchase({ itemId: 'supporter-basic' }, { uid: userId })
  const expiry = (await supporter())!.expiresTime!
  const equal = { ...input, tier: 'basic' as const, durationMs: 15 * DAY_MS }
  const [first, duplicate] = await Promise.all([
    grantMembershipDays(pg, equal),
    grantMembershipDays(pg, equal),
  ])
  expect(first).toMatchObject({
    outcome: 'applied',
    grant: {
      status: 'applied',
      appliedTier: 'basic',
      appliedMs: 15 * DAY_MS,
      appliedFrom: expiry,
      appliedTo: expiry + 15 * DAY_MS,
      appliedTime: now,
      durationMs: equal.durationMs,
      grantedMs: equal.durationMs,
      pausedPaid: null,
    },
  })
  expect(duplicate).toMatchObject({
    outcome: 'duplicate',
    grant: { id: first.grant.id, status: 'applied' },
  })
  expect(await supporter()).toMatchObject({
    entitlementId: 'supporter-basic',
    expiresTime: expiry + 15 * DAY_MS,
    autoRenew: true,
  })
  expect(
    await rows("select data->>'sourceText' as message from user_notifications")
  ).toEqual([
    {
      message:
        '15 free days added to your Plus membership. It now renews Jan 28.',
    },
  ])
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  await cancel({}, { uid: userId })
  await grantMembershipDays(pg, {
    ...input,
    tier: 'basic',
    sourceId: 'second',
    durationMs: DAY_MS,
  })
  expect(await supporter()).toMatchObject({
    autoRenew: false,
    expiresTime: expiry + 16 * DAY_MS,
  })
  expect(jest.mocked(createPushNotifications).mock.calls[1][0][0][3]).toBe(
    '1 free day added to your Plus membership. It now ends Jan 29.'
  )
  clock.mockReturnValue(expiry + DAY_MS)
  expect(
    await (getMembershipGrants as Handler)({}, { uid: userId })
  ).toMatchObject({
    remainingFreeMs: 15 * DAY_MS,
    banked: [],
    recentAdditions: [
      { tier: 'basic', appliedMs: DAY_MS },
      { tier: 'basic', appliedTier: 'basic', appliedMs: 15 * DAY_MS },
    ],
  })
  await db.exec(paymentsMigration)
  expect(
    await rows('select status, applied_ms from membership_grants order by id')
  ).toEqual([
    { status: 'applied', applied_ms: 15 * DAY_MS },
    { status: 'applied', applied_ms: DAY_MS },
  ])
})

it('leaves a sub-millisecond conversion banked until a fully credited downgrade can use it', async () => {
  await purchase({ itemId: 'supporter-premium' }, { uid: userId })
  const before = await supporter()
  expect(
    await grantMembershipDays(pg, { ...input, tier: 'basic', durationMs: 19 })
  ).toMatchObject({
    outcome: 'banked',
    grant: { appliedMs: null, durationMs: 19 },
  })
  const advance = jest.spyOn(membershipGrants, 'processUserMembershipGrants')
  await processMembershipGrants()
  expect(advance).not.toHaveBeenCalled()
  expect(await supporter()).toEqual(before)
  expect(createPushNotifications).not.toHaveBeenCalled()
  await purchase({ itemId: 'supporter-basic' }, { uid: userId })
  expect(
    await rows('select status, applied_ms from membership_grants')
  ).toEqual([{ status: 'applied', applied_ms: 19 }])
  expect(
    await rows('select amount_mana from membership_payments order by id')
  ).toEqual([{ amount_mana: 10000 }, { amount_mana: 0 }])
})

it('resumes extensions in the sweep once, preserving the exact overdue expiry', async () => {
  const now = Date.UTC(2026, 11, 14, 20)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
    values ($1,'supporter-basic','2026-12-12 20:00:00.000321+00',true)`,
    [userId]
  )
  await setStartsEnabled(false)
  expect(
    await grantMembershipDays(pg, {
      ...input,
      tier: 'basic',
      durationMs: 15 * DAY_MS,
    })
  ).toMatchObject({
    outcome: 'banked',
  })
  await processMembershipGrants()
  expect((await supporter())?.expiresTime).toBe(now - 2 * DAY_MS)
  await setStartsEnabled(true)
  await processMembershipGrants()
  await processMembershipGrants()
  expect(
    await rows(`select e.expires_time = '2026-12-27 20:00:00.000321+00' as exact,
    g.applied_to=e.expires_time as matched, g.applied_ms from membership_grants g join user_entitlements e using(user_id)`)
  ).toEqual([{ exact: true, matched: true, applied_ms: 15 * DAY_MS }])
  expect(relayMembershipBroadcast).toHaveBeenCalledTimes(1)
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  clock.mockReturnValue(now + 13 * DAY_MS)
  await processMembershipRenewals()
  expect(await rows('select * from txns')).toEqual([])
  clock.mockReturnValue(now + 13 * DAY_MS + 1)
  await processMembershipRenewals()
  expect(await rows('select amount from txns')).toEqual([{ amount: 500 }])
})

it('applies banked days highest and oldest first on purchase and rolls the whole extension back on retry', async () => {
  const now = Date.UTC(2026, 11, 14, 20)
  jest.spyOn(Date, 'now').mockReturnValue(now)
  await setStartsEnabled(false)
  await grantMembershipDays(pg, {
    ...input,
    uncapped: true,
    tier: 'basic',
    durationMs: 15 * DAY_MS,
  })
  await grantMembershipDays(pg, {
    ...input,
    uncapped: true,
    tier: 'plus',
    durationMs: 12 * DAY_MS,
    sourceId: 'older',
  })
  await grantMembershipDays(pg, {
    ...input,
    uncapped: true,
    tier: 'plus',
    durationMs: 12 * DAY_MS,
    sourceId: 'newer',
  })
  await setStartsEnabled(true)
  const insert = jest.spyOn(notifications, 'insertNotificationRow')
  insert.mockRejectedValueOnce(
    Object.assign(new Error('retry after applying'), { code: '40001' })
  )
  const result = await purchase({ itemId: 'supporter-plus' }, { uid: userId })
  expect(result).toMatchObject({
    entitlement: { expiresTime: now + 57 * DAY_MS },
    entitlements: [{ expiresTime: now + 57 * DAY_MS }],
  })
  expect(
    await rows(`select source_id, applied_ms, applied_from = lag(applied_to) over (order by applied_from) as contiguous
    from membership_grants order by applied_from`)
  ).toEqual([
    { source_id: 'older', applied_ms: 12 * DAY_MS, contiguous: null },
    { source_id: 'newer', applied_ms: 12 * DAY_MS, contiguous: true },
    { source_id: input.sourceId, applied_ms: 3 * DAY_MS, contiguous: true },
  ])
  expect(await rows('select * from membership_payments')).toHaveLength(1)
  expect(await rows('select * from txns')).toHaveLength(1)
  expect(insert).toHaveBeenCalledTimes(2)
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  expect(await rows('select * from user_notifications')).toHaveLength(1)
})

it('adds overdue grants immediately and counts a paid extension across Pacific midnight without a payment', async () => {
  const now = Date.UTC(2026, 11, 14, 20)
  jest.spyOn(Date, 'now').mockReturnValue(now)
  await rows(
    `insert into user_entitlements(user_id,entitlement_id,expires_time,auto_renew)
    values ($1,'supporter-plus','2026-12-12 08:00:00+00',true)`,
    [userId]
  )
  const first = await grantMembershipDays(pg, { ...input, durationMs: DAY_MS })
  expect(first.grant.appliedTo).toBe(Date.UTC(2026, 11, 13, 8))
  expect(jest.mocked(createPushNotifications).mock.calls[0][0][0][3]).toContain(
    'It is still due to renew.'
  )
  expect((await supporter())?.expiresTime).toBe(first.grant.appliedTo)
  const stats = getShopStats as (p: { limitDays: number }) => Promise<unknown>
  expect(await stats({ limitDays: 2 })).toMatchObject({
    freeDayMembers: 0,
    freeDaysAdded: 1,
    subscriptionSales: [],
    subscriptionsOverTime: [
      { date: '2026-12-12', plusCount: 1, totalCount: 1 },
      { date: '2026-12-13', plusCount: 0, totalCount: 0 },
      { date: '2026-12-14', plusCount: 0, totalCount: 0 },
    ],
  })
  await grantMembershipDays(pg, { ...input, sourceId: 'second' })
  expect((await supporter())?.expiresTime).toBe(Date.UTC(2026, 11, 16, 8))
  await processMembershipRenewals()
  expect(await rows('select * from txns')).toEqual([])
})

const ageNotices = () =>
  db.exec(`
  update membership_grants set applied_time = applied_time - interval '11 minutes',
    upgraded_time = upgraded_time - interval '11 minutes'`)

it('retries a failed quiet extension inbox write in the grants sweep exactly once', async () => {
  await purchase({ itemId: 'supporter-plus' }, { uid: userId })
  const { grant } = await grantMembershipDays(pg, {
    ...input,
    quietStart: true,
  })
  jest
    .spyOn(notifications, 'insertNotificationRow')
    .mockRejectedValueOnce(new Error('inbox unavailable'))
  await expect(writeCurrentExpiryNotice(pg, userId)).rejects.toThrow(
    'inbox unavailable'
  )
  expect(await rows('select * from membership_notice_deliveries')).toEqual([])
  await processMembershipGrants()
  expect(await rows('select * from membership_notice_deliveries')).toEqual([])
  await ageNotices()
  await processMembershipGrants()
  await processMembershipGrants()
  expect(
    await rows('select notice_key from membership_notice_deliveries')
  ).toEqual([{ notice_key: `sub-extended-${grant.id}` }])
  expect(await rows('select * from user_notifications')).toHaveLength(1)
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  expect(await rows('select * from pending_membership_extensions')).toEqual([])
})

it('recovers a superseded quiet extension without promising an obsolete renewal date', async () => {
  const auth = { uid: userId }
  await purchase({ itemId: 'supporter-plus' }, auth)
  await grantMembershipDays(pg, { ...input, quietStart: true })
  await purchase({ itemId: 'supporter-premium' }, auth)
  await processMembershipGrants()
  expect(createPushNotifications).not.toHaveBeenCalled()
  await ageNotices()
  await processMembershipGrants()
  await processMembershipGrants()
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  expect(jest.mocked(createPushNotifications).mock.calls[0][0][0][3]).toBe(
    '3 free days added to your Pro membership.'
  )
})

describe('free upgrades alongside a paid membership', () => {
  const auth = { uid: userId }
  const now = Date.UTC(2026, 11, 14, 20)
  const buy = (tier: SupporterTier) =>
    purchase({ itemId: SUPPORTER_TIERS[tier].id }, auth)
  const award = (tier: SupporterTier, sourceId: string) =>
    grantMembershipDays(pg, { ...input, tier, sourceId, durationMs: DAY_MS })

  const pendingPart = (milestone: string, tier: SupporterTier, days: number) =>
    rows(
      `insert into user_trophy_rewards
      (user_id,trophy_id,milestone_id,mana,freezes,membership_status,membership_tier,membership_days)
      values ($1,'season',$2,0,0,'pending',$3,$4)`,
      [userId, milestone, tier, days]
    )

  it('previews the same Premium expiry as settlement with an older pending Plus day', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('premium')
    await pendingPart('one', 'basic', 1)
    const grants = await readOwnerGrantView(
      tx as unknown as SupabaseTransaction,
      userId,
      now
    )
    expect(grants.pendingRewards).toEqual([
      { sourceId: 'season/one', tier: 'basic', days: 1 },
    ])
    const [preview] = previewMembershipPrize(
      [{ tier: 'plus', days: 3 }],
      {
        grants,
        standing: { membership: true },
        entitlements: [(await supporters()).paid!],
      },
      now
    )
    await pendingPart('three', 'plus', 3)
    expect(await settleTrophyMembershipPrizes(pg, { userId })).toMatchObject({
      failed: 0,
    })
    expect(preview).toMatchObject({
      kind: 'extension',
      appliedMs: 18 * HOUR_MS,
      expiresTime: (await supporters()).paid!.expiresTime,
    })
    expect((await supporters()).paid!.expiresTime).toBe(
      now + 30 * DAY_MS + 19.2 * HOUR_MS
    )
    expect(await (getMembershipGrants as Handler)({}, auth)).toMatchObject({
      pendingRewards: [],
    })
  })

  it('retries the entire overdue batch under one lock and announces only the committed 14.4 hours', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(now)
    await rows(
      `insert into user_entitlements(user_id,entitlement_id,granted_time,expires_time,auto_renew)
      values ($1,'supporter-plus',now()-interval '31 days',now()-interval '10 hours',true)`,
      [userId]
    )
    await award('premium', 'running')
    await pendingPart('one', 'basic', 1)
    await pendingPart('two', 'basic', 2)
    // A sequence survives the forced rollback, so the second attempt can finish.
    await db.exec(`create sequence part_attempt;
      create function retry_second_part() returns trigger language plpgsql as $$
      begin
        if new.status = 'applied' and nextval('part_attempt') = 2 then
          raise exception 'retry batch' using errcode = '40001';
        end if;
        return new;
      end $$;
      create trigger retry_second_part before update on membership_grants
        for each row execute function retry_second_part()`)
    try {
      expect(await settleTrophyMembershipPrizes(pg, { userId })).toMatchObject({
        failed: 0,
      })
    } finally {
      await db.exec('drop trigger retry_second_part on membership_grants')
    }
    expect(await rows('select last_value from part_attempt')).toEqual([
      { last_value: 4 },
    ])
    expect(
      await rows(`select count(distinct g.xmin::text) as commits,
      bool_and(g.xmin = r.xmin) as together, sum(g.applied_ms)::bigint as total
      from membership_grants g join user_trophy_rewards r on r.membership_grant_id = g.id`)
    ).toEqual([{ commits: 1, together: true, total: 14.4 * HOUR_MS }])
    expect(
      await rows(
        "select applied_ms from membership_grants where status = 'applied' order by id"
      )
    ).toEqual([{ applied_ms: 9.6 * HOUR_MS }, { applied_ms: 4.8 * HOUR_MS }])
    await processMembershipRenewals()
    expect(await rows('select * from txns')).toEqual([])
    expect((await supporters()).paid?.expiresTime).toBe(now + 4.4 * HOUR_MS)
    expect(
      await rows(`select data->>'sourceText' as message from user_notifications
      where data->'data'->>'type'='extended'`)
    ).toEqual([
      {
        message: expect.stringContaining(
          '3 free Plus days added as 14.4 Pro hours'
        ),
      },
    ])
  })

  it('reads checkout conversion of a started prize from the ledger for both popup and history', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    await pendingPart('three', 'plus', 3)
    await settleTrophyMembershipPrizes(pg, { userId })
    const read = async () =>
      (await getTrophyMembershipResults(pg, userId, 'season', ['three'])).get(
        'three'
      )!
    expect((await read()).benefit).toMatchObject({
      kind: 'upgrade',
      paidTier: 'basic',
    })
    clock.mockReturnValue(now + DAY_MS)
    await buy('premium')
    const applied = await read()
    expect(applied).toMatchObject({
      outcome: 'applied',
      benefit: {
        kind: 'extension',
        paidTier: 'premium',
        appliedMs: 12 * HOUR_MS,
        durationMs: 2 * DAY_MS,
      },
    })
    expect(
      (await getPaidMilestonePrizes(pg, userId))[0].prize.membership[0].benefit
    ).toEqual(applied.benefit)
    await buy('plus')
    expect(formatMembershipResult(await read())).toBe(
      '+12 hours to your Premium.'
    )
  })

  it('reports only the unserved time when checkout returns an upgrade to the bank', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    await pendingPart('three', 'plus', 3)
    await settleTrophyMembershipPrizes(pg, { userId })
    clock.mockReturnValue(now + DAY_MS)
    await setStartsEnabled(false)
    await buy('premium')
    const result = await getTrophyMembershipResults(pg, userId, 'season', [
      'three',
    ])
    expect(result.get('three')).toMatchObject({
      outcome: 'banked',
      benefit: { kind: 'saved', tier: 'plus', durationMs: 2 * DAY_MS },
    })
  })

  it('leaves fresh notices out of recovery even beside an older extension', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    await grantMembershipDays(pg, { ...input, tier: 'basic', quietStart: true })
    clock.mockReturnValue(now + 11 * MINUTE_MS)
    await grantMembershipDays(pg, {
      ...input,
      tier: 'basic',
      sourceId: 'more',
      quietStart: true,
    })
    await grantMembershipDays(pg, {
      ...input,
      sourceId: 'pro',
      quietStart: true,
    })
    await pendingPart('two', 'plus', 2)
    await processMembershipGrants()
    expect(
      await rows('select * from membership_notice_deliveries')
    ).toHaveLength(1)
    expect(
      await rows('select * from pending_membership_extensions')
    ).toHaveLength(1)
    expect(
      await rows('select * from pending_membership_upgrades')
    ).toHaveLength(1)
    await settleTrophyMembershipPrizes(pg, { userId })
    expect(
      await rows(
        `select data->>'sourceText' as text from user_notifications where notification_id like 'sub-upgraded-%'`
      )
    ).toEqual([
      { text: expect.stringContaining('banked free Pro days start next') },
    ])
  })

  it.each([true, false])(
    'keeps one upgrade notice after paid access lapses (quiet %p)',
    async (quietStart) => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
      await rows(
        `insert into user_entitlements(user_id,entitlement_id,expires_time)
      values ($1, 'supporter-basic',now()+interval '1 minute')`,
        [userId]
      )
      const { grant } = await grantMembershipDays(pg, { ...input, quietStart })
      clock.mockReturnValue(now + 10 * MINUTE_MS)
      await checkSubscriptionExpiry()
      await processMembershipGrants()
      expect(
        await rows('select * from membership_notice_deliveries')
      ).toHaveLength(quietStart ? 0 : 1)
      clock.mockReturnValue(now + 10 * MINUTE_MS + 1)
      await processMembershipGrants()
      await checkSubscriptionExpiry()
      await processMembershipGrants()
      expect(
        await rows('select notice_key from membership_notice_deliveries')
      ).toEqual([{ notice_key: `sub-upgraded-${grant.id}` }])
      expect(
        await rows(
          "select data->>'sourceText' as message from user_notifications"
        )
      ).toEqual([{ message: "You're on Pro until Dec 17." }])
    }
  )

  it('conditions the return to Plus on renewal before the upgrade ends', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now - 29 * DAY_MS)
    await buy('basic')
    await rows('update users set balance = 0 where id = $1', [userId])
    clock.mockReturnValue(now)
    await grantMembershipDays(pg, input)
    expect(
      await rows(
        `select data->>'sourceText' as message from user_notifications`
      )
    ).toEqual([
      {
        message: "You're on Pro until Dec 17, then back to Plus if it renews.",
      },
    ])
    clock.mockReturnValue(now + DAY_MS)
    await processMembershipRenewals()
    expect(await (getMembershipGrants as Handler)({}, auth)).toMatchObject({
      next: null,
    })
  })

  it('blocks a second automatic purchase only within grace and preserves a higher upgrade', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    clock.mockReturnValue(now + 31 * DAY_MS)
    const { grant } = await grantMembershipDays(pg, input)
    await expect(buy('basic')).rejects.toMatchObject({ code: 409 })
    clock.mockReturnValue(now + 31 * DAY_MS + 2 * HOUR_MS)
    await expect(buy('basic')).resolves.toMatchObject({ upgradeCredit: 0 })
    expect((await supporters()).free?.metadata?.membershipGrantId).toBe(
      grant.id
    )
    expect(await rows('select amount from txns')).toEqual([
      { amount: 500 },
      { amount: 500 },
    ])
  })

  it('skips unconvertible banked grants but starts higher upgrades over permanent plans', async () => {
    await rows(
      `insert into user_entitlements(user_id,entitlement_id) values ($1,'supporter-premium')`,
      [userId]
    )
    await award('basic', 'low')
    await award('premium', 'same')
    const process = jest.spyOn(membershipGrants, 'processUserMembershipGrants')
    await processMembershipGrants()
    expect(process).not.toHaveBeenCalled()
    await rows("update user_entitlements set entitlement_id = 'supporter-plus'")
    await processMembershipGrants()
    expect(process).toHaveBeenCalledTimes(1)
    expect((await supporters()).free?.entitlementId).toBe('supporter-premium')
    await processMembershipGrants()
    expect(process).toHaveBeenCalledTimes(1)
  })

  it('keeps billing, benefits, coverage and the upgrade receipt distinct', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    const paid = (await supporters()).paid!
    const { grant, outcome } = await grantMembershipDays(pg, input)
    expect(outcome).toBe('started')
    expect(grant).toMatchObject({
      appliedMs: null,
      pausedPaid: null,
      endsTime: now + 3 * DAY_MS,
    })
    const both = await supporters()
    expect(both.paid).toEqual(paid)
    expect(both.free).toMatchObject({
      autoRenew: false,
      expiresTime: grant.endsTime,
      metadata: { membershipGrantId: grant.id },
      entitlementId: 'supporter-plus',
    })
    for (const list of [
      [paid, both.free!],
      [both.free!, paid],
    ]) {
      expect(getSupporterEntitlement(list, now)).toEqual(both.free)
      expect(getPaidSupporterEntitlement(list, now)).toEqual(paid)
      expect(getUserSupporterTier(list, now)).toBe('plus')
      expect(getUserSupporterTier(list, grant.endsTime!)).toBe('basic')
    }
    const stats = getShopStats as (p: { limitDays: number }) => Promise<unknown>
    expect(await stats({ limitDays: 0 })).toMatchObject({
      freeDayMembers: 1,
      freeDaysAdded: 0,
      subscribersByTier: [{ tier: 'basic', count: 1, autoRenewCount: 1 }],
      subscriptionsOverTime: [{ basicCount: 1, plusCount: 0, totalCount: 1 }],
      subscriptionSales: [
        { itemId: 'supporter-basic', quantity: 1, revenue: 500 },
      ],
    })
    expect(await (getMembershipGrants as Handler)({}, auth)).toMatchObject({
      active: { tier: 'plus' },
      next: { kind: 'paid', tier: 'basic' },
      paid: null,
      remainingFreeMs: 0,
      recentAdditions: [],
    })
    await checkSubscriptionExpiry()
    await processMembershipGrants()
    expect(
      await rows(
        "select data->>'sourceText' as message from user_notifications"
      )
    ).toEqual([
      { message: "You're on Pro until Dec 17, then back to your Plus." },
    ])
    expect(createPushNotifications).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(grant.endsTime!)
    await processMembershipGrants()
    expect(await supporters()).toEqual({ paid, free: null })
    expect(await rows('select status from membership_grants')).toEqual([
      { status: 'used' },
    ])
  })

  it('chains highest then oldest while the sweep extends paid time under a live upgrade', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    const first = await award('plus', 'first')
    const last = await award('plus', 'last')
    const older = await award('premium', 'older')
    const newer = await award('premium', 'newer')
    expect([last.outcome, older.outcome, newer.outcome]).toEqual([
      'banked',
      'banked',
      'banked',
    ])
    await setStartsEnabled(false)
    expect((await award('basic', 'paused')).outcome).toBe('banked')
    await setStartsEnabled(true)
    await processMembershipGrants()
    expect((await award('basic', 'immediate')).outcome).toBe('applied')
    for (const [i, result] of [first, older, newer, last].entries()) {
      const { paid, free } = await supporters()
      expect(paid?.expiresTime).toBe(now + 32 * DAY_MS)
      expect(free?.metadata?.membershipGrantId).toBe(result.grant.id)
      clock.mockReturnValue(now + (i + 1) * DAY_MS)
      await processMembershipGrants()
    }
    expect((await supporters()).free).toBeNull()
  })

  it.each(['cancel', 'failed', 'renewed'])(
    'keeps the upgrade through a paid %s transition',
    async (change) => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
      await buy('basic')
      clock.mockReturnValue(now + 29 * DAY_MS)
      const { grant } = await grantMembershipDays(pg, input)
      const before = (await supporters()).free
      if (change === 'cancel') {
        await cancel({}, auth)
        await cancel({}, auth)
      }
      if (change === 'failed')
        await rows('update users set balance = 0 where id = $1', [userId])
      clock.mockReturnValue(now + 30 * DAY_MS)
      await processMembershipRenewals()
      await processMembershipRenewals()
      const { paid, free } = await supporters()
      expect(free).toEqual(before)
      const renewed = change === 'renewed'
      expect(paid).toMatchObject({
        autoRenew: renewed,
        expiresTime: now + (renewed ? 60 : 30) * DAY_MS,
      })
      expect(await rows('select amount from txns')).toHaveLength(
        renewed ? 2 : 1
      )
      const next = await award('basic', 'next')
      expect(next.outcome).toBe(renewed ? 'applied' : 'banked')
      clock.mockReturnValue(grant.endsTime!)
      await processMembershipGrants()
      if (renewed) {
        expect((await supporters()).free).toBeNull()
        expect((await supporters()).paid?.expiresTime).toBe(now + 61 * DAY_MS)
      } else {
        expect(await supporters()).toMatchObject({
          paid: null,
          free: { metadata: { membershipGrantId: next.grant.id } },
        })
      }
    }
  )

  it.each(['basic', 'plus', 'premium'] as const)(
    'reprices unserved Pro on a %s purchase once and rolls back a refusal',
    async (tier) => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
      await buy('basic')
      const { grant } = await grantMembershipDays(pg, input)
      if (tier === 'basic') await cancel({}, auth)
      clock.mockReturnValue(now + DAY_MS)
      const before = await supporters()
      const receipts = await rows('select * from membership_grants')
      await expect(
        purchase({ itemId: SUPPORTER_TIERS[tier].id, expectedPrice: 0 }, auth)
      ).rejects.toMatchObject({ code: 409 })
      expect(await supporters()).toEqual(before)
      expect(await rows('select * from membership_grants')).toEqual(receipts)
      expect(await rows('select * from membership_payments')).toHaveLength(1)
      expect(
        await rows('select * from membership_notice_deliveries')
      ).toHaveLength(1)
      const result = await buy(tier)
      const remainsUpgrade = tier === 'basic'
      const extra = remainsUpgrade
        ? 0
        : tier === 'plus'
        ? 2 * DAY_MS
        : DAY_MS / 2
      expect(result).toMatchObject({
        upgradeCredit: remainsUpgrade ? 0 : 483,
        entitlement: {
          entitlementId: SUPPORTER_TIERS[tier].id,
          autoRenew: true,
          expiresTime: now + (remainsUpgrade ? 60 : 31) * DAY_MS + extra,
        },
      })
      expect(
        await rows(
          'select id::text, status, granted_ms, duration_ms, applied_ms from membership_grants'
        )
      ).toEqual([
        {
          id: grant.id,
          status: remainsUpgrade ? 'active' : 'applied',
          granted_ms: 3 * DAY_MS,
          duration_ms: 2 * DAY_MS,
          applied_ms: extra || null,
        },
      ])
      const { free } = await supporters()
      if (remainsUpgrade)
        expect(free).toMatchObject({
          metadata: before.free?.metadata,
          expiresTime: before.free?.expiresTime,
        })
      else expect(free).toBeNull()
      expect((await grantMembershipDays(pg, input)).outcome).toBe('duplicate')
      expect(await rows('select * from membership_payments')).toHaveLength(2)
    }
  )

  it('announces the moved Pro end once after checkout puts seven Premium days first', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    const { grant } = await grantMembershipDays(pg, input)
    await grantMembershipDays(pg, {
      ...input,
      tier: 'premium',
      durationMs: 7 * DAY_MS,
      sourceId: 'waiting',
    })
    await cancel({}, auth)
    clock.mockReturnValue(now + DAY_MS)
    await buy('basic')
    clock.mockReturnValue(now + 8 * DAY_MS)
    await processMembershipGrants()
    await writeCurrentExpiryNotice(pg, userId)
    await processMembershipGrants()
    await checkSubscriptionExpiry()
    expect(
      await rows(
        `select upgraded_from, upgraded_time = $2 as original,
      announced_upgrade_end = $3 as updated from membership_grants where id = $1`,
        [grant.id, new Date(now), new Date(now + 10 * DAY_MS)]
      )
    ).toEqual([{ upgraded_from: 'basic', original: true, updated: true }])
    expect(
      await rows(`select data->>'sourceText' as message from user_notifications
      where data->'data'->>'tierName' = 'Pro' order by data->>'createdTime'`)
    ).toEqual([
      { message: "You're on Pro until Dec 17, then back to your Plus." },
      { message: "You're on Pro until Dec 24, then back to your Plus." },
    ])
    expect(await rows('select * from pending_membership_upgrades')).toEqual([])
  })

  it('reorders the running remainder with the bank and extends the new plan in one checkout', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    const pro = await grantMembershipDays(pg, input)
    await cancel({}, auth)
    await setStartsEnabled(false)
    const premium = await award('premium', 'waiting')
    await award('basic', 'extension')
    await setStartsEnabled(true)
    clock.mockReturnValue(now + DAY_MS)
    await buy('basic')
    expect(await supporters()).toMatchObject({
      paid: { expiresTime: now + 61 * DAY_MS },
      free: { metadata: { membershipGrantId: premium.grant.id } },
    })
    clock.mockReturnValue(now + 2 * DAY_MS)
    await processMembershipGrants()
    expect(await supporters()).toMatchObject({
      paid: { expiresTime: now + 61 * DAY_MS },
      free: {
        metadata: { membershipGrantId: pro.grant.id },
        expiresTime: now + 4 * DAY_MS,
      },
    })
  })

  it('restarts Premium over a fully credited downgrade, then serves the waiting Pro grant', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('plus')
    const { grant } = await award('premium', 'first')
    await award('basic', 'lower')
    expect((await supporters()).paid?.expiresTime).toBe(now + 30.2 * DAY_MS)
    clock.mockReturnValue(now + HOUR_MS)
    await buy('basic')
    expect((await supporters()).free?.expiresTime).toBe(grant.endsTime)
    expect(
      await rows(
        "select notice_key from membership_notice_deliveries where notice_key like 'sub-upgraded-%'"
      )
    ).toEqual([{ notice_key: `sub-upgraded-${grant.id}` }])
    expect(
      await rows('select amount_mana from membership_payments order by id')
    ).toEqual([{ amount_mana: 2500 }, { amount_mana: 0 }])
    const next = await award('plus', 'next')
    clock.mockReturnValue(grant.endsTime!)
    await processMembershipGrants()
    expect((await supporters()).free?.metadata?.membershipGrantId).toBe(
      next.grant.id
    )
  })

  it('recovers a quiet upgrade and extension after inbox failure, once for each benefit', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(now)
    await buy('basic')
    await grantMembershipDays(pg, { ...input, quietStart: true })
    await grantMembershipDays(pg, {
      ...input,
      tier: 'basic',
      sourceId: 'extend',
      quietStart: true,
    })
    jest
      .spyOn(notifications, 'insertNotificationRow')
      .mockRejectedValueOnce(new Error('inbox unavailable'))
    await expect(writeCurrentExpiryNotice(pg, userId)).rejects.toThrow(
      'inbox unavailable'
    )
    expect(await rows('select * from membership_notice_deliveries')).toEqual([])
    await processMembershipGrants()
    expect(await rows('select * from membership_notice_deliveries')).toEqual([])
    await ageNotices()
    await processMembershipGrants()
    expect(
      await rows('select * from membership_notice_deliveries')
    ).toHaveLength(2)
    await writeCurrentExpiryNotice(pg, userId)
    await processMembershipGrants()
    await checkSubscriptionExpiry()
    expect(
      await rows(
        "select data->'data'->>'type' as kind from user_notifications order by kind"
      )
    ).toEqual([{ kind: 'extended' }, { kind: 'upgraded' }])
    expect(createPushNotifications).toHaveBeenCalledTimes(2)
  })
})

it('batches quiet trophy extensions into one announcement, even on a repeated pass', async () => {
  await purchase({ itemId: 'supporter-plus' }, { uid: userId })
  await grantMembershipDays(pg, { ...input, quietStart: true })
  await grantMembershipDays(pg, {
    ...input,
    quietStart: true,
    sourceId: 'next',
  })
  expect(createPushNotifications).not.toHaveBeenCalled()
  await writeCurrentExpiryNotice(pg, userId)
  await writeCurrentExpiryNotice(pg, userId)
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  expect(jest.mocked(createPushNotifications).mock.calls[0][0][0][3]).toContain(
    '6 free days added to your Pro membership.'
  )
  expect(await rows('select * from user_notifications')).toHaveLength(1)
})

it.each(['supporter-basic', 'supporter-premium'])(
  'adds banked days to a new %s row on repurchase or upgrade',
  async (itemId) => {
    const now = Date.UTC(2026, 11, 14, 20)
    jest.spyOn(Date, 'now').mockReturnValue(now)
    const auth = { uid: userId }
    await purchase({ itemId: 'supporter-basic' }, auth)
    await cancel({}, auth)
    await setStartsEnabled(false)
    await grantMembershipDays(pg, {
      ...input,
      tier: 'basic',
      durationMs: 15 * DAY_MS,
    })
    await setStartsEnabled(true)
    const same = itemId === 'supporter-basic'
    const base = now + (same ? 60 : 30) * DAY_MS
    const extension = (same ? 15 : 0.75) * DAY_MS
    const result = await purchase({ itemId }, auth)
    expect(result).toMatchObject({
      entitlement: {
        entitlementId: itemId,
        expiresTime: base + extension,
        autoRenew: true,
      },
      upgradeCredit: same ? 0 : 500,
    })
    expect(
      await rows(`select g.applied_tier, g.applied_ms, p.period_end = g.applied_from as matched
    from membership_payments p join membership_grants g using(user_id)
    where p.kind <> 'start'`)
    ).toEqual([
      {
        applied_tier: same ? 'basic' : 'premium',
        applied_ms: extension,
        matched: true,
      },
    ])
  }
)

it('never announces an opted-out extension on a later grant', async () => {
  await purchase({ itemId: 'supporter-plus' }, { uid: userId })
  jest.mocked(getNotificationDestinationsForUser).mockReturnValueOnce({
    sendToBrowser: false,
    sendToMobile: false,
    sendToEmail: false,
    urlToManageThisNotification: '',
  })
  await grantMembershipDays(pg, input)
  await grantMembershipDays(pg, { ...input, sourceId: 'next' })
  expect(createPushNotifications).toHaveBeenCalledTimes(1)
  expect(jest.mocked(createPushNotifications).mock.calls[0][0][0][3]).toContain(
    '3 free days added to your Pro membership.'
  )
})
