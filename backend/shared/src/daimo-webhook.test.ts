// The Daimo (crypto checkout) webhook credits mana only while crypto purchases
// are switched on.
//
// The switch is CRYPTO_PURCHASES_ENABLED in common/economy. While it is off the
// checkout page hides crypto and create-daimo-session refuses to start a
// session, but the webhook went on crediting any correctly signed
// `session.succeeded` event, with the user and the amount taken from the event.
//
// The real handler runs here, with real signatures made from a test secret.
// Postgres and the payout helper are mocks, so the test can see whether a
// refused event reached them. No live service is used.
import * as crypto from 'crypto'

let cryptoPurchasesEnabled = false
jest.mock('common/economy', () =>
  // The real module, with the switch read from the variable above each time.
  Object.defineProperty(
    { ...jest.requireActual('common/economy') },
    'CRYPTO_PURCHASES_ENABLED',
    { get: () => cryptoPurchasesEnabled, enumerable: true }
  )
)
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('shared/supabase/users', () => ({ recordManaPurchase: jest.fn() }))
jest.mock('shared/txn/run-txn', () => ({ runTxnInBetQueue: jest.fn() }))
jest.mock('shared/emails', () => ({ sendThankYouEmail: jest.fn() }))
jest.mock('shared/analytics', () => ({ trackPublicEvent: jest.fn() }))

import { daimowebhook } from 'api/daimo-webhook'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { recordManaPurchase } from 'shared/supabase/users'
import { runTxnInBetQueue } from 'shared/txn/run-txn'
import { getPrivateUser, getUser, log } from 'shared/utils'

const SECRET = 'test-webhook-secret'
const REFUSED =
  'Daimo session.succeeded refused while crypto purchases are switched off. No credit is recorded for this session: needs review'

const event = (
  type: string,
  overrides: Record<string, unknown> = {},
  metadata: Record<string, string> = { userId: 'buyer' }
) => ({
  id: 'evt_1',
  type,
  createdAt: Date.now(),
  data: {
    session: {
      sessionId: 'session-1',
      status: 'succeeded',
      destination: {
        type: 'evm',
        address: '0x0000000000000000000000000000000000000001',
        chainId: 8453,
        chainName: 'Base',
        tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        tokenSymbol: 'USDC',
        delivery: { txHash: '0xabc', receivedUnits: '25.00' },
      },
      display: { title: 'Buy mana with crypto', verb: 'Deposit' },
      paymentMethod: null,
      metadata,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    },
  },
  ...overrides,
})

const sign = (body: string, secret = SECRET) => {
  const t = Math.floor(Date.now() / 1000)
  const v1 = crypto
    .createHmac('sha256', secret)
    .update(`${t}.${body}`)
    .digest('hex')
  return `t=${t},v1=${v1}`
}

// Delivers one event. The body that is signed is the body that is sent.
const deliver = async (
  daimoEvent: Record<string, unknown>,
  secret = SECRET
) => {
  const body = JSON.stringify(daimoEvent)
  const res = {
    statusCode: 0,
    body: '',
    status(code: number) {
      res.statusCode = code
      return res
    },
    send(text: string) {
      res.body = text
      return res
    },
  }
  await daimowebhook(
    {
      body: Buffer.from(body),
      headers: { 'daimo-signature': sign(body, secret) },
    } as never,
    res as never
  )
  return res.statusCode
}

// Postgres. `creditLookup` is the read of crypto_payment_intents for a
// session: a row when the session has been credited.
const creditLookup = jest.fn()
// The credit transaction. Its first read is the count of earlier crypto
// purchases, its second the insert of this one.
const transaction = jest.fn(
  async (callback: (tx: unknown) => Promise<unknown>) =>
    callback({
      oneOrNone: jest
        .fn()
        .mockResolvedValueOnce({ count: '0' })
        .mockResolvedValueOnce({ id: 1 }),
    })
)
const payouts = () =>
  jest.mocked(runTxnInBetQueue).mock.calls.map(([, txn]) => ({
    toId: txn.toId,
    amount: txn.amount,
    category: txn.category,
  }))
const errorsLogged = () =>
  jest.mocked(log.error).mock.calls.map((call) => String(call[0]))
