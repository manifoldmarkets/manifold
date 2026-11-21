// validateIap is retired in production: a signed-in caller is refused before
// the request body is parsed, and the call is logged with who made it and
// when. On the dev API it still runs, for the Sweeple (mani/) app.
//
// "Not production" has to be said twice: by the environment label isProd()
// reads and by the Firebase project the API works against. If they disagree,
// purchases are refused.
//
// The real handler and the real route guard run here with the validation
// library, Firestore, Postgres, sign-in and the payout helper replaced by
// mocks, so the test can see whether any of them was reached. No live service
// is used.
jest.mock('api/helpers/endpoint', () => ({
  APIError: jest.requireActual('common/api/utils').APIError,
  parseCredentials: jest.fn(),
  lookupUser: jest.fn(),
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
jest.mock('firebase-admin', () => ({ firestore: jest.fn(), app: jest.fn() }))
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
import { lookupUser, parseCredentials } from 'api/helpers/endpoint'
import { getActiveUserBans } from 'api/helpers/rate-limit'
import {
  acceptsInAppPurchases,
  IAP_RETIRED_MESSAGE,
  refuseRetiredIap,
  validateiap,
} from 'api/validate-iap'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTxnInBetQueue } from 'shared/txn/run-txn'
import { getPrivateUser, getUser, isProd, log } from 'shared/utils'

const RECEIPT = 'BASE64-RECEIPT-CONTENTS'
const PROD_PROJECT = 'mantic-markets'
const DEV_PROJECT = 'dev-mantic-markets'

const iap = jest.requireMock('@flat/in-app-purchase') as {
  config: jest.Mock
  setup: jest.Mock
  validate: jest.Mock
  getPurchaseData: jest.Mock
}

// The environment the API believes it is in: the label, and the project.
const setEnvironment = (label: 'PROD' | 'DEV', project: string | undefined) => {
  jest.mocked(isProd).mockReturnValue(label === 'PROD')
  if (project === undefined) delete process.env.GOOGLE_CLOUD_PROJECT
  else process.env.GOOGLE_CLOUD_PROJECT = project
}

const submit = () =>
  (
    validateiap as unknown as (
      props: { receipt: string },
      auth: { uid: string }
    ) => Promise<{ success: boolean }>
  )({ receipt: RECEIPT }, { uid: 'buyer' })

// A request to the route guard. Reading its body fails the test: the guard
// has to answer without it.
const request = () =>
  Object.defineProperty({ headers: {} }, 'body', {
    get: () => {
      throw new Error('the request body was read')
    },
  })
const callGuard = async () => {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code
      return res
    },
    json(body: unknown) {
      res.body = body
      return res
    },
  }
  const next = jest.fn()
  await refuseRetiredIap(request() as never, res as never, next)
  return { res, next }
}

// Everything that was logged, as one string.
const logged = () =>
  JSON.stringify([
    jest.mocked(log).mock.calls,
    jest.mocked(log.warn).mock.calls,
    jest.mocked(log.error).mock.calls,
  ])
const expectNothingTouched = () => {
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
}
const expectRefusalLogged = () => {
  const calls = jest.mocked(log.warn).mock.calls
  expect(calls).toHaveLength(1)
  expect(calls[0][0]).toBe(
    'validateIap refused: in-app purchases are retired in production'
  )
  // Who and when: enough to find the purchase and credit it by hand.
  expect(calls[0][1]).toEqual({
    userId: 'buyer',
    at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/),
  })
  expect(logged()).not.toContain(RECEIPT)
}

const savedProject = process.env.GOOGLE_CLOUD_PROJECT

beforeEach(() => {
  jest.clearAllMocks()
  // A deployed API: no project on the Firebase app itself.
  jest.mocked(admin.app).mockReturnValue({ options: {} } as never)
  jest.mocked(parseCredentials).mockResolvedValue({} as never)
  jest.mocked(lookupUser).mockResolvedValue({ uid: 'buyer' } as never)
  // Apple turns the receipt down. Enough to see that it was asked.
  iap.validate.mockRejectedValue(
    JSON.stringify({ error: {}, status: 21002, message: 'malformed' })
  )
})

