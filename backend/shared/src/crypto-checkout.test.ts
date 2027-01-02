// The crypto checkout (Unifold), from starting an order to its mana.
//
// The real handlers, credit function and SQL run here, against an in-process
// Postgres with the real migration. Unifold's payment calls are a stand-in,
// because its checkout has no test mode. Its signature check is the real one.
import { PGlite, type Transaction } from '@electric-sql/pglite'
import { readFileSync } from 'fs'
import { join } from 'path'
import * as pgPromise from 'pg-promise'
import { type PaymentIntent } from '@unifold/node'

let cryptoPurchasesEnabled = true
jest.mock('common/economy', () =>
  // The real module, with the switch read from the variable above each time.
  Object.defineProperty(
    { ...jest.requireActual('common/economy') },
    'CRYPTO_PURCHASES_ENABLED',
    { get: () => cryptoPurchasesEnabled, enumerable: true }
  )
)
jest.mock('shared/supabase/init', () => ({
  pgp: jest.requireActual('pg-promise')(),
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(async (id: string) => ({ id, name: 'Buyer' })),
  getPrivateUser: jest.fn(async (id: string) => ({ id })),
  isProd: () => true,
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('shared/emails', () => ({ sendThankYouEmail: jest.fn() }))
jest.mock('shared/send-email', () => ({ sendTextEmail: jest.fn() }))
jest.mock('shared/analytics', () => ({
  getIp: () => '203.0.113.7',
  track: jest.fn(),
  trackPublicEvent: jest.fn(),
}))
jest.mock('shared/ip-geolocation', () => ({ getGeoLocation: jest.fn() }))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedUser: jest.fn(),
  broadcastUpdatedPrivateUser: jest.fn(),
}))
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))

import { cancelCryptoOrder } from 'api/cancel-crypto-order'
import { createCryptoOrder } from 'api/create-crypto-order'
import { getCryptoOrder } from 'api/get-crypto-order'
import { releasePersonalizedManaOfferLock } from 'api/release-personalized-mana-offer-lock'
import { unifoldwebhook } from 'api/unifold-webhook'
import { API } from 'common/api/schema'
import { ENV_CONFIG } from 'common/envs/constants'
import { HOUR_MS, MINUTE_MS } from 'common/util/time'
import { recoverCryptoOrders } from 'scheduler/jobs/recover-crypto-orders'
import { failCryptoOrder, syncCryptoOrder } from 'shared/crypto-checkout/orders'
import { getUnifold } from 'shared/crypto-checkout/unifold'
import { sendThankYouEmail } from 'shared/emails'
import { getGeoLocation } from 'shared/ip-geolocation'
import { sendTextEmail } from 'shared/send-email'
import {
  createSupabaseDirectClient,
  type SupabaseDirectClientTimeout,
} from 'shared/supabase/init'
import { log } from 'shared/utils'
import { broadcastUpdatedUser } from 'shared/websockets/helpers'

const WALLET = '0xAbCdEf0000000000000000000000000000000001'
const WEBHOOK_SECRET = 'whsec_test'
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const DOLLAR = 1_000_000
const ADMIN = ENV_CONFIG.adminIds[0]

// ---- Database ----

let db: PGlite
const pgp = pgPromise()
let afterMigration: { payments: unknown[]; switches: unknown[] }
// Fails the next statement that matches, once.
let failOn: RegExp | null = null

const clientFor = (conn: PGlite | Transaction) => {
  const rows = async <T = Record<string, unknown>>(
    sql: string,
    params?: unknown
  ) => {
    if (failOn?.test(sql)) {
      failOn = null
      throw new Error('database failure')
    }
    return (await conn.query<T>(pgp.as.format(sql, params))).rows
  }
  return {
    manyOrNone: rows,
    async multi(sql: string) {
      if (failOn?.test(sql)) {
        failOn = null
        throw new Error('database failure')
      }
      return (await conn.exec(sql)).map((result) => result.rows)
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
      if ((await rows(sql, params)).length) throw new Error('Expected no rows')
      return null
    },
  }
}
const rows = <T = Record<string, unknown>>(sql: string, params?: unknown) =>
  clientFor(db).manyOrNone<T>(sql, params)

// Without the lines that drop and re-create a primary key's index. Postgres
// refuses those, and the rest of the file would be lost with them.
const schema = (path: string) =>
  readFileSync(join(__dirname, '../../supabase', path), 'utf8').replace(
    /^(drop index if exists|create unique index) \w+_pkey\b[^;]*;/gm,
    ''
  )

beforeAll(async () => {
  db = new PGlite({
    parsers: { 1184: (v: string) => v, 20: Number, 1700: Number },
  })
  await db.exec(`
    create role anon; create role authenticated;
    create function random_alphanumeric(n integer) returns text language sql
      as $$ select substr(md5(random()::text), 1, n) $$;
    create table users (
      id text primary key, balance numeric default 0, cash_balance numeric default 0,
      total_deposits numeric default 0, total_cash_deposits numeric default 0,
      data jsonb default '{}'
    );
    create table user_bans (
      user_id text, ban_type text, ended_at timestamptz, end_time timestamptz
    );
    create table system_trading_status (token text primary key, status boolean not null);
    create table shop_orders (id uuid primary key);
    create table txns (
      id bigint generated always as identity primary key,
      created_time timestamptz default now(), amount numeric, from_id text,
      from_type text, to_id text, to_type text, token text, category text, data jsonb
    );
  `)
  await db.exec(schema('personalized_mana_offers.sql'))
  // As it was before the migration.
  await db.exec(
    schema('crypto_payment_intents.sql').replace(
      /,\s*provider text default 'daimo'::text not null/,
      ''
    )
  )
  await rows(`insert into users (id) values ('old-buyer')`)
  await rows(
    `insert into crypto_payment_intents (intent_id, user_id, mana_amount) values ('daimo-1', 'old-buyer', 1000)`
  )
  // As on prod, where new tables are open to the browser roles by default.
  await db.exec(
    `alter default privileges in schema public grant all on tables to anon, authenticated`
  )
  const migration = schema('migrations/2027010301_crypto_orders.sql')
  await db.exec(migration)
  // Between the migration and the deploy, the old code still writes rows. And
  // running the migration again must not turn a switch back on.
  await rows(
    `insert into crypto_payment_intents (intent_id, user_id) values ('daimo-2', 'old-buyer')`
  )
  await rows(
    `update system_trading_status set status = false where token = 'CRYPTO'`
  )
  await db.exec(migration)
  afterMigration = {
    payments: await rows(
      'select intent_id, mana_amount, provider from crypto_payment_intents order by id'
    ),
    switches: await rows(`select token, status from system_trading_status`),
  }

  const client = {
    ...clientFor(db),
    // PGlite has one connection, and runs one transaction at a time.
    tx: <T>(fn: (tx: unknown) => Promise<T>) =>
      db.transaction((tx) => fn(clientFor(tx))),
  }
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue(client as unknown as SupabaseDirectClientTimeout)
}, 30_000)

