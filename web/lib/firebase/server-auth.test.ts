// node:test suite for the server-side sign-in check behind getServerSideProps:
// the real helper and both redirect wrappers, with Google's two endpoints
// answered by a stand-in fetch.
// In CI it runs through server-auth.test.cjs (root `yarn test:web-auth`). By itself, from web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/firebase/server-auth.test.ts

import { after, before, beforeEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'crypto'
import type { GetServerSidePropsContext } from 'next'

import {
  AUTH_COOKIE_NAME,
  FIREBASE_CONFIG,
  PROJECT_ID,
} from 'common/envs/constants'
// The page bundle always loads this before a request is served (through _app),
// which is what sets up the Firebase client SDK on the server.
import { auth } from 'web/lib/firebase/users'
import { getCookiesFromString } from 'web/lib/util/cookie'
import { resetGooglePublicKeys } from './id-token'
import {
  authenticateOnServer,
  redirectIfLoggedIn,
  redirectIfLoggedOut,
} from './server-auth'

const TOKEN_URL = 'https://securetoken.googleapis.com/v1/token'
const CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
const googlePem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

// An ID token as Google would issue it for `uid` just now.
const idTokenFor = (uid: string, claims: Record<string, unknown> = {}) => {
  const nowSecs = Math.floor(Date.now() / 1000)
  const signingInput = `${encode({ alg: 'RS256', kid: 'key-1' })}.${encode({
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    sub: uid,
    user_id: uid,
    auth_time: nowSecs - 60,
    iat: nowSecs,
    exp: nowSecs + 3600,
    ...claims,
  })}`
  const signature = sign('RSA-SHA256', Buffer.from(signingInput), privateKey)
  return `${signingInput}.${signature.toString('base64url')}`
}

// The cookie value as the browser writes it (see auth-context.tsx).
const cookieJson = (uid: string, refreshToken: string, extra = {}) =>
  JSON.stringify({
    uid,
    emailVerified: true,
    isAnonymous: false,
    stsTokenManager: { refreshToken, expirationTime: 1, ...extra },
  })

// Stands in for Google. Each refresh token belongs to exactly one account;
// any other is refused the way Google refuses one it never issued.
const accounts: Record<string, string> = { 'refresh-of-user-1': 'user-1' }
type Request = { url: string; method?: string; type?: string; body?: string }
let requests: Request[] = []

const googleFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  const headers = new Headers(init?.headers)
  requests.push({
    url,
    method: init?.method,
    type: headers.get('content-type') ?? undefined,
    body: typeof init?.body === 'string' ? init.body : undefined,
  })
  if (url === CERTS_URL) {
    return new Response(JSON.stringify({ 'key-1': googlePem }), {
      status: 200,
      headers: { 'cache-control': 'public, max-age=20000' },
    })
  }
  if (url.split('?')[0] === TOKEN_URL) {
    const refreshToken = new URLSearchParams(String(init?.body)).get(
      'refresh_token'
    )
    const uid = accounts[refreshToken ?? '']
    if (!uid) {
      return new Response(
        JSON.stringify({ error: { message: 'INVALID_REFRESH_TOKEN' } }),
        { status: 400 }
      )
    }
    const idToken = idTokenFor(uid)
    return new Response(
      JSON.stringify({
        id_token: idToken,
        access_token: idToken,
        refresh_token: refreshToken,
        expires_in: '3600',
        user_id: uid,
        project_id: '1',
      }),
      { status: 200 }
    )
  }
  throw new Error(`unexpected request to ${url}`)
}) as typeof fetch

const realFetch = globalThis.fetch
const realError = console.error
const realDebug = console.debug

before(() => {
  globalThis.fetch = googleFetch
  console.error = () => undefined
  console.debug = () => undefined
})
after(() => {
  globalThis.fetch = realFetch
  console.error = realError
  console.debug = realDebug
})
beforeEach(() => {
  requests = []
  resetGooglePublicKeys()
})

