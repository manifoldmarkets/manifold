// Counts of the log lines the daily ops digest reports (shared/ops-digest.ts):
// every ERROR, and every WARNING tagged with DIGEST_TAG. writeLog in ./log
// calls countLogLine for each line; the counts sit here, per UTC hour, until
// the flusher drains them into ops_log_counts. Nothing here may log or throw:
// it runs inside the logger.

import { AsyncLocalStorage } from 'node:async_hooks'

/** Props that put a WARNING in the daily digest: `log.warn(msg, DIGEST_TAG)`. */
export const DIGEST_TAG = { digest: true } as const

/**
 * pg-promise tag on the digest's own queries. The process-wide pg error
 * handler stays quiet for it, so a missing ops_log_counts table (migration not
 * run yet) never turns into an ERROR line of its own.
 */
export const OPS_LOG_COUNTS_TAG = 'ops-log-counts'

// Set while the digest's flush runs. A pool checkout that fails carries no
// query context, so no tag, to the pg error handler: this tells it the
// failure is the flush's, which reports it itself (one WARNING an hour).
const flushing = new AsyncLocalStorage<true>()
export const runAsLogCountFlush = <R>(fn: () => R): R => flushing.run(true, fn)
export const isLogCountFlush = () => flushing.getStore() === true

const HOUR_MS = 60 * 60 * 1000
// Distinct groups held between flushes; past it, new groups fold into one
// '(other)' group per hour and level, so a burst of unique messages can't
// grow memory without bound.
const MAX_GROUPS = 1000
const MAX_SAMPLE = 500
const MAX_LABEL = 80
const MAX_JOB = 200
// The most of a message a label is made from, so normalising a huge message
// can't hold up the logger.
const MAX_LABEL_INPUT = 500

// PostgreSQL text can't hold a NUL: one in a sample, a label or a job would
// fail its whole flush, every time.
const dbText = (s: string, max: number) =>
  s.split('\u0000').join('').slice(0, max)

// What a sample or label must never carry into ops_log_counts and the
// digest email: push device tokens (well-formed or not), email addresses,
// bearer tokens and API keys, named credentials' values, JWTs, and long hex
// or base64 runs (hashes, signatures, FCM tokens). Bounded patterns, each
// tried only where a run starts: this runs in the logger.
const isMixed = (s: string) =>
  /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s)
// A run of base64 characters: standard base64 (with '/' or '+', never '-' or
// '_') goes whole when it looks random; otherwise each '/'-separated piece of
// 40 or more characters with upper case, lower case and a digit goes. So URL
// paths, slugs, IDs and UUIDs stay readable.
const redactBase64Run = (run: string) => {
  const body = run.replace(/=+$/, '')
  const standard =
    /[/+]/.test(body) &&
    !/[-_]/.test(body) &&
    isMixed(body) &&
    (body.includes('+') ||
      body !== run ||
      body.split('/').some((piece) => piece.length >= 16 && isMixed(piece)))
  if (standard) return '<b64>'
  return run
    .split('/')
    .map((piece) => (piece.length >= 40 && isMixed(piece) ? '<b64>' : piece))
    .join('/')
}
// A named credential's key: password, passwd, passphrase, secret, token,
// key, credential(s), auth, authorization, signature or sig, alone or ending
// a longer name (accessToken, apiKey, api_key, clientSecret, x-api-key,
// db_password), in each of its three forms: quoted as in JSON
// ("password": …), `name=…` and `name: …`.
const CREDENTIAL_KEY = new RegExp(
  String.raw`(["']?)\b([A-Za-z0-9_-]{0,40}?(?:password|passwd|passphrase|secret|token|key|credentials?|authorization|auth|signature|sig))\1(\s*[:=]\s*)`,
  'gi'
)
// An authorization scheme, kept: what follows it is the credential.
const AUTH_SCHEME =
  /^(?:Bearer|Basic|Digest|Token|Bot|Negotiate|NTLM|ApiKey|DPoP|AWS4-HMAC-SHA256)\s+/i
// An unquoted value: after a scheme, the rest of the line (up to a ; or a
// closing bracket); otherwise up to the next separator.
const UNQUOTED_VALUE = new RegExp(
  String.raw`(?:${AUTH_SCHEME.source.slice(1)}[^\n;)}\]]+|[^\s"'&,;)}\]]+)`,
  'iy'
)
const CLOSE: Record<string, string> = { '"': '"', "'": "'", '[': ']', '{': '}' }

