// Server only: works out who a request's auth cookie really belongs to.
//
// The cookie is written by the browser (auth-context.tsx), so nothing in it
// can be taken at face value, its uid least of all. The one thing in it that
// proves anything is the refresh token: Google will only exchange it for an ID
// token of the account it was issued to. So the uid is read from that ID
// token, after checking the token the way Firebase documents for third-party
// verification: RS256 signature against Google's published certificates,
// audience and issuer equal to our project, not expired, non-empty subject.
// https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library

import { createPublicKey, verify } from 'crypto'

const TOKEN_URL = 'https://securetoken.googleapis.com/v1/token'
const CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
const ISSUER_PREFIX = 'https://securetoken.google.com/'
const TOKEN_TIMEOUT_MS = 10_000
const CERTS_TIMEOUT_MS = 5_000

// Google's signing keys by key id, as PEM. `refresh` asks for a new copy, for
// a key id the cached copy does not have (Google rotates the keys).
export type PublicKeySource = (opts: {
  refresh: boolean
}) => Promise<Record<string, string>>

const BASE64URL = /^[A-Za-z0-9_-]+$/

const parseJsonObject = (text: string) => {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return null
  return parsed as Record<string, unknown>
}

const decodeSegment = (segment: string) =>
  parseJsonObject(Buffer.from(segment, 'base64url').toString('utf8'))

/**
 * The uid a Firebase ID token was issued for, or null unless the token is
 * signed by Google for this project and valid right now.
 */
export const verifyIdToken = async (
  token: unknown,
  projectId: string,
  getPublicKeys: PublicKeySource,
  now: () => number = Date.now
): Promise<string | null> => {
  if (typeof token !== 'string') return null
  const segments = token.split('.')
  if (segments.length !== 3) return null
  if (!segments.every((segment) => BASE64URL.test(segment))) return null
  const [headerSegment, payloadSegment, signatureSegment] = segments

  const header = decodeSegment(headerSegment)
  const payload = decodeSegment(payloadSegment)
  if (!header || !payload) return null

  // Only RS256. Never let the token choose a weaker or keyless algorithm.
  const { alg, kid } = header
  if (alg !== 'RS256' || typeof kid !== 'string' || kid === '') return null

  const { aud, iss, sub, exp, nbf } = payload
  if (aud !== projectId) return null
  if (iss !== ISSUER_PREFIX + projectId) return null
  if (typeof sub !== 'string' || sub === '' || sub.length > 128) return null
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return null
  if (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf)))
    return null
  // Read the clock each time: fetching the keys below can take a while, and a
  // token that ran out meanwhile must not pass.
  const validNow = () => {
    const t = now()
    return exp * 1000 > t && (nbf === undefined || nbf * 1000 <= t)
  }
  if (!validNow()) return null

  const findKey = async (refresh: boolean) => {
    const keys = await getPublicKeys({ refresh })
    const pem = Object.prototype.hasOwnProperty.call(keys, kid)
      ? keys[kid]
      : undefined
    return typeof pem === 'string' ? pem : undefined
  }
  const pem = (await findKey(false)) ?? (await findKey(true))
  if (!pem) return null

  try {
    const signed = verify(
      'RSA-SHA256',
      Buffer.from(`${headerSegment}.${payloadSegment}`),
      createPublicKey(pem),
      Buffer.from(signatureSegment, 'base64url')
    )
    return signed && validNow() ? sub : null
  } catch {
    // Not a usable RSA key.
    return null
  }
}

/** The refresh token inside the auth cookie's JSON, or null. */
export const getRefreshTokenFromCookie = (cookie: unknown): string | null => {
  if (typeof cookie !== 'string' || cookie === '') return null
  const user = parseJsonObject(cookie)
  const tokenManager = user?.stsTokenManager
  if (typeof tokenManager !== 'object' || tokenManager === null) return null
  const { refreshToken } = tokenManager as { refreshToken?: unknown }
  return typeof refreshToken === 'string' && refreshToken !== ''
    ? refreshToken
    : null
}

/**
 * Trades a refresh token for a fresh ID token, or null if Google refuses it
 * (unknown, revoked, or the account is disabled or deleted). The cookie
 * carries no ID token of its own, so this runs for every signed-in request,
 * exactly as it did when the Firebase SDK made the same call.
 */
