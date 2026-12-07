// Admin and mod powers are granted by user id in many handlers, so lookupUser
// refuses any API key that belongs to an admin or mod account, on every route.
// Ordinary accounts keep their keys, and staff keep their website sessions.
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
}))
jest.mock('common/envs/constants', () => ({
  ...jest.requireActual('common/envs/constants'),
  isAdminId: (id: string) => id === 'admin',
  isModId: (id: string) => id === 'mod',
  isSweepstakesModId: (id: string) => id === 'sweepstakes-mod',
}))

import type { Request, Response } from 'express'
import type { APIPath } from 'common/api/schema'
import { getUnbannedPrivateUserByKey, log } from 'shared/utils'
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
}
const REFUSED = expect.objectContaining({
  code: 403,
  message: expect.stringContaining("Admin and mod accounts can't use API keys"),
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
