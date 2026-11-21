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
const REQUEST_TIMEOUT_MS = 10_000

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
 * signed by Google for this project and still valid.
 */
export const verifyIdToken = async (
  token: unknown,
  projectId: string,
  getPublicKeys: PublicKeySource,
  nowMs = Date.now()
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

  const { aud, iss, sub, exp } = payload
  if (aud !== projectId) return null
  if (iss !== ISSUER_PREFIX + projectId) return null
  if (typeof sub !== 'string' || sub === '' || sub.length > 128) return null
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return null
  if (exp * 1000 <= nowMs) return null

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
    return signed ? sub : null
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
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }
  )
  if (!response.ok) return null
  const body: unknown = await response.json()
  if (typeof body !== 'object' || body === null) return null
  const { id_token: idToken } = body as { id_token?: unknown }
  return typeof idToken === 'string' ? idToken : null
}

// How long to keep the keys when the response does not say, and the least
// time between two fetches forced by an unknown key id.
const DEFAULT_KEY_LIFETIME_MS = 60 * 60 * 1000
const MIN_REFRESH_INTERVAL_MS = 60 * 1000

let cachedKeys:
  | { keys: Record<string, string>; fetchedAt: number; expiresAt: number }
  | undefined

/** Google's signing certificates, cached for as long as Google says to. */
export const getGooglePublicKeys: PublicKeySource = async ({ refresh }) => {
  const now = Date.now()
  if (cachedKeys) {
    const fresh = now < cachedKeys.expiresAt
    const justFetched = now - cachedKeys.fetchedAt < MIN_REFRESH_INTERVAL_MS
    if (refresh ? justFetched : fresh) return cachedKeys.keys
  }
  try {
    const response = await fetch(CERTS_URL, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const keys: unknown = await response.json()
    if (typeof keys !== 'object' || keys === null || Array.isArray(keys)) {
      throw new Error('unexpected response')
    }
    const maxAge = /max-age=(\d+)/.exec(
      response.headers.get('cache-control') ?? ''
    )
    const lifetimeMs = maxAge
      ? Number(maxAge[1]) * 1000
      : DEFAULT_KEY_LIFETIME_MS
    cachedKeys = {
      keys: keys as Record<string, string>,
      fetchedAt: now,
      expiresAt: now + lifetimeMs,
    }
    return cachedKeys.keys
  } catch (e) {
    // Google keeps a key valid well past its cache time, so an older copy
    // beats signing everybody out while the endpoint is unreachable.
    if (cachedKeys) return cachedKeys.keys
    const reason = e instanceof Error ? e.message : String(e)
    throw new Error(`Fetching Google's signing keys: ${reason}`)
  }
}

// For tests.
export const clearCachedPublicKeys = () => {
  cachedKeys = undefined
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
    exchange: typeof exchangeRefreshToken
    getPublicKeys: PublicKeySource
  } = { exchange: exchangeRefreshToken, getPublicKeys: getGooglePublicKeys }
): Promise<ServerCredentials | null> => {
  const refreshToken = getRefreshTokenFromCookie(cookie)
  if (!refreshToken) return null
  try {
    const idToken = await deps.exchange(refreshToken, config.apiKey)
    if (!idToken) return null
    const uid = await verifyIdToken(
      idToken,
      config.projectId,
      deps.getPublicKeys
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