export const exchangeRefreshToken = async (
  refreshToken: string,
  apiKey: string
): Promise<string | null> => {
  const response = await fetch(
    `${TOKEN_URL}?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    }
  )
  if (!response.ok) return null
  // A body that is not JSON is treated like a refusal. Its text never goes
  // into an error message, where it could end up in a log.
  const body: unknown = await response.json().catch(() => null)
  if (typeof body !== 'object' || body === null) return null
  const { id_token: idToken } = body as { id_token?: unknown }
  return typeof idToken === 'string' ? idToken : null
}

// --- Google's signing keys --------------------------------------------------
//
// One copy per server process, replaced only by a whole, usable set.

// Kept this long when the response does not say (no max-age).
const DEFAULT_KEY_LIFETIME_MS = 60 * 60 * 1000
// A copy counts as fresh for at least this long, whatever its headers say, so
// that an already-old response cannot make every request fetch again.
const MIN_KEY_LIFETIME_MS = 60 * 1000
// Past its lifetime a copy may still be used for this long while refreshing
// keeps failing: Google publishes a key days before signing with it and keeps
// it published after, so a day-old copy still verifies today's tokens. After
// that, verification fails and visitors count as signed out rather than being
// checked against keys nobody has confirmed for a day.
const MAX_STALE_MS = 24 * 60 * 60 * 1000
// After a failed fetch, wait before the next one: 5s, 10s, 20s, 40s, then 60s.
const RETRY_BASE_MS = 5 * 1000
const RETRY_MAX_MS = 60 * 1000
// A token with a key id the copy lacks forces a refresh, at most this often.
// Routine fetches do not count towards it, so a rotation right after one is
// still picked up at once.
const FORCED_REFRESH_INTERVAL_MS = 60 * 1000
// ...unless the copy is only seconds old: then it already is what a refresh
// would fetch, and asking again would only double one request's wait.
const JUST_FETCHED_MS = 5 * 1000

type KeySet = {
  keys: Record<string, string>
  fetchedAt: number
  freshUntil: number
}

// A non-empty map of key id to something Node reads as an RSA public key
// (Google sends X.509 certificates). Anything else is a failed fetch.
const readKeySet = (body: unknown) => {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new Error('unexpected response')
  const entries = Object.entries(body)
  if (entries.length === 0) throw new Error('no keys in response')
  for (const [, pem] of entries) {
    let type: string | undefined
    try {
      type = createPublicKey(pem as string).asymmetricKeyType
    } catch {
      type = undefined
    }
    if (type !== 'rsa') throw new Error('unusable key in response')
  }
  return Object.fromEntries(entries) as Record<string, string>
}

// How much longer the response says it is good for: max-age less the time it
// has already spent in a cache on the way here (the Age header).
const remainingLifetimeMs = (headers: Headers) => {
  const maxAge = /max-age=(\d+)/.exec(headers.get('cache-control') ?? '')
  const lifetimeMs = maxAge ? Number(maxAge[1]) * 1000 : DEFAULT_KEY_LIFETIME_MS
  const age = Number(headers.get('age') ?? 0)
  const ageMs = Number.isFinite(age) && age > 0 ? age * 1000 : 0
  return Math.max(MIN_KEY_LIFETIME_MS, lifetimeMs - ageMs)
}

/**
 * A cache of Google's signing keys. Concurrent callers share one fetch; a
 * failed or unusable response never replaces a working copy and is not
 * retried at once; an expired copy is used only up to a hard limit.
 */
export const createPublicKeyCache = (
  opts: {
    fetchKeys?: () => Promise<Response>
    now?: () => number
  } = {}
): PublicKeySource => {
  const {
    fetchKeys = () =>
      fetch(CERTS_URL, { signal: AbortSignal.timeout(CERTS_TIMEOUT_MS) }),
    now = Date.now,
  } = opts

  let current: KeySet | undefined
  let inFlight: Promise<void> | undefined
  let failures = 0
  let retryNotBefore = 0
  let lastForcedAt = -Infinity

  const load = async () => {
    try {
      const response = await fetchKeys()
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const keys = readKeySet(await response.json().catch(() => null))
      const fetchedAt = now()
      current = {
        keys,
        fetchedAt,
        freshUntil: fetchedAt + remainingLifetimeMs(response.headers),
      }
      failures = 0
      retryNotBefore = 0
    } catch (e) {
      failures += 1
      retryNotBefore =
        now() + Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS)
      console.error(
        "Fetching Google's signing keys failed:",
        e instanceof Error ? e.message : String(e)
      )
    }
  }

  // One fetch at a time. Everyone who needs it waits for the same one.
  const refresh = () => {
    inFlight ??= load().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  return async ({ refresh: forced }) => {
    const t = now()
    if (forced && inFlight !== undefined) {
      // A fetch is already out, and this caller holds a key id the copy lacks:
      // wait for it. The limits below are on starting another fetch, not on
      // waiting for this one. Without this, of two requests arriving together
      // with a just-rotated key, the first started the fetch and the second
      // was answered from the old copy and refused.
      await inFlight
    } else {
      let wanted: boolean
      if (forced) {
        const justFetched =
          current !== undefined && t - current.fetchedAt < JUST_FETCHED_MS
        wanted = !justFetched && t - lastForcedAt >= FORCED_REFRESH_INTERVAL_MS
        if (wanted) lastForcedAt = t
      } else {
        wanted = current === undefined || t >= current.freshUntil
      }
      if (wanted && (inFlight !== undefined || t >= retryNotBefore)) {
        await refresh()
      }
    }
    if (current && now() < current.freshUntil + MAX_STALE_MS) {
      return current.keys
    }
    throw new Error("Google's signing keys are unavailable")
  }
}

let googleKeys = createPublicKeyCache()

/** Google's signing certificates, from this process's cache. */
export const getGooglePublicKeys: PublicKeySource = (opts) => googleKeys(opts)

// For tests: forget the cached keys and everything known about past fetches.
export const resetGooglePublicKeys = () => {
  googleKeys = createPublicKeyCache()
}

export type ServerCredentials = { uid: string }

/**
 * Who the auth cookie belongs to, or null for nobody. Never throws: a cookie
 * that cannot be verified, for any reason, is treated as signed out.
 */
export const getVerifiedCredentials = async (
  cookie: unknown,
  config: { apiKey: string; projectId: string },
  deps: {
    exchange?: typeof exchangeRefreshToken
    getPublicKeys?: PublicKeySource
    now?: () => number
  } = {}
): Promise<ServerCredentials | null> => {
  const {
    exchange = exchangeRefreshToken,
    getPublicKeys = getGooglePublicKeys,
    now = Date.now,
  } = deps
  const refreshToken = getRefreshTokenFromCookie(cookie)
  if (!refreshToken) return null
  try {
    const idToken = await exchange(refreshToken, config.apiKey)
    if (!idToken) return null
    const uid = await verifyIdToken(
      idToken,
      config.projectId,
      getPublicKeys,
      now
    )
    return uid ? { uid } : null
  } catch (e) {
    console.error(
      'Could not verify the auth cookie:',
      e instanceof Error ? e.message : String(e)
    )
    return null
  }
}