afterAll(() => db.close())

// ---- Unifold ----

const payments = new Map<string, PaymentIntent>()
type Settable = Partial<PaymentIntent>

const unifoldCalls = () => {
  const { paymentIntents } = getUnifold()
  return {
    create: jest.spyOn(paymentIntents, 'create'),
    retrieve: jest.spyOn(paymentIntents, 'retrieve'),
    cancel: jest.spyOn(paymentIntents, 'cancel'),
  }
}
const respond = (payment: PaymentIntent) =>
  ({ ...payment } as unknown as Awaited<
    ReturnType<ReturnType<typeof getUnifold>['paymentIntents']['retrieve']>
  >)

const setPayment = (id: string, update: Settable) =>
  payments.set(id, { ...payments.get(id)!, ...update })

let nextPayment = 1

beforeEach(async () => {
  process.env.UNIFOLD_SECRET_KEY = 'sk_live_stand_in'
  process.env.UNIFOLD_WEBHOOK_SECRET = WEBHOOK_SECRET
  process.env.CRYPTO_RECEIVING_ADDRESS = WALLET
  cryptoPurchasesEnabled = true
  failOn = null
  payments.clear()
  jest.clearAllMocks()
  jest.mocked(sendTextEmail).mockResolvedValue({ id: 'm', message: '' })
  jest
    .mocked(getGeoLocation)
    .mockResolvedValue({ status: 'success', countryCode: 'US', region: 'CA' })

  const calls = unifoldCalls()
  calls.create.mockImplementation(async (params) => {
    const id = `pi_${nextPayment++}`
    payments.set(id, {
      id,
      type: 'default',
      status: 'requires_payment',
      client_secret: `${id}_secret_x`,
      livemode: true,
      destination_amount: params.destination_amount,
      destination_amount_received: '0',
      destination_currency: params.destination_currency,
      destination_network: params.destination_network,
      destination_chain_id: '8453',
      destination_token_address: USDC.toLowerCase(),
      recipient_address: params.recipient_address.toLowerCase(),
      metadata: params.metadata,
    } as PaymentIntent)
    return respond(payments.get(id)!)
  })
  calls.retrieve.mockImplementation(async (id) => respond(payments.get(id)!))
  calls.cancel.mockImplementation(async (id) => {
    if (payments.get(id)!.status !== 'requires_payment') {
      throw new Error('Only possible while the status is requires_payment')
    }
    setPayment(id, { status: 'canceled' })
    return respond(payments.get(id)!)
  })

  await db.exec(`
    truncate crypto_orders, crypto_payment_intents, personalized_mana_offers,
      txns, user_bans, shop_orders, users cascade;
    update system_trading_status set status = true;
  `)
  await rows(`insert into users (id) values ('buyer'), ('other'), ($1)`, [
    ADMIN,
  ])
})

// ---- Helpers ----

type Uid = string
const authOf = (uid: Uid, kind: 'jwt' | 'key' = 'jwt') =>
  ({ uid, creds: { kind, data: {} } } as never)
// The rate limit counts by user and path, so each call gets its own path.
let nextPath = 1
const request = () => ({ path: `p${nextPath++}`, headers: {} } as never)

const start = async (
  props: { amountDollars: number } | { offerId: string },
  uid: Uid = 'buyer',
  kind: 'jwt' | 'key' = 'jwt'
) =>
  (await createCryptoOrder(props, authOf(uid, kind), request())) as {
    orderId: string
    clientSecret: string
  }

type Order = {
  id: string
  user_id: string
  offer_id: string | null
  payment_id: string
  status: string
  amount_received_units: number
  last_error: string | null
}
const readOrder = async (id: string) =>
  (await rows<Order>('select * from crypto_orders where id = $1', [id]))[0]

// Start an order and have Unifold report money for it.
const startAndPay = async (
  props: { amountDollars: number } | { offerId: string },
  receivedDollars: number,
  { uid = 'buyer', ...update }: Settable & { uid?: Uid } = {}
) => {
  const { orderId } = await start(props, uid)
  const { payment_id } = await readOrder(orderId)
  setPayment(payment_id, {
    status: 'succeeded',
    destination_amount_received: String(Math.round(receivedDollars * DOLLAR)),
    ...update,
  })
  return { orderId, paymentId: payment_id }
}

const sendNotice = async (
  paymentId: string,
  type = 'payment_intent.succeeded',
  change: {
    body?: (body: string) => string
    secret?: string
    timestamp?: number
  } = {}
) => {
  const payload = JSON.stringify({
    id: 'evt_1',
    object: 'event',
    type,
    livemode: true,
    data: { object: { id: paymentId } },
  })
  const headers = getUnifold().webhooks.generateTestHeaders({
    payload,
    secret: change.secret ?? WEBHOOK_SECRET,
    timestamp: change.timestamp,
  })
  const res = {
    code: 0,
    status(code: number) {
      res.code = code
      return res
    },
    send: () => res,
  }
  await unifoldwebhook(
    {
      body: Buffer.from(change.body ? change.body(payload) : payload),
      headers,
    } as never,
    res as never
  )
  return res.code
}

// What the scheduler's recovery job does for one order.
const recover = (paymentId: string) =>
  syncCryptoOrder(createSupabaseDirectClient(), paymentId, (credit) => credit())

const balance = async (uid: Uid = 'buyer') =>
  (
    await rows<{ balance: number }>('select balance from users where id = $1', [
      uid,
    ])
  )[0].balance
const purchases = () =>
  rows<{ amount: number; data: { data: Record<string, unknown> } }>(
    `select amount, data from txns where category = 'MANA_PURCHASE' order by id`
  )

const addOffer = async (
  id: string,
  { expiresInMs = HOUR_MS, uid = 'buyer', status = 'active' } = {}
) => {
  const [{ id: shopOrderId }] = await rows<{ id: string }>(
    'insert into shop_orders values (gen_random_uuid()) returning id'
  )
  await rows(
    `insert into personalized_mana_offers (id, user_id, shop_order_id, status, expires_at)
     values ($1, $2, $3, $4, now() + $5 * interval '1 millisecond')`,
    [id, uid, shopOrderId, status, expiresInMs]
  )
}
const readOffer = async (id: string) =>
  (
    await rows<{
      status: string
      payment_pending_session_id: string | null
      redemption_method: string | null
      redemption_session_id: string | null
    }>('select * from personalized_mana_offers where id = $1', [id])
  )[0]