// Where a value that starts at `from` ends, however short it is: a quoted one
// at its closing quote, escaped quotes skipped (or the end of the line, if it
// never closes); a JSON array or object at its matching bracket, strings in
// it skipped (or the end of the text); anything else as UNQUOTED_VALUE says.
const valueEnd = (text: string, from: number): number => {
  const open = text[from]
  if (open === '"' || open === "'") {
    let i = from + 1
    while (i < text.length && text[i] !== open && text[i] !== '\n')
      i += text[i] === '\\' ? 2 : 1
    return Math.min(text.length, text[i] === open ? i + 1 : i)
  }
  if (open === '[' || open === '{') {
    let depth = 0
    let i = from
    while (i < text.length) {
      const c = text[i]
      if (c === '"' || c === "'") {
        i = valueEnd(text, i)
        continue
      }
      if (c === '[' || c === '{') depth++
      else if ((c === ']' || c === '}') && --depth === 0) return i + 1
      i++
    }
    return text.length
  }
  UNQUOTED_VALUE.lastIndex = from
  return UNQUOTED_VALUE.test(text) ? UNQUOTED_VALUE.lastIndex : from
}

// The value, redacted whole: its quotes or brackets stay, and so does an
// authorization scheme.
const redactedValue = (value: string) => {
  const close = CLOSE[value[0]]
  if (close === undefined)
    return `${AUTH_SCHEME.exec(value)?.[0] ?? ''}<redacted>`
  const closed = value.length > 1 && value.endsWith(close)
  const inner = value.slice(1, closed ? -1 : undefined)
  const scheme = close === value[0] ? AUTH_SCHEME.exec(inner)?.[0] ?? '' : ''
  return `${value[0]}${scheme}<redacted>${closed ? close : ''}`
}

// Every named credential's whole value.
const redactNamedCredentials = (text: string) => {
  let out = ''
  let done = 0
  CREDENTIAL_KEY.lastIndex = 0
  for (let m = CREDENTIAL_KEY.exec(text); m; m = CREDENTIAL_KEY.exec(text)) {
    const from = m.index + m[0].length
    const end = valueEnd(text, from)
    if (end > from) {
      out += text.slice(done, from) + redactedValue(text.slice(from, end))
      done = end
    }
    CREDENTIAL_KEY.lastIndex = Math.max(end, from)
  }
  return out + text.slice(done)
}

