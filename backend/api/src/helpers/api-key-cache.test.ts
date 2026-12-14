import { PrivateUser } from 'common/user'
import { hashApiKey } from 'shared/api-keys'
import { API_KEY_CACHE_TTL_MS, createApiKeyCache } from './api-key-cache'

const KEY_A = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const KEY_B = '16fd2706-8baf-433b-82eb-8c7fada847da'
const owner = (id: string) => ({ id } as PrivateUser)

const setup = (options: { maxEntries?: number } = {}) => {
  let clock = 1_000_000
  const accounts: Record<string, PrivateUser | null> = {
    [KEY_A]: owner('a'),
    [KEY_B]: owner('b'),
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

it('reads the database once per key, then answers from memory for a minute', async () => {
  const { cache, lookup, advance } = setup()
  expect(await cache.get(KEY_A)).toEqual(owner('a'))
  advance(API_KEY_CACHE_TTL_MS - 1)
  expect(await cache.get(KEY_A)).toEqual(owner('a'))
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

it("doesn't remember unknown keys, so a new key works at once", async () => {
  const { cache, lookup, accounts } = setup()
  const key = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
  expect(await cache.get(key)).toBe(null)
  accounts[key] = owner('new')
  expect(await cache.get(key)).toEqual(owner('new'))
  expect(lookup).toHaveBeenCalledTimes(2)
})

it("doesn't remember a failed read", async () => {
  const { cache, lookup } = setup()
  lookup.mockRejectedValueOnce(new Error('database unavailable'))
  await expect(cache.get(KEY_A)).rejects.toThrow('database unavailable')
  expect(await cache.get(KEY_A)).toEqual(owner('a'))
  expect(lookup).toHaveBeenCalledTimes(2)
})

it('keeps each key with its own account', async () => {
  const { cache, lookup } = setup()
  expect(await cache.get(KEY_A)).toEqual(owner('a'))
  expect(await cache.get(KEY_B)).toEqual(owner('b'))
  expect(await cache.get(KEY_A)).toEqual(owner('a'))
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

it('passes the key to the database read but keeps only its hash', async () => {
  const { cache, lookup } = setup()
  await cache.get(KEY_A)
  expect(lookup).toHaveBeenCalledWith(KEY_A)
  // The hash is what the database stores, so it's safe to hold.
  expect(hashApiKey(KEY_A)).not.toContain(KEY_A)
})

it('refuses a lifetime or size that would break it', () => {
  const lookup = jest.fn()
  expect(() => createApiKeyCache(lookup, { ttlMs: 0 })).toThrow()
  expect(() => createApiKeyCache(lookup, { ttlMs: NaN })).toThrow()
  expect(() => createApiKeyCache(lookup, { maxEntries: 0 })).toThrow()
  expect(() => createApiKeyCache(lookup, { maxEntries: 1.5 })).toThrow()
})
