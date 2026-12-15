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
jest.mock('api/routes', () => ({
  handlers: { validateIap: jest.requireActual('api/validate-iap').validateiap },
}))
jest.mock('api/old-routes', () => ({ addOldRoutes: jest.fn() }))
jest.mock('api/mcp', () => ({ handleMcpRequest: jest.fn() }))
jest.mock('api/helpers/rate-limit', () => ({
  getActiveUserBans: jest.fn(async () => []),
  ipRateLimitMiddleware: () => jest.fn(),
}))
jest.mock('@flat/in-app-purchase', () => ({
  APPLE: 'apple',
  config: jest.fn(),
  setup: jest.fn(async () => undefined),
  validate: jest.fn(),
  getPurchaseData: jest.fn(),
}))
jest.mock('firebase-admin', () => ({
  firestore: jest.fn(),
  app: jest.fn(),
  auth: jest.fn(() => ({
    verifyIdToken: jest.fn(async () => ({ user_id: 'buyer' })),
  })),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(),
}))
jest.mock('shared/utils', () => ({
  getUser: jest.fn(),
  getPrivateUser: jest.fn(),
  isProd: jest.fn(),
  get LOCAL_ONLY() {
    return mockLocalOnly
  },
  getUnbannedPrivateUserByKey: jest.fn(async () => null),
  metrics: { inc: jest.fn(), push: jest.fn() },
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
}))
jest.mock('shared/txn/run-txn', () => ({ runTxnInBetQueue: jest.fn() }))
jest.mock('shared/emails', () => ({ sendThankYouEmail: jest.fn() }))
jest.mock('shared/analytics', () => ({ trackPublicEvent: jest.fn() }))

import * as admin from 'firebase-admin'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { app } from 'api/app'
import { getActiveUserBans } from 'api/helpers/rate-limit'
import {
  acceptsInAppPurchases,
  IAP_RETIRED_MESSAGE,
  refuseRetiredIap,
  validateiap,
} from 'api/validate-iap'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { runTxnInBetQueue } from 'shared/txn/run-txn'
import {
  getPrivateUser,
  getUnbannedPrivateUserByKey,
  getUser,
  isProd,
  log,
} from 'shared/utils'

let mockLocalOnly = false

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
  jest.mocked(admin.app).mockReturnValue({
    options: { projectId: project },
  } as admin.app.App)
}

const submit = () =>
  (
    validateiap as unknown as (
      props: { receipt: string },
      auth: { uid: string }
    ) => Promise<{ success: boolean }>
  )({ receipt: RECEIPT }, { uid: 'buyer' })

// Dispatch through Express in memory so the registered middleware and JSON
// parser run without opening a listening socket.
const buyerHeaders = { authorization: 'Bearer buyer-token' }
const postIap = async (
  headers: Record<string, string> = buyerHeaders,
  body = JSON.stringify({ receipt: RECEIPT })
) => {
  const req = new IncomingMessage(new Socket())
  req.url = '/validateIap'
  req.method = 'POST'
  req.headers = {
    ...headers,
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  }
  req.push(Buffer.from(body))
  req.push(null)

  const res = new ServerResponse(req)
  const responseBody = new Promise<string>((resolve) => {
    jest.spyOn(res, 'end').mockImplementation((chunk: unknown) => {
      resolve(String(chunk))
      return res
    })
  })
  app(req, res)
  return { req, res, body: await responseBody }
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

const savedProjects = {
  GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
  GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLocalOnly = false
  delete process.env.GOOGLE_CLOUD_PROJECT
  delete process.env.GCLOUD_PROJECT
  // Apple turns the receipt down. Enough to see that it was asked.
  iap.validate.mockRejectedValue(
    JSON.stringify({ error: {}, status: 21002, message: 'malformed' })
  )
})

afterAll(() => {
  for (const [name, value] of Object.entries(savedProjects)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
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

describe('POST /validateIap where purchases are retired', () => {
  beforeEach(() => setEnvironment('PROD', PROD_PROJECT))

  it('refuses a signed-in caller before parsing malformed JSON', async () => {
    const { res, body } = await postIap(buyerHeaders, '{"receipt":')

    expect(res.statusCode).toBe(403)
    expect(JSON.parse(body)).toEqual({ message: IAP_RETIRED_MESSAGE })
    expect(res.getHeader('Access-Control-Allow-Origin')).toBe('*')
    expect(res.getHeader('Cache-Control')).toBe('no-store')
    expectNothingTouched()
  })

  it('logs who called and when, without the receipt', async () => {
    await postIap()

    expectRefusalLogged()
  })

  it('answers 401 for a signed-out caller with valid JSON', async () => {
    const { req, res, body } = await postIap({})

    expect(res.statusCode).toBe(401)
    expect(JSON.parse(body)).toEqual({
      message: 'Missing Authorization header.',
    })
    expect(req.readableEnded).toBe(true) // Fell through to the route's JSON parser.
    expect(admin.auth).toHaveBeenCalledTimes(1)
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('answers 401 for a rotated API key after one lookup', async () => {
    const { res, body } = await postIap({ authorization: 'Key rotated' })

    expect(res.statusCode).toBe(401)
    expect(JSON.parse(body)).toEqual({
      message: 'No private user exists with the provided API key.',
    })
    expect(res.getHeader('Cache-Control')).toBe('no-store')
    expect(getUnbannedPrivateUserByKey).toHaveBeenCalledTimes(1)
  })

  it('refuses when the label says dev but the project is production', async () => {
    setEnvironment('DEV', PROD_PROJECT)

    expect((await postIap()).res.statusCode).toBe(403)
  })

  it('refuses when the project cannot be told', async () => {
    setEnvironment('DEV', undefined)

    expect((await postIap()).res.statusCode).toBe(403)
  })

  it('refuses a local-only request with no Firebase app and an inherited dev project', async () => {
    mockLocalOnly = true
    setEnvironment('DEV', undefined)
    process.env.GCLOUD_PROJECT = DEV_PROJECT
    jest.mocked(admin.app).mockImplementation(() => {
      throw new Error('The default Firebase app does not exist.')
    })

    const { req, res } = await postIap({ 'x-local-user': 'buyer' })

    expect(res.statusCode).toBe(403)
    expect(req.readableEnded).toBe(false)
    expectRefusalLogged()
    expectNothingTouched()
  })

  it('refuses when the environment cannot be read at all', async () => {
    jest.mocked(isProd).mockImplementation(() => {
      throw new Error('The default Firebase app does not exist.')
    })

    expect((await postIap()).res.statusCode).toBe(403)
  })

  it('goes by the project of the Firebase app when it names one', async () => {
    // A local run against production with the dev label and a dev GCP project.
    setEnvironment('DEV', PROD_PROJECT)
    process.env.GOOGLE_CLOUD_PROJECT = DEV_PROJECT

    expect((await postIap()).res.statusCode).toBe(403)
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

    const next = jest.fn()
    await refuseRetiredIap({} as never, {} as never, next)

    expect(next).toHaveBeenCalledWith()
    expect(admin.auth).not.toHaveBeenCalled()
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
