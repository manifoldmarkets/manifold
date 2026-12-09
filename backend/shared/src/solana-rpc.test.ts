import { getMultipleAccounts } from './solana-rpc'
import { log } from './utils'

jest.mock('./utils', () => ({ log: jest.fn() }))

const previous = process.env.SOLANA_RPC_URLS

afterEach(() => {
  if (previous === undefined) delete process.env.SOLANA_RPC_URLS
  else process.env.SOLANA_RPC_URLS = previous
  jest.restoreAllMocks()
  jest.clearAllMocks()
})

it('keeps a keyed invalid URL out of the failure log and aggregate error', async () => {
  const key = 'private-provider-key'
  process.env.SOLANA_RPC_URLS = `rpc.example/path?key=${key}`
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    // Request parses the input without sending it.
    new Request(String(url))
    return new Response(null, { status: 502, statusText: key })
  })
  const result = getMultipleAccounts(['address'], 1000)
  await expect(result).rejects.toThrow(
    '<invalid url>: invalid url; api.mainnet-beta.solana.com: http 502'
  )
  await expect(result).rejects.not.toThrow(key)
  const lines = jest.mocked(log).mock.calls.flat().join('\n')
  expect(lines).toContain('invalid url')
  expect(lines).toContain('http 502')
  expect(lines).not.toContain(key)
})

it.each([
  [-32005, 'rpc error -32005'],
  ['private-provider-key', 'rpc error'],
])('reports only a numeric RPC error code (%s)', async (code, category) => {
  delete process.env.SOLANA_RPC_URLS
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      error: { code, message: 'private-provider-key' },
    })
  )
  await expect(getMultipleAccounts(['address'], 1000)).rejects.toThrow(
    new Error(
      `getMultipleAccounts failed on every endpoint: api.mainnet-beta.solana.com: ${category}`
    )
  )
  expect(jest.mocked(log).mock.calls.flat().join('\n')).not.toContain(
    'private-provider-key'
  )
})
