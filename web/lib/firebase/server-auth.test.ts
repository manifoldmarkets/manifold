// node:test suite for the server-side sign-in check behind getServerSideProps. From web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/firebase/server-auth.test.ts

import { after, before, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'

// The page bundle always loads this before a request is served (through _app),
// which is what sets up the Firebase client SDK on the server.
import 'web/lib/firebase/users'
import { authenticateOnServer } from './server-auth'

describe('authenticateOnServer', () => {
  const realFetch = globalThis.fetch
  const realError = console.error
  const realDebug = console.debug
  const requests: string[] = []

  before(() => {
    // No network in this suite: every request is recorded and refused, as
    // Google would refuse a refresh token it never issued.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input).split('?')[0])
      return new Response(
        JSON.stringify({ error: { message: 'INVALID_REFRESH_TOKEN' } }),
        { status: 400 }
      )
    }) as typeof fetch
    console.error = () => undefined
    console.debug = () => undefined
  })
  after(() => {
    globalThis.fetch = realFetch
    console.error = realError
    console.debug = realDebug
  })

  it('does not sign anyone in from a cookie written by hand', async () => {
    // A uid, and a token manager dressed up to look unexpired so that the
    // Firebase SDK would hand back its "access token" without asking Google.
    const cookie = JSON.stringify({
      uid: 'someone-elses-uid',
      emailVerified: true,
      isAnonymous: false,
      stsTokenManager: {
        refreshToken: 'made-up',
        accessToken: 'made-up',
        expirationTime: Date.now() + 365 * 24 * 3600 * 1000,
      },
    })
    assert.equal(await authenticateOnServer(cookie), null)
    // The refresh token was put to Google rather than taken on trust.
    assert.deepEqual(requests, ['https://securetoken.googleapis.com/v1/token'])
  })

  it('treats a missing or malformed cookie as signed out instead of throwing', async () => {
    for (const cookie of [undefined, null, '', 'not json', '{"uid":"x"}']) {
      assert.equal(await authenticateOnServer(cookie), null)
    }
  })
})
