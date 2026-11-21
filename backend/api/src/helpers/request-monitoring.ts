import { RequestHandler } from 'express'
import { hrtime } from 'node:process'
import { randomString } from 'common/util/random'
import { withMonitoringContext } from 'shared/monitoring/context'
import { log } from 'shared/monitoring/log'
import { metrics } from 'shared/monitoring/metrics'
import { redactUrl } from 'shared/monitoring/redact'

const ignoredEndpoints = [
  '/internal-perp-broadcast',
  '/get-channel-messages',
  '/v0/user/by-id/',
  '/get-channel-memberships',
  '/v0/get-mod-reports',
  '/get-channel-seen-time',
]

export const requestMonitoring: RequestHandler = (req, res, next) => {
  const traceContext = req.get('X-Cloud-Trace-Context')
  const traceId = traceContext ? traceContext.split('/')[0] : randomString(12)
  const { method, path: endpoint } = req
  // Webhook tokens and signed-link signatures arrive in the query string.
  // They must not be written to the request log with the rest of the URL.
  const url = redactUrl(req.url)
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
