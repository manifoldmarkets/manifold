jest.mock('dns', () => ({
  ...jest.requireActual('dns'),
  lookup: jest.fn(),
}))

import { fetchPublicPage, isPublicAddress } from 'api/helpers/fetch-public-page'
import { fetchLinkPreview } from 'common/link-preview'
import { lookup } from 'dns'
import { createServer, get, RequestListener, Server } from 'http'
import { AddressInfo } from 'net'
import { brotliCompressSync, deflateSync, gzipSync } from 'zlib'

const page =
  '<html><head><title>Rain in Oslo</title>' +
  '<meta property="og:description" content="It rained"></head></html>'

let server: Server
let requests = 0
const serve = async (listener: RequestListener) => {
  server = createServer((req, res) => {
    requests++
    listener(req, res)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return (server.address() as AddressInfo).port
}
// Every name points at this machine.
const pointNamesAt = (address: string) =>
  jest
    .mocked(lookup)
    .mockImplementation(((
      _name: string,
      options: { all?: boolean },
      callback: (...args: unknown[]) => void
    ) =>
      options.all
        ? callback(null, [{ address, family: 4 }])
        : callback(null, address, 4)) as unknown as typeof lookup)

beforeEach(() => {
  requests = 0
  pointNamesAt('127.0.0.1')
})
afterEach(
  () =>
    new Promise<void>((done) => {
      server?.closeAllConnections()
      if (server?.listening) server.close(() => done())
      else done()
    })
)

test.each([
  ['8.8.8.8', true],
  ['172.15.0.1', true],
  ['2606:4700::1111', true],
  ['0.0.0.0', false],
  ['10.1.2.3', false],
  ['100.64.0.1', false],
  ['127.0.0.1', false],
  ['169.254.169.254', false],
  ['172.16.0.1', false],
  ['192.168.1.1', false],
  ['255.255.255.255', false],
  ['::1', false],
  ['::ffff:127.0.0.1', false],
  ['::ffff:8.8.8.8', false],
  ['fd20:ce::254', false],
  ['fe80::1', false],
  ['2002:7f00:1::', false],
  ['not an address', false],
])('%s is public: %s', (address, expected) => {
  expect(isPublicAddress(address)).toBe(expected)
})

test.each([
  'http://127.0.0.1',
  'http://2130706433',
  'http://0x7f.1',
  'http://[::1]',
  'http://[::ffff:127.0.0.1]',
  'http://innocent.example',
])('%s never reaches a server on this machine', async (address) => {
  const port = await serve((_req, res) => res.end(page))
  await expect(fetchPublicPage(`${address}:${port}/`)).rejects.toThrow(
    'Not a public address'
  )
  expect(requests).toBe(0)
})

test('a name is refused if any of its addresses is ours', async () => {
  jest.mocked(lookup).mockImplementation(((
    _name: string,
    _options: unknown,
    callback: (...args: unknown[]) => void
  ) =>
    callback(null, [
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ])) as unknown as typeof lookup)
  await expect(fetchPublicPage('http://mixed.example/')).rejects.toThrow(
    'Not a public address'
  )
})

test('a connection that is already open is not reused', async () => {
  const port = await serve((_req, res) => res.end(page))
  const link = `http://localhost:${port}/`
  // The API itself calling a private service.
  await new Promise<void>((done, fail) =>
    get(link, (res) => res.resume().on('end', done)).on('error', fail)
  )
  await expect(fetchPublicPage(link)).rejects.toThrow('Not a public address')
  expect(requests).toBe(1)
})

test.each(['file:///etc/passwd', 'ftp://a.example/'])(
  '%s is not a web address',
  async (link) => {
    await expect(fetchPublicPage(link)).rejects.toThrow('Not a web address')
  }
)

const anywhere = () => true

test.each([
  ['plain', undefined, Buffer.from(page)],
  ['gzip', 'gzip', gzipSync(page)],
  ['gzip without its last bytes', 'gzip', gzipSync(page).subarray(0, -8)],
  ['deflate', 'deflate', deflateSync(page)],
  ['brotli', 'br', brotliCompressSync(page)],
])('a page becomes a preview: %s', async (_kind, encoding, body) => {
  const port = await serve((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (encoding) res.setHeader('content-encoding', encoding)
    res.end(body)
  })
  const url = `http://news.example:${port}/rain`
  const preview = await fetchLinkPreview(url, (link) =>
    fetchPublicPage(link, anywhere)
  )
  expect(preview).toMatchObject({
    url,
    title: 'Rain in Oslo',
    description: 'It rained',
  })
})

test('a redirect is not followed', async () => {
  const port = await serve((_req, res) => {
    res.writeHead(302, { location: 'http://10.0.0.1/' })
    res.end()
  })
  await expect(
    fetchPublicPage(`http://news.example:${port}/`, anywhere)
  ).rejects.toThrow('The page redirects')
  expect(requests).toBe(1)
})

test.each([
  ['a long page', false],
  ['a page that is long once unpacked', true],
])('%s is cut off', async (_kind, compressed) => {
  const long = Buffer.alloc(6 * 1024 * 1024, 'a')
  const port = await serve((_req, res) => {
    if (compressed) res.setHeader('content-encoding', 'gzip')
    res.on('error', () => {})
    res.end(compressed ? gzipSync(long) : long)
  })
  await expect(
    fetchPublicPage(`http://news.example:${port}/`, anywhere)
  ).rejects.toThrow('The page is too large')
})

test('a page that never answers is given up on', async () => {
  const port = await serve(() => {})
  await expect(
    fetchPublicPage(`http://news.example:${port}/`, anywhere)
  ).rejects.toThrow()
  expect(requests).toBe(1)
}, 10_000)

test('an answer that changes the protocol is given up on', async () => {
  const port = await serve((_req, res) => {
    res.socket?.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n'
    )
  })
  await expect(
    fetchPublicPage(`http://news.example:${port}/`, anywhere)
  ).rejects.toThrow()
}, 10_000)

test('a page that stops halfway is given up on', async () => {
  const port = await serve((_req, res) => {
    res.write('<html>')
  })
  await expect(
    fetchPublicPage(`http://news.example:${port}/`, anywhere)
  ).rejects.toThrow()
}, 10_000)

// These are names of things every object has.
test.each(['constructor', 'toString', '__proto__'])(
  'an unknown compression is read as it is: %s',
  async (encoding) => {
    const port = await serve((_req, res) => {
      res.setHeader('content-encoding', encoding)
      res.end(page)
    })
    const { data } = await fetchPublicPage(
      `http://news.example:${port}/`,
      anywhere
    )
    expect(data).toBe(page)
  }
)

test('broken compression is an error, not a crash', async () => {
  const port = await serve((_req, res) => {
    res.setHeader('content-encoding', 'gzip')
    res.end('not gzip')
  })
  await expect(
    fetchPublicPage(`http://news.example:${port}/`, anywhere)
  ).rejects.toThrow()
})