const moveOfferEnd = (id: string, msFromNow: number) =>
  rows(
    `update personalized_mana_offers set expires_at = now() + $2 * interval '1 millisecond' where id = $1`,
    [id, msFromNow]
  )

// ---- Tests ----

describe('migration', () => {
  it('keeps earlier payments, as Daimo, and a switch that was turned off', () => {
    expect(afterMigration).toEqual({
      payments: [
        { intent_id: 'daimo-1', mana_amount: 1000, provider: 'daimo' },
        { intent_id: 'daimo-2', mana_amount: null, provider: 'daimo' },
      ],
      switches: [{ token: 'CRYPTO', status: false }],
    })
  })

  it('hides orders from browsers', async () => {
    expect(
      await rows(
        `select relrowsecurity, has_table_privilege('anon', oid, 'select') as anon,
                has_table_privilege('authenticated', oid, 'select') as authenticated,
                (select count(*) from pg_policies where tablename = 'crypto_orders') as policies
           from pg_class where relname = 'crypto_orders'`
      )
    ).toEqual([
      { relrowsecurity: true, anon: false, authenticated: false, policies: 0 },
    ])
  })
})

describe('starting an order', () => {
  it('saves the order, then asks Unifold for exactly that payment', async () => {
    const { create } = unifoldCalls()
    const { orderId, clientSecret } = await start({ amountDollars: 25 })
    const order = await readOrder(orderId)
    expect(order).toMatchObject({
      user_id: 'buyer',
      offer_id: null,
      status: 'awaiting_payment',
    })
    expect(clientSecret).toBe(`${order.payment_id}_secret_x`)
    expect(create).toHaveBeenCalledWith(
      {
        destination_amount: '25000000',
        destination_currency: 'usdc',
        destination_network: 'base',
        recipient_address: WALLET,
        settlement_tolerance_percent: 1,
        external_user_id: 'buyer',
        metadata: { order_id: orderId, user_id: 'buyer' },
      },
      { idempotencyKey: orderId }
    )
  })

  it('is closed to everyone but an admin session before the release', async () => {
    cryptoPurchasesEnabled = false
    await expect(start({ amountDollars: 10 })).rejects.toMatchObject({
      code: 503,
    })
    await expect(
      start({ amountDollars: 10 }, ADMIN, 'key')
    ).rejects.toMatchObject({ code: 503 })
    await expect(start({ amountDollars: 10 }, ADMIN)).resolves.toBeTruthy()
  })

  it('stops for everyone when the admin toggle is off', async () => {
    await rows(
      `update system_trading_status set status = false where token = 'CRYPTO'`
    )
    await expect(start({ amountDollars: 10 }, ADMIN)).rejects.toMatchObject({
      code: 503,
    })
    expect(await rows('select 1 from crypto_orders')).toEqual([])
  })

  it.each([
    'UNIFOLD_SECRET_KEY',
    'UNIFOLD_WEBHOOK_SECRET',
    'CRYPTO_RECEIVING_ADDRESS',
  ])('answers 503 without %s', async (name) => {
    delete process.env[name]
    await expect(start({ amountDollars: 10 })).rejects.toMatchObject({
      code: 503,
    })
  })

  it('takes one listed amount or one offer, and nothing else', () => {
    const { props } = API['create-crypto-order']
    for (const good of [{ amountDollars: 1000 }, { offerId: 'offer-1' }]) {
      expect(props.safeParse(good).success).toBe(true)
    }
    for (const bad of [
      {},
      { amountDollars: 35 },
      { amountDollars: 5000 },
      { offerId: '' },
      { amountDollars: 10, offerId: 'offer-1' },
    ]) {
      expect(props.safeParse(bad).success).toBe(false)
    }
  })

  it('refuses a buyer banned from purchases', async () => {
    await rows(`insert into user_bans values ('buyer', 'purchase', null, null)`)
    await expect(start({ amountDollars: 10 })).rejects.toMatchObject({
      code: 403,
    })
  })

  it.each([
    ['IR', undefined, false],
    ['CU', undefined, false],
    ['UA', '43', false],
    ['UA', '30', true],
    // On the prize drawing list, but not under an embargo.
    ['AU', 'NSW', true],
    ['US', 'NY', true],
  ])('location %s %s allowed: %s', async (countryCode, region, allowed) => {
    jest
      .mocked(getGeoLocation)
      .mockResolvedValue({ status: 'success', countryCode, region })
    const order = start({ amountDollars: 10 })
    if (allowed) await expect(order).resolves.toBeTruthy()
    else await expect(order).rejects.toMatchObject({ code: 403 })
  })

  it.each([
    ['Unifold is down', new Error('503')],
    ['a test key', null],
  ])('closes the order and frees the offer when %s', async (_, error) => {
    await addOffer('offer-1')
    const { create } = unifoldCalls()
    const succeed = create.getMockImplementation()!
    create.mockImplementationOnce(async (...args) => {
      if (error) throw error
      return { ...(await succeed(...args)), livemode: false }
    })
    await expect(start({ offerId: 'offer-1' })).rejects.toMatchObject({
      code: 503,
    })
    expect(await rows('select status from crypto_orders')).toEqual([
      { status: 'failed' },
    ])
    expect(await readOffer('offer-1')).toMatchObject({
      status: 'active',
      payment_pending_session_id: null,
    })
  })

  it("shows and cancels only the buyer's own orders", async () => {
    const { orderId } = await start({ amountDollars: 10 })
    for (const handler of [getCryptoOrder, cancelCryptoOrder]) {
      await expect(
        handler({ orderId }, authOf('other'), request())
      ).rejects.toMatchObject({ code: 404 })
    }
    expect((await readOrder(orderId)).status).toBe('awaiting_payment')
    await expect(
      getCryptoOrder({ orderId }, authOf('buyer'), request())
    ).resolves.toEqual({
      id: orderId,
      status: 'awaiting_payment',
      amountDollars: 10,
      receivedDollars: 0,
      manaAmount: null,
    })
  })
})

