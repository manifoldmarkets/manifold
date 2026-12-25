const mockVerifyIdToken = jest.fn()
jest.mock('firebase-admin', () => ({
  auth: () => ({ verifyIdToken: mockVerifyIdToken }),
}))
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: false,
  log: Object.assign(jest.fn(), { warn: jest.fn(), error: jest.fn() }),
}))

import { parseCredentials } from 'api/helpers/endpoint'
import type { Request } from 'express'
import { log } from 'shared/utils'

const request = {
  get: () => 'Bearer header.payload.signature',
} as unknown as Request

beforeEach(() => jest.clearAllMocks())

it.each([
  ['warn', 'auth/id-token-expired', 'Firebase ID token has expired.'],
  // The same code for a forged token and for not reaching Google to check one.
  ['error', 'auth/argument-error', 'Firebase ID token has invalid signature.'],
  ['error', 'auth/argument-error', 'Error fetching public keys.'],
  ['error', undefined, 'getaddrinfo ENOTFOUND www.googleapis.com'],
] as const)('logs at level %s when it is %s: %s', async (level, code, text) => {
  const err = Object.assign(new Error(text), { code })
  mockVerifyIdToken.mockRejectedValue(err)

  await expect(parseCredentials(request)).rejects.toMatchObject({
    code: 500,
    message: 'Error validating token.',
  })

  expect(log[level]).toHaveBeenCalledTimes(1)
  expect(log[level]).toHaveBeenCalledWith('Error verifying Firebase JWT: ', {
    err,
    scheme: 'Bearer',
  })
  expect(log[level === 'warn' ? 'error' : 'warn']).not.toHaveBeenCalled()
})
