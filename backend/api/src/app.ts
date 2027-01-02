import { API, type APIPath } from 'common/api/schema'
import { APIError, pathWithPrefix } from 'common/api/utils'
import { randomString } from 'common/util/random'
import { assertUnreachable } from 'common/util/types'
import * as compression from 'compression'
import * as cors from 'cors'
import * as express from 'express'
import { ErrorRequestHandler, RequestHandler, Response } from 'express'
import { hrtime } from 'node:process'
import { withMonitoringContext } from 'shared/monitoring/context'
import { LOCAL_ONLY, log, metrics } from 'shared/utils'
import { refuseBlockedClients } from './helpers/blocked-clients'
import { typedEndpoint } from './helpers/endpoint'
import { ipRateLimitMiddleware } from './helpers/rate-limit'
import { handleMcpRequest } from './mcp'
import { MINUTE_MS } from 'common/util/time'
import { addOldRoutes } from './old-routes'
import { handlers } from './routes'
import { healthzLive, healthzReady } from './healthz'
import { refuseRetiredIap } from './validate-iap'

export const allowCorsUnrestricted: RequestHandler = cors({
  origin: '*',
  maxAge: 86400, // 24 hours
})

function signedInCachePolicy(policy?: string) {
  if (!policy || /\b(private|no-store|no-cache)\b/i.test(policy)) return policy
  if (/\bpublic\b/i.test(policy))
    return policy.replace(/\bpublic\b/gi, 'private')
  return /\b(max-age|s-maxage)\s*=\s*0*[1-9]/i.test(policy)
    ? 'private, ' + policy
    : policy
}

export function cacheController(route: {
  cache?: string
  authed: boolean
}): RequestHandler {
  // The shared cache keys on URL alone, even for routes with optional auth.
  const privatePolicy = signedInCachePolicy(route.cache)
  return (req, res, next) => {
    const signedIn =
      route.authed ||
      req.headers.authorization !== undefined ||
      (LOCAL_ONLY && req.headers['x-local-user'] !== undefined)
    const policy = signedIn ? privatePolicy : route.cache
    if (policy) res.appendHeader('Cache-Control', policy)
    next()
  }
}

const ignoredEndpoints = [
  '/internal-perp-broadcast',
  '/get-channel-messages',
  '/v0/user/by-id/',
  '/get-channel-memberships',
  '/v0/get-mod-reports',
  '/get-channel-seen-time',
]

// Query values that sign a request, or that say who someone is.
const withoutPrivateValues = (url: string) =>
  url.replace(/([?&](?:sig|token|email|phoneNumber)=)[^&]*/gi, '$1<redacted>')

const requestMonitoring: RequestHandler = (req, res, next) => {
  const traceContext = req.get('X-Cloud-Trace-Context')
  const traceId = traceContext ? traceContext.split('/')[0] : randomString(12)
  const { method, path: endpoint } = req
  const url = withoutPrivateValues(req.url)
  const baseEndpoint = getBaseName(endpoint)
  const context = { endpoint, traceId, baseEndpoint }
  withMonitoringContext(context, () => {
    if (method == 'OPTIONS') {
      next()
      return
    }
    const startTs = hrtime.bigint()
    const isLocalhost = req.get('host')?.includes('localhost')
    if (!isLocalhost) {
      log(`${method} ${url} ${process.env.PORT}`)
    } else if (!ignoredEndpoints.some((e) => endpoint.startsWith(e))) {
      log(`${method} ${url}`)
    }
    metrics.inc('http/request_count', { baseEndpoint, method })
    res.on('close', () => {
      const endTs = hrtime.bigint()
      const latencyMs = Number(endTs - startTs) / 1e6 // Convert to milliseconds
      metrics.push('http/request_latency', latencyMs, {
        method,
        baseEndpoint,
      })
    })
    next()
  })
}

const getBaseName = (path: string) => {
  const parts = path.split('/').filter(Boolean)
  if (parts.length < 2) return path
  const base = parts[1]
  if (parts.length === 2) return `/${base}`
  const specificPaths = ['bet', 'user', 'group', 'market']
  if (specificPaths.includes(base)) {
    return `/${base}/*`
  }
  return base
}

// Postgres error codes for transactions that were aborted and rolled back under
// contention. Both are already treated as retryable inside runTransactionWithRetries;
// these are the ones that escape after its retry budget is exhausted.
const RETRYABLE_PG_ERROR_CODES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
])

const isRetryablePgError = (error: any) =>
  typeof error?.code === 'string' && RETRYABLE_PG_ERROR_CODES.has(error.code)

// The longest a server error may be reused, whatever the route's policy says.
const MAX_SERVER_ERROR_CACHE_SECONDS = 60

