// lookupUser remembers a key's account for a minute (api-key-cache.ts), so a
// key authenticates as fast as a website session. The checks on the account
// itself must still run on every request.
jest.mock('firebase-admin', () => ({
  auth: () => ({
    verifyIdToken: jest.fn(async () => ({ user_id: 'user' })),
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
  isModId: () => false,
  isSweepstakesModId: () => false,
  isHouseApiKeyAccountId: (id: string) => id === 'house',
}))

import type { Request } from 'express'
import { getUnbannedPrivateUserByKey, isApiKeyFresh } from 'shared/utils'
import { API_KEY_CACHE_TTL_MS } from './api-key-cache'
import { lookupUser, parseCredentials } from './endpoint'

// Each test uses its own keys: the cache lives for the whole file.
const KEYS: Record<string, string> = {
  'key-user-1': 'user',
  'key-user-2': 'user',
  'key-admin': 'admin',
  'key-house': 'house',
}

const lookup = async (authorization: string) =>
  lookupUser(
    await parseCredentials({
      get: (header: string) =>
        header === 'Authorization' ? authorization : undefined,
    } as unknown as Request)
  )

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(getUnbannedPrivateUserByKey)
    .mockImplementation(async (key: string) =>
      KEYS[key] ? ({ id: KEYS[key] } as never) : null
    )
  jest.mocked(isApiKeyFresh).mockResolvedValue(true)
})

afterEach(() => {
  jest.useRealTimers()
})

it('reads a key from the database once, then from memory', async () => {
  for (let i = 0; i < 3; i++) {
    const authed = await lookup('Key key-user-1')
    expect(authed.uid).toBe('user')
    // Only the account id comes back, never the account's private data.
    expect(authed.creds).toEqual({ kind: 'key', data: 'key-user-1' })
  }
  expect(getUnbannedPrivateUserByKey).toHaveBeenCalledTimes(1)
})

it('reads the database again after a minute', async () => {
  // The cache times the minute with performance.now(), not the wall clock:
  // the wall clock is set back an hour here, and the minute still ends.
  jest.useFakeTimers()
  await lookup('Key key-user-2')
  jest.setSystemTime(Date.now() - 60 * 60 * 1000)
  jest.advanceTimersByTime(API_KEY_CACHE_TTL_MS)
  jest.mocked(getUnbannedPrivateUserByKey).mockResolvedValue(null)
  await expect(lookup('Key key-user-2')).rejects.toMatchObject({ code: 401 })
  expect(getUnbannedPrivateUserByKey).toHaveBeenCalledTimes(2)
})

it('refuses a staff key every time, from memory too', async () => {
  for (let i = 0; i < 2; i++) {
    await expect(lookup('Key key-admin')).rejects.toMatchObject({
      code: 403,
      message: expect.stringContaining(
        "Admin and mod accounts can't use API keys"
      ),
    })
  }
  expect(getUnbannedPrivateUserByKey).toHaveBeenCalledTimes(1)
})

it("checks a house key's age on every request", async () => {
  await expect(lookup('Key key-house')).resolves.toMatchObject({
    uid: 'house',
  })
  jest.mocked(isApiKeyFresh).mockResolvedValue(false)
  await expect(lookup('Key key-house')).rejects.toMatchObject({
    code: 403,
    message: expect.stringContaining('House account API keys work for'),
  })
  expect(isApiKeyFresh).toHaveBeenCalledTimes(2)
  expect(getUnbannedPrivateUserByKey).toHaveBeenCalledTimes(1)
})

it("doesn't remember unknown keys", async () => {
  await expect(lookup('Key key-nobody')).rejects.toMatchObject({ code: 401 })
  KEYS['key-nobody'] = 'user'
  await expect(lookup('Key key-nobody')).resolves.toMatchObject({
    uid: 'user',
  })
  expect(getUnbannedPrivateUserByKey).toHaveBeenCalledTimes(2)
})

it('never touches the key cache for a website session', async () => {
  await expect(lookup('Bearer signed-in-session')).resolves.toMatchObject({
    uid: 'user',
  })
  expect(getUnbannedPrivateUserByKey).not.toHaveBeenCalled()
})