describe('the webhook signature', () => {
  it.each([
    ['a wrong secret', { secret: 'whsec_other' }],
    [
      'an old timestamp',
      { timestamp: Math.floor((Date.now() - 10 * MINUTE_MS) / 1000) },
    ],
    ['a changed body', { body: (body: string) => body.replace('pi_', 'pi-') }],
  ])('refuses %s', async (_, change) => {
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    const { retrieve } = unifoldCalls()
    expect(
      await sendNotice(paymentId, 'payment_intent.succeeded', change)
    ).toBe(401)
    expect(retrieve).not.toHaveBeenCalled()
    expect(await balance()).toBe(0)
  })

  it('accepts a good one and adds the mana', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(1100)
    expect(await readOrder(orderId)).toMatchObject({
      status: 'credited',
      amount_received_units: 10 * DOLLAR,
    })
    expect(
      await rows(
        'select intent_id, provider, mana_amount, usdc_amount from crypto_payment_intents'
      )
    ).toEqual([
      {
        intent_id: paymentId,
        provider: 'unifold',
        mana_amount: 1100,
        usdc_amount: 10,
      },
    ])
    expect((await purchases())[0].data.data).toEqual({
      type: 'crypto',
      unifoldPaymentId: paymentId,
      cryptoOrderId: orderId,
      paidInCents: 1000,
      bonusAmount: 100,
      bonusPct: 0.1,
      isFirstCryptoPurchase: true,
      isBulkPurchase: false,
    })
    await expect(
      getCryptoOrder({ orderId }, authOf('buyer'), request())
    ).resolves.toMatchObject({ status: 'credited', manaAmount: 1100 })
  })

  it('ignores notices that are not about payments', async () => {
    const { retrieve } = unifoldCalls()
    expect(await sendNotice('x', 'deposit.direct_execution.completed')).toBe(
      200
    )
    expect(retrieve).not.toHaveBeenCalled()
  })
})

describe('crediting once', () => {
  it('adds mana once for the same notice sent twice', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 50 }, 50)
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await purchases()).toHaveLength(1)
    expect(await balance()).toBe(5500)
  })

  it('adds mana once when the webhook and the recovery job overlap', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 50 }, 50)
    const [code, recovered] = await Promise.all([
      sendNotice(paymentId),
      recover(paymentId),
      sendNotice(paymentId),
    ])
    expect(code).toBe(200)
    expect(['credited', 'already settled']).toContain(recovered)
    expect(await purchases()).toHaveLength(1)
  })

  it.each([
    ['for someone else', 'other', 5000],
    ['for the buyer', 'buyer', 5000],
  ])(
    'asks a person when the payment is already recorded %s',
    async (_, uid, manaAmount) => {
      const { orderId, paymentId } = await startAndPay(
        { amountDollars: 50 },
        50
      )
      await rows(
        `insert into crypto_payment_intents (intent_id, user_id, mana_amount) values ($1, $2, $3)`,
        [paymentId, uid, manaAmount]
      )
      expect(await sendNotice(paymentId)).toBe(500)
      expect(await readOrder(orderId)).toMatchObject({
        status: 'needs_review',
        last_error: expect.stringContaining(
          'already in crypto_payment_intents'
        ),
      })
      expect(await purchases()).toHaveLength(0)
    }
  )

  it.each([
    /insert into crypto_payment_intents/,
    /insert into "txns"/i,
    /credited_time/,
  ])(
    'answers 500 and saves nothing when %s fails, then credits once',
    async (statement) => {
      const { orderId, paymentId } = await startAndPay(
        { amountDollars: 10 },
        10
      )
      failOn = statement
      expect(await sendNotice(paymentId)).toBe(500)
      expect(await balance()).toBe(0)
      expect(await rows('select 1 from crypto_payment_intents')).toEqual([])
      // The money is on record, so the recovery job keeps trying.
      expect(await readOrder(orderId)).toMatchObject({
        status: 'processing',
        amount_received_units: 10 * DOLLAR,
      })
      // Nobody is shown a balance that was taken back.
      expect(broadcastUpdatedUser).not.toHaveBeenCalled()

      expect(await sendNotice(paymentId)).toBe(200)
      expect(broadcastUpdatedUser).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'buyer', balance: 1100 })
      )
      expect(broadcastUpdatedUser).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'buyer', purchasedMana: true })
      )
      expect(await sendNotice(paymentId)).toBe(200)
      expect(await balance()).toBe(1100)
      expect(await purchases()).toHaveLength(1)
    }
  )

  it('still answers 200 when the thank-you email fails', async () => {
    jest.mocked(sendThankYouEmail).mockRejectedValueOnce(new Error('mail down'))
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    expect(await sendNotice(paymentId)).toBe(200)
    await new Promise((resolve) => setImmediate(resolve))
    expect(await balance()).toBe(1100)
    expect(log.error).toHaveBeenCalledWith(
      'Crypto purchase thank-you failed',
      expect.objectContaining({ error: 'mail down' })
    )
  })
})

describe('a payment that does not match its order', () => {
  it.each<[string, Settable]>([
    ['user', { metadata: { order_id: 'same', user_id: 'other' } }],
    ['order', { metadata: { order_id: 'another', user_id: 'buyer' } }],
    [
      'wallet',
      { recipient_address: '0x0000000000000000000000000000000000000002' },
    ],
    [
      'token',
      {
        destination_token_address: '0x0000000000000000000000000000000000000003',
      },
    ],
    ['currency', { destination_currency: 'usdt' }],
    ['network', { destination_network: 'polygon' }],
    ['chain', { destination_chain_id: '137' }],
    ['amount', { destination_amount: '1000000' }],
    ['live flag', { livemode: false }],
    ['payment type', { type: 'locked_quote' }],
  ])('adds no mana for a wrong %s', async (_, wrong) => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    const metadata = wrong.metadata && {
      ...wrong.metadata,
      ...(wrong.metadata.order_id === 'same' ? { order_id: orderId } : {}),
    }
    setPayment(paymentId, { ...wrong, ...(metadata ? { metadata } : {}) })
    expect(await sendNotice(paymentId)).toBe(500)
    expect(await balance()).toBe(0)
    expect(await readOrder(orderId)).toMatchObject({
      status: 'needs_review',
      last_error: expect.stringContaining('Payment does not match'),
    })
    expect(log.error).toHaveBeenCalled()
  })

  it('adds nothing and emails staff once for a payment with no order', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    await rows('delete from crypto_orders where id = $1', [orderId])
    expect(await sendNotice(paymentId)).toBe(500)
    expect(await sendNotice(paymentId)).toBe(500)
    expect(await balance()).toBe(0)
    expect(sendTextEmail).toHaveBeenCalledTimes(1)
    expect(sendTextEmail).toHaveBeenCalledWith(
      expect.any(String),
      'Crypto payment without an order',
      expect.stringContaining(paymentId)
    )
  })

  it.each([
    ['a dollar', '1000000'],
    ['just under 99%', '9899999'],
    ['nothing', '0'],
    ['an empty amount', ''],
    ['dollars, not units', '9.95'],
    ['no amount', undefined],
    ['a list', ['10000000']],
  ])('adds no mana when %s arrived for $10', async (_, received) => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    setPayment(paymentId, {
      destination_amount_received: received as string,
    })
    expect(await sendNotice(paymentId)).toBe(500)
    expect(await balance()).toBe(0)
    expect((await readOrder(orderId)).status).toBe('needs_review')

    // Unifold corrects itself.
    setPayment(paymentId, { destination_amount_received: '9900000' })
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(1100)
  })

  it('logs the same problem once', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 1)
    await sendNotice(paymentId)
    await sendNotice(paymentId)
    expect(log.error).toHaveBeenCalledTimes(1)
  })

  it('does not take the notice’s word that a payment succeeded', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 0, {
      status: 'requires_payment',
    })
    expect(await sendNotice(paymentId)).toBe(500)
    expect(await balance()).toBe(0)
  })
})

