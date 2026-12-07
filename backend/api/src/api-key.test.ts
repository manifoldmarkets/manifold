jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: jest.fn(() => ({ localTestClient: true })),
}))
jest.mock('shared/api-keys', () => ({
  createApiKey: jest.fn(async () => 'new-key'),
  getApiKeyCreatedTime: jest.fn(async () => undefined),
}))

import type { Request } from 'express'
import { createApiKey, getApiKeyCreatedTime } from 'shared/api-keys'
import { createPersonalApiKey, getApiKeyStatus } from './api-key'
import { AuthedUser } from './helpers/endpoint'

const req = {} as Request
const signedIn = {
  uid: 'u1',
  creds: { kind: 'jwt', data: {} },
} as unknown as AuthedUser
const withKey = {
  uid: 'u1',
  creds: { kind: 'key', data: 'old-key', privateUser: { id: 'u1' } },
} as unknown as AuthedUser

beforeEach(() => jest.clearAllMocks())

describe('me/api-key/create', () => {
  it('makes a personal key for a signed-in session and returns it', async () => {
    expect(await createPersonalApiKey({}, signedIn, req)).toEqual({
      apiKey: 'new-key',
    })
    expect(createApiKey).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      'personal',
      { replace: false }
    )
  })

  it('replaces an existing key only when asked to', async () => {
    await createPersonalApiKey({ replace: true }, signedIn, req)
    expect(createApiKey).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      'personal',
      { replace: true }
    )
  })

  it('answers 409 when a key exists and replace is not set', async () => {
    jest.mocked(createApiKey).mockResolvedValueOnce(undefined)
    await expect(createPersonalApiKey({}, signedIn, req)).rejects.toMatchObject(
      { code: 409 }
    )
  })

  it('refuses a caller using an API key', async () => {
    await expect(createPersonalApiKey({}, withKey, req)).rejects.toMatchObject({
      code: 403,
    })
    expect(createApiKey).not.toHaveBeenCalled()
  })
})

describe('me/api-key', () => {
  it('says when the key was made, and nothing more', async () => {
    jest.mocked(getApiKeyCreatedTime).mockResolvedValueOnce(1765000000000)
    expect(await getApiKeyStatus({}, signedIn, req)).toEqual({
      createdTime: 1765000000000,
    })
  })

  it('is empty without a key', async () => {
    expect(await getApiKeyStatus({}, signedIn, req)).toEqual({})
  })
})