// Routes add their public cache policy before the handler runs, so an error
// response carries it too unless it is replaced.
const setErrorCachePolicy = (res: Response, status: number) => {
  // A 401 or 403 depends on the caller's credentials, and a 429 on who is
  // calling. The policy keys on neither.
  if (status === 401 || status === 403 || status === 429) {
    res.set('Cache-Control', 'no-store')
  } else if (status >= 500) {
    // Kept for the day bet-points allows, one slow query is everyone's answer
    // for a day. Not kept at all, everyone who opens that market runs the slow
    // query again. So keep it briefly, and only where the route is public.
    const policy = String(res.getHeader('Cache-Control') ?? '')
    const maxAge = /\bpublic\b/.test(policy)
      ? Number(/\bmax-age=(\d+)/.exec(policy)?.[1] ?? 0)
      : 0
    res.set(
      'Cache-Control',
      maxAge > 0
        ? `public, max-age=${Math.min(maxAge, MAX_SERVER_ERROR_CACHE_SECONDS)}`
        : 'no-store'
    )
  }
}

export const apiErrorHandler: ErrorRequestHandler = (
  error,
  _req,
  res,
  _next
) => {
  if (error instanceof APIError) {
    log.info(error)
    if (!res.headersSent) {
      setErrorCachePolicy(res, error.code)
      const output: { [k: string]: unknown } = { message: error.message }
      if (error.details != null) {
        output.details = error.details
      }
      res.status(error.code).json(output)
    }
  } else if (isRetryablePgError(error)) {
    // The transaction was aborted and rolled back — nothing was committed, and a
    // retry is expected to succeed. That is a 503, not a 500, and it must not leak
    // a stack trace to the client.
    log.info(`Transaction conflict (${error.code}); returning 503.`)
    if (!res.headersSent) {
      res.set('Cache-Control', 'no-store')
      res
        .status(503)
        .json({ message: 'Transaction conflict. Please try again.' })
    }
  } else {
    // The full error (with stack) goes to the server log only. Returning the
    // stack in the response body leaked internal file paths and gave users an
    // indecipherable wall of text in place of an error message.
    log.error(error)
    if (!res.headersSent) {
      setErrorCachePolicy(res, 500)
      res.status(500).json({
        message:
          'An unexpected error occurred. Please try again, and report it if it persists.',
      })
    }
  }
}

export const app = express()

// Infra health checks, registered before requestMonitoring so the LB's
// per-instance polling (every few seconds) doesn't spam request logs or inflate
// http/request_count. These are unauthenticated and intentionally trivial.
app.get('/healthz/live', healthzLive)
app.get('/healthz/ready', healthzReady)

app.use(compression())
// Before request logging: a refused client sends several requests a second,
// and each would otherwise write a log line.
app.use(refuseBlockedClients)
app.use(requestMonitoring)

app.options('*', allowCorsUnrestricted)

// In-app purchases are retired in production. This answers a signed-in caller
// before the route below parses or validates the request body.
app.post(
  '/' + pathWithPrefix('validateIap'),
  allowCorsUnrestricted,
  refuseRetiredIap,
  apiErrorHandler
)

Object.entries(handlers).forEach(([path, handler]) => {
  const api = API[path as APIPath]
  const cache = cacheController(api)
  const url = '/' + pathWithPrefix(path as APIPath)

  const apiRoute = [
    url,
    express.json(),
    allowCorsUnrestricted,
    cache,
    typedEndpoint(path as any, handler as any),
    apiErrorHandler,
  ] as const

  if (api.method === 'POST') {
    app.post(...apiRoute)
  } else if (api.method === 'GET') {
    app.get(...apiRoute)
    // } else if (api.method === 'PUT') {
    //   app.put(...apiRoute)
  } else {
    assertUnreachable(api, 'Unsupported API method')
  }
})

// MCP clients read JSON-RPC. Without this, a body that express.json() refuses is
// answered with Express's own page, which holds a stack trace unless NODE_ENV is
// production. Codes as the MCP library uses them.
const mcpErrorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  // `expose` marks errors that are the caller's. One in a compressed body has no
  // `type`.
  const isBodyError = error?.expose === true
  if (isBodyError) {
    const reason = error.type ?? error.message
    log.info(`Refused MCP body (${reason}); returning ${error.status}.`)
  } else log.error(error)
  if (res.headersSent) return
  const code = !isBodyError
    ? -32603
    : error.type === 'entity.parse.failed'
    ? -32700
    : -32000
  const message = isBodyError ? error.message : 'Internal server error'
  res
    .status(isBodyError ? error.status : 500)
    .json({ jsonrpc: '2.0', error: { code, message }, id: null })
}

// Add MCP POST endpoint. The handler is unauthenticated (it wraps already-public
// read-only tools), so rate-limit by client IP to prevent abuse / DoS. Limits
// are intentionally generous for legitimate MCP sessions while bounding cost.
app.post(
  '/v0/mcp',
  // CORS first so that 429 (and any other short-circuit) responses still
  // include Access-Control-Allow-Origin; otherwise browser-based MCP clients
  // see a CORS failure instead of the JSON-RPC rate-limit body + Retry-After.
  allowCorsUnrestricted,
  ipRateLimitMiddleware({
    maxCalls: 60,
    windowMs: MINUTE_MS,
    metricName: 'mcp/rate_limit',
  }),
  express.json({ limit: '256kb' }),
  handleMcpRequest,
  mcpErrorHandler
)

addOldRoutes(app)
