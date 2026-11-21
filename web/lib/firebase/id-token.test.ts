// node:test suite for reading the signed-in user from the auth cookie on the server. From web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/firebase/id-token.test.ts

import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync, KeyObject, sign } from 'crypto'

import {
  clearCachedPublicKeys,
  getGooglePublicKeys,
  getRefreshTokenFromCookie,
  getVerifiedCredentials,
  PublicKeySource,
  verifyIdToken,
} from './id-token'

const PROJECT = 'test-project'
const NOW = Date.UTC(2026, 10, 21)
const NOW_SECS = NOW / 1000

const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  })
  return {
    privateKey,
    pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}
const google = newKey()
const someoneElse = newKey()

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

const goodHeader = { alg: 'RS256', kid: 'key-1', typ: 'JWT' }
const goodClaims = {
  iss: `https://securetoken.google.com/${PROJECT}`,
  aud: PROJECT,
  sub: 'user-1',
  user_id: 'user-1',
  auth_time: NOW_SECS - 3600,
  iat: NOW_SECS - 10,
  exp: NOW_SECS + 3590,
}

const makeToken = (
  claims: Record<string, unknown> = goodClaims,
  header: Record<string, unknown> = goodHeader,
  privateKey: KeyObject = google.privateKey
) => {
  const signingInput = `${encode(header)}.${encode(claims)}`
  const signature = sign('RSA-SHA256', Buffer.from(signingInput), privateKey)
  return `${signingInput}.${signature.toString('base64url')}`
}

const keys: PublicKeySource = async () => ({ 'key-1': google.pem })
const verify = (token: unknown, getKeys = keys, now = NOW) =>
  verifyIdToken(token, PROJECT, getKeys, now)

describe('verifyIdToken', () => {
  it('returns the uid of a token Google signed for this project', async () => {
    assert.equal(await verify(makeToken()), 'user-1')
  })

  it('refuses a token signed by another key', async () => {
    const token = makeToken(goodClaims, goodHeader, someoneElse.privateKey)
    assert.equal(await verify(token), null)
  })

  it('refuses a token whose payload was swapped after signing', async () => {
    const [header, , signature] = makeToken().split('.')
    const forged = `${header}.${encode({
      ...goodClaims,
      sub: 'victim',
      user_id: 'victim',
    })}.${signature}`
    assert.equal(await verify(forged), null)
  })

  it('refuses a token whose signature was cut off or altered', async () => {
    const [header, payload, signature] = makeToken().split('.')
    const flipped =
      (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)
    assert.equal(await verify(`${header}.${payload}.${flipped}`), null)
    assert.equal(
      await verify(`${header}.${payload}.${signature.slice(0, 20)}`),
      null
    )
    assert.equal(await verify(`${header}.${payload}.`), null)
  })

  it('refuses any algorithm other than RS256', async () => {
    const unsigned = `${encode({ alg: 'none', kid: 'key-1' })}.${encode(
      goodClaims
    )}.`
    assert.equal(await verify(unsigned), null)
    assert.equal(await verify(unsigned + 'AAAA'), null)

    // Signed with the public key as an HMAC secret.
    const hsInput = `${encode({ alg: 'HS256', kid: 'key-1' })}.${encode(
      goodClaims
    )}`
    const mac = createHmac('sha256', google.pem).update(hsInput).digest()
    assert.equal(await verify(`${hsInput}.${mac.toString('base64url')}`), null)

    assert.equal(
      await verify(makeToken(goodClaims, { alg: 'RS512', kid: 'key-1' })),
      null
    )
  })

  it('refuses a token for another project', async () => {
    assert.equal(
      await verify(makeToken({ ...goodClaims, aud: 'other-project' })),
      null
    )
    assert.equal(
      await verify(
        makeToken({
          ...goodClaims,
          aud: 'other-project',
          iss: 'https://securetoken.google.com/other-project',
        })
      ),
      null
    )
    assert.equal(
      await verify(makeToken({ ...goodClaims, aud: [PROJECT, 'x'] })),
      null
    )
  })

  it('refuses a token from another issuer', async () => {
    for (const iss of [
      'https://accounts.google.com',
      `https://securetoken.google.com/${PROJECT}/`,
      `https://securetoken.google.com.example/${PROJECT}`,
      undefined,
    ]) {
      assert.equal(await verify(makeToken({ ...goodClaims, iss })), null)
    }
  })

  it('refuses an expired token, or one with no usable expiry', async () => {
    assert.equal(
      await verify(makeToken({ ...goodClaims, exp: NOW_SECS - 1 })),
      null
    )
    assert.equal(
      await verify(makeToken({ ...goodClaims, exp: NOW_SECS })),
      null
    )
    for (const exp of [undefined, null, String(NOW_SECS + 3600), 1e400]) {
      assert.equal(await verify(makeToken({ ...goodClaims, exp })), null)
    }
    assert.equal(
      await verify(makeToken({ ...goodClaims, exp: NOW_SECS + 1 })),
      'user-1'
    )
  })

  it('refuses a token without a proper subject', async () => {
    for (const sub of [undefined, null, '', 42, 'x'.repeat(129), ['user-1']]) {
      assert.equal(await verify(makeToken({ ...goodClaims, sub })), null)
    }
  })

  it('takes the uid from the subject, not from user_id', async () => {
    assert.equal(
      await verify(makeToken({ ...goodClaims, user_id: 'someone-else' })),
      'user-1'
    )
  })

  it('refuses anything that is not a three-part token', async () => {
    const token = makeToken()
    for (const malformed of [
      undefined,
      null,
      42,
      {},
      '',
      'not-a-token',
      'a.b',
      `${token}.extra`,
      token.replace('.', ' .'),
      `${encode('text')}.${encode(goodClaims)}.AAAA`,
      `${encode(goodHeader)}.${encode([1, 2])}.AAAA`,
      `@@@.${encode(goodClaims)}.AAAA`,
      `${Buffer.from('{not json').toString('base64url')}.${encode(
        goodClaims
      )}.AAAA`,
    ]) {
      assert.equal(await verify(malformed), null)
    }
  })

  it('refuses a key id Google does not publish', async () => {
    for (const kid of [
      'key-2',
      '',
      undefined,
      7,
      '__proto__',
      'constructor',
      'toString',
    ]) {
      const token = makeToken(goodClaims, { alg: 'RS256', kid })
      assert.equal(await verify(token), null)
    }
  })

  it('asks for fresh keys once when the key id is new, then accepts', async () => {
    const asked: boolean[] = []
    const beforeRotation: Record<string, string> = { 'key-0': someoneElse.pem }
    const afterRotation: Record<string, string> = { 'key-2': google.pem }
    const rotating: PublicKeySource = async ({ refresh }) => {
      asked.push(refresh)
      return refresh ? afterRotation : beforeRotation
    }
    const token = makeToken(goodClaims, { alg: 'RS256', kid: 'key-2' })
    assert.equal(await verify(token, rotating), 'user-1')
    assert.deepEqual(asked, [false, true])
  })

  it('refuses when the published key is not a usable key', async () => {
    const broken: PublicKeySource = async () => ({ 'key-1': 'not a pem' })
    assert.equal(await verify(makeToken(), broken), null)
  })
})

