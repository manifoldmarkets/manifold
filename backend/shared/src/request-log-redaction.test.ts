// What the API writes to its logs for HTTP requests and websocket messages,
// through the real handlers and logger.

const verifyIdToken = jest.fn()
jest.mock('firebase-admin', () => ({ auth: () => ({ verifyIdToken }) }))
jest.mock('shared/utils', () => ({
  LOCAL_ONLY: false,
  getUnbannedPrivateUserByKey: jest.fn(),
  log: jest.requireActual('shared/monitoring/log').log,
  metrics: { inc: jest.fn(), set: jest.fn() },
}))

import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { Request, Response } from 'express'
import { WebSocket } from 'ws'

import { parseCredentials } from 'api/helpers/endpoint'
import { requestMonitoring } from 'api/helpers/request-monitoring'
import { authenticateWebsocket } from 'api/helpers/websocket-auth'
import { ServerMessage, WS_ACK_CODES } from 'common/api/websockets'
import { listen } from './websockets/server'

const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const

// Everything written to the console, whichever level it went out on.
const captureConsole = () => {
  const lines: string[] = []
  for (const method of CONSOLE_METHODS) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
  }
  return lines
}

const request = (opts: {
  method?: string
  url: string
  host?: string
  headers?: Record<string, string>
}) => {
  const headers: Record<string, string> = {
    host: opts.host ?? 'api.manifold.markets',
    ...opts.headers,
  }
  return {
    method: opts.method ?? 'GET',
    url: opts.url,
    path: opts.url.split('?')[0],
    get: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request
}

const runMiddleware = (req: Request) => {
  const next = jest.fn()
  requestMonitoring(req, { on: jest.fn() } as unknown as Response, next)
  expect(next).toHaveBeenCalledTimes(1)
}

afterEach(() => {
  jest.restoreAllMocks()
  verifyIdToken.mockReset()
})

describe('request log line', () => {
  it('does not contain the Printful webhook token', () => {
    const lines = captureConsole()
    runMiddleware(
      request({
        method: 'POST',
        url: '/printfulwebhook?token=pf-webhook-secret',
      })
    )
    const out = lines.join('\n')
    expect(out).not.toContain('pf-webhook-secret')
    expect(out).toContain('POST /printfulwebhook?token=[REDACTED]')
  })

  it('does not contain an unsubscribe link signature', () => {
    const lines = captureConsole()
    runMiddleware(
      request({
        url: '/unsubscribe?id=user1&type=market_follows&sig=v1.MACMAC',
      })
    )
    const out = lines.join('\n')
    expect(out).not.toContain('v1.MACMAC')
    expect(out).toContain(
      'GET /unsubscribe?id=user1&type=market_follows&sig=[REDACTED]'
    )
  })

  it('is cleaned on the localhost branch too', () => {
    const lines = captureConsole()
    runMiddleware(
      request({ url: '/v0/me?apiKey=local-key', host: 'localhost:8088' })
    )
    const out = lines.join('\n')
    expect(out).not.toContain('local-key')
    expect(out).toContain('GET /v0/me?apiKey=[REDACTED]')
  })

  it('still shows ordinary query strings in full', () => {
    const lines = captureConsole()
    const url = '/v0/leaderboard?kind=profit&token=MANA&limit=20'
    runMiddleware(request({ url }))
    expect(lines.join('\n')).toContain(`GET ${url}`)
  })
})

describe('a bearer token that fails verification', () => {
  const token = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.c2lnbmF0dXJl'

  const parse = () =>
    parseCredentials(
      request({ url: '/v0/me', headers: { authorization: `Bearer ${token}` } })
    )

  it('logs the Firebase code and scheme', async () => {
    const lines = captureConsole()
    verifyIdToken.mockRejectedValue(
      Object.assign(
        new Error(
          'Firebase ID token has expired. Get a fresh ID token from your client app and try again (auth/id-token-expired).'
        ),
        { code: 'auth/id-token-expired' }
      )
    )

    await expect(parse()).rejects.toMatchObject({
      code: 500,
      message: 'Error validating token.',
    })

    expect(verifyIdToken).toHaveBeenCalledWith(token)
    const out = lines.join('\n')
    expect(out).not.toContain(token)
    // No part of it either: header, payload or signature.
    for (const part of token.split('.')) expect(out).not.toContain(part)
    expect(out).toContain('Error verifying Firebase JWT.')
    expect(out).toContain('auth/id-token-expired')
    expect(out).toContain('Bearer')
    expect(out).not.toContain('Firebase ID token has expired.')
  })

  it('omits the entire audience-mismatch message', async () => {
    const lines = captureConsole()
    verifyIdToken.mockRejectedValue(
      Object.assign(
        new Error(
          'Firebase ID token has incorrect "aud" (audience) claim. Expected "mantic-markets" but got "claim-from-the-token". Make sure the ID token comes from the same Firebase project.'
        ),
        { code: 'auth/argument-error' }
      )
    )

    await expect(parse()).rejects.toMatchObject({ code: 500 })

    const out = lines.join('\n')
    expect(out).not.toContain('claim-from-the-token')
    expect(out).toContain('auth/argument-error')
    expect(out).not.toContain('audience')
  })

  it.each(['private-code', 'auth/UPPERCASE', 'auth/' + 'a'.repeat(76)])(
    'logs only the constructor for a syntax error with code %s',
    async (code) => {
      const lines = captureConsole()
      verifyIdToken.mockRejectedValue(
        Object.assign(
          new SyntaxError('Unexpected token in "quoted-private-input"'),
          { code }
        )
      )
      await expect(parse()).rejects.toMatchObject({ code: 500 })
      const out = lines.join('\n')
      expect(out).toContain('unknown')
      expect(out).toContain('SyntaxError')
      expect(out).not.toContain('quoted-private-input')
      expect(out).not.toContain(code)
    }
  )

  it('copes with a rejection that is not an Error', async () => {
    const lines = captureConsole()
    verifyIdToken.mockRejectedValue(`bad token: ${token}`)

    await expect(parse()).rejects.toMatchObject({ code: 500 })

    const out = lines.join('\n')
    expect(out).not.toContain(token)
    expect(out).not.toContain('bad token')
    expect(out).toContain('unknown')
    expect(out).toContain('Error verifying Firebase JWT.')
  })
})

describe('websocket identify', () => {
  // Drive the server's message handler in memory, without opening a port.
  const sendFrame = async (frame: string) => {
    const redisUrl = process.env.REDIS_URL
    delete process.env.REDIS_URL
    const server = listen(createServer(), '/ws', authenticateWebsocket)
    const socket = new EventEmitter()
    try {
      const reply = await new Promise<string>((send) => {
        Object.assign(socket, { readyState: WebSocket.OPEN, send })
        server.emit('connection', socket)
        socket.emit('message', Buffer.from(frame))
      })
      return JSON.parse(reply) as ServerMessage<'ack'>
    } finally {
      socket.emit('close', 1000, Buffer.alloc(0))
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (redisUrl !== undefined) process.env.REDIS_URL = redisUrl
    }
  }

  it('logs the Firebase code without the token or the quoted claim', async () => {
    const lines = captureConsole()
    const token = 'private-header.private-payload.private-signature'
    verifyIdToken.mockRejectedValue(
      Object.assign(
        new Error('Incorrect audience claim. Got "private-ws-audience".'),
        { code: 'auth/argument-error' }
      )
    )

    const ack = await sendFrame(
      JSON.stringify({ type: 'identify', txid: 1, uid: 'alice', token })
    )
    expect(verifyIdToken).toHaveBeenCalledWith(token)
    expect(ack).toEqual({
      type: 'ack',
      txid: 1,
      success: false,
      error: 'Could not verify that token.',
      code: WS_ACK_CODES.unverified,
    })

    const out = lines.join('\n')
    expect(out).not.toContain('private-ws-audience')
    expect(out).not.toContain('Incorrect audience claim')
    for (const part of token.split('.')) expect(out).not.toContain(part)
    expect(out).toContain('Websocket identify refused.')
    expect(out).toContain('auth/argument-error')
  })

  it('keeps token fragments from malformed JSON out of the log', async () => {
    const lines = captureConsole()
    const ack = await sendFrame('{"type":"identify","txid":1,"token":eySECRET}')
    expect(ack).toEqual({
      type: 'ack',
      success: false,
      error: 'Message was not valid UTF-8 encoded JSON.',
    })
    expect(lines.join('\n')).not.toContain('eySECRET')
  })
})
