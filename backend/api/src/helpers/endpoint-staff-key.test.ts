// An admin's or mod's key is an ordinary key: it works on ordinary routes and
// carries no staff powers. Session-only routes refuse every key, and the perp
// creation routes take only a house account's short-lived key.
jest.mock('firebase-admin', () => ({
  auth: () => ({
    verifyIdToken: jest.fn(async () => ({ user_id: 'admin' })),
  }),
}))
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: false,
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
  getUnbannedPrivateUserByKey: jest.fn(),
  isApiKeyFresh: jest.fn(),
  getUser: async (id: string) => ({ id, username: 'user' }),
  getPrivateUser: async () => ({ email: 'user@example.com' }),
}))
const mockTx = {
  none: jest.fn(),
  one: jest.fn(async () => ({ data: { pushToken: 'device' } })),
  oneOrNone: jest.fn(async () => ({ id: 'previous-bonus' })),
}
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({
    // requireProfile finds a profile for every signed-in caller.
    oneOrNone: async () => ({ id: 'admin' }),
    tx: (_mode: unknown, fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
  }),
}))
jest.mock('shared/supabase/users', () => ({
  updatePrivateUser: jest.fn(),
  updateUser: jest.fn(),
}))
jest.mock('shared/supabase/utils', () => ({
  FieldVal: { delete: () => 'removed' },
}))
jest.mock('shared/websockets/helpers', () => ({
  broadcastUpdatedPrivateUser: jest.fn(),
}))
jest.mock('shared/create-notification', () => ({}))
jest.mock('shared/txn/run-txn', () => ({}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: (id: string) => id === 'admin' || id === 'house',
  isModId: (id: string) => id === 'mod',
  isSweepstakesModId: (id: string) => id === 'sweepstakes-mod',
  isHouseApiKeyAccountId: (id: string) =>
    id === 'house' || id === 'house-not-admin',
}))

import type { Request, Response } from 'express'
import type { APIPath } from 'common/api/schema'
import { HOUSE_API_KEY_LIFETIME_HOURS } from 'common/envs/constants'
import { updatePrivateUser, updateUser } from 'shared/supabase/users'
import { getUnbannedPrivateUserByKey, isApiKeyFresh, log } from 'shared/utils'
import { deleteMe } from '../delete-me'
import { setPushToken } from '../push-token'
import { updatePrivateUser as updatePrivate } from '../update-private-user'
import {
  type APIHandler,
  lookupUser,
  parseCredentials,
  typedEndpoint,
} from './endpoint'

// Each fake key belongs to the account named after it.
const KEYS: Record<string, string> = {
  'key-user': 'user',
  'key-admin': 'admin',
  'key-mod': 'mod',
  'key-sweepstakes-mod': 'sweepstakes-mod',
  'key-house': 'house',
  'key-house-not-admin': 'house-not-admin',
}
const STAFF_KEYS = ['Key key-admin', 'Key key-mod', 'Key key-sweepstakes-mod']
const EXPIRED = expect.objectContaining({
  code: 403,
  message: expect.stringContaining('House account API keys work for'),
})

const request = (authorization: string, query: Record<string, unknown> = {}) =>
  ({
    query,
    body: query,
    params: {},
    get: (header: string) =>
      header === 'Authorization' ? authorization : undefined,
  } as unknown as Request)

const invoke = async <N extends APIPath>(
  name: N,
  handler: APIHandler<N>,
  authorization: string,
  query: Record<string, unknown>
) => {
  const endpoint = typedEndpoint(name, handler)
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await endpoint(
    request(authorization, query),
    res as unknown as Response,
    next
  )
  return next
}

const call = async (
  name: APIPath,
  authorization: string,
  query: Record<string, unknown> = {}
) => {
  const handler = jest.fn(async () => ({ ok: true }))
  const next = await invoke(
    name,
    handler as unknown as APIHandler<typeof name>,
    authorization,
    query
  )
  return { handler, next }
}

const lookup = async (authorization: string) =>
  lookupUser(await parseCredentials(request(authorization)))

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(getUnbannedPrivateUserByKey)
    .mockImplementation(async (key: string) =>
      KEYS[key] ? ({ id: KEYS[key] } as never) : null
    )
  jest.mocked(isApiKeyFresh).mockResolvedValue(true)
})

