// Routes with a public cache policy add Cache-Control before the handler runs,
// so an error response would carry it too. A 401 or 403 depends on the
// caller's credentials, so it must never be cached for everyone else.
// A server error is about one moment: bet-points allows a day of caching, and on
// 30 Dec 2026 one query that timed out was served from the CDN to every later
// page build, so the market's page was a 500 until it was fixed. It is still
// cached for a minute, or every visitor would run the slow query again.
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
  metrics: { inc: jest.fn(), push: jest.fn() },
}))
jest.mock('./routes', () => ({ handlers: {} }))
jest.mock('./old-routes', () => ({ addOldRoutes: jest.fn() }))
jest.mock('./mcp', () => ({ handleMcpRequest: jest.fn() }))
jest.mock('./healthz', () => ({
  healthzLive: jest.fn(),
  healthzReady: jest.fn(),
}))
jest.mock('./helpers/endpoint', () => ({ typedEndpoint: jest.fn() }))
jest.mock('./helpers/rate-limit', () => ({
  ipRateLimitMiddleware: () => jest.fn(),
}))

import type { Request, Response } from 'express'
import { APIError } from 'common/api/utils'
import { apiErrorHandler } from './app'

const BET_POINTS_POLICY = 'public, max-age=86400, stale-while-revalidate=3600'

const fakeResponse = (policy?: string) => {
  const res = {
    headersSent: false,
    getHeader: jest.fn(() => policy),
    set: jest.fn(),
    status: jest.fn(),
    json: jest.fn(),
  }
  res.status.mockReturnValue(res)
  return res
}

const handle = (error: unknown, policy?: string) => {
  const res = fakeResponse(policy)
  apiErrorHandler(error, {} as Request, res as unknown as Response, jest.fn())
  return res
}

describe('apiErrorHandler cache headers', () => {
  it.each([401, 403, 429] as const)('marks a %i as no-store', (code) => {
    const res = handle(new APIError(code, 'refused'), BET_POINTS_POLICY)
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store')
    expect(res.status).toHaveBeenCalledWith(code)
  })

  it('keeps a query that timed out for a minute, not for a day', () => {
    const timeout = Object.assign(
      new Error('canceling statement due to statement timeout'),
      { code: '57014' }
    )
    const res = handle(timeout, BET_POINTS_POLICY)
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'public, max-age=60')
    expect(res.status).toHaveBeenCalledWith(500)
  })

  it.each([500, 503] as const)('keeps a %i for a minute at most', (code) => {
    const res = handle(new APIError(code, 'failed'), BET_POINTS_POLICY)
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'public, max-age=60')
    expect(res.status).toHaveBeenCalledWith(code)
  })

  it('keeps an error no longer than the route keeps an answer', () => {
    const res = handle(
      new Error('failed'),
      'public, max-age=5, stale-while-revalidate=10'
    )
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'public, max-age=5')
  })

  it.each([undefined, 'no-store', 'private, max-age=900', 'no-cache'])(
    'does not keep an error of a route with the policy %s',
    (policy) => {
      const res = handle(new Error('failed'), policy)
      expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store')
    }
  )

  it('marks a transaction conflict as no-store', () => {
    const res = handle(
      Object.assign(new Error('could not serialize access'), { code: '40001' }),
      BET_POINTS_POLICY
    )
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store')
    expect(res.status).toHaveBeenCalledWith(503)
  })

  it.each([400, 404] as const)('leaves a %i alone', (code) => {
    const res = handle(new APIError(code, 'nope'), BET_POINTS_POLICY)
    expect(res.set).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(code)
  })
})