type Redaction = [RegExp, string | ((match: string) => string)]
const REDACTIONS: (Redaction | ((text: string) => string))[] = [
  // Whatever follows the bracket: up to its close, the end of the line or
  // 200 characters, so a malformed token goes too.
  [/Expo(?:nent)?PushToken\[[^\]\n]{0,200}\]?/gi, '<push-token>'],
  [
    /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g,
    '<email>',
  ],
  [/\b(Bearer|Basic)\s+[^\s"',;]{8,}/gi, '$1 <redacted>'],
  redactNamedCredentials,
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<jwt>'],
  [/\b(?:sk|pk|rk|ak|whsec)_(?:live_|test_)?[A-Za-z0-9]{8,}/g, '<key>'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '<key>'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '<key>'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '<key>'],
  [/\b(?:0x)?[0-9a-fA-F]{32,}\b/g, '<hex>'],
  [/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{16,}={0,2}/g, redactBase64Run],
]
export const redactPrivate = (s: string) =>
  REDACTIONS.reduce((text, redaction) => {
    if (typeof redaction === 'function') return redaction(text)
    const [pattern, to] = redaction
    return typeof to === 'string'
      ? text.replace(pattern, to)
      : text.replace(pattern, to)
  }, s)

export type CountedLevel = 'error' | 'warn'

export type LogCount = {
  /** Start of the UTC hour the lines fell in, in ms. */
  hour: number
  key: string
  level: CountedLevel
  /** The scheduler job or API endpoint that logged it; '' outside both. */
  job: string
  /** The message's [prefix], or its normalised start when it has none. */
  label: string
  count: number
  /** Lines that matched a prod email alert policy (see prodAlertPolicyFor). */
  alertedCount: number
  firstAt: number
  lastAt: number
  sample: string
}

let enabled = false
let pending = new Map<string, LogCount>()

/** Off until a process starts its flusher, so scripts and tests count nothing. */
export const enableLogCounting = (on = true) => {
  enabled = on
}

/**
 * The group a line counts under: its leading `[prefix]` if it has one (the
 * house convention, and what the alert policies match on), otherwise the
 * first line with ids, numbers, paths and quoted text taken out, so the API's
 * "HTTP 500 GET /some/slug" lines group as one.
 */
export const logGroupLabel = (message: string) => {
  const firstLine = redactPrivate(
    dbText(message.slice(0, MAX_LABEL_INPUT), MAX_LABEL_INPUT)
  )
    .split('\n', 1)[0]
    .trim()
  const tag = /^\[[^\]\s]{1,60}\]/.exec(firstLine)
  if (tag) return tag[0]
  const label = firstLine
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/(^|\s)\/\S*/g, '$1/…')
    .replace(/"[^"]*"|'[^']*'/g, '"…"')
    .replace(/\b(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{8,}\b/g, '<id>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .slice(0, MAX_LABEL)
  return label || '(empty message)'
}

// The prod log-based alert policies that email, as listed by `gcloud alpha
// monitoring policies list --project mantic-markets` on 2026-12-06. Display
// only: GCP decides what emails, and the digest uses this to say which ERROR
// lines did. Update it with the policies.
const PROD_ALERT_POLICIES: { name: string; matches: (m: string) => boolean }[] =
  [
    {
      name: 'job crashed',
      matches: (m) =>
        m.includes('Error during job execution.') ||
        m.includes('[perps-alert-drill]'),
    },
    {
      name: 'sports pipeline',
      matches: (m) =>
        (m.includes('[sports-') || m.includes('[the-odds-api]')) &&
        !m.includes('[sports-live]'),
    },
    {
      name: 'oracle feeds',
      matches: (m) =>
        m.includes('[oracle-feeds]') &&
        !m.includes('uk-grid-carbon') &&
        !m.includes('daily feed votehub-generic-ballot-2026 is stale'),
    },
    { name: 'update-perps', matches: (m) => m.includes('[update-perps]') },
    { name: 'openrouter', matches: (m) => m.includes('[openrouter]') },
    { name: 'trump-approval', matches: (m) => m.includes('[trump-approval]') },
  ]

/** The prod alert policy an ERROR line with this message emails through. */
export const prodAlertPolicyFor = (message: string) =>
  PROD_ALERT_POLICIES.find((p) => p.matches(message))?.name

/**
 * Count one log line, if it is one the digest reports. `data` is the line's
 * monitoring context and props, as writeLog builds them.
 */
export const countLogLine = (
  level: string,
  message: string,
  data: Record<string, unknown>,
  now = Date.now()
) => {
  if (!enabled) return
  if (level !== 'error' && !(level === 'warn' && data.digest === true)) return
  const counted: CountedLevel = level === 'error' ? 'error' : 'warn'
  const job = dbText(
    typeof data.job === 'string'
      ? data.job
      : typeof data.baseEndpoint === 'string'
      ? data.baseEndpoint
      : '',
    MAX_JOB
  )
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS
  let label = logGroupLabel(message)
  let key = `${counted}|${job}|${label}`
  if (!pending.has(`${hour}|${key}`) && pending.size >= MAX_GROUPS) {
    label = '(other)'
    key = `${counted}||${label}`
  }
  const alerted = counted === 'error' && !!prodAlertPolicyFor(message)
  const id = `${hour}|${key}`
  const entry = pending.get(id)
  if (entry) {
    entry.count++
    if (alerted) entry.alertedCount++
    entry.lastAt = Math.max(entry.lastAt, now)
    return
  }
  pending.set(id, {
    hour,
    key,
    level: counted,
    job: label === '(other)' ? '' : job,
    label,
    count: 1,
    alertedCount: alerted ? 1 : 0,
    firstAt: now,
    lastAt: now,
    // Redacted before it is cut to length, from a longer start, so a token
    // that straddles the cut can't leave a piece behind.
    sample: dbText(redactPrivate(message.slice(0, MAX_SAMPLE * 4)), MAX_SAMPLE),
  })
}

/** Everything counted since the last drain; the counts start again from zero. */
export const drainLogCounts = (): LogCount[] => {
  const entries = Array.from(pending.values())
  pending = new Map()
  return entries
}

/**
 * Put back counts a flush couldn't write, merged with whatever was counted
 * since, so the next flush tries them again. Bounded: a group not already
 * pending is put back only while fewer than twice MAX_GROUPS are, so a
 * database that stays down can't grow memory without bound.
 */
export const restoreLogCounts = (entries: LogCount[]) => {
  for (const e of entries) {
    const id = `${e.hour}|${e.key}`
    const current = pending.get(id)
    if (current) {
      current.count += e.count
      current.alertedCount += e.alertedCount
      current.lastAt = Math.max(current.lastAt, e.lastAt)
      if (e.firstAt < current.firstAt) {
        current.firstAt = e.firstAt
        current.sample = e.sample
      }
    } else if (pending.size < MAX_GROUPS * 2) {
      pending.set(id, { ...e })
    }
  }
}