describe('house accounts', () => {
  it('accept a key made within the lifetime', async () => {
    const authed = await lookup('Key key-house')
    expect(authed.uid).toBe('house')
    expect(isApiKeyFresh).toHaveBeenCalledWith(
      'key-house',
      HOUSE_API_KEY_LIFETIME_HOURS
    )

    const { handler, next } = await call('me', 'Key key-house')
    expect(next).not.toHaveBeenCalled()
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'market',
      {
        question: 'Who wins?',
        outcomeType: 'BINARY',
        liquidityTier: 100,
        initialProb: 50,
      },
    ],
    ['market/:contractId/update', { contractId: 'c', visibility: 'public' }],
    ['market/:contractId/answer', { contractId: 'c', text: 'Another' }],
    ['get-known-oracle-feeds', {}],
    [
      'create-perp',
      {
        question: 'Price?',
        oracleFeedId: 'btc-usd',
        maxLeverage: 5,
        maxFundingRate: 0.01,
        fundingSensitivity: 1,
        maxOraclePriceAgeMs: 5000,
        subsidyLong: 100,
        subsidyShort: 100,
      },
    ],
  ] as const)('can still call %s with a fresh key', async (name, props) => {
    const { handler, next } = await call(name, 'Key key-house', props)
    expect(next).not.toHaveBeenCalled()
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('refuse an expired key, also where anonymous calls are allowed', async () => {
    jest.mocked(isApiKeyFresh).mockResolvedValue(false)
    await expect(lookup('Key key-house')).rejects.toEqual(EXPIRED)

    for (const route of ['me', 'comments'] as const) {
      const { handler, next } = await call(route, 'Key key-house')
      expect(handler).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(EXPIRED)
    }
    expect(log.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ uid: 'house' })
    )
    expect(JSON.stringify(jest.mocked(log.warn).mock.calls)).not.toContain(
      'key-house'
    )
  })

  it('expire even if the account is no longer an admin', async () => {
    await expect(lookup('Key key-house-not-admin')).resolves.toMatchObject({
      uid: 'house-not-admin',
    })
    jest.mocked(isApiKeyFresh).mockResolvedValue(false)
    await expect(lookup('Key key-house-not-admin')).rejects.toEqual(EXPIRED)
  })

  it("still can't call the signed-in-session routes", async () => {
    const { handler, next } = await call('admin-delete-user', 'Key key-house')
    expect(handler).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 403 }))
  })

  it("don't add a query for anyone else's key", async () => {
    await lookup('Key key-user')
    await lookup('Key key-admin')
    expect(isApiKeyFresh).not.toHaveBeenCalled()
  })
})

it.each([
  [
    'create-perp',
    {
      question: 'Price?',
      oracleFeedId: 'btc-usd',
      maxLeverage: 5,
      maxFundingRate: 0.01,
      fundingSensitivity: 1,
      maxOraclePriceAgeMs: 5000,
      subsidyLong: 100,
      subsidyShort: 100,
    },
  ],
  ['get-known-oracle-feeds', {}],
] as const)(
  '%s takes a house key or a session, and no other key',
  async (name, props) => {
    for (const key of ['Key key-user', ...STAFF_KEYS]) {
      const { handler, next } = await call(name, key, props)
      expect(handler).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 403 }))
    }
    for (const allowed of ['Key key-house', 'Bearer session']) {
      const { handler, next } = await call(name, allowed, props)
      expect(next).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledTimes(1)
    }
  }
)

it.each([
  ['ban-user', { userId: 'other', bans: { posting: true } }],
  ['set-news', { dashboardIds: ['d'], endpoint: 'news' }],
  ['select-charity-giveaway-winner', { giveawayNum: 1 }],
  ['select-sweepstakes-winners', { sweepstakesNum: 1 }],
  [
    'complete-cashout-session-gidx',
    {
      userId: 'other',
      ip: 'test',
      txnId: 't',
      MerchantSessionID: 'session',
      MerchantTransactionID: 'transaction',
      PaymentAmount: { manaCash: 100, dollars: 1 },
      SavePaymentMethod: false,
      PaymentMethod: {
        Type: 'ACH',
        NameOnAccount: 'test',
        AccountNumber: '1',
        RoutingNumber: '2',
        BillingAddress: {
          City: '',
          StateCode: '',
          PostalCode: '',
          CountryCode: '',
          AddressLine1: '',
        },
      },
      DeviceGPS: {
        Latitude: 0,
        Longitude: 0,
        Radius: 0,
        Altitude: 0,
        Speed: 0,
        DateTime: '',
      },
    },
  ],
  ['delete-spam-comments', { commentIds: ['c'] }],
  ['get-suspected-spam-comments', {}],
  ['dismiss-user-report', { reportId: 'r' }],
  ['group/by-id/:topId/group/:bottomId', { topId: 'a', bottomId: 'b' }],
  ['hide-perp-suggestion', { suggestionId: 1 }],
  ['get-openrouter-lab-classifications', {}],
  ['update-post-comment', { postId: 'p', commentId: 'c', hidden: true }],
] as const)(
  '%s stops every key before the handler and admits sessions',
  async (name, props) => {
    for (const key of ['Key key-user', 'Key key-house', ...STAFF_KEYS]) {
      const { handler, next } = await call(name, key, props)
      expect(handler).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 403 }))
    }
    const { handler, next } = await call(name, 'Bearer session', props)
    expect(next).not.toHaveBeenCalled()
    expect(handler).toHaveBeenCalledTimes(1)
  }
)

