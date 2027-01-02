// Stub the handlers, but run every schema through the real route wrapper.
import type { Request, Response } from 'express'

import { API, APIPath } from 'common/api/schema'
import { DEV_CONFIG } from 'common/envs/dev'
import { HOUR_MS } from 'common/util/time'
import {
  APIHandler,
  authEndpoint,
  MaybeAuthedEndpoint,
  typedEndpoint,
} from 'api/helpers/endpoint'
import { getsupabasetoken } from 'api/get-supabase-token'
import { authenticateWebsocket } from 'api/helpers/websocket-auth'

const mockVerify = jest.fn()
const mockRead = jest.fn()
const mockSign = jest.fn((..._args: unknown[]) => 'signed')
jest.mock('firebase-admin', () => ({
  auth: () => ({ verifyIdToken: mockVerify }),
}))
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({ oneOrNone: mockRead }),
}))
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: false,
  isProd: () => false,
  log: { warn: jest.fn(), error: jest.fn() },
  getUnbannedPrivateUserByKey: async () => ({ id: 'key-owner' }),
}))
jest.mock('jsonwebtoken', () => ({
  sign: (...args: unknown[]) => mockSign(...args),
}))

const refused = expect.objectContaining({
  code: 403,
  message: 'Finish creating your account first.',
})
const paths = Object.keys(API) as APIPath[]
const call = async (
  endpoint: ReturnType<typeof authEndpoint>,
  token = 'new',
  body = {},
  scheme = 'Bearer'
) => {
  const req = {
    body,
    query: body,
    params: {},
    get: (header: string) =>
      header === 'Authorization' ? `${scheme} ${token}` : undefined,
  } as unknown as Request
  const json = jest.fn()
  const next = jest.fn()
  await endpoint(req, { status: () => ({ json }) } as unknown as Response, next)
  return { json, next }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockVerify.mockImplementation(async (token: string) => ({
    user_id: token,
    exp: 1800000000,
  }))
  mockRead.mockResolvedValue(null)
})
afterEach(() => {
  jest.useRealTimers()
})

it('opts out only createuser, and still requires its Firebase credential', async () => {
  expect(
    paths.filter((path) => {
      const route = API[path]
      return 'allowWithoutProfile' in route && route.allowWithoutProfile
    })
  ).toEqual(['createuser'])
  const handler = jest.fn()
  const create = typedEndpoint('createuser', handler)
  expect((await call(create)).next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledWith(
    {},
    expect.objectContaining({ uid: 'new' }),
    expect.anything()
  )
  expect(mockRead).not.toHaveBeenCalled()
  mockVerify.mockRejectedValueOnce(new Error('invalid'))
  expect((await call(create)).next).toHaveBeenCalled()
  expect(handler).toHaveBeenCalledTimes(1)
})

it.each(paths.filter((path) => API[path].authed && path !== 'createuser'))(
  'requires a profile before validation or dispatch on %s',
  async (path) => {
    const handler = jest.fn()
    const { next } = await call(
      typedEndpoint(path, handler as APIHandler<APIPath>)
    )
    expect(handler).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(refused)
  }
)

it('requires a profile on legacy routes too', async () => {
  const handler = jest.fn()
  const { next } = await call(authEndpoint(handler))
  expect(handler).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledWith(refused)
})

it('serves optional routes as signed out until the profile exists', async () => {
  const handler = jest.fn(async () => ({ sweepstakes: [] }))
  const legacy = jest.fn(async () => ({}))
  const route = typedEndpoint('get-sweepstakes-list', handler)
  expect((await call(route)).next).not.toHaveBeenCalled()
  expect((await call(MaybeAuthedEndpoint(legacy))).next).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledWith({}, undefined, expect.anything())
  expect(legacy).toHaveBeenCalledWith(
    expect.anything(),
    undefined,
    expect.anything()
  )
  mockRead.mockResolvedValue({ id: 'optional' })
  await call(route, 'optional')
  expect(handler).toHaveBeenLastCalledWith(
    {},
    expect.objectContaining({ uid: 'optional' }),
    expect.anything()
  )
})

it('checks again immediately after signup, then shares a positive read for an hour', async () => {
  jest.useFakeTimers()
  const handler = jest.fn(async () => ({}))
  const legacy = authEndpoint(handler)
  expect((await call(legacy, 'alice')).next).toHaveBeenCalledWith(refused)
  mockRead.mockResolvedValueOnce({ id: 'alice' })
  await call(legacy, 'alice')
  const me = jest.fn()
  await call(typedEndpoint('me', me), 'alice')
  expect(me).toHaveBeenCalledTimes(1)
  await expect(
    authenticateWebsocket({ token: 'alice' })
  ).resolves.toMatchObject({
    uid: 'alice',
  })
  expect(handler).toHaveBeenCalledTimes(1)
  expect(mockRead).toHaveBeenCalledTimes(2)
  expect(mockRead).toHaveBeenCalledWith(
    expect.stringMatching(/from users where id = \$1/),
    ['alice']
  )
  jest.advanceTimersByTime(HOUR_MS + 1)
  expect((await call(legacy, 'alice')).next).toHaveBeenCalledWith(refused)
  expect(mockRead).toHaveBeenCalledTimes(3)
})

it('does not admit a websocket until signup', async () => {
  await expect(
    authenticateWebsocket({ uid: 'other', token: 'missing' })
  ).rejects.toThrow()
  expect(mockRead).toHaveBeenCalledWith(expect.any(String), ['missing'])
})

describe('getsupabasetoken', () => {
  const secret = process.env.SUPABASE_JWT_SECRET
  beforeAll(() => {
    process.env.SUPABASE_JWT_SECRET = 'test-secret'
  })
  afterAll(() => {
    if (secret === undefined) delete process.env.SUPABASE_JWT_SECRET
    else process.env.SUPABASE_JWT_SECRET = secret
  })

  it('signs nothing for a Firebase user without a profile', async () => {
    const { next } = await call(getsupabasetoken)
    expect(next).toHaveBeenCalledWith(refused)
    expect(mockSign).not.toHaveBeenCalled()
  })

  it('checks revocation even on cache hits and keeps the one-day claims', async () => {
    mockRead.mockResolvedValue({ id: 'member' })
    const { json } = await call(getsupabasetoken, 'member')
    expect(json).toHaveBeenCalledWith({ jwt: 'signed' })
    expect(mockSign).toHaveBeenCalledWith({ role: 'anon' }, 'test-secret', {
      algorithm: 'HS256',
      expiresIn: '1d',
      audience: DEV_CONFIG.supabaseInstanceId,
      issuer: DEV_CONFIG.firebaseConfig.projectId,
      subject: 'member',
    })
    expect(mockVerify).toHaveBeenCalledWith('member', true)
    mockVerify.mockRejectedValueOnce(new Error('revoked'))
    expect((await call(getsupabasetoken, 'member')).next).toHaveBeenCalled()
    expect(mockVerify).toHaveBeenLastCalledWith('member', true)
    expect(mockSign).toHaveBeenCalledTimes(1)
  })

  it('still refuses API keys without a profile query', async () => {
    const { next } = await call(getsupabasetoken, 'key', {}, 'Key')
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 403 }))
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockSign).not.toHaveBeenCalled()
  })
})
