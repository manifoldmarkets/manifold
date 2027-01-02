import { lookup, LookupAddress, LookupOptions } from 'dns'
import { get as httpGet } from 'http'
import { get as httpsGet } from 'https'
import { BlockList, isIP, LookupFunction } from 'net'
import {
  constants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
} from 'zlib'

const TIMEOUT_MS = 3000
const MAX_BYTES = 5 * 1024 * 1024

// Addresses that only mean something on our own network or machine.
// See the IANA special-purpose address registries.
const notPublic = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  notPublic.addSubnet(net, prefix, 'ipv4')

// Public IPv6 addresses all start with 2 or 3 today. These are the exceptions:
// documentation, and tunnels that carry an IPv4 address inside.
const publicV6 = new BlockList()
publicV6.addSubnet('2000::', 3, 'ipv6')
const notPublicV6 = new BlockList()
notPublicV6.addSubnet('2001::', 32, 'ipv6')
notPublicV6.addSubnet('2001:db8::', 32, 'ipv6')
notPublicV6.addSubnet('2002::', 16, 'ipv6')

export const isPublicAddress = (address: string) => {
  const family = isIP(address)
  if (family === 4) return !notPublic.check(address, 'ipv4')
  if (family === 6)
    return (
      publicV6.check(address, 'ipv6') && !notPublicV6.check(address, 'ipv6')
    )
  return false
}

// Accept a page that ends early, as the preview library did.
const flush = { finishFlush: constants.Z_SYNC_FLUSH }
const unpackers = new Map<string, () => NodeJS.ReadWriteStream>([
  ['gzip', () => createGunzip(flush)],
  ['x-gzip', () => createGunzip(flush)],
  ['deflate', () => createInflate(flush)],
  ['br', () => createBrotliDecompress()],
])

const notPublicError = () => new Error('Not a public address')

/**
 * Fetches a page at an address that someone else chose. It only connects to
 * public addresses. The check is made on the address being connected to, so a
 * name that points at our own network is refused too. It doesn't follow
 * redirects.
 */
export const fetchPublicPage = async (
  link: string,
  // Tests serve their pages from this machine.
  isAllowed: (address: string) => boolean = isPublicAddress
) => {
  const url = new URL(link)
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('Not a web address')

  // A literal address is connected to without a lookup.
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !isAllowed(host)) throw notPublicError()

  const checkedLookup = (
    hostname: string,
    options: LookupOptions,
    callback: (
      error: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number
    ) => void
  ) =>
    lookup(hostname, options, (error, address, family) => {
      const found =
        typeof address === 'string' ? [address] : address?.map((a) => a.address)
      const refused = !error && !found.every(isAllowed)
      callback(refused ? notPublicError() : error, address, family)
    })

  return await new Promise<{
    url: string
    headers: Record<string, string>
    data: string
  }>((resolve, reject) => {
    // Not every answer ends the request when it times out, so reject here too.
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    signal.addEventListener('abort', () => reject(signal.reason))

    const get = url.protocol === 'https:' ? httpsGet : httpGet
    const request = get(
      url,
      {
        // Node also asks for all the addresses at once; its types don't say so.
        lookup: checkedLookup as LookupFunction,
        // The shared agent may reuse a connection that was never checked.
        agent: false,
        signal,
        headers: {
          accept: '*/*',
          'accept-encoding': 'gzip',
          // What the preview library sent, so that sites answer as before.
          'user-agent':
            'node-fetch/1.0 (+https://github.com/bitinn/node-fetch)',
        },
      },
      async (response) => {
        try {
          const { statusCode = 0, headers } = response
          if (statusCode >= 300 && statusCode < 400)
            throw new Error('The page redirects')

          const unpack = unpackers.get(headers['content-encoding'] ?? '')
          const body = unpack
            ? response.on('error', reject).pipe(unpack())
            : response
          const chunks: Buffer[] = []
          let size = 0
          for await (const chunk of body) {
            size += chunk.length
            if (size > MAX_BYTES) throw new Error('The page is too large')
            chunks.push(chunk as Buffer)
          }
          resolve({
            url: link,
            headers: { 'content-type': headers['content-type'] ?? '' },
            data: Buffer.concat(chunks).toString('utf8'),
          })
        } catch (error) {
          request.destroy()
          reject(error)
        }
      }
    )
    request.on('error', reject)
  })
}
