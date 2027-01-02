import { RequestHandler } from 'express'
import { metrics } from 'shared/utils'

// Clients refused by the product and version at the start of their
// User-Agent header. A client can send any header it likes, so this tells
// its operator to stop; it does not hold back one who won't.
//
// ManifoldArchive/3 paged all of /v0/bets and /v0/txns by time window from
// about 200 addresses, around 11 requests a second: about a tenth of the
// database's statement time on 17 Dec 2026. A limit per address misses it,
// and the API rules already forbid spreading requests across addresses.
const BLOCKED_USER_AGENTS: readonly RegExp[] = [/^ManifoldArchive\/3(?![0-9])/i]

export const BLOCKED_CLIENT_MESSAGE =
  'This client is blocked: it was reading the whole API from many addresses, ' +
  'which slowed the site for everyone else. Bulk data is at ' +
  'https://docs.manifold.markets/data, or write to data@manifold.markets.'

export const isBlockedUserAgent = (userAgent: string | undefined) => {
  if (!userAgent) return false
  const trimmed = userAgent.trim()
  return BLOCKED_USER_AGENTS.some((pattern) => pattern.test(trimmed))
}

export const refuseBlockedClients: RequestHandler = (req, res, next) => {
  if (!isBlockedUserAgent(req.get('user-agent'))) {
    next()
    return
  }
  metrics.inc('http/blocked_client_count')
  // The refusal depends on a header that caches don't key on.
  res.set('Cache-Control', 'no-store')
  res.status(403).json({ message: BLOCKED_CLIENT_MESSAGE })
}