describe('getRefreshTokenFromCookie', () => {
  it('reads the refresh token the client stores', () => {
    const cookie = JSON.stringify({
      uid: 'user-1',
      emailVerified: true,
      isAnonymous: false,
      stsTokenManager: { refreshToken: 'refresh-1', expirationTime: 1 },
    })
    assert.equal(getRefreshTokenFromCookie(cookie), 'refresh-1')
  })

  it('returns null for anything else, without throwing', () => {
    for (const cookie of [
      undefined,
      null,
      '',
      'not json',
      '{',
      'null',
      '[]',
      '"text"',
      '{}',
      JSON.stringify({ uid: 'user-1' }),
      JSON.stringify({ stsTokenManager: null }),
      JSON.stringify({ stsTokenManager: 'refresh-1' }),
      JSON.stringify({ stsTokenManager: {} }),
      JSON.stringify({ stsTokenManager: { refreshToken: '' } }),
      JSON.stringify({ stsTokenManager: { refreshToken: 42 } }),
      JSON.stringify({ stsTokenManager: { accessToken: 'only-this' } }),
    ]) {
      assert.equal(getRefreshTokenFromCookie(cookie), null)
    }
  })
})

describe('getVerifiedCredentials', () => {
  const config = { apiKey: 'api-key', projectId: PROJECT }
  const cookieFor = (uid: string, refreshToken: string, extra = {}) =>
    JSON.stringify({
      uid,
      emailVerified: true,
      isAnonymous: false,
      stsTokenManager: { refreshToken, expirationTime: 1, ...extra },
    })

  // Stands in for Google: each refresh token belongs to exactly one account.
  const accounts: Record<string, string> = {
    'refresh-of-user-1': 'user-1',
    'refresh-of-attacker': 'attacker',
  }
  const exchanged: string[] = []
  const exchange = async (refreshToken: string, apiKey: string) => {
    exchanged.push(`${apiKey}:${refreshToken}`)
    const uid = accounts[refreshToken]
    return uid
      ? makeToken({
          ...goodClaims,
          sub: uid,
          user_id: uid,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        })
      : null
  }
  const deps = { exchange, getPublicKeys: keys }
  afterEach(() => {
    exchanged.length = 0
  })

  it('returns the account the refresh token belongs to', async () => {
    const creds = await getVerifiedCredentials(
      cookieFor('user-1', 'refresh-of-user-1'),
      config,
      deps
    )
    assert.deepEqual(creds, { uid: 'user-1' })
    assert.deepEqual(exchanged, ['api-key:refresh-of-user-1'])
  })

  it('ignores the uid written in the cookie', async () => {
    const creds = await getVerifiedCredentials(
      cookieFor('victim', 'refresh-of-attacker'),
      config,
      deps
    )
    assert.deepEqual(creds, { uid: 'attacker' })
  })

  it('signs nobody in from a cookie that only claims to hold a valid token', async () => {
    // The cookie that used to be believed: a uid, plus an "access token" and a
    // far-off expiry so that nothing was ever checked with Google.
    const creds = await getVerifiedCredentials(
      cookieFor('victim', 'made-up', {
        accessToken: 'made-up',
        expirationTime: Date.now() + 365 * 24 * 3600 * 1000,
      }),
      config,
      deps
    )
    assert.equal(creds, null)
    assert.deepEqual(exchanged, ['api-key:made-up'])
  })

  it('does not accept a token placed in the cookie in place of the exchange', async () => {
    const creds = await getVerifiedCredentials(
      JSON.stringify({
        uid: 'victim',
        emailVerified: true,
        isAnonymous: false,
        stsTokenManager: {
          accessToken: makeToken({ ...goodClaims, sub: 'victim' }),
          expirationTime: Date.now() + 3600 * 1000,
        },
      }),
      config,
      deps
    )
    assert.equal(creds, null)
    assert.deepEqual(exchanged, [])
  })

  it('signs nobody in when there is no cookie or it is malformed', async () => {
    for (const cookie of [undefined, null, '', 'not json', '{}']) {
      assert.equal(await getVerifiedCredentials(cookie, config, deps), null)
    }
    assert.deepEqual(exchanged, [])
  })

  it('signs nobody in when the exchanged token does not verify', async () => {
    const wrongProject = {
      ...deps,
      exchange: async () => makeToken({ ...goodClaims, aud: 'other-project' }),
    }
    const wrongKey = {
      ...deps,
      exchange: async () =>
        makeToken(goodClaims, goodHeader, someoneElse.privateKey),
    }
    for (const broken of [wrongProject, wrongKey]) {
      assert.equal(
        await getVerifiedCredentials(
          cookieFor('user-1', 'refresh-of-user-1'),
          config,
          broken
        ),
        null
      )
    }
  })

  it('signs nobody in, without throwing, when Google cannot be reached', async () => {
    const originalError = console.error
    console.error = () => undefined
    try {
      const offline = {
        ...deps,
        exchange: async () => {
          throw new Error('network down')
        },
      }
      const noKeys = {
        ...deps,
        getPublicKeys: async () => {
          throw new Error('network down')
        },
      }
      for (const broken of [offline, noKeys]) {
        assert.equal(
          await getVerifiedCredentials(
            cookieFor('user-1', 'refresh-of-user-1'),
            config,
            broken
          ),
          null
        )
      }
    } finally {
      console.error = originalError
    }
  })
})