const lateMoney = (dollars: number, settledDollars: number) =>
  `At least $${dollars} more has arrived since this order was settled at $${settledDollars}`

describe('how much arrived', () => {
  it.each([
    // dollars received, mana for a $50 order that is not the first purchase
    [49.5, 5000],
    [50, 5000],
    [50.03, 5000],
    [50.99, 5000],
    [51, 5100],
    [62.4, 6200],
  ])('$%s on a $50 order earns %s mana', async (received, mana) => {
    await rows(
      `insert into crypto_payment_intents (intent_id, user_id) values ('old', 'buyer')`
    )
    const { paymentId } = await startAndPay({ amountDollars: 50 }, received)
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(mana)
    expect((await purchases())[0].data.data).toMatchObject({
      paidInCents: Math.round(received * 100),
      bonusAmount: 0,
    })
  })

  it('records half a cent as a cent', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 9.905)
    await sendNotice(paymentId)
    expect((await purchases())[0].data.data.paidInCents).toBe(991)
  })

  it('pays both bonuses on the price, and none on the extra', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 1000 }, 1010.5)
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(100_000 + 20_000 + 1000)
  })

  it('keeps a part payment open, then credits it when the rest arrives', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 5, {
      status: 'processing',
    })
    expect(await sendNotice(paymentId, 'payment_intent.processing')).toBe(200)
    expect(await balance()).toBe(0)
    await expect(
      getCryptoOrder({ orderId }, authOf('buyer'), request())
    ).resolves.toMatchObject({ status: 'processing', receivedDollars: 5 })

    setPayment(paymentId, {
      status: 'succeeded',
      destination_amount_received: String(10 * DOLLAR),
    })
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(1100)
  })

  it.each(['canceled', 'expired'] as const)(
    'sends a part payment that was %s to a person, and closes an unpaid one',
    async (status) => {
      const part = await startAndPay({ amountDollars: 10 }, 5, { status })
      await recover(part.paymentId)
      expect(await readOrder(part.orderId)).toMatchObject({
        status: 'needs_review',
        amount_received_units: 5 * DOLLAR,
        last_error: `Only $5 of $10 has arrived, and the payment is ${status}`,
      })
      expect(log.error).toHaveBeenCalled()

      const unpaid = await startAndPay({ amountDollars: 10 }, 0, { status })
      await recover(unpaid.paymentId)
      expect((await readOrder(unpaid.orderId)).status).toBe('canceled')
      expect(await balance()).toBe(0)
    }
  )

  it('asks a person about a whole dollar that arrives after the mana', async () => {
    const { orderId, paymentId } = await startAndPay(
      { amountDollars: 10 },
      10.99
    )
    expect(await sendNotice(paymentId)).toBe(200)
    const receive = async (dollars: number) => {
      setPayment(paymentId, {
        destination_amount_received: String(dollars * DOLLAR),
      })
      expect(await sendNotice(paymentId)).toBe(200)
      return readOrder(orderId)
    }
    expect((await receive(10.995)).last_error).toBeNull()
    expect(await receive(11.99)).toMatchObject({
      status: 'credited',
      last_error: lateMoney(1, 10.99),
      amount_received_units: 11.99 * DOLLAR,
      settled_units: 10.99 * DOLLAR,
    })
    // Still the same dollar.
    await receive(12)
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(await balance()).toBe(1100)
  })

  it('notices a dollar that two checks at once saw differently', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    const { retrieve } = unifoldCalls()
    const earlier = respond(payments.get(paymentId)!)
    const later = respond({
      ...payments.get(paymentId)!,
      destination_amount_received: String(15 * DOLLAR),
    })
    retrieve.mockResolvedValueOnce(earlier).mockResolvedValueOnce(later)
    await Promise.all([sendNotice(paymentId), sendNotice(paymentId)])
    expect(await balance()).toBe(1100)
    expect((await readOrder(orderId)).last_error).toBe(lateMoney(5, 10))
  })

  it('counts late money from what the mana was added for', async () => {
    const { orderId, paymentId } = await startAndPay(
      { amountDollars: 1000 },
      991
    )
    for (const [dollars, problem] of [
      [991, null],
      // At 1% under, the mana was for the whole price.
      [1000, null],
      [1002, lateMoney(2, 991)],
      [1005, lateMoney(5, 991)],
    ] as const) {
      setPayment(paymentId, {
        destination_amount_received: String(dollars * DOLLAR),
      })
      expect(await sendNotice(paymentId)).toBe(200)
      expect((await readOrder(orderId)).last_error).toBe(problem)
    }
    expect(await purchases()).toHaveLength(1)
  })

  it('credits what Unifold calls paid, and asks about a higher earlier answer', async () => {
    const { orderId, paymentId } = await startAndPay(
      { amountDollars: 10 },
      15,
      { status: 'canceled' }
    )
    await recover(paymentId)
    setPayment(paymentId, {
      status: 'succeeded',
      destination_amount_received: String(10 * DOLLAR),
    })
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(1100)
    expect(await readOrder(orderId)).toMatchObject({
      status: 'credited',
      amount_received_units: 15 * DOLLAR,
      last_error: lateMoney(5, 10),
    })
  })

  it('shows a short payment that Unifold calls paid as what it is', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 9)
    await sendNotice(paymentId)
    expect((await readOrder(orderId)).last_error).toBe(
      'Only $9 of $10 has arrived, but Unifold calls it paid'
    )
    await expect(
      getCryptoOrder({ orderId }, authOf('buyer'), request())
    ).resolves.toMatchObject({ status: 'needs_review', receivedDollars: 9 })
  })

  it.each<[string, Settable]>([
    [
      'Payment does not match: user id',
      { metadata: { order_id: 'same', user_id: 'other' } },
    ],
    [
      'The amount received is not a number: $20',
      { destination_amount_received: '$20' },
    ],
  ])('only reports it for a credited order: %s', async (problem, wrong) => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    await sendNotice(paymentId)
    setPayment(paymentId, {
      destination_amount_received: String(20 * DOLLAR),
      ...wrong,
      ...(wrong.metadata
        ? { metadata: { ...wrong.metadata, order_id: orderId } }
        : {}),
    })
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await readOrder(orderId)).toMatchObject({
      status: 'credited',
      last_error: problem,
      amount_received_units: 10 * DOLLAR,
    })
  })

  it('is never lowered by an answer that arrives late', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 8, {
      status: 'processing',
    })
    await recover(paymentId)
    setPayment(paymentId, {
      destination_amount_received: String(5 * DOLLAR),
    })
    await recover(paymentId)
    expect((await readOrder(orderId)).amount_received_units).toBe(8 * DOLLAR)

    setPayment(paymentId, {
      status: 'canceled',
      destination_amount_received: '0',
    })
    await recover(paymentId)
    expect(await readOrder(orderId)).toMatchObject({
      status: 'needs_review',
      amount_received_units: 8 * DOLLAR,
    })
  })
})

