// The check the API makes on a websocket identify, with Firebase stubbed out.
// The other websocket tests use a stand-in for this function, so these are
// the ones that fail if it stops verifying.

const mockVerifyIdToken = jest.fn()
jest.mock('shared/supabase/init', () => ({
  createSupabaseDirectClient: () => ({ oneOrNone: async () => ({}) }),
}))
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
// Only its types are used; loading it needs a Redis client.
jest.mock('@redis/client', () => ({ createClient: jest.fn() }))

import { authenticateWebsocket } from 'api/helpers/websocket-auth'

const firebaseError = (code: string, message = `Firebase said ${code}.`) =>
  Object.assign(new Error(message), { code })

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
      ).rejects.toThrow('Missing Firebase ID token')
    }
    expect(mockVerifyIdToken).not.toHaveBeenCalled()
  })

  it.each([
    // What firebase-admin 11 reports for a bad signature and, with the same
    // code, for failing to fetch Google's signing keys.
    firebaseError(
      'auth/argument-error',
      'Firebase ID token has invalid signature.'
    ),
    firebaseError(
      'auth/argument-error',
      'Error fetching public keys for Google certs: getaddrinfo ENOTFOUND www.googleapis.com'
    ),
    firebaseError('auth/id-token-expired'),
    firebaseError('auth/id-token-revoked'),
    firebaseError('auth/user-disabled'),
    firebaseError('auth/internal-error'),
    new Error('getaddrinfo ENOTFOUND www.googleapis.com'),
  ])('refuses when Firebase does not verify the token: %s', async (failure) => {
    mockVerifyIdToken.mockRejectedValue(failure)
    await expect(
      authenticateWebsocket({ uid: 'alice', token: 'a.b.c' })
    ).rejects.toBe(failure)
  })

  it('refuses a verified token that names no user', async () => {
    mockVerifyIdToken.mockResolvedValue({ exp: 1_800_000_000 })
    await expect(
      authenticateWebsocket({ uid: 'alice', token: 'a.b.c' })
    ).rejects.toThrow('must contain Manifold user ID')
  })

  it('believes a bare uid only in LOCAL_ONLY mode, where there is no Firebase', async () => {
    mockEnv.localOnly = true
    expect(await authenticateWebsocket({ uid: 'alice' })).toEqual({
      uid: 'alice',
      expiresAt: Number.POSITIVE_INFINITY,
    })
    await expect(authenticateWebsocket({ token: 'a.b.c' })).rejects.toThrow(
      'Missing uid'
    )
    expect(mockVerifyIdToken).not.toHaveBeenCalled()
  })
})