const expectNothingPaid = () => {
  expect(transaction).not.toHaveBeenCalled()
  expect(runTxnInBetQueue).not.toHaveBeenCalled()
  expect(recordManaPurchase).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  process.env.DAIMO_WEBHOOK_SECRET = SECRET
  creditLookup.mockResolvedValue(null)
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue({ tx: transaction, oneOrNone: creditLookup } as never)
  jest
    .mocked(getUser)
    .mockImplementation(async (id: string) => ({ id } as never))
  jest.mocked(getPrivateUser).mockResolvedValue({} as never)
})

afterAll(() => {
  delete process.env.DAIMO_WEBHOOK_SECRET
})

describe('while crypto purchases are switched off', () => {
  beforeEach(() => {
    cryptoPurchasesEnabled = false
  })

  it('credits nothing for a correctly signed payment', async () => {
    expect(await deliver(event('session.succeeded'))).toBe(503)

    expectNothingPaid()
  })

  it('reports a payment that has no credit, with what is needed to credit it by hand', async () => {
    await deliver(event('session.succeeded'))

    expect(creditLookup).toHaveBeenCalledWith(expect.any(String), ['session-1'])
    expect(jest.mocked(log.error).mock.calls).toEqual([
      [
        REFUSED,
        {
          eventId: 'evt_1',
          sessionId: 'session-1',
          userId: 'buyer',
          offerId: undefined,
          receivedUnits: '25.00',
          txHash: '0xabc',
        },
      ],
    ])
  })

  it('reports the offer a payment was for', async () => {
    // 35 USDC bought the 5,000 mana offer pack, not 3,500 at the standard
    // rate. Only the offer id tells the two apart.
    await deliver(
      event('session.succeeded', {}, { userId: 'buyer', offerId: 'offer-1' })
    )

    expect(jest.mocked(log.error).mock.calls[0][1]).toMatchObject({
      userId: 'buyer',
      offerId: 'offer-1',
    })
  })

  it('acknowledges a payment that was already credited, and raises no alert', async () => {
    // Credited before the switch went off, then delivered again.
    creditLookup.mockResolvedValue({ credited: 1 })

    expect(await deliver(event('session.succeeded'))).toBe(200)

    expect(errorsLogged()).toEqual([])
    expectNothingPaid()
  })

  it('says so when it could not check for an earlier credit', async () => {
    creditLookup.mockRejectedValue(new Error('Connection terminated'))

    expect(await deliver(event('session.succeeded'))).toBe(503)

    expect(errorsLogged()).toEqual([
      'Daimo session.succeeded refused while crypto purchases are switched off. Could not check whether it was already credited: needs review',
    ])
    expectNothingPaid()
  })

  it('still refuses a bad signature first, without reporting it', async () => {
    const payment = event('session.succeeded')
    expect(await deliver(payment, 'wrong-secret')).toBe(401)

    expect(errorsLogged()).toEqual([])
    expect(creditLookup).not.toHaveBeenCalled()
    expectNothingPaid()

    // The same event with the right secret gets past the signature check, so
    // the 401 above was the secret and nothing else.
    expect(await deliver(payment)).toBe(503)
  })

  it('acknowledges the events that never credited anything', async () => {
    expect(await deliver(event('session.processing'))).toBe(200)
    expect(await deliver(event('session.bounced'))).toBe(200)
    expect(
      await deliver(event('session.succeeded', { isTestEvent: true }))
    ).toBe(200)

    expect(errorsLogged()).toEqual([])
    expectNothingPaid()
  })
})

describe('while crypto purchases are switched on', () => {
  beforeEach(() => {
    cryptoPurchasesEnabled = true
  })

  it('credits a correctly signed payment as before', async () => {
    expect(await deliver(event('session.succeeded'))).toBe(200)

    // $25 of USDC at 100 mana per dollar, plus the 10% first-purchase bonus.
    expect(payouts()).toEqual([
      { toId: 'buyer', amount: 2750, category: 'MANA_PURCHASE' },
    ])
    expect(recordManaPurchase).toHaveBeenCalledTimes(1)
    expect(errorsLogged()).toEqual([])
  })

  it('refuses a bad signature', async () => {
    const payment = event('session.succeeded')
    expect(await deliver(payment, 'wrong-secret')).toBe(401)
    expect(runTxnInBetQueue).not.toHaveBeenCalled()

    // The same event with the right secret is credited.
    expect(await deliver(payment)).toBe(200)
    expect(payouts()).toHaveLength(1)
  })
})
