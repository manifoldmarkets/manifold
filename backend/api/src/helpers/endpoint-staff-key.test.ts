// Admin and mod powers are granted by user id in many handlers, so lookupUser
// refuses any API key that belongs to an admin or mod account, on every route.
// Ordinary accounts keep their keys, and staff keep their website sessions.
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({
    oneOrNone: async () => ({ id: 'admin' }),
  }),
}))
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
}))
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
import { getUnbannedPrivateUserByKey, isApiKeyFresh, log } from 'shared/utils'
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
const REFUSED = expect.objectContaining({
  code: 403,
  message: expect.stringContaining("Admin and mod accounts can't use API keys"),
})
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

const call = async (
  name: APIPath,
  authorization: string,
  query: Record<string, unknown> = {}
) => {
  const handler = jest.fn(async () => ({ ok: true }))
  const endpoint = typedEndpoint(
    name,
    handler as unknown as APIHandler<typeof name>
  )
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await endpoint(
    request(authorization, query),
    res as unknown as Response,
    next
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
  it('accept a key made within the lifetime, with admin powers', async () => {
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
    await expect(lookup('Key key-admin')).rejects.toEqual(REFUSED)
    expect(isApiKeyFresh).not.toHaveBeenCalled()
  })
})

it("accepts an ordinary account's key", async () => {
  const authed = await lookup('Key key-user')
  expect(authed.uid).toBe('user')
  expect(authed.creds.kind).toBe('key')

  const { handler, next } = await call('me', 'Key key-user')
  expect(next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledTimes(1)
})

it.each(['admin', 'mod', 'sweepstakes-mod'])(
  "refuses a %s account's key with a 403",
  async (account) => {
    await expect(lookup(`Key key-${account}`)).rejects.toEqual(REFUSED)

    const { handler, next } = await call('me', `Key key-${account}`)
    expect(handler).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(REFUSED)
  }
)

it('logs the refused account but never the key', async () => {
  await expect(lookup('Key key-admin')).rejects.toEqual(REFUSED)
  expect(log.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ uid: 'admin' })
  )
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

it('refuses a staff key even on routes that allow anonymous calls', async () => {
  const { handler, next } = await call('comments', 'Key key-admin')
  expect(handler).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledWith(REFUSED)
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