it('requires a session before deleting the account', async () => {
  const remove = (auth: string) =>
    invoke('me/delete', deleteMe, auth, { username: 'user' })
  for (const key of ['Key key-user', 'Key key-house', ...STAFF_KEYS]) {
    expect(await remove(key)).toHaveBeenCalledWith(
      expect.objectContaining({ code: 403 })
    )
  }
  expect(updateUser).not.toHaveBeenCalled()
  expect(updatePrivateUser).not.toHaveBeenCalled()
  expect(await remove('Bearer session')).not.toHaveBeenCalled()
  expect(updateUser).toHaveBeenCalledWith(
    expect.anything(),
    'admin',
    expect.objectContaining({ userDeleted: true })
  )
})

const TOKEN = 'ExponentPushToken[device]'
it('requires a session before reclaiming a device', async () => {
  const register = (auth: string) =>
    invoke('set-push-token', setPushToken, auth, { pushToken: TOKEN })
  for (const key of ['Key key-user', 'Key key-house', ...STAFF_KEYS]) {
    expect(await register(key)).toHaveBeenCalledWith(
      expect.objectContaining({ code: 403 })
    )
  }
  expect(mockTx.none).not.toHaveBeenCalled()
  expect(mockTx.one).not.toHaveBeenCalled()
  expect(await register('Bearer session')).not.toHaveBeenCalled()
  expect(mockTx.none).toHaveBeenCalledWith(
    expect.stringContaining("data - 'pushToken'"),
    ['admin', TOKEN]
  )
  expect(mockTx.one).toHaveBeenCalledWith(
    expect.stringContaining("jsonb_build_object('pushToken'"),
    [TOKEN, 'admin']
  )
})

it.each(['Key key-user', 'Key key-house', 'Bearer session'])(
  'allows only clearing a push token on generic updates with %s',
  async (authorization) => {
    const update = (pushToken: string) =>
      invoke('me/private/update', updatePrivate, authorization, { pushToken })
    expect(await update('device-token')).toHaveBeenCalledWith(
      expect.objectContaining({ code: 400 })
    )
    expect(updatePrivateUser).not.toHaveBeenCalled()
    expect(await update('delete')).not.toHaveBeenCalled()
    expect(updatePrivateUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      { pushToken: 'removed' }
    )
  }
)

it("accepts an ordinary account's key", async () => {
  const authed = await lookup('Key key-user')
  expect(authed.uid).toBe('user')
  expect(authed.creds.kind).toBe('key')

  const { handler, next } = await call('me', 'Key key-user')
  expect(next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledTimes(1)
})

it.each(['admin', 'mod', 'sweepstakes-mod'])(
  "accepts a %s account's key as an ordinary key",
  async (account) => {
    const authed = await lookup(`Key key-${account}`)
    expect(authed.uid).toBe(account)
    // Handlers read this to keep staff powers off keys.
    expect(authed.creds.kind).toBe('key')

    for (const [name, props] of [
      ['me', {}],
      ['bet', { contractId: 'c', amount: 10, outcome: 'YES' }],
      ['comment', { contractId: 'c', markdown: 'hello' }],
      [
        'market',
        {
          question: 'Who wins?',
          outcomeType: 'BINARY',
          liquidityTier: 100,
          initialProb: 50,
        },
      ],
    ] as const) {
      const { handler, next } = await call(name, `Key key-${account}`, props)
      expect(next).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          uid: account,
          creds: expect.objectContaining({ kind: 'key' }),
        }),
        expect.anything()
      )
    }
  }
)

it.each(['admin', 'mod', 'sweepstakes-mod'])(
  "refuses a %s account's key on admin routes",
  async (account) => {
    for (const name of ['admin-delete-user', 'get-user-info'] as const) {
      const { handler, next } = await call(name, `Key key-${account}`, {
        userId: 'other',
      })
      expect(handler).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 403 }))
    }
  }
)

it("logs an admin's key request, but never the key", async () => {
  await lookup('Key key-admin')
  expect(log.info).toHaveBeenCalledWith('Admin request', {
    adminUid: 'admin',
    authKind: 'key',
  })
  const logged = JSON.stringify([
    jest.mocked(log.warn).mock.calls,
    jest.mocked(log.info).mock.calls,
    jest.mocked(log.error).mock.calls,
  ])
  expect(logged).not.toContain('key-admin')
})

it("keeps an admin's website session working and logged", async () => {
  const authed = await lookup('Bearer signed-in-session')
  expect(authed.uid).toBe('admin')
  expect(authed.creds.kind).toBe('jwt')
  expect(log.info).toHaveBeenCalledWith('Admin request', {
    adminUid: 'admin',
    authKind: 'jwt',
  })

  const { handler, next } = await call('me', 'Bearer signed-in-session')
  expect(next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledTimes(1)
})

it('answers a staff key as that account on routes that allow anonymous calls', async () => {
  const { handler, next } = await call('comments', 'Key key-mod')
  expect(next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ uid: 'mod' }),
    expect.anything()
  )
})

it('still answers an unknown key as signed out on those routes', async () => {
  const { handler, next } = await call('comments', 'Key key-nobody')
  expect(next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledWith(
    expect.anything(),
    undefined,
    expect.anything()
  )
})
