// Routes with a public cache policy add Cache-Control before the handler runs,
// so an error response would carry it too. A 401 or 403 depends on the
// caller's credentials, so it must never be cached for everyone else.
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
jest.mock('./validate-iap', () => ({ refuseRetiredIap: jest.fn() }))
jest.mock('./healthz', () => ({
  healthzLive: jest.fn(),
  healthzReady: jest.fn(),
}))
jest.mock('./helpers/endpoint', () => ({ typedEndpoint: jest.fn() }))
jest.mock('./helpers/rate-limit', () => ({
  ipRateLimitMiddleware: () => jest.fn(),
}))

import type { Request, Response } from 'express'
import { API } from 'common/api/schema'
import { APIError } from 'common/api/utils'
import { apiErrorHandler, cacheController } from './app'

describe('cacheController', () => {
  const header = (
    route: Parameters<typeof cacheController>[0],
    authorization?: string
  ) => {
    const req = { headers: { authorization } } as Request
    const appendHeader = jest.fn()
    const res = { appendHeader } as unknown as Response
    const next = jest.fn()
    cacheController(route)(req, res, next)
    expect(next).toHaveBeenCalledTimes(1)
    return appendHeader
  }

  it.each(['Bearer token', undefined])(
    'keeps an auth-required route private with Authorization %s',
    (authorization) => {
      expect(
        header(API['get-daily-changed-metrics-and-contracts'], authorization)
      ).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=900, stale-while-revalidate=90'
      )
    }
  )

  it('keeps anonymous reads public on a route with optional auth', () => {
    const route = API['get-posts']
    expect(header(route)).toHaveBeenCalledWith('Cache-Control', route.cache)
  })

  it.each(['Bearer token', 'Key token', ''])(
    'makes a public policy private whenever Authorization is present (%s)',
    (authorization) => {
      expect(header(API['get-posts'], authorization)).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=5, stale-while-revalidate=10'
      )
    }
  )

  it('leaves a restrictive policy alone', () => {
    expect(
      header({ authed: true, cache: 'private, no-store' })
    ).toHaveBeenCalledWith('Cache-Control', 'private, no-store')
  })

  it('adds no header without a policy', () => {
    expect(header({ authed: true }, 'Bearer token')).not.toHaveBeenCalled()
  })
})

const fakeResponse = () => {
  const res = {
    headersSent: false,
    set: jest.fn(),
    status: jest.fn(),
    json: jest.fn(),
  }
  res.status.mockReturnValue(res)
  return res
}

const handle = (error: unknown) => {
  const res = fakeResponse()
  apiErrorHandler(error, {} as Request, res as unknown as Response, jest.fn())
  return res
}

describe('apiErrorHandler cache headers', () => {
  it.each([401, 403] as const)('marks a %i as no-store', (code) => {
    const res = handle(new APIError(code, 'refused'))
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store')
    expect(res.status).toHaveBeenCalledWith(code)
  })

  it.each([400, 404] as const)('leaves a %i alone', (code) => {
    const res = handle(new APIError(code, 'nope'))
    expect(res.set).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(code)
  })
})
