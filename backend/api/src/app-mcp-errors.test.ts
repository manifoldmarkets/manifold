// MCP clients read JSON-RPC, so a request the endpoint can't take gets that and
// never Express's own page, which can hold a stack trace.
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
  ipRateLimitMiddleware: () => (_req: Request, _res: Response, next: Next) =>
    next(),
}))

import type { NextFunction as Next, Request, Response } from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { log } from 'shared/utils'
import { app } from './app'
import { handleMcpRequest } from './mcp'

let server: Server
beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
})
afterAll(() => new Promise((resolve) => server.close(resolve)))
beforeEach(() => jest.clearAllMocks())

const post = async (body: string, headers: Record<string, string> = {}) => {
  const { port } = server.address() as AddressInfo
  const res = await fetch(`http://127.0.0.1:${port}/v0/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  })
  return {
    status: res.status,
    type: res.headers.get('Content-Type'),
    allowed: res.headers.get('Access-Control-Allow-Origin'),
    text: await res.text(),
  }
}

it.each([
  ['is not JSON', '{"jsonrpc": ', {}, 400, -32700],
  ['is too large', JSON.stringify('a'.repeat(300_000)), {}, 413, -32000],
  [
    'is in an unknown encoding',
    '{}',
    { 'Content-Encoding': 'zip' },
    415,
    -32000,
  ],
  ['is corrupt gzip', 'not gzip', { 'Content-Encoding': 'gzip' }, 400, -32000],
  [
    'is corrupt deflate',
    'not deflate',
    { 'Content-Encoding': 'deflate' },
    400,
    -32000,
  ],
])(
  'answers a body that %s in JSON-RPC',
  async (_name, body, headers, status, code) => {
    const res = await post(body, headers as Record<string, string>)
    expect(res).toMatchObject({ status, allowed: '*' })
    expect(res.type).toMatch(/^application\/json/)
    expect(JSON.parse(res.text)).toEqual({
      jsonrpc: '2.0',
      error: { code, message: expect.any(String) },
      id: null,
    })
    expect(res.text).not.toMatch(/node_modules|\.ts:|\.js:/)
    expect(handleMcpRequest).not.toHaveBeenCalled()
    // The caller's mistake, not ours.
    expect(log.error).not.toHaveBeenCalled()
    expect(log.info).toHaveBeenLastCalledWith(
      expect.stringMatching(
        new RegExp(`^Refused MCP body \\([\\w. ]+\\); returning ${status}\\.$`)
      )
    )
  }
)

it('says nothing about an error of our own, and logs it', async () => {
  const error = new Error('password authentication failed for user')
  jest.mocked(handleMcpRequest).mockImplementation(() => {
    throw error
  })
  const res = await post('{}')
  expect(res.status).toBe(500)
  expect(JSON.parse(res.text)).toEqual({
    jsonrpc: '2.0',
    error: { code: -32603, message: 'Internal server error' },
    id: null,
  })
  expect(log.error).toHaveBeenCalledWith(error)
})

it('a good body still reaches the endpoint', async () => {
  jest.mocked(handleMcpRequest).mockImplementation(async (req, res) => {
    res.json(req.body)
  })
  const res = await post('{"jsonrpc":"2.0"}')
  expect(res).toMatchObject({ status: 200, text: '{"jsonrpc":"2.0"}' })
})
