// validateIap is retired in production: it refuses every request before it
// validates or writes anything, and logs who called. Outside production it
// still runs, for the Sweeple (mani/) app on the dev API.
//
// The real handler runs here with the validation library, Firestore, Postgres
// and the payout helper replaced by mocks, so the test can see whether any of
// them was reached. No live service is used.
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
}))
jest.mock('api/helpers/rate-limit', () => ({
  getActiveUserBans: jest.fn(async () => []),
}))
jest.mock('@flat/in-app-purchase', () => ({
  APPLE: 'apple',
  config: jest.fn(),
  setup: jest.fn(async () => undefined),
  validate: jest.fn(),
  getPurchaseData: jest.fn(),
}))
jest.mock('firebase-admin', () => ({ firestore: jest.fn() }))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
  isProd: jest.fn(),
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnInBetQueue: jest.fn() }))
jest.mock('shared/emails', () => ({ sendThankYouEmail: jest.fn() }))
jest.mock('shared/analytics', () => ({ trackPublicEvent: jest.fn() }))

import * as admin from 'firebase-admin'
import { getActiveUserBans } from 'api/helpers/rate-limit'
import { validateiap } from 'api/validate-iap'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTxnInBetQueue } from 'shared/txn/run-txn'
import { getPrivateUser, getUser, isProd, log } from 'shared/utils'

const RECEIPT = 'BASE64-RECEIPT-CONTENTS'
const submit = () =>
  (
    validateiap as unknown as (
      props: { receipt: string },
      auth: { uid: string }
    ) => Promise<{ success: boolean }>
  )({ receipt: RECEIPT }, { uid: 'buyer' })

const iap = jest.requireMock('@flat/in-app-purchase') as {
  config: jest.Mock
  setup: jest.Mock
  validate: jest.Mock
  getPurchaseData: jest.Mock
}

// Everything the handler logged, as one string.
const logged = () =>
  JSON.stringify([
    jest.mocked(log).mock.calls,
    jest.mocked(log.warn).mock.calls,
    jest.mocked(log.error).mock.calls,
  ])

beforeEach(() => {
  jest.clearAllMocks()
  // Apple turns the receipt down. Enough to see that it was asked.
  iap.validate.mockRejectedValue(
    JSON.stringify({ error: {}, status: 21002, message: 'malformed' })
  )
})

describe('validateIap in production', () => {
  beforeEach(() => {
    jest.mocked(isProd).mockReturnValue(true)
  })

  it('refuses the request', async () => {
    await expect(submit()).rejects.toMatchObject({
      code: 403,
      message: expect.stringContaining(
        'In-app purchases are no longer supported'
      ),
    })
  })

  it('refuses before validating, reading or writing anything', async () => {
    await expect(submit()).rejects.toMatchObject({ code: 403 })

    expect(iap.config).not.toHaveBeenCalled()
    expect(iap.setup).not.toHaveBeenCalled()
    expect(iap.validate).not.toHaveBeenCalled()
    expect(iap.getPurchaseData).not.toHaveBeenCalled()
    expect(admin.firestore).not.toHaveBeenCalled()
    expect(createSupabaseDirectClient).not.toHaveBeenCalled()
    expect(runTxnInBetQueue).not.toHaveBeenCalled()
    expect(getUser).not.toHaveBeenCalled()
    expect(getPrivateUser).not.toHaveBeenCalled()
    expect(getActiveUserBans).not.toHaveBeenCalled()
  })

  it('logs who called, without the receipt', async () => {
    await expect(submit()).rejects.toMatchObject({ code: 403 })

    expect(jest.mocked(log.warn).mock.calls).toEqual([
      [
        'validateIap refused: in-app purchases are retired in production',
        { userId: 'buyer' },
      ],
    ])
    expect(logged()).not.toContain(RECEIPT)
  })
})

describe('validateIap outside production', () => {
  beforeEach(() => {
    jest.mocked(isProd).mockReturnValue(false)
  })

  it('still sends the receipt for validation', async () => {
    // Apple's answer here is a refusal, which the handler reports as its own
    // validation failure: the request got past the production check.
    await expect(submit()).rejects.toMatchObject({
      code: 500,
      message: 'iap receipt validation failed',
    })

    expect(iap.validate).toHaveBeenCalledTimes(1)
    expect(iap.validate.mock.calls[0]).toContain(RECEIPT)
    expect(log.warn).not.toHaveBeenCalled()
  })
})
