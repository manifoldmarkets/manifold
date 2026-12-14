import { PrivateUser } from 'common/user'
import { hashApiKey } from 'shared/api-keys'

// A request signed with an API key used to wait for a database read before
// anything else ran, while a website session is checked in memory. A bot that
// scripted a website sign-in got its trades in first. Remembering each key's
// account for a minute puts keys on the same footing.
//
// The cost: a key that was replaced or deleted, or an account banned from
// posting, keeps working on each API server for up to API_KEY_CACHE_TTL_MS.
// Trading, posting and other bans are read from the database on every action
// (onlyUsersWhoCanPerformAction, the bet checks), so they still apply at once.
export const API_KEY_CACHE_TTL_MS = 60_000
export const API_KEY_CACHE_MAX_ENTRIES = 10_000

type Entry = { privateUser: PrivateUser; expiresAt: number }

export const createApiKeyCache = (
  lookup: (apiKey: string) => Promise<PrivateUser | null>,
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}
) => {
  const {
    ttlMs = API_KEY_CACHE_TTL_MS,
    maxEntries = API_KEY_CACHE_MAX_ENTRIES,
    now = () => Date.now(),
  } = options
  if (!Number.isFinite(ttlMs) || ttlMs <= 0)
    throw new Error('API key cache lifetime must be a positive number')
  if (!Number.isInteger(maxEntries) || maxEntries < 1)
    throw new Error('API key cache size must be a positive whole number')

  // Keyed by the key's hash, so the keys themselves are never kept.
  const entries = new Map<string, Entry>()

  const get = async (apiKey: string): Promise<PrivateUser | null> => {
    const hash = hashApiKey(apiKey)
    const hit = entries.get(hash)
    if (hit && hit.expiresAt > now()) return hit.privateUser
    entries.delete(hash)

    const privateUser = await lookup(apiKey)
    // Unknown keys aren't remembered, so a key works as soon as it's made.
    if (!privateUser) return null

    // A Map iterates in insertion order and every entry lives equally long,
    // so the first entry is the oldest.
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
    entries.set(hash, { privateUser, expiresAt: now() + ttlMs })
    return privateUser
  }

  return { get, size: () => entries.size }
}