describe('the first-purchase bonus', () => {
  it('goes to one of two first purchases made at once', async () => {
    const first = await startAndPay({ amountDollars: 10 }, 10)
    const second = await startAndPay({ amountDollars: 10 }, 10)
    await Promise.all([
      sendNotice(first.paymentId),
      sendNotice(second.paymentId),
    ])
    expect((await purchases()).map((p) => p.amount)).toEqual([1100, 1000])
  })

  it('is not used up by an order nobody paid', async () => {
    await start({ amountDollars: 10 })
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    await sendNotice(paymentId)
    expect(await balance()).toBe(1100)
  })
})

describe('a personalized offer', () => {
  it('costs $35, is held while it is paid for, and adds its mana once', async () => {
    await addOffer('offer-1')
    const { orderId, paymentId } = await startAndPay({ offerId: 'offer-1' }, 35)
    expect(payments.get(paymentId)!.destination_amount).toBe('35000000')
    expect((await readOffer('offer-1')).payment_pending_session_id).toBe(
      `crypto-${orderId}`
    )
    await expect(start({ offerId: 'offer-1' })).rejects.toMatchObject({
      code: 409,
    })

    expect(await sendNotice(paymentId)).toBe(200)
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(5000)
    expect(await readOffer('offer-1')).toMatchObject({
      status: 'redeemed',
      redemption_method: 'crypto',
      redemption_session_id: paymentId,
    })
    expect((await purchases())[0].data.data).toMatchObject({
      offerId: 'offer-1',
      personalizedOffer: true,
      bonusAmount: 0,
      isFirstCryptoPurchase: false,
    })
  })

  it.each([
    ['in the 2 hours after it ends', -HOUR_MS, 5000],
    // The standard rate, with the first-purchase bonus.
    ['later than that', -3 * HOUR_MS, 3850],
  ])('paid %s', async (_, endsIn, mana) => {
    await addOffer('offer-1')
    const { paymentId } = await startAndPay({ offerId: 'offer-1' }, 35)
    await moveOfferEnd('offer-1', endsIn)
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(mana)
  })

  const useByCard = (id: string) =>
    rows(
      `update personalized_mana_offers set status = 'redeemed', redemption_method = 'stripe', redemption_session_id = 'cs_1' where id = $1`,
      [id]
    )

  it('earns the standard rate if it was already used by card', async () => {
    await addOffer('offer-1')
    const { paymentId } = await startAndPay({ offerId: 'offer-1' }, 35)
    await useByCard('offer-1')
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(3850)
    expect(await readOffer('offer-1')).toMatchObject({
      redemption_method: 'stripe',
      redemption_session_id: 'cs_1',
    })
  })

  it('takes another open offer in its place, but not one being paid for', async () => {
    await addOffer('offer-1')
    await addOffer('busy', { expiresInMs: 2 * HOUR_MS })
    await addOffer('free', { expiresInMs: 3 * HOUR_MS })
    await addOffer('not-theirs', { uid: 'other' })
    await rows(
      `update personalized_mana_offers set payment_pending_session_id = 'cs_2', payment_pending_at = now() where id = 'busy'`
    )
    const { paymentId } = await startAndPay({ offerId: 'offer-1' }, 35)
    await useByCard('offer-1')
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(5000)
    expect((await readOffer('free')).status).toBe('redeemed')
    expect((await readOffer('busy')).status).toBe('active')
    expect((await readOffer('not-theirs')).status).toBe('active')
    expect((await purchases())[0].data.data.offerId).toBe('free')
    expect(await rows('select offer_id from crypto_payment_intents')).toEqual([
      { offer_id: 'free' },
    ])
  })

  it('can not be started for someone else, or after it ends', async () => {
    await addOffer('not-theirs', { uid: 'other' })
    await addOffer('over', { expiresInMs: -MINUTE_MS })
    for (const offerId of ['not-theirs', 'over', 'missing']) {
      await expect(start({ offerId })).rejects.toMatchObject({ code: 400 })
    }
    expect(await rows('select 1 from crypto_orders')).toEqual([])
  })

  it('is free again once a closed checkout is canceled', async () => {
    await addOffer('offer-1')
    const { orderId } = await start({ offerId: 'offer-1' })
    await expect(
      cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    ).resolves.toMatchObject({ status: 'canceled' })
    expect((await readOffer('offer-1')).payment_pending_session_id).toBeNull()
    await expect(start({ offerId: 'offer-1' })).resolves.toBeTruthy()
  })

  it('is not freed by the card checkout page', async () => {
    await addOffer('offer-1')
    const { orderId } = await start({ offerId: 'offer-1' })
    const release = () =>
      releasePersonalizedManaOfferLock(
        { offerId: 'offer-1' },
        authOf('buyer'),
        request()
      )
    await release()
    expect((await readOffer('offer-1')).payment_pending_session_id).toBe(
      `crypto-${orderId}`
    )
    await rows(
      `update personalized_mana_offers set payment_pending_session_id = 'pending-card'`
    )
    await release()
    expect((await readOffer('offer-1')).payment_pending_session_id).toBeNull()
  })

  it('leaves a lock that another checkout has taken over', async () => {
    await addOffer('offer-1')
    const { orderId } = await start({ offerId: 'offer-1' })
    await rows(
      `update personalized_mana_offers set payment_pending_session_id = 'card-checkout'`
    )
    await cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    expect((await readOffer('offer-1')).payment_pending_session_id).toBe(
      'card-checkout'
    )
  })
})

