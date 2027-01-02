// The payment endpoints log what it takes to follow up a payment, never the
// bank or card details, the phone number, where the user is or our GIDX key. Real endpoints
// against a fake GIDX and a fake database client.
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: () => true,
  // Purchases are off; this is for when they are on.
  SWEEP_PRODUCTION_ENABLED: true,
}))
jest.mock('common/economy', () => ({
  ...jest.requireActual('common/economy'),
  WEB_PRICES: [{ mana: 1000, priceInDollars: 35, bonusInDollars: 0 }],
}))
jest.mock('shared/monitoring/log', () => ({
  log: Object.assign(jest.fn(), { info: jest.fn(), error: jest.fn() }),
}))
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: true,
  LOCAL_DEV: false,
  isProd: () => false,
  log: jest.requireMock('shared/monitoring/log').log,
  getUser: jest.fn(),
  getPrivateUserSupabase: async () => ({ id: 'ann' }),
  getUserAndPrivateUserOrThrow: async () => ({
    user: { id: 'ann', idVerified: true, sweepstakesVerified: true },
    privateUser: { id: 'ann' },
  }),
}))
jest.mock('shared/helpers/get-phone-number', () => ({
  getPhoneNumber: async () => '+15555550100',
}))
jest.mock('shared/analytics', () => ({
  getIp: () => '192.0.2.1',
  track: jest.fn(),
  trackPublicEvent: jest.fn(),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/supabase/users', () => ({
  updateUser: jest.fn(),
  updatePrivateUser: jest.fn(),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnInBetQueue: jest.fn() }))
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
  requireSignedInSession: jest.fn(),
}))

import { completeCashoutRequest } from 'api/gidx/complete-cashout-request'
import { completeCashoutSession } from 'api/gidx/complete-cashout-session'
import { completeCheckoutSession } from 'api/gidx/complete-checkout-session'
import { getCheckoutSession } from 'api/gidx/get-checkout-session'
import { getMonitorStatus } from 'api/gidx/get-monitor-status'
import { SWEEPIES_CASHOUT_FEE } from 'common/economy'
import { inspect } from 'node:util'
import { log } from './monitoring/log'
import { createSupabaseDirectClient } from './supabase/init'
import { runTxnInBetQueue } from './txn/run-txn'
import { getUser } from './utils'

const BANK = { AccountNumber: 'ACCOUNT-99', RoutingNumber: 'ROUTING-99' }
const CARD = { CardNumber: 'CARD-99', CVV: 'CVV-99', ExpirationDate: 'EXP-99' }
const DeviceGPS = { Latitude: 12.3456, Longitude: 65.4321 }
const PRIVATE =
  /ACCOUNT-99|ROUTING-99|CARD-99|CVV-99|EXP-99|5555550100|KEY-99|192\.0\.2\.1|12\.3456/

const call = (endpoint: unknown, props: Record<string, unknown>) =>
  (endpoint as (...args: unknown[]) => Promise<any>)(
    {
      MerchantSessionID: 'session-1',
      MerchantTransactionID: 'transaction-1',
      ...props,
    },
    { uid: 'ann', creds: { kind: 'jwt' } },
    {}
  )
const logged = () =>
  inspect(
    [...jest.mocked(log).mock.calls, ...jest.mocked(log.error).mock.calls],
    { depth: 10 }
  )
const fetchMock = jest.spyOn(global, 'fetch')
const sentToGidx = () => fetchMock.mock.calls[0][1]?.body as string
const answer = (body: Record<string, unknown>) =>
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify({ ApiKey: 'KEY-99', ...body }))
  )

const write = jest.fn()

const oldKey = process.env.GIDX_API_KEY
beforeAll(() => {
  process.env.GIDX_API_KEY = 'KEY-99'
})
afterAll(() => {
  if (oldKey === undefined) delete process.env.GIDX_API_KEY
  else process.env.GIDX_API_KEY = oldKey
  fetchMock.mockRestore()
})

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(runTxnInBetQueue).mockResolvedValue({ id: 'txn-1' } as any)
  const client = { none: write, one: async () => 60 }
  jest.mocked(createSupabaseDirectClient).mockReturnValue({
    ...client,
    tx: (run: (tx: typeof client) => unknown) => run(client),
  } as any)
})