afterAll(() => {
  if (savedProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT
  else process.env.GOOGLE_CLOUD_PROJECT = savedProject
})

describe('acceptsInAppPurchases', () => {
  it('accepts only the dev project under a non-production label', () => {
    expect(
      acceptsInAppPurchases({ isProd: false, firebaseProjectId: DEV_PROJECT })
    ).toBe(true)
  })

  it('refuses production, and any disagreement or doubt', () => {
    for (const env of [
      { isProd: true, firebaseProjectId: PROD_PROJECT },
      // The label and the project disagree, either way round.
      { isProd: false, firebaseProjectId: PROD_PROJECT },
      { isProd: true, firebaseProjectId: DEV_PROJECT },
      // The project cannot be told, or is one we do not know.
      { isProd: false, firebaseProjectId: undefined },
      { isProd: false, firebaseProjectId: '' },
      { isProd: false, firebaseProjectId: 'some-other-project' },
      { isProd: false, firebaseProjectId: 'DEV-MANTIC-MARKETS' },
    ]) {
      expect(acceptsInAppPurchases(env)).toBe(false)
    }
  })
})

describe('the route guard, where purchases are retired', () => {
  beforeEach(() => setEnvironment('PROD', PROD_PROJECT))

  it('refuses a signed-in caller without reading the request body', async () => {
    const { res, next } = await callGuard()

    expect(res.statusCode).toBe(403)
    expect(res.body).toEqual({ message: IAP_RETIRED_MESSAGE })
    expect(next).not.toHaveBeenCalled()
    expectNothingTouched()
  })

  it('logs who called and when, without the receipt', async () => {
    await callGuard()

    expectRefusalLogged()
  })

  it('leaves a caller who is not signed in to the route, which answers 401', async () => {
    jest.mocked(lookupUser).mockRejectedValue(new Error('no credentials'))

    const { res, next } = await callGuard()

    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith()
    expect(res.statusCode).toBe(0)
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('refuses when the label says dev but the project is production', async () => {
    setEnvironment('DEV', PROD_PROJECT)

    const { res, next } = await callGuard()

    expect(res.statusCode).toBe(403)
    expect(next).not.toHaveBeenCalled()
  })

  it('refuses when the project cannot be told', async () => {
    setEnvironment('DEV', undefined)

    expect((await callGuard()).res.statusCode).toBe(403)
  })

  it('refuses when the environment cannot be read at all', async () => {
    jest.mocked(isProd).mockImplementation(() => {
      throw new Error('The default Firebase app does not exist.')
    })

    expect((await callGuard()).res.statusCode).toBe(403)
  })

  it('goes by the project of the Firebase app when it names one', async () => {
    // A local run against production with the dev label and a dev GCP project.
    setEnvironment('DEV', DEV_PROJECT)
    jest
      .mocked(admin.app)
      .mockReturnValue({ options: { projectId: PROD_PROJECT } } as never)

    expect((await callGuard()).res.statusCode).toBe(403)
  })

  it('does not tell a caller who may already have been credited to ask for a refund', () => {
    expect(IAP_RETIRED_MESSAGE).toBe(
      'In-app purchases are no longer supported here. If you were charged and did not receive your mana, contact support.'
    )
  })
})

describe('the route guard on the dev API', () => {
  it('passes the request on to the route', async () => {
    setEnvironment('DEV', DEV_PROJECT)

    const { res, next } = await callGuard()

    expect(next).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(0)
    expect(lookupUser).not.toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalled()
  })
})

describe('the handler, where purchases are retired', () => {
  it('refuses before validating, reading or writing anything', async () => {
    for (const [label, project] of [
      ['PROD', PROD_PROJECT],
      ['DEV', PROD_PROJECT],
      ['PROD', DEV_PROJECT],
      ['DEV', undefined],
    ] as const) {
      jest.clearAllMocks()
      jest.mocked(admin.app).mockReturnValue({ options: {} } as never)
      setEnvironment(label, project)

      await expect(submit()).rejects.toMatchObject({
        code: 403,
        message: IAP_RETIRED_MESSAGE,
      })

      expectNothingTouched()
      expectRefusalLogged()
    }
  })
})

describe('the handler on the dev API', () => {
  it('still sends the receipt for validation', async () => {
    setEnvironment('DEV', DEV_PROJECT)

    // Apple's answer here is a refusal, which the handler reports as its own
    // validation failure: the request got past the retirement check.
    await expect(submit()).rejects.toMatchObject({
      code: 500,
      message: 'iap receipt validation failed',
    })

    expect(iap.validate).toHaveBeenCalledTimes(1)
    expect(iap.validate.mock.calls[0]).toContain(RECEIPT)
    expect(log.warn).not.toHaveBeenCalled()
  })
})