describe('a buyer who closes the window', () => {
  it('keeps the offer held while money is on its way', async () => {
    await addOffer('offer-1')
    const { orderId } = await startAndPay({ offerId: 'offer-1' }, 0, {
      status: 'processing',
    })
    await expect(
      cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    ).resolves.toMatchObject({ status: 'processing' })
    expect((await readOffer('offer-1')).payment_pending_session_id).toBe(
      `crypto-${orderId}`
    )
  })

  it('gets the mana if the payment was already complete', async () => {
    const { orderId } = await startAndPay({ amountDollars: 10 }, 10)
    await expect(
      cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    ).resolves.toMatchObject({ status: 'credited', manaAmount: 1100 })
    expect(await balance()).toBe(1100)
  })

  it('leaves the order open while Unifold is down', async () => {
    const { orderId } = await start({ amountDollars: 10 })
    const { cancel, retrieve } = unifoldCalls()
    cancel.mockRejectedValueOnce(new Error('down'))
    retrieve.mockRejectedValueOnce(new Error('down'))
    await expect(
      cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    ).resolves.toMatchObject({ status: 'awaiting_payment' })
  })

  it('still gets the mana for paying after the cancel', async () => {
    const { orderId } = await start({ amountDollars: 10 })
    await cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    const { payment_id } = await readOrder(orderId)
    setPayment(payment_id, {
      status: 'succeeded',
      destination_amount_received: String(10 * DOLLAR),
    })
    expect(await sendNotice(payment_id)).toBe(200)
    expect(await balance()).toBe(1100)
    expect((await readOrder(orderId)).status).toBe('credited')
  })
})

describe('after an order exists', () => {
  it('is credited with both switches off and the buyer banned', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    cryptoPurchasesEnabled = false
    await rows(`update system_trading_status set status = false`)
    await rows(`insert into user_bans values ('buyer', 'purchase', null, null)`)
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(1100)
  })

  it('is credited after the receiving wallet secret changes', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    process.env.CRYPTO_RECEIVING_ADDRESS =
      '0x0000000000000000000000000000000000000009'
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(1100)
  })
})

