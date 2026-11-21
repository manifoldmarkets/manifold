// Keeps credentials out of log lines. The API logs the URL of every request,
// and a few callers can only authenticate with a value in the query string
// (the Printful webhook, signed unsubscribe links), so the logged URL has to
// be cleaned first. Anyone who can read the logs could otherwise replay them.

export const REDACTED = '[REDACTED]'

// Names are compared lower-cased with '-' and '_' removed, so api_key, api-key
// and apiKey are one entry.
const normalizeName = (name: string) => name.toLowerCase().replace(/[-_]/g, '')

// Query parameters whose value is a credential.
const SENSITIVE_PARAM_NAMES = new Set([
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
  'x-auth-token',
  'x-goog-api-key',
])

export const isSensitiveHeaderName = (name: string) =>
  SENSITIVE_HEADER_NAMES.has(name.toLowerCase())

const decode = (text: string) => {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '))
  } catch {
    return text
  }
}

const redactQueryPair = (pair: string) => {
  const eq = pair.indexOf('=')
  if (eq === -1) return pair
  const rawName = pair.slice(0, eq)
  // token[]=x and auth[token]=x reach the handler as `token` too.
  const sensitive = decode(rawName)
    .split(/[[\].]+/)
    .filter((part) => part.length > 0)
    .some(isSensitiveParamName)
  if (!sensitive) return pair
  const name = normalizeName(decode(rawName))
  if (name === 'token' && PUBLIC_TOKEN_VALUES.has(decode(pair.slice(eq + 1))))
    return pair
  return `${rawName}=${REDACTED}`
}

/**
 * The same URL with the value of every credential-bearing query parameter
 * replaced. Works on a path with a query (`req.url`) or a full URL; everything
 * else in the string is returned untouched.
 */
export const redactUrl = (url: string) => {
  const queryStart = url.indexOf('?')
  if (queryStart === -1) return url
  const hashStart = url.indexOf('#', queryStart)
  const queryEnd = hashStart === -1 ? url.length : hashStart
  const query = url
    .slice(queryStart + 1, queryEnd)
    .split('&')
    .map(redactQueryPair)
    .join('&')
  return url.slice(0, queryStart + 1) + query + url.slice(queryEnd)
}
