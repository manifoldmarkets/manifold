// A request body the API can't take is the caller's to fix, so the answer says
// what was wrong with it, and a browser is allowed to read that answer.
jest.mock('shared/utils', () => ({
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
  metrics: { inc: jest.fn(), push: jest.fn() },
}))
jest.mock('./routes', () => ({ handlers: { comment: jest.fn() } }))
jest.mock('./old-routes', () => ({ addOldRoutes: jest.fn() }))
jest.mock('./mcp', () => ({ handleMcpRequest: jest.fn() }))
jest.mock('./healthz', () => ({
  healthzLive: jest.fn(),
  healthzReady: jest.fn(),
}))
jest.mock('./validate-iap', () => ({ refuseRetiredIap: jest.fn() }))
jest.mock('./helpers/endpoint', () => ({
  typedEndpoint: () => (req: Request, res: Response) =>
    res.status(200).json(req.body),
}))
jest.mock('./helpers/rate-limit', () => ({
  ipRateLimitMiddleware: () => jest.fn(),
}))

import type { Request, Response } from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { log } from 'shared/utils'
import { apiErrorHandler, app } from './app'

let server: Server
let url: string

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v0/comment`
})
afterAll(() => new Promise((resolve) => server.close(resolve)))
beforeEach(() => jest.clearAllMocks())

const post = async (body: string, headers: Record<string, string> = {}) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  })
  return {
    status: res.status,
    allowed: res.headers.get('Access-Control-Allow-Origin'),
    body: await res.json(),
  }
}

describe('a request body the API refuses', () => {
  it('says when it is too large', async () => {
    const res = await post(JSON.stringify({ text: 'a'.repeat(150_000) }))
    expect(res).toEqual({
      status: 413,
      allowed: '*',
      body: { message: 'That is too long to send. The limit is 100 KB.' },
    })
  })

  it('says when it is not JSON', async () => {
    const res = await post('{"text": ')
    expect(res).toMatchObject({ status: 400, allowed: '*' })
    expect(res.body.message).toMatch(/^The request body is not valid JSON: /)
  })

  it('says when its encoding is unknown', async () => {
    const res = await post('{}', { 'Content-Encoding': 'zip' })
    expect(res).toMatchObject({ status: 415, allowed: '*' })
    expect(res.body.message).toBe('unsupported content encoding "zip"')
  })

  it('is not logged as a server error', async () => {
    await post('{"text": ')
    expect(log.error).not.toHaveBeenCalled()
  })
})

it('a good body still reaches the endpoint', async () => {
  const res = await post('{"text":"hi"}')
  expect(res).toEqual({ status: 200, allowed: '*', body: { text: 'hi' } })
})

// Errors from other services can carry a type and a status too.
it('other errors keep their details to the log', () => {
  const res = { status: jest.fn(), json: jest.fn(), headersSent: false }
  res.status.mockReturnValue(res)
  const error = Object.assign(new Error('key abc is invalid'), {
    status: 400,
    type: 'invalid_request_error',
  })
  apiErrorHandler(error, {} as Request, res as unknown as Response, jest.fn())
  expect(res.status).toHaveBeenCalledWith(500)
  expect(res.json.mock.calls[0][0].message).not.toContain('abc')
})