describe('authenticateOnServer', () => {
  it('signs in the account a real cookie belongs to', async () => {
    const creds = await authenticateOnServer(
      cookieJson('user-1', 'refresh-of-user-1')
    )
    assert.deepEqual(creds, { uid: 'user-1' })

    // What went to Google: the refresh token as a form post, then the keys.
    assert.deepEqual(requests, [
      {
        url: `${TOKEN_URL}?key=${FIREBASE_CONFIG.apiKey}`,
        method: 'POST',
        type: 'application/x-www-form-urlencoded',
        body: 'grant_type=refresh_token&refresh_token=refresh-of-user-1',
      },
      { url: CERTS_URL, method: undefined, type: undefined, body: undefined },
    ])
  })

  it('leaves the server’s shared Firebase client signed out', async () => {
    assert.equal(auth.currentUser, null)
    await authenticateOnServer(cookieJson('user-1', 'refresh-of-user-1'))
    assert.equal(auth.currentUser, null)
  })

  it('fetches the signing keys once for many requests', async () => {
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(
        await authenticateOnServer(cookieJson('user-1', 'refresh-of-user-1')),
        { uid: 'user-1' }
      )
    }
    assert.equal(requests.filter((r) => r.url === CERTS_URL).length, 1)
    assert.equal(requests.length, 4)
  })

  it('goes by the refresh token, not by the uid the cookie names', async () => {
    const creds = await authenticateOnServer(
      cookieJson('someone-elses-uid', 'refresh-of-user-1')
    )
    assert.deepEqual(creds, { uid: 'user-1' })
  })

  it('does not sign anyone in from a cookie written by hand', async () => {
    // A uid, and a token manager dressed up to look unexpired so that the
    // Firebase SDK would hand back its "access token" without asking Google.
    const cookie = cookieJson('someone-elses-uid', 'made-up', {
      accessToken: 'made-up',
      expirationTime: Date.now() + 365 * 24 * 3600 * 1000,
    })
    assert.equal(await authenticateOnServer(cookie), null)
    // The refresh token was put to Google rather than taken on trust.
    assert.deepEqual(
      requests.map((r) => r.url.split('?')[0]),
      [TOKEN_URL]
    )
  })

  it('signs nobody in when the exchanged token is not for this project', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      if (String(input).split('?')[0] !== TOKEN_URL)
        return original(input, init)
      return new Response(
        JSON.stringify({ id_token: idTokenFor('user-1', { aud: 'other' }) }),
        { status: 200 }
      )
    }) as typeof fetch
    try {
      assert.equal(
        await authenticateOnServer(cookieJson('user-1', 'refresh-of-user-1')),
        null
      )
    } finally {
      globalThis.fetch = original
    }
    // The control: untouched, the same cookie signs in.
    assert.deepEqual(
      await authenticateOnServer(cookieJson('user-1', 'refresh-of-user-1')),
      { uid: 'user-1' }
    )
  })

  it('treats a missing or malformed cookie as signed out instead of throwing', async () => {
    for (const cookie of [undefined, null, '', 'not json', '{"uid":"x"}']) {
      assert.equal(await authenticateOnServer(cookie), null)
    }
    assert.deepEqual(requests, [])
  })
})

describe('getCookiesFromString', () => {
  it('reads every cookie in the header', () => {
    assert.deepEqual(getCookiesFromString('a=1; b=two%20words; c='), {
      a: '1',
      b: 'two words',
      c: '',
    })
    assert.deepEqual(getCookiesFromString(''), {})
  })

  it('skips a cookie that does not decode and keeps the others', () => {
    assert.deepEqual(getCookiesFromString('a=1; broken=%E0%A4%A; b=%7B%7D'), {
      a: '1',
      b: '{}',
    })
    assert.deepEqual(getCookiesFromString('broken=%'), {})
  })
})

describe('the redirect wrappers, given the raw Cookie header', () => {
  const context = (cookieHeader: string | undefined) =>
    ({
      req: { headers: { cookie: cookieHeader } },
      query: {},
    } as unknown as GetServerSidePropsContext)
  const authCookie = (json: string) =>
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(json)}`
  const goodAuth = authCookie(cookieJson('user-1', 'refresh-of-user-1'))

  const toHome = { redirect: { destination: '/home', permanent: false } }
  const toLanding = { redirect: { destination: '/', permanent: false } }
  const stay = { props: {} }

  const signedInOnly = redirectIfLoggedOut('/')
  const signedOutOnly = redirectIfLoggedIn('/home')

  it('let a signed-in visitor through, or send them home', async () => {
    assert.deepEqual(await signedInOnly(context(goodAuth)), stay)
    assert.deepEqual(await signedOutOnly(context(goodAuth)), toHome)
  })

  it('hand the page the verified uid', async () => {
    const page = redirectIfLoggedOut('/', async (_ctx, creds) => ({
      props: { uid: creds.uid },
    }))
    assert.deepEqual(await page(context(goodAuth)), {
      props: { uid: 'user-1' },
    })
  })

  it('treat a visitor with no cookies as signed out', async () => {
    for (const header of [undefined, '', 'theme=dark']) {
      assert.deepEqual(await signedInOnly(context(header)), toLanding)
      assert.deepEqual(await signedOutOnly(context(header)), stay)
    }
  })

  it('still sign a visitor in when some other cookie does not decode', async () => {
    for (const header of [
      `theme=%E0%A4%A; ${goodAuth}`,
      `${goodAuth}; theme=%E0%A4%A`,
      `a=%; ${goodAuth}; b=%zz`,
    ]) {
      assert.deepEqual(await signedInOnly(context(header)), stay)
      assert.deepEqual(await signedOutOnly(context(header)), toHome)
    }
  })

  it('treat an auth cookie that does not decode as signed out, without an error', async () => {
    for (const header of [
      `${AUTH_COOKIE_NAME}=%7B%22uid%22%3A%22user-1%E0%A4%A`,
      `${AUTH_COOKIE_NAME}=%`,
      `theme=dark; ${AUTH_COOKIE_NAME}=%E0%A4%A`,
    ]) {
      assert.deepEqual(await signedInOnly(context(header)), toLanding)
      assert.deepEqual(await signedOutOnly(context(header)), stay)
    }
  })

  it('treat an auth cookie that is not the JSON we wrote as signed out', async () => {
    for (const json of ['not json', '{}', '[]', '{"stsTokenManager":7}']) {
      const header = authCookie(json)
      assert.deepEqual(await signedInOnly(context(header)), toLanding)
      assert.deepEqual(await signedOutOnly(context(header)), stay)
    }
  })
})
