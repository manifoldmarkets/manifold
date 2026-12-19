// One client paged all of /v0/bets and /v0/txns from about 200 addresses.
// The API now refuses it by the product and version its User-Agent starts
// with. The middleware runs here inside a real express app.
import * as express from 'express'
import { readFileSync } from 'fs'
import { AddressInfo } from 'net'
import { Server } from 'http'
import { join } from 'path'

const inc = jest.fn()
jest.mock('shared/utils', () => ({
  metrics: { inc: (...args: unknown[]) => inc(...args) },
}))

import {
  BLOCKED_CLIENT_MESSAGE,
  isBlockedUserAgent,
  refuseBlockedClients,
} from 'api/helpers/blocked-clients'

describe('isBlockedUserAgent', () => {
  it.each([
    'ManifoldArchive/3',
    'ManifoldArchive/3 (public research)',
    'ManifoldArchive/3.1',
    'ManifoldArchive/3.0.2 (+https://example.com/bot)',
    'manifoldarchive/3 (public research)',
    '  ManifoldArchive/3 (public research)',
  ])('refuses %j', (userAgent) => {
    expect(isBlockedUserAgent(userAgent)).toBe(true)
  })

  it.each([
    undefined,
    '',
    'ManifoldArchive',
    'ManifoldArchive/2',
    'ManifoldArchive/4',
    // Version 30 is not version 3.
    'ManifoldArchive/30',
    'ManifoldArchive/31.2',
    // Only at the start, where a client states its own product.
    'Mozilla/5.0 (compatible; ManifoldArchive/3)',
    'NotManifoldArchive/3',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'python-requests/2.32.3',
    'node',
  ])('lets %j through', (userAgent) => {
    expect(isBlockedUserAgent(userAgent)).toBe(false)
  })
})

describe('refuseBlockedClients', () => {
  let server: Server
  let url: string

  beforeAll(async () => {
    const app = express()
    app.get('/healthz/ready', (_req, res) => {
      res.json({ ready: true })
    })
    app.use(refuseBlockedClients)
    app.get('/v0/bets', (_req, res) => {
      res.json({ bets: [] })
    })
    app.post('/v0/bet', (_req, res) => {
      res.json({ placed: true })
    })
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => inc.mockClear())

  const blocked = { 'user-agent': 'ManifoldArchive/3 (public research)' }

  it('answers the blocked client 403 with the reason and where the data is', async () => {
    const res = await fetch(`${url}/v0/bets`, { headers: blocked })
    expect(res.status).toBe(403)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ message: BLOCKED_CLIENT_MESSAGE })
    expect(BLOCKED_CLIENT_MESSAGE).toContain('docs.manifold.markets/data')
    expect(inc).toHaveBeenCalledTimes(1)
    expect(inc).toHaveBeenCalledWith('http/blocked_client_count')
  })

  it('refuses every method, not only reads', async () => {
    const res = await fetch(`${url}/v0/bet`, {
      method: 'POST',
      headers: blocked,
    })
    expect(res.status).toBe(403)
  })

  it('serves everyone else as before', async () => {
    const others: Record<string, string>[] = [
      { 'user-agent': 'python-requests/2.32.3' },
      { 'user-agent': 'ManifoldArchive/4' },
      {},
    ]
    for (const headers of others) {
      const res = await fetch(`${url}/v0/bets`, { headers })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ bets: [] })
    }
    expect(inc).not.toHaveBeenCalled()
  })

  it('leaves routes registered before it alone', async () => {
    const res = await fetch(`${url}/healthz/ready`, { headers: blocked })
    expect(res.status).toBe(200)
  })
})

// The API's app module starts too much to load here, so its source is read:
// the refusal has to sit after the health checks and before request logging
// and every route.
describe('where the API applies it', () => {
  const source = readFileSync(join(__dirname, '../../api/src/app.ts'), 'utf8')
  const at = (text: string) => {
    const index = source.indexOf(text)
    expect(index).toBeGreaterThan(-1)
    return index
  }

  it('after the health checks, before logging and the routes', () => {
    const refusal = at('app.use(refuseBlockedClients)')
    expect(source.indexOf('app.use(refuseBlockedClients)', refusal + 1)).toBe(
      -1
    )
    expect(at(`app.get('/healthz/live'`)).toBeLessThan(refusal)
    expect(at(`app.get('/healthz/ready'`)).toBeLessThan(refusal)
    expect(refusal).toBeLessThan(at('app.use(requestMonitoring)'))
    expect(refusal).toBeLessThan(at(`app.options('*'`))
    expect(refusal).toBeLessThan(at('typedEndpoint('))
  })
})
