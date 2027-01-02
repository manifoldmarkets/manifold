// Each request is logged with its URL, and some URLs hold a signature, a
// token, an email address or a phone number.
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), { info: jest.fn(), error: jest.fn() }),
  metrics: { inc: jest.fn(), push: jest.fn() },
}))
jest.mock('./routes', () => ({ handlers: {} }))
jest.mock('./old-routes', () => ({ addOldRoutes: jest.fn() }))
jest.mock('./mcp', () => ({ handleMcpRequest: jest.fn() }))
jest.mock('./healthz', () => ({
  healthzLive: jest.fn(),
  healthzReady: jest.fn(),
}))
jest.mock('./validate-iap', () => ({ refuseRetiredIap: jest.fn() }))
jest.mock('./helpers/endpoint', () => ({ typedEndpoint: jest.fn() }))
jest.mock('./helpers/rate-limit', () => ({
  ipRateLimitMiddleware: () => jest.fn(),
}))

import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { log } from 'shared/utils'
import { app } from './app'

let server: Server

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
})
afterAll(() => new Promise((resolve) => server.close(resolve)))
beforeEach(() => jest.clearAllMocks())

it.each([
  [
    '/unsubscribe?id=user1&type=new_follow&sig=abc123',
    '/unsubscribe?id=user1&type=new_follow&sig=<redacted>',
  ],
  ['/printfulwebhook?token=abc123', '/printfulwebhook?token=<redacted>'],
  [
    '/v0/admin-search-users-by-email?email=ada%40example.com&limit=5',
    '/v0/admin-search-users-by-email?email=<redacted>&limit=5',
  ],
  [
    '/v0/request-otp?phoneNumber=%2B15555550100',
    '/v0/request-otp?phoneNumber=<redacted>',
  ],
  ['/v0/me?apiKey=abc123', '/v0/me?apiKey=<redacted>'],
  ['/v0/bets?username=ada&limit=5', '/v0/bets?username=ada&limit=5'],
])('logs %s as %s', async (path, shown) => {
  const { port } = server.address() as AddressInfo
  await fetch(`http://127.0.0.1:${port}${path}`)
  expect(log).toHaveBeenCalledTimes(1)
  // The port the process runs on comes last.
  expect(log).toHaveBeenCalledWith(`GET ${shown} ${process.env.PORT}`)
})
