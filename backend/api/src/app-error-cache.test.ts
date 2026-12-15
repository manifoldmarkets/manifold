// Routes with a public cache policy add Cache-Control before the handler runs,
// so an error response would carry it too. A 401 or 403 depends on the
// caller's credentials, so it must never be cached for everyone else.
let mockLocalOnly = false
jest.mock('shared/utils', () => ({
  get LOCAL_ONLY() {
    return mockLocalOnly
  },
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
  afterEach(() => {
    mockLocalOnly = false
  })

  const header = (
    route: Parameters<typeof cacheController>[0],
    authorization?: string,
    localUser?: string
  ) => {
    const headers: Request['headers'] = {
      authorization,
      'x-local-user': localUser,
    }
    const req = { headers } as Request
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

  it('treats X-Local-User as signed in only in local mode', () => {
    const route = API['get-posts']
    mockLocalOnly = true
    expect(header(route, undefined, 'alice')).toHaveBeenCalledWith(
      'Cache-Control',
      'private, max-age=5, stale-while-revalidate=10'
    )
    expect(header(route)).toHaveBeenCalledWith('Cache-Control', route.cache)
  })

  it('ignores X-Local-User in deployed mode', () => {
    const route = API['get-posts']
    expect(header(route, undefined, 'alice')).toHaveBeenCalledWith(
      'Cache-Control',
      route.cache
    )
  })

  it('adds private to signed-in link previews and keeps both lifetimes', () => {
    const route = API['fetch-link-preview']
    expect(header(route, 'Bearer token')).toHaveBeenCalledWith(
      'Cache-Control',
      'private, max-age=86400, stale-while-revalidate=86400'
    )
    expect(header(route)).toHaveBeenCalledWith('Cache-Control', route.cache)
  })

  it('also covers a positive shared cache lifetime', () => {
    const cache = 'max-age=0, s-maxage=60'
    expect(header({ authed: true, cache })).toHaveBeenCalledWith(
      'Cache-Control',
      'private, max-age=0, s-maxage=60'
    )
  })

  it.each([
    'private, no-store',
    'private, max-age=60',
    'no-store',
    'no-cache',
    'no-cache, max-age=60',
    'no-store, max-age=60',
    'public, no-cache',
    'max-age=0',
  ])('leaves %s alone', (cache) => {
    expect(header({ authed: true, cache })).toHaveBeenCalledWith(
      'Cache-Control',
      cache
    )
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
