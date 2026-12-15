import { API, type APIPath } from 'common/api/schema'
import { APIError, pathWithPrefix } from 'common/api/utils'
import { assertUnreachable } from 'common/util/types'
import * as compression from 'compression'
import * as cors from 'cors'
import * as express from 'express'
import { ErrorRequestHandler, RequestHandler } from 'express'
import { log } from 'shared/utils'
import { typedEndpoint } from './helpers/endpoint'
import { ipRateLimitMiddleware } from './helpers/rate-limit'
import { requestMonitoring } from './helpers/request-monitoring'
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

function cacheController(policy?: string): RequestHandler {
  return (_req, res, next) => {
    if (policy) res.appendHeader('Cache-Control', policy)
    next()
  }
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

export const apiErrorHandler: ErrorRequestHandler = (
  error,
  _req,
  res,
  _next
) => {
  if (error instanceof APIError) {
    log.info(error)
    if (!res.headersSent) {
      // A 401 or 403 depends on the caller's credentials, which the route's
      // public cache policy doesn't key on. Never let a cache keep one.
      if (error.code === 401 || error.code === 403) {
        res.set('Cache-Control', 'no-store')
      }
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
  const cache = cacheController((api as any).cache)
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
  handleMcpRequest
)

addOldRoutes(app)