describe('the recovery job', () => {
  // Makes an order look this old, and as if nothing has happened to it since.
  const age = (orderId: string, ms: number) =>
    rows(
      `update crypto_orders
          set created_time = now() - $2 * interval '1 millisecond',
              updated_time = now() - $2 * interval '1 millisecond'
        where id = $1`,
      [orderId, ms]
    )

  it('does nothing, and needs no key, without open orders', async () => {
    delete process.env.UNIFOLD_SECRET_KEY
    await recoverCryptoOrders()
    expect(log.error).not.toHaveBeenCalled()
  })

  it('credits a paid order whose notice never came, once', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    await recoverCryptoOrders()
    // Too new: the webhook may still be on its way.
    expect(await balance()).toBe(0)

    await age(orderId, 11 * MINUTE_MS)
    await recoverCryptoOrders()
    await recoverCryptoOrders()
    expect(await sendNotice(paymentId)).toBe(200)
    expect(await balance()).toBe(1100)
    expect(await purchases()).toHaveLength(1)
  })

  it('credits with the switches off', async () => {
    const { orderId } = await startAndPay({ amountDollars: 10 }, 10)
    await age(orderId, HOUR_MS)
    cryptoPurchasesEnabled = false
    await rows(`update system_trading_status set status = false`)
    await recoverCryptoOrders()
    expect(await balance()).toBe(1100)
  })

  it('sends a part payment to a person after an hour', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 10 }, 5, {
      status: 'processing',
    })
    await age(orderId, 2 * HOUR_MS)
    // The first time the job sees the money, its hour starts.
    await recoverCryptoOrders()
    expect(await readOrder(orderId)).toMatchObject({
      status: 'processing',
      amount_received_units: 5 * DOLLAR,
    })

    await age(orderId, 61 * MINUTE_MS)
    await recoverCryptoOrders()
    expect(await readOrder(orderId)).toMatchObject({
      status: 'needs_review',
      last_error: 'Only $5 of $10 has arrived',
    })
    await recoverCryptoOrders()
    // Staff hear of it once.
    expect(sendTextEmail).toHaveBeenCalledTimes(1)
    const [, subject, text] = jest.mocked(sendTextEmail).mock.calls[0]
    expect(subject).toBe('A crypto order needs a person')
    for (const detail of [
      orderId,
      paymentId,
      'Only $5 of $10 has arrived',
      'Received: $5 of $10',
      'No mana was added',
    ]) {
      expect(text).toContain(detail)
    }

    // Staff hear about more money too, also when it is still not enough.
    setPayment(paymentId, {
      destination_amount_received: String(9 * DOLLAR),
    })
    await recoverCryptoOrders()
    await recoverCryptoOrders()
    expect(sendTextEmail).toHaveBeenCalledTimes(2)
    expect(jest.mocked(sendTextEmail).mock.calls[1][2]).toContain(
      'Only $9 of $10 has arrived'
    )

    // The rest can still arrive, and its notice can be lost too.
    setPayment(paymentId, {
      status: 'succeeded',
      destination_amount_received: String(10 * DOLLAR),
    })
    await recoverCryptoOrders()
    expect(await balance()).toBe(1100)
    expect((await readOrder(orderId)).status).toBe('credited')
  })

  it('credits a payment made after a cancel, for 3 days', async () => {
    const { orderId } = await start({ amountDollars: 10 })
    await cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    const { payment_id } = await readOrder(orderId)
    await recoverCryptoOrders()
    expect((await readOrder(orderId)).status).toBe('canceled')

    setPayment(payment_id, {
      status: 'succeeded',
      destination_amount_received: String(10 * DOLLAR),
    })
    await age(orderId, 73 * HOUR_MS)
    await recoverCryptoOrders()
    expect(await balance()).toBe(0)

    await age(orderId, 71 * HOUR_MS)
    await recoverCryptoOrders()
    expect(await balance()).toBe(1100)
  })

  it('keeps trying a late payment whose credit failed', async () => {
    const { orderId } = await start({ amountDollars: 10 })
    await cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    const { payment_id } = await readOrder(orderId)
    setPayment(payment_id, {
      status: 'succeeded',
      destination_amount_received: String(10 * DOLLAR),
    })
    await age(orderId, 71 * HOUR_MS)
    failOn = /insert into crypto_payment_intents/
    await recoverCryptoOrders()
    expect(await balance()).toBe(0)

    await age(orderId, 30 * 24 * HOUR_MS)
    await recoverCryptoOrders()
    expect(await balance()).toBe(1100)
  })

  it.each(['credited', 'canceled'])(
    'leaves an order that staff settled as %s alone, and reports more money',
    async (status) => {
      const { orderId, paymentId } = await startAndPay(
        { amountDollars: 25 },
        18
      )
      await sendNotice(paymentId)
      await recoverCryptoOrders()
      const settle = () =>
        rows(
          `update crypto_orders
              set status = $2, settled_units = amount_received_units,
                  alerted_time = now()
            where id = $1`,
          [orderId, status]
        )
      await settle()
      // Known already, and dealt with.
      expect(await sendNotice(paymentId)).toBe(200)
      await recoverCryptoOrders()
      expect(sendTextEmail).toHaveBeenCalledTimes(1)
      expect((await readOrder(orderId)).status).toBe(status)

      // The rest comes, which would be in time for a normal credit.
      setPayment(paymentId, {
        destination_amount_received: String(25 * DOLLAR),
      })
      await recoverCryptoOrders()
      await recoverCryptoOrders()
      expect(await purchases()).toHaveLength(0)
      expect(await readOrder(orderId)).toMatchObject({
        status,
        last_error: lateMoney(7, 18),
      })
      expect(sendTextEmail).toHaveBeenCalledTimes(2)
      expect(jest.mocked(sendTextEmail).mock.calls[1][2]).toContain(
        'Dealt with before: $18'
      )

      await settle()
      await recoverCryptoOrders()
      expect(sendTextEmail).toHaveBeenCalledTimes(2)
      expect(await balance()).toBe(0)

      // The same amount again is a new problem.
      setPayment(paymentId, {
        destination_amount_received: String(32 * DOLLAR),
      })
      await recoverCryptoOrders()
      expect((await readOrder(orderId)).last_error).toBe(lateMoney(7, 25))
      expect(sendTextEmail).toHaveBeenCalledTimes(3)
    }
  )

  it('keeps the offer price for a payment that took several tries', async () => {
    await addOffer('offer-1')
    const { orderId, paymentId } = await startAndPay({ offerId: 'offer-1' }, 35)
    await age(orderId, HOUR_MS)
    failOn = /insert into crypto_payment_intents/
    await expect(recoverCryptoOrders()).rejects.toThrow('database failure')

    // Paid in time, but the offer and its grace period are over by now, and a
    // cent more arrives.
    await rows(
      `update crypto_orders set paid_time = now() - interval '2 hours'`
    )
    await moveOfferEnd('offer-1', -3 * HOUR_MS)
    setPayment(paymentId, {
      destination_amount_received: String(35.01 * DOLLAR),
    })
    await rows(`update personalized_mana_offers set status = 'expired'`)
    await recoverCryptoOrders()
    expect(await balance()).toBe(5000)
    expect((await readOffer('offer-1')).status).toBe('redeemed')
  })

  it('tells staff when an order they have can not get its mana', async () => {
    const { orderId, paymentId } = await startAndPay({ amountDollars: 25 }, 18)
    await sendNotice(paymentId)
    await recoverCryptoOrders()
    setPayment(paymentId, {
      destination_amount_received: String(25 * DOLLAR),
    })
    failOn = /insert into crypto_payment_intents/
    await recoverCryptoOrders()
    expect(jest.mocked(sendTextEmail).mock.calls[1][2]).toContain(
      'its mana could not be added'
    )
    await recoverCryptoOrders()
    expect(await balance()).toBe(2750)
    expect(await readOrder(orderId)).toMatchObject({
      status: 'credited',
      last_error: null,
    })
  })

  it('emails staff about late money, and again if the email fails', async () => {
    const { paymentId } = await startAndPay({ amountDollars: 10 }, 10)
    await sendNotice(paymentId)
    // The notice for it is lost.
    setPayment(paymentId, {
      destination_amount_received: String(15 * DOLLAR),
    })

    jest.mocked(sendTextEmail).mockResolvedValueOnce(null)
    await expect(recoverCryptoOrders()).rejects.toThrow('Staff email not sent')
    await recoverCryptoOrders()
    await recoverCryptoOrders()
    expect(sendTextEmail).toHaveBeenCalledTimes(2)
    expect(sendTextEmail).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      expect.stringContaining('At least $5 more has arrived')
    )
  })

  it('cancels an order nobody paid after a day, and frees its offer', async () => {
    await addOffer('offer-1')
    const { orderId } = await start({ offerId: 'offer-1' })
    const { cancel } = unifoldCalls()
    await age(orderId, 23 * HOUR_MS)
    await recoverCryptoOrders()
    expect(cancel).not.toHaveBeenCalled()

    await age(orderId, 25 * HOUR_MS)
    cancel.mockRejectedValueOnce(new Error('down'))
    await recoverCryptoOrders()
    expect((await readOrder(orderId)).status).toBe('awaiting_payment')

    await recoverCryptoOrders()
    expect((await readOrder(orderId)).status).toBe('canceled')
    expect((await readOffer('offer-1')).payment_pending_session_id).toBeNull()
  })

  it('closes an order that never got a payment', async () => {
    const [{ id }] = await rows<{ id: string }>(
      `insert into crypto_orders (user_id, recipient_address, amount_units)
       values ('buyer', $1, 10000000) returning id`,
      [WALLET]
    )
    await age(id, 11 * MINUTE_MS)
    await recoverCryptoOrders()
    expect((await readOrder(id)).status).toBe('failed')
  })

  it('does not close an order that opened after it looked', async () => {
    const { orderId } = await start({ amountDollars: 10 })
    await failCryptoOrder(
      createSupabaseDirectClient(),
      { id: orderId, offerId: null },
      'No payment was saved for this order',
      ['creating']
    )
    expect((await readOrder(orderId)).status).toBe('awaiting_payment')
  })

  it('carries on past an order it can not check, then fails', async () => {
    const bad = await startAndPay({ amountDollars: 10 }, 10)
    const good = await startAndPay({ amountDollars: 25 }, 25)
    await age(bad.orderId, 2 * HOUR_MS)
    await age(good.orderId, HOUR_MS)
    const { retrieve } = unifoldCalls()
    const respondAsUsual = retrieve.getMockImplementation()!
    retrieve.mockImplementation(async (id, ...rest) => {
      if (id === bad.paymentId) throw new Error('down')
      return respondAsUsual(id, ...rest)
    })
    await expect(recoverCryptoOrders()).rejects.toThrow(
      `1 crypto order problems: ${bad.orderId}: down`
    )
    expect((await readOrder(good.orderId)).status).toBe('credited')
    expect((await readOrder(bad.orderId)).status).toBe('awaiting_payment')
  })

  it('does not fail over a canceled order it can not check', async () => {
    const { orderId } = await start({ amountDollars: 10 })
    await cancelCryptoOrder({ orderId }, authOf('buyer'), request())
    unifoldCalls().retrieve.mockRejectedValueOnce(new Error('down'))
    await recoverCryptoOrders()
    expect(log.warn).toHaveBeenCalledWith(
      'Some closed crypto orders could not be checked',
      expect.objectContaining({ failed: 1, errors: [`${orderId}: down`] })
    )
  })
})
