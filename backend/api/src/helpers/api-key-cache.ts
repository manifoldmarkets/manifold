import { hashApiKey } from 'shared/api-keys'

// A request signed with an API key used to wait for a database read before
// anything else ran, while a website session is checked in memory. A bot that
// scripted a website sign-in got its trades in first. Remembering which
// account each key belongs to for a minute puts keys on the same footing.
//
// The cost: a key that was replaced or deleted, or whose account was deleted
// or banned from posting, keeps working on each API server for up to
// API_KEY_CACHE_TTL_MS. Trading, posting and other bans are read from the
// database on every action (onlyUsersWhoCanPerformAction, the bet checks), so
// they still apply at once.
//
// Only the account id is kept, under the key's hash: never the key itself or
// the account's private data.
export const API_KEY_CACHE_TTL_MS = 60_000
export const API_KEY_CACHE_MAX_ENTRIES = 10_000

type Entry = { userId: string; expiresAt: number }

export const createApiKeyCache = (
  // The id of the account the key belongs to, or null if no account accepts it.
  lookup: (apiKey: string) => Promise<string | null>,
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}
) => {
  const {
    ttlMs = API_KEY_CACHE_TTL_MS,
    maxEntries = API_KEY_CACHE_MAX_ENTRIES,
    // A clock that never jumps back, so a server clock correction can't
    // stretch the minute.
    now = () => performance.now(),
  } = options
  if (!Number.isFinite(ttlMs) || ttlMs <= 0)
    throw new Error('API key cache lifetime must be a positive number')
  if (!Number.isInteger(maxEntries) || maxEntries < 1)
    throw new Error('API key cache size must be a positive whole number')

  const entries = new Map<string, Entry>()

  const get = async (apiKey: string): Promise<string | null> => {
    const hash = hashApiKey(apiKey)
    const hit = entries.get(hash)
    if (hit && hit.expiresAt > now()) return hit.userId
    if (hit) entries.delete(hash)

    // The minute starts before the read, so an answer read just before a key
    // was replaced is never trusted for longer than that, however slow the
    // read.
    const expiresAt = now() + ttlMs
    const userId = await lookup(apiKey)
    // Unknown keys aren't remembered, so a key works as soon as it's made.
    if (!userId) return null
    if (expiresAt <= now()) return userId

    // Another request for the same key may have filled it in during the read.
    // Keep whichever read started later, and drop nothing else.
    const current = entries.get(hash)
    if (current && current.expiresAt >= expiresAt) return userId
    if (!current && entries.size >= maxEntries) {
      // Full: first drop every entry whose minute is up. Reads take different
      // times, so those aren't always the first ones in.
      const at = now()
      for (const [h, entry] of entries) {
        if (entry.expiresAt <= at) entries.delete(h)
      }
      // Still full: drop the first ones in (a Map iterates in insertion order).
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
    }
    entries.set(hash, { userId, expiresAt })
    return userId
  }

  return {
    get,
    size: () => entries.size,
    // What the cache is keyed by, for tests: hashes, never keys.
    storedHashes: () => [...entries.keys()],
  }
}