describe('getGooglePublicKeys', () => {
  const realFetch = globalThis.fetch
  const realNow = Date.now
  let fetches = 0
  let clock = NOW
  let respond: () => Response

  const install = () => {
    fetches = 0
    clock = NOW
    clearCachedPublicKeys()
    Date.now = () => clock
    globalThis.fetch = (async () => {
      fetches++
      return respond()
    }) as typeof fetch
  }
  afterEach(() => {
    globalThis.fetch = realFetch
    Date.now = realNow
    clearCachedPublicKeys()
  })

  const certs = (body: unknown, cacheControl = 'public, max-age=600') =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'cache-control': cacheControl },
    })

  it('fetches once and reuses the keys until max-age runs out', async () => {
    install()
    respond = () => certs({ 'key-1': google.pem })
    assert.deepEqual(await getGooglePublicKeys({ refresh: false }), {
      'key-1': google.pem,
    })
    clock += 599_000
    await getGooglePublicKeys({ refresh: false })
    assert.equal(fetches, 1)
    clock += 2_000
    await getGooglePublicKeys({ refresh: false })
    assert.equal(fetches, 2)
  })

  it('refetches for an unknown key id, but not more than once a minute', async () => {
    install()
    respond = () => certs({ 'key-1': google.pem })
    await getGooglePublicKeys({ refresh: false })
    await getGooglePublicKeys({ refresh: true })
    assert.equal(fetches, 1)
    clock += 61_000
    await getGooglePublicKeys({ refresh: true })
    assert.equal(fetches, 2)
  })

  it('keeps the old keys when a later fetch fails', async () => {
    install()
    respond = () => certs({ 'key-1': google.pem })
    await getGooglePublicKeys({ refresh: false })
    clock += 601_000
    respond = () => new Response('unavailable', { status: 503 })
    assert.deepEqual(await getGooglePublicKeys({ refresh: false }), {
      'key-1': google.pem,
    })
  })

  it('throws when there are no keys at all', async () => {
    install()
    respond = () => new Response('unavailable', { status: 503 })
    await assert.rejects(
      getGooglePublicKeys({ refresh: false }),
      /signing keys: HTTP 503/
    )
    respond = () => certs(['not', 'a', 'key', 'map'])
    await assert.rejects(
      getGooglePublicKeys({ refresh: false }),
      /unexpected response/
    )
  })

  it('verifies a token end to end with the fetched keys', async () => {
    install()
    respond = () => certs({ 'key-1': google.pem })
    assert.equal(
      await verifyIdToken(makeToken(), PROJECT, getGooglePublicKeys, NOW),
      'user-1'
    )
  })
})
