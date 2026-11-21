// The check the API makes on a websocket identify, with Firebase stubbed out.
// The other websocket tests use a stand-in for this function, so these are
// the ones that fail if it stops verifying.

const mockVerifyIdToken = jest.fn()
jest.mock('firebase-admin', () => ({
  __esModule: true,
  auth: () => ({ verifyIdToken: mockVerifyIdToken }),
}))
const mockEnv = { localOnly: false }
jest.mock('shared/utils', () => ({
  __esModule: true,
  get LOCAL_ONLY() {
    return mockEnv.localOnly
  },
}))
// Only its error class and types are used; loading it needs a Redis client.
jest.mock('@redis/client', () => ({ createClient: jest.fn() }))

import { authenticateWebsocket } from 'api/helpers/websocket-auth'
import { InvalidCredentialError } from './server'

const firebaseError = (code: string) =>
  Object.assign(new Error(`Firebase said ${code}.`), { code })

beforeEach(() => {
  mockEnv.localOnly = false
  mockVerifyIdToken.mockReset()
})

describe('authenticateWebsocket', () => {
  it('is whoever the verified token says, until the token expires', async () => {
    mockVerifyIdToken.mockResolvedValue({
      user_id: 'alice',
      exp: 1_800_000_000,
    })
    expect(
      await authenticateWebsocket({ uid: 'alice', token: 'a.b.c' })
    ).toEqual({ uid: 'alice', expiresAt: 1_800_000_000_000 })
    expect(mockVerifyIdToken).toHaveBeenCalledWith('a.b.c')
  })

  it('never takes the uid the client claimed', async () => {
    mockVerifyIdToken.mockResolvedValue({ user_id: 'bob', exp: 1_800_000_000 })
    expect(
      await authenticateWebsocket({ uid: 'alice', token: 'a.b.c' })
    ).toMatchObject({ uid: 'bob' })
    expect(await authenticateWebsocket({ token: 'a.b.c' })).toMatchObject({
      uid: 'bob',
    })
  })

  it('refuses a uid with no token, without asking Firebase', async () => {
    for (const token of [undefined, '']) {
      await expect(
        authenticateWebsocket({ uid: 'alice', token })
      ).rejects.toBeInstanceOf(InvalidCredentialError)
    }
    expect(mockVerifyIdToken).not.toHaveBeenCalled()
  })

  it.each([
    'auth/argument-error',
    'auth/id-token-expired',
    'auth/id-token-revoked',
    'auth/user-disabled',
  ])('refuses a token Firebase rejects with %s', async (code) => {
    mockVerifyIdToken.mockRejectedValue(firebaseError(code))
    await expect(
      authenticateWebsocket({ uid: 'alice', token: 'a.b.c' })
    ).rejects.toBeInstanceOf(InvalidCredentialError)
  })

  it('refuses a verified token that names no user', async () => {
    mockVerifyIdToken.mockResolvedValue({ exp: 1_800_000_000 })
    await expect(
      authenticateWebsocket({ uid: 'alice', token: 'a.b.c' })
    ).rejects.toBeInstanceOf(InvalidCredentialError)
  })

  it('passes on any other failure as it is, so the client tries again', async () => {
    for (const failure of [
      firebaseError('auth/internal-error'),
      new Error('getaddrinfo ENOTFOUND www.googleapis.com'),
    ]) {
      mockVerifyIdToken.mockRejectedValue(failure)
      const error = await authenticateWebsocket({
        uid: 'alice',
        token: 'a.b.c',
      }).catch((e: unknown) => e)
      expect(error).toBe(failure)
      expect(error).not.toBeInstanceOf(InvalidCredentialError)
    }
  })

  it('believes a bare uid only in LOCAL_ONLY mode, where there is no Firebase', async () => {
    mockEnv.localOnly = true
    expect(await authenticateWebsocket({ uid: 'alice' })).toEqual({
      uid: 'alice',
      expiresAt: Number.POSITIVE_INFINITY,
    })
    await expect(
      authenticateWebsocket({ token: 'a.b.c' })
    ).rejects.toBeInstanceOf(InvalidCredentialError)
    expect(mockVerifyIdToken).not.toHaveBeenCalled()
  })
})
