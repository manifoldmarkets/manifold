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

const event = (type: string, overrides: Record<string, unknown> = {}) => ({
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
      metadata: { userId: 'buyer' },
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

const deliver = async (
  daimoEvent: Record<string, unknown>,
  signature?: string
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
      headers: { 'daimo-signature': signature ?? sign(body) },
    } as never,
    res as never
  )
  return res.statusCode
}

// Postgres: the credit transaction. The first read is the count of earlier
// crypto purchases, the second the insert of this one.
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

beforeEach(() => {
  jest.clearAllMocks()
  process.env.DAIMO_WEBHOOK_SECRET = SECRET
  jest
    .mocked(createSupabaseDirectClient)
    .mockReturnValue({ tx: transaction } as never)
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

    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
    expect(runTxnInBetQueue).not.toHaveBeenCalled()
    expect(recordManaPurchase).not.toHaveBeenCalled()
  })

  it('reports the payment so that it can be looked at', async () => {
    await deliver(event('session.succeeded'))

    expect(jest.mocked(log.error).mock.calls).toEqual([
      [
        'Daimo session.succeeded while crypto purchases are switched off. Not credited: needs review',
        {
          eventId: 'evt_1',
          sessionId: 'session-1',
          userId: 'buyer',
          receivedUnits: '25.00',
          txHash: '0xabc',
        },
      ],
    ])
  })

  it('still refuses a bad signature first, without reporting it', async () => {
    const body = JSON.stringify(event('session.succeeded'))
    expect(
      await deliver(event('session.succeeded'), sign(body, 'wrong-secret'))
    ).toBe(401)

    expect(errorsLogged()).toEqual([])
    expect(runTxnInBetQueue).not.toHaveBeenCalled()
  })

  it('acknowledges the events that never credited anything', async () => {
    expect(await deliver(event('session.processing'))).toBe(200)
    expect(await deliver(event('session.bounced'))).toBe(200)
    expect(
      await deliver(event('session.succeeded', { isTestEvent: true }))
    ).toBe(200)

    expect(errorsLogged()).toEqual([])
    expect(runTxnInBetQueue).not.toHaveBeenCalled()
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
    const body = JSON.stringify(event('session.succeeded'))
    expect(
      await deliver(event('session.succeeded'), sign(body, 'wrong-secret'))
    ).toBe(401)

    expect(runTxnInBetQueue).not.toHaveBeenCalled()
  })
})
