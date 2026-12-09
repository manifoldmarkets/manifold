// node:test suite for reading the signed-in user from the auth cookie on the server.
// In CI it runs through id-token.test.cjs (root `yarn test:web-auth`). By itself, from web/:
//   TS_NODE_COMPILER_OPTIONS='{"module":"commonjs","moduleResolution":"node"}' \
//     node --no-experimental-strip-types -r ts-node/register/transpile-only \
//     -r tsconfig-paths/register --test lib/firebase/id-token.test.ts

import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync, KeyObject, sign } from 'crypto'

import {
  createPublicKeyCache,
  getRefreshTokenFromCookie,
  getVerifiedCredentials,
  PublicKeySource,
  verifyIdToken,
} from './id-token'

const PROJECT = 'test-project'
// Every test runs on this clock, never the real one, so no fixture can pass
// or fail merely because of the day the suite is run.
const NOW = Date.UTC(2026, 10, 21)
const NOW_SECS = NOW / 1000
const atNow = () => NOW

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
const verify = (token: unknown, getKeys = keys, now = atNow) =>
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
    const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)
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

  it('refuses a token that runs out while the keys are being fetched', async () => {
    let clock = NOW
    const slowKeys: PublicKeySource = async () => {
      clock += 20_000
      return { 'key-1': google.pem }
    }
    const token = makeToken({ ...goodClaims, exp: NOW_SECS + 10 })
    assert.equal(await verify(token, slowKeys, () => clock), null)
    // The same token is fine when the keys come back in time.
    assert.equal(await verify(token, keys, atNow), 'user-1')
  })

  it('refuses a token that is not valid yet, and accepts it once it is', async () => {
    const token = makeToken({ ...goodClaims, nbf: NOW_SECS + 60 })
    assert.equal(await verify(token), null)
    assert.equal(await verify(token, keys, () => NOW + 60_000), 'user-1')
    assert.equal(
      await verify(makeToken({ ...goodClaims, nbf: NOW_SECS - 60 })),
      'user-1'
    )
    for (const nbf of [null, String(NOW_SECS - 60), 1e400]) {
      assert.equal(await verify(makeToken({ ...goodClaims, nbf })), null)
    }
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
  const newGoogle = () => {
    const exchanged: string[] = []
    const exchange = async (refreshToken: string, apiKey: string) => {
      exchanged.push(`${apiKey}:${refreshToken}`)
      const uid = accounts[refreshToken]
      return uid ? makeToken({ ...goodClaims, sub: uid, user_id: uid }) : null
    }
    return { exchanged, deps: { exchange, getPublicKeys: keys, now: atNow } }
  }

  it('returns the account the refresh token belongs to', async () => {
    const { exchanged, deps } = newGoogle()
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
      newGoogle().deps
    )
    assert.deepEqual(creds, { uid: 'attacker' })
  })

  it('signs nobody in from a cookie that only claims to hold a valid token', async () => {
    // The cookie that used to be believed: a uid, plus an "access token" and a
    // far-off expiry so that nothing was ever checked with Google.
    const { exchanged, deps } = newGoogle()
    const creds = await getVerifiedCredentials(
      cookieFor('victim', 'made-up', {
        accessToken: 'made-up',
        expirationTime: NOW + 365 * 24 * 3600 * 1000,
      }),
      config,
      deps
    )
    assert.equal(creds, null)
    assert.deepEqual(exchanged, ['api-key:made-up'])
  })

  it('does not accept a token placed in the cookie in place of the exchange', async () => {
    const { exchanged, deps } = newGoogle()
    const creds = await getVerifiedCredentials(
      JSON.stringify({
        uid: 'victim',
        emailVerified: true,
        isAnonymous: false,
        stsTokenManager: {
          accessToken: makeToken({ ...goodClaims, sub: 'victim' }),
          expirationTime: NOW + 3600 * 1000,
        },
      }),
      config,
      deps
    )
    assert.equal(creds, null)
    assert.deepEqual(exchanged, [])
  })

  it('signs nobody in when there is no cookie or it is malformed', async () => {
    const { exchanged, deps } = newGoogle()
    for (const cookie of [undefined, null, '', 'not json', '{}']) {
      assert.equal(await getVerifiedCredentials(cookie, config, deps), null)
    }
    assert.deepEqual(exchanged, [])
  })

  it('signs nobody in when the exchanged token does not verify', async () => {
    const cookie = cookieFor('user-1', 'refresh-of-user-1')
    const { deps } = newGoogle()
    const exchanging = (token: string) => ({
      ...deps,
      exchange: async () => token,
    })

    // The control: the same set-up with a good token does sign in, so the
    // refusals below are down to the one thing each of them changes.
    assert.deepEqual(
      await getVerifiedCredentials(cookie, config, exchanging(makeToken())),
      { uid: 'user-1' }
    )
    const wrongProject = makeToken({ ...goodClaims, aud: 'other-project' })
    const wrongKey = makeToken(goodClaims, goodHeader, someoneElse.privateKey)
    const expired = makeToken({ ...goodClaims, exp: NOW_SECS - 1 })
    for (const token of [wrongProject, wrongKey, expired]) {
      assert.equal(
        await getVerifiedCredentials(cookie, config, exchanging(token)),
        null
      )
    }
  })

  it('signs nobody in, without throwing, when Google cannot be reached', async () => {
    const originalError = console.error
    console.error = () => undefined
    try {
      const { deps } = newGoogle()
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

describe('the signing key cache', () => {
  const SECOND = 1000
  const MINUTE = 60 * SECOND
  const HOUR = 60 * MINUTE

  const certs = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'cache-control': 'public, max-age=600', ...headers },
    })
  const unavailable = () => new Response('unavailable', { status: 503 })
  const KEY_1 = { 'key-1': google.pem }
  const KEY_2 = { 'key-2': someoneElse.pem }

  // A cache on a clock the test moves, fed by whatever `respond` is set to.
  const newCache = () => {
    const state = {
      clock: NOW,
      fetches: 0,
      respond: (): Response | Promise<Response> => certs(KEY_1),
    }
    const getKeys = createPublicKeyCache({
      now: () => state.clock,
      fetchKeys: async () => {
        state.fetches++
        return state.respond()
      },
    })
    return { state, getKeys }
  }

  // Failed fetches are logged; keep the test output clean.
  const quietly = async (run: () => Promise<void>) => {
    const originalError = console.error
    console.error = () => undefined
    try {
      await run()
    } finally {
      console.error = originalError
    }
  }

  it('fetches once and reuses the keys until max-age runs out', async () => {
    const { state, getKeys } = newCache()
    assert.deepEqual(await getKeys({ refresh: false }), KEY_1)
    state.clock += 599 * SECOND
    await getKeys({ refresh: false })
    assert.equal(state.fetches, 1)
    state.clock += 2 * SECOND
    await getKeys({ refresh: false })
    assert.equal(state.fetches, 2)
  })

  it('takes off the time the response already spent in a cache (Age)', async () => {
    const { state, getKeys } = newCache()
    state.respond = () =>
      certs(KEY_1, { 'cache-control': 'max-age=3600', age: '3000' })
    await getKeys({ refresh: false })
    state.clock += 599 * SECOND
    await getKeys({ refresh: false })
    assert.equal(state.fetches, 1)
    state.clock += 2 * SECOND
    await getKeys({ refresh: false })
    assert.equal(state.fetches, 2)
  })

  it('keeps a copy for at least a minute even if the response is already old', async () => {
    const { state, getKeys } = newCache()
    state.respond = () =>
      certs(KEY_1, { 'cache-control': 'max-age=600', age: '5000' })
    await getKeys({ refresh: false })
    state.clock += 59 * SECOND
    await getKeys({ refresh: false })
    assert.equal(state.fetches, 1)
  })

  it('shares one fetch between requests that arrive together', async () => {
    const { state, getKeys } = newCache()
    let release: (response: Response) => void = () => undefined
    state.respond = () =>
      new Promise<Response>((resolve) => (release = resolve))
    const waiting = [1, 2, 3, 4, 5].map(() => getKeys({ refresh: false }))
    const forced = getKeys({ refresh: true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(state.fetches, 1)
    release(certs(KEY_1))
    for (const result of await Promise.all([...waiting, forced])) {
      assert.deepEqual(result, KEY_1)
    }
    assert.equal(state.fetches, 1)
  })

  it('does not let a failed fetch replace working keys, and waits before retrying', async () => {
    await quietly(async () => {
      const { state, getKeys } = newCache()
      await getKeys({ refresh: false })
      state.clock += 601 * SECOND
      state.respond = unavailable
      assert.deepEqual(await getKeys({ refresh: false }), KEY_1)
      assert.equal(state.fetches, 2)

      // Straight after the failure nothing is fetched, by routine or by force.
      assert.deepEqual(await getKeys({ refresh: false }), KEY_1)
      assert.deepEqual(await getKeys({ refresh: true }), KEY_1)
      state.clock += 4 * SECOND
      await getKeys({ refresh: false })
      assert.equal(state.fetches, 2)

      // Then one try per wait, and each wait is longer: 5s, 10s, 20s.
      state.clock += 1 * SECOND
      await getKeys({ refresh: false })
      assert.equal(state.fetches, 3)
      state.clock += 9 * SECOND
      await getKeys({ refresh: false })
      assert.equal(state.fetches, 3)
      state.clock += 1 * SECOND
      await getKeys({ refresh: false })
      assert.equal(state.fetches, 4)
      state.clock += 19 * SECOND
      await getKeys({ refresh: false })
      assert.equal(state.fetches, 4)

      // A good answer puts things back to normal.
      state.clock += 1 * SECOND
      state.respond = () => certs(KEY_2)
      assert.deepEqual(await getKeys({ refresh: false }), KEY_2)
      assert.equal(state.fetches, 5)
    })
  })

  it('never waits more than a minute between tries while the endpoint is down', async () => {
    await quietly(async () => {
      const { state, getKeys } = newCache()
      await getKeys({ refresh: false })
      state.clock += 601 * SECOND
      state.respond = unavailable
      for (let i = 0; i < 12; i++) {
        await getKeys({ refresh: false })
        state.clock += MINUTE
      }
      // One failed try for each of the twelve minutes.
      assert.equal(state.fetches, 13)
    })
  })

  it('does not let an unusable 200 response replace working keys', async () => {
    await quietly(async () => {
      for (const body of [
        {},
        { 'key-1': 'not a certificate' },
        { 'key-1': google.pem, 'key-2': 'not a certificate' },
        { 'key-1': 42 },
        ['not', 'a', 'key', 'map'],
        null,
        'text',
      ]) {
        const { state, getKeys } = newCache()
        await getKeys({ refresh: false })
        state.clock += 601 * SECOND
        state.respond = () => certs(body)
        assert.deepEqual(await getKeys({ refresh: false }), KEY_1)
        assert.equal(state.fetches, 2)
      }
      const { state, getKeys } = newCache()
      await getKeys({ refresh: false })
      state.clock += 601 * SECOND
      state.respond = () =>
        new Response('<html>not json</html>', { status: 200 })
      assert.deepEqual(await getKeys({ refresh: false }), KEY_1)
    })
  })

  it('uses expired keys for a day at most while refreshing keeps failing', async () => {
    await quietly(async () => {
      const { state, getKeys } = newCache()
      await getKeys({ refresh: false })
      state.respond = unavailable
      // Fresh for 600s, then usable for 24 more hours.
      state.clock = NOW + 600 * SECOND + 24 * HOUR - SECOND
      assert.deepEqual(await getKeys({ refresh: false }), KEY_1)
      state.clock = NOW + 600 * SECOND + 24 * HOUR
      await assert.rejects(getKeys({ refresh: false }), /unavailable/)
      await assert.rejects(getKeys({ refresh: true }), /unavailable/)

      // And a token is refused then, not checked against the old keys.
      const token = makeToken({ ...goodClaims, exp: state.clock / 1000 + 600 })
      await assert.rejects(
        verifyIdToken(token, PROJECT, getKeys, () => state.clock),
        /unavailable/
      )
    })
  })

  it('throws when there are no keys at all, without fetching again at once', async () => {
    await quietly(async () => {
      const { state, getKeys } = newCache()
      state.respond = unavailable
      await assert.rejects(getKeys({ refresh: false }), /unavailable/)
      await assert.rejects(getKeys({ refresh: false }), /unavailable/)
      await assert.rejects(getKeys({ refresh: true }), /unavailable/)
      assert.equal(state.fetches, 1)
      state.clock += 5 * SECOND
      state.respond = () => certs(KEY_1)
      assert.deepEqual(await getKeys({ refresh: false }), KEY_1)
      assert.equal(state.fetches, 2)
    })
  })

  it('refetches at once for a new key id, however recent the last routine fetch', async () => {
    const { state, getKeys } = newCache()
    await getKeys({ refresh: false })
    // Google starts signing with a key published just after that fetch.
    state.clock += 10 * SECOND
    state.respond = () => certs({ ...KEY_1, ...KEY_2 })
    assert.deepEqual(await getKeys({ refresh: true }), { ...KEY_1, ...KEY_2 })
    assert.equal(state.fetches, 2)
  })

  it('refetches for an unknown key id at most once a minute', async () => {
    const { state, getKeys } = newCache()
    await getKeys({ refresh: false })
    state.clock += 10 * SECOND
    await getKeys({ refresh: true })
    assert.equal(state.fetches, 2)
    state.clock += 59 * SECOND
    await getKeys({ refresh: true })
    assert.equal(state.fetches, 2)
    state.clock += 1 * SECOND
    await getKeys({ refresh: true })
    assert.equal(state.fetches, 3)
  })

  // A response the test hands over when it chooses, to hold a fetch open.
  const heldBack = () => {
    let release: (response: Response) => void = () => undefined
    const response = new Promise<Response>((resolve) => (release = resolve))
    return { response, release: (r: Response) => release(r) }
  }
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
  // A token signed with the key Google has just started using.
  const rotatedToken = (sub: string, clock: number) =>
    makeToken(
      { ...goodClaims, sub, exp: clock / 1000 + 600 },
      { alg: 'RS256', kid: 'key-2' },
      someoneElse.privateKey
    )

  it('verifies every request that arrives while the keys are refetched after a rotation', async () => {
    const { state, getKeys } = newCache()
    // A working copy with the old key only, fetched five minutes ago.
    await getKeys({ refresh: false })
    state.clock += 5 * MINUTE
    const held = heldBack()
    state.respond = () => held.response
    const verifyNow = (sub: string) =>
      verifyIdToken(
        rotatedToken(sub, state.clock),
        PROJECT,
        getKeys,
        () => state.clock
      )

    // Two visitors, both signed in, both with tokens signed by the new key.
    const first = verifyNow('user-1')
    const second = verifyNow('user-2')
    const third = verifyNow('user-3')
    await nextTurn()
    // One refetch is out, on top of the first fetch; nobody has an answer yet.
    assert.equal(state.fetches, 2)

    held.release(certs({ ...KEY_1, ...KEY_2 }))
    assert.deepEqual(await Promise.all([first, second, third]), [
      'user-1',
      'user-2',
      'user-3',
    ])
    assert.equal(state.fetches, 2)
  })

  it('has a request with an unknown key id wait for a routine refresh that is already out', async () => {
    const { state, getKeys } = newCache()
    await getKeys({ refresh: false })
    state.clock += 601 * SECOND
    const held = heldBack()
    state.respond = () => held.response
    const routine = getKeys({ refresh: false })
    const unknownKeyId = [1, 2, 3].map(() => getKeys({ refresh: true }))
    await nextTurn()
    assert.equal(state.fetches, 2)

    held.release(certs({ ...KEY_1, ...KEY_2 }))
    for (const result of await Promise.all([routine, ...unknownKeyId])) {
      assert.deepEqual(result, { ...KEY_1, ...KEY_2 })
    }
    assert.equal(state.fetches, 2)
  })

  it('answers from the old copy, without another fetch, when the awaited refetch fails', async () => {
    await quietly(async () => {
      const { state, getKeys } = newCache()
      await getKeys({ refresh: false })
      state.clock += 5 * MINUTE
      const held = heldBack()
      state.respond = () => held.response
      const waiting = [1, 2, 3].map(() => getKeys({ refresh: true }))
      await nextTurn()
      held.release(unavailable())
      for (const result of await Promise.all(waiting)) {
        assert.deepEqual(result, KEY_1)
      }
      assert.equal(state.fetches, 2)
    })
  })

  it('still starts at most one refetch a minute once the awaited one is back', async () => {
    const { state, getKeys } = newCache()
    await getKeys({ refresh: false })
    state.clock += 5 * MINUTE
    const held = heldBack()
    state.respond = () => held.response
    const waiting = [1, 2].map(() => getKeys({ refresh: true }))
    await nextTurn()
    held.release(certs({ ...KEY_1, ...KEY_2 }))
    await Promise.all(waiting)
    assert.equal(state.fetches, 2)

    // A key id nobody publishes, asked for again and again.
    state.respond = () => certs({ ...KEY_1, ...KEY_2 })
    state.clock += 30 * SECOND
    await Promise.all([1, 2, 3].map(() => getKeys({ refresh: true })))
    assert.equal(state.fetches, 2)
    state.clock += 30 * SECOND
    await Promise.all([1, 2, 3].map(() => getKeys({ refresh: true })))
    assert.equal(state.fetches, 3)
  })

  it('does not fetch twice for one token when the copy is seconds old', async () => {
    const { state, getKeys } = newCache()
    const unknownKid = makeToken(
      { ...goodClaims, exp: state.clock / 1000 + 600 },
      { alg: 'RS256', kid: 'key-9' }
    )
    assert.equal(
      await verifyIdToken(unknownKid, PROJECT, getKeys, () => state.clock),
      null
    )
    assert.equal(state.fetches, 1)
  })

  it('makes one token wait for one fetch at most when the endpoint is down', async () => {
    await quietly(async () => {
      const { state, getKeys } = newCache()
      await getKeys({ refresh: false })
      state.clock += 601 * SECOND
      state.respond = unavailable
      const unknownKid = makeToken(
        { ...goodClaims, exp: state.clock / 1000 + 600 },
        { alg: 'RS256', kid: 'key-9' }
      )
      assert.equal(
        await verifyIdToken(unknownKid, PROJECT, getKeys, () => state.clock),
        null
      )
      assert.equal(state.fetches, 2)
    })
  })

  it('verifies a token end to end with the fetched keys', async () => {
    const { state, getKeys } = newCache()
    assert.equal(
      await verifyIdToken(makeToken(), PROJECT, getKeys, () => state.clock),
      'user-1'
    )
    assert.equal(state.fetches, 1)
  })
})
