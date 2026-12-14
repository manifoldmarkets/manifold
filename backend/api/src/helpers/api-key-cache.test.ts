import { hashApiKey } from 'shared/api-keys'
import { API_KEY_CACHE_TTL_MS, createApiKeyCache } from './api-key-cache'

const KEY_A = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const KEY_B = '16fd2706-8baf-433b-82eb-8c7fada847da'
const KEY_C = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'

const setup = (options: { maxEntries?: number } = {}) => {
  let clock = 1_000_000
  const accounts: Record<string, string | null> = {
    [KEY_A]: 'a',
    [KEY_B]: 'b',
    [KEY_C]: 'c',
  }
  const lookup = jest.fn(async (key: string) => accounts[key] ?? null)
  const cache = createApiKeyCache(lookup, { ...options, now: () => clock })
  return {
    cache,
    lookup,
    accounts,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

// A database read that finishes only when the test says so.
const deferred = () => {
  let resolve: (userId: string | null) => void = () => undefined
  const promise = new Promise<string | null>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

it('reads the database once per key, then answers from memory for a minute', async () => {
  const { cache, lookup, advance } = setup()
  expect(await cache.get(KEY_A)).toBe('a')
  advance(API_KEY_CACHE_TTL_MS - 1)
  expect(await cache.get(KEY_A)).toBe('a')
  expect(lookup).toHaveBeenCalledTimes(1)
})

it('reads the database again once the minute is up', async () => {
  const { cache, lookup, accounts, advance } = setup()
  await cache.get(KEY_A)
  // The key was replaced or deleted in the meantime.
  accounts[KEY_A] = null
  advance(API_KEY_CACHE_TTL_MS)
  expect(await cache.get(KEY_A)).toBe(null)
  expect(lookup).toHaveBeenCalledTimes(2)
  expect(cache.size()).toBe(0)
})

it('counts the minute from the start of a slow read', async () => {
  const { cache, lookup, advance } = setup()
  const read = deferred()
  lookup.mockReturnValueOnce(read.promise)
  const first = cache.get(KEY_A)
  advance(20_000)
  read.resolve('a')
  expect(await first).toBe('a')
  // Just under a minute after the read began: still remembered.
  advance(API_KEY_CACHE_TTL_MS - 20_000 - 1)
  expect(await cache.get(KEY_A)).toBe('a')
  expect(lookup).toHaveBeenCalledTimes(1)
  // A minute after the read began, not after it ended: read again.
  advance(1)
  await cache.get(KEY_A)
  expect(lookup).toHaveBeenCalledTimes(2)
})

it("doesn't remember a read that took a minute or more", async () => {
  const { cache, lookup, advance } = setup()
  const read = deferred()
  lookup.mockReturnValueOnce(read.promise)
  const first = cache.get(KEY_A)
  advance(API_KEY_CACHE_TTL_MS)
  read.resolve('a')
  expect(await first).toBe('a')
  expect(cache.size()).toBe(0)
  await cache.get(KEY_A)
  expect(lookup).toHaveBeenCalledTimes(2)
})

it("doesn't remember unknown keys, so a new key works at once", async () => {
  const { cache, lookup, accounts } = setup()
  const key = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d'
  expect(await cache.get(key)).toBe(null)
  accounts[key] = 'new'
  expect(await cache.get(key)).toBe('new')
  expect(lookup).toHaveBeenCalledTimes(2)
})

it("doesn't remember a failed read", async () => {
  const { cache, lookup } = setup()
  lookup.mockRejectedValueOnce(new Error('database unavailable'))
  await expect(cache.get(KEY_A)).rejects.toThrow('database unavailable')
  expect(await cache.get(KEY_A)).toBe('a')
  expect(lookup).toHaveBeenCalledTimes(2)
})

it('keeps each key with its own account', async () => {
  const { cache, lookup } = setup()
  expect(await cache.get(KEY_A)).toBe('a')
  expect(await cache.get(KEY_B)).toBe('b')
  expect(await cache.get(KEY_A)).toBe('a')
  expect(lookup).toHaveBeenCalledTimes(2)
})

it('drops the oldest key when full', async () => {
  const { cache, lookup } = setup({ maxEntries: 1 })
  await cache.get(KEY_A)
  await cache.get(KEY_B)
  expect(cache.size()).toBe(1)
  await cache.get(KEY_B)
  expect(lookup).toHaveBeenCalledTimes(2)
  await cache.get(KEY_A)
  expect(lookup).toHaveBeenCalledTimes(3)
})

it('when full, drops a key whose minute is up before a live one', async () => {
  const { cache, lookup, advance } = setup({ maxEntries: 2 })
  const slowRead = deferred()
  lookup.mockReturnValueOnce(slowRead.promise)
  // KEY_A's read starts at 0 s and ends at 30 s; KEY_B's runs at 20 s.
  // KEY_A goes in last but its minute ends first.
  const a = cache.get(KEY_A)
  advance(20_000)
  await cache.get(KEY_B)
  advance(10_000)
  slowRead.resolve('a')
  await a
  expect(cache.size()).toBe(2)
  // At 60 s KEY_A's minute is up; KEY_B's runs to 80 s.
  advance(30_000)
  await cache.get(KEY_C)
  expect(lookup).toHaveBeenCalledTimes(3)
  await cache.get(KEY_B)
  expect(lookup).toHaveBeenCalledTimes(3)
})

it('drops nothing else when two requests for one key read at once', async () => {
  const { cache, lookup } = setup({ maxEntries: 2 })
  await cache.get(KEY_A)
  const reads = [deferred(), deferred()]
  lookup
    .mockReturnValueOnce(reads[0].promise)
    .mockReturnValueOnce(reads[1].promise)
  const both = [cache.get(KEY_B), cache.get(KEY_B)]
  reads[0].resolve('b')
  reads[1].resolve('b')
  expect(await Promise.all(both)).toEqual(['b', 'b'])
  expect(cache.size()).toBe(2)
  // KEY_A is still remembered.
  await cache.get(KEY_A)
  expect(lookup).toHaveBeenCalledTimes(3)
  // And a third key still makes room by dropping the oldest.
  await cache.get(KEY_C)
  expect(cache.size()).toBe(2)
})

it('keeps the later minute when an earlier read finishes last', async () => {
  const { cache, lookup, advance } = setup()
  const reads = [deferred(), deferred()]
  lookup
    .mockReturnValueOnce(reads[0].promise)
    .mockReturnValueOnce(reads[1].promise)
  // Reads start at 0 s and 20 s; the second finishes first.
  const first = cache.get(KEY_A)
  advance(20_000)
  const second = cache.get(KEY_A)
  advance(5_000)
  reads[1].resolve('a')
  expect(await second).toBe('a')
  advance(5_000)
  reads[0].resolve('a')
  expect(await first).toBe('a')
  // At 60 s the entry from the 20 s read is still good until 80 s.
  advance(API_KEY_CACHE_TTL_MS - 30_000)
  expect(await cache.get(KEY_A)).toBe('a')
  expect(lookup).toHaveBeenCalledTimes(2)
  advance(20_000)
  await cache.get(KEY_A)
  expect(lookup).toHaveBeenCalledTimes(3)
})

it('passes the key to the database read but keeps only its hash', async () => {
  const { cache, lookup } = setup()
  await cache.get(KEY_A)
  expect(lookup).toHaveBeenCalledWith(KEY_A)
  expect(cache.storedHashes()).toEqual([hashApiKey(KEY_A)])
  expect(cache.storedHashes().join()).not.toContain(KEY_A)
})

it('refuses a lifetime or size that would break it', () => {
  const lookup = jest.fn()
  expect(() => createApiKeyCache(lookup, { ttlMs: 0 })).toThrow()
  expect(() => createApiKeyCache(lookup, { ttlMs: NaN })).toThrow()
  expect(() => createApiKeyCache(lookup, { maxEntries: 0 })).toThrow()
  expect(() => createApiKeyCache(lookup, { maxEntries: 1.5 })).toThrow()
})