describe('a cash-out request', () => {
  const PaymentAmount = { manaCash: 40, dollars: 40 - SWEEPIES_CASHOUT_FEE }
  const request = () =>
    call(completeCashoutRequest, {
      PaymentAmount,
      PaymentMethod: { Type: 'ACH', NameOnAccount: 'Ann', ...BANK },
    }).then(
      () => undefined,
      (error) => error
    )

  it('that cannot read the balance says whose it was, not their bank details', async () => {
    jest
      .mocked(getUser)
      .mockResolvedValueOnce({ id: 'ann', cashBalance: 100 } as any)
      .mockRejectedValueOnce(new Error('database busy'))
    const error = await request()
    expect(error.message).toBe('database busy')
    expect(runTxnInBetQueue).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith(
      'Indeterminate state, may need to refund',
      {
        userId: 'ann',
        MerchantSessionID: 'session-1',
        MerchantTransactionID: 'transaction-1',
        PaymentAmount,
        state: 'not debited',
      }
    )
    expect(logged()).not.toMatch(PRIVATE)
  })

  // The API logs an error with its details.
  it('refused for its balance keeps their bank details out of the error', async () => {
    jest
      .mocked(getUser)
      .mockResolvedValueOnce({ id: 'ann', cashBalance: 100 } as any)
      .mockResolvedValueOnce({ id: 'ann', cashBalance: 10 } as any)
    const error = await request()
    expect(error.code).toBe(500)
    expect(runTxnInBetQueue).not.toHaveBeenCalled()
    expect(error.details).toMatchObject({
      userId: 'ann',
      MerchantTransactionID: 'transaction-1',
      PaymentAmount,
      cashBalance: 10,
    })
    expect(inspect(error, { depth: 10 }) + logged()).not.toMatch(PRIVATE)
  })
})

const completed = {
  MerchantTransactionID: 'transaction-1',
  SessionID: 'gidx-session-1',
  SessionStatusCode: 0,
  SessionStatusMessage: 'Approved',
  ReasonCodes: ['ID-VERIFIED'],
  ResponseCode: 0,
  PaymentDetails: [
    {
      PaymentStatusCode: '1',
      PaymentStatusMessage: 'Complete',
      PaymentAmount: 35,
      PaymentMethodAccount: 'ACCOUNT-99',
    },
  ],
}

it('a payout sends the bank details and logs only its outcome', async () => {
  jest.mocked(getUser).mockResolvedValue({ id: 'ann' } as any)
  answer(completed)
  const result = await call(completeCashoutSession, {
    userId: 'ann',
    txnId: 'txn-1',
    ip: '192.0.2.1',
    PaymentAmount: { manaCash: 40, dollars: 35 },
    PaymentMethod: { Type: 'ACH', NameOnAccount: 'Ann', ...BANK },
  })
  expect(result.status).toBe('success')
  expect(sentToGidx()).toMatch(/ACCOUNT-99/)
  expect(logged()).toMatch(/txn-1/)
  expect(logged()).toMatch(/gidx-session-1/)
  expect(logged()).toMatch(/PaymentStatusCode: '1'/)
  expect(logged()).not.toMatch(PRIVATE)
})

it('a payout GIDX refuses without payments is still reported', async () => {
  jest.mocked(getUser).mockResolvedValue({ id: 'ann' } as any)
  answer({
    ResponseCode: 501,
    ResponseMessage: 'Refused',
    PaymentDetails: null,
  })
  const result = await call(completeCashoutSession, {
    userId: 'ann',
    PaymentAmount: { manaCash: 40, dollars: 35 },
    PaymentMethod: BANK,
  })
  expect(result).toMatchObject({ status: 'error', message: 'Error: Refused' })
  expect(logged()).not.toMatch(PRIVATE)
})

it('a purchase sends the card and logs only its outcome', async () => {
  jest.mocked(getUser).mockResolvedValue({ id: 'ann' } as any)
  answer(completed)
  const result = await call(completeCheckoutSession, {
    PaymentAmount: { priceInDollars: 35 },
    PaymentMethod: { Type: 'CC', NameOnAccount: 'Ann', creditCard: CARD },
  })
  expect(result.status).toBe('success')
  expect(sentToGidx()).toMatch(/CARD-99/)
  expect(logged()).toMatch(/gidx-session-1/)
  expect(logged()).not.toMatch(PRIVATE)
})

it('opening a session logs no saved payment methods and no key', async () => {
  answer({
    MerchantSessionID: 'session-1',
    ReasonCodes: ['ID-VERIFIED'],
    ResponseCode: 0,
    PaymentMethods: [{ Token: 'ACCOUNT-99', PhoneNumber: '5555550100' }],
    Address: [],
    Name: [],
  })
  await call(getCheckoutSession, { PayActionCode: 'PAY', DeviceGPS })
  expect(sentToGidx()).toMatch(/KEY-99/)
  expect(logged()).toMatch(/session-1/)
  expect(logged()).not.toMatch(PRIVATE)
})

it('a location check saves where the user is and logs only its result', async () => {
  answer({
    ReasonCodes: ['ID-VERIFIED'],
    FraudConfidenceScore: 90,
    ResponseCode: 0,
    LocationDetail: DeviceGPS,
  })
  await call(getMonitorStatus, { DeviceGPS })
  expect(sentToGidx()).toMatch(/12\.3456/)
  const saved = write.mock.calls[0][1]
  expect(saved[1]).toMatchObject({ LocationDetail: DeviceGPS })
  expect(saved[1]).not.toHaveProperty('ApiKey')
  expect(logged()).toMatch(/ID-VERIFIED/)
  expect(logged()).not.toMatch(PRIVATE)
})
