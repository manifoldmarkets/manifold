// Keeps credentials out of log lines. The API logs the URL of every request,
// and a few callers can only authenticate with a value in the query string
// (the Printful webhook, signed unsubscribe links), so the logged URL has to
// be cleaned first. Anyone who can read the logs could otherwise replay them.

export const REDACTED = '<redacted>'

// Firebase and decoder messages can quote the token's claims.
export const describeTokenError = (err: unknown) => {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const { code } = err
    if (typeof code === 'string' && /^auth\/[a-z0-9-]{1,75}$/.test(code))
      return { code }
  }
  if (err instanceof Error) {
    const name: unknown = Object.getPrototypeOf(err)?.constructor?.name
    if (typeof name === 'string' && /^[A-Za-z_$][\w$]{0,79}$/.test(name))
      return { code: 'unknown', name }
  }
  return { code: 'unknown' }
}

// Names are compared lower-cased with '-' and '_' removed, so api_key, api-key
// and apiKey are one entry.
const normalizeName = (name: string) => name.toLowerCase().replace(/[-_]/g, '')

// Query parameters whose value is a credential, or says who someone is.
const SENSITIVE_PARAM_NAMES = new Set([
  'email',
  'phonenumber',
  'token',
  'key',
  'secret',
  'signature',
  'sig',
  'password',
  'auth',
  'authorization',
  'jwt',
])
// ...and any name ending in one of these: apiKey, x-api-key, apiSecret,
// access_token, pushToken, clientSecret.
const SENSITIVE_PARAM_SUFFIXES = [
  'token',
  'secret',
  'password',
  'signature',
  'apikey',
]

// `token` is also the public name of the currency on a few GET endpoints
// (leaderboard, txns). Those values are not credentials and are worth keeping
// in the logs.
const PUBLIC_TOKEN_VALUES = new Set([
  'MANA',
  'CASH',
  'LOAN',
  'M$',
  'SPICE',
  'SHARE',
])

export const isSensitiveParamName = (name: string) => {
  const normalized = normalizeName(name)
  return (
    SENSITIVE_PARAM_NAMES.has(normalized) ||
    SENSITIVE_PARAM_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  )
}

// Header names whose value is a credential. Matched exactly (lower-cased): the
// logger applies this to the keys of everything it serialises, so it has to
// stay narrow.
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-api-secret',
  'api-key',
  'apikey',
  'merchantid', // GIDX request and response objects
  'x-auth-token',
  'x-goog-api-key',
])

export const isSensitiveHeaderName = (name: string) =>
  SENSITIVE_HEADER_NAMES.has(name.toLowerCase())

const decode = (text: string) => {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '))
  } catch {
    return undefined
  }
}

const redactQueryPair = (pair: string, currencyRoute: boolean) => {
  const eq = pair.indexOf('=')
  if (eq === -1) return pair
  const rawName = pair.slice(0, eq)
  // token[]=x and auth[token]=x reach the handler as `token` too.
  const name = decode(rawName) ?? rawName
  const rawValue = pair.slice(eq + 1)
  const value = decode(rawValue)
  const sensitive = name
    .split(/[[\].]+/)
    .filter((part) => part.length > 0)
    .some(isSensitiveParamName)
  if (sensitive) {
    if (
      currencyRoute &&
      normalizeName(name) === 'token' &&
      value &&
      PUBLIC_TOKEN_VALUES.has(value)
    )
      return pair
    return `${rawName}=${REDACTED}`
  }

  if (value === undefined)
    return /^https?(?::|%3a)/i.test(rawValue) ? `${rawName}=${REDACTED}` : pair

  if (/^https?:\/\//i.test(value)) {
    try {
      const { origin } = new URL(value)
      if (/^https?:\/\/[^/?#@\\]+$/i.test(value)) return pair
      return `${rawName}=${encodeURIComponent(origin + '/')}${REDACTED}`
    } catch {
      return `${rawName}=${REDACTED}`
    }
  }
  return pair
}

/**
 * Redacts credential parameters and keeps only the origin of nested HTTP(S)
 * URLs, hiding the whole value when decoding or parsing fails.
 */
export const redactUrl = (url: string) => {
  const queryStart = url.indexOf('?')
  if (queryStart === -1) return url
  const currencyRoute =
    /^(?:https?:\/\/[^/?#]+)?\/v0\/(?:leaderboard|txns)\/?$/i.test(
      url.slice(0, queryStart)
    )
  const hashStart = url.indexOf('#', queryStart)
  const queryEnd = hashStart === -1 ? url.length : hashStart
  const query = url
    .slice(queryStart + 1, queryEnd)
    .split('&')
    .map((pair) => redactQueryPair(pair, currencyRoute))
    .join('&')
  return url.slice(0, queryStart + 1) + query + url.slice(queryEnd)
}
