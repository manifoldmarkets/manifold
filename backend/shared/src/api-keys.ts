import { createHash, randomUUID } from 'crypto'

import { SupabaseDirectClient } from 'shared/supabase/init'

// Only a SHA-256 hash of each API key is stored (table user_api_keys), so
// reading the database never yields a working key. The owner sees the key
// once, when it's created. A plain hash is enough because keys are random
// version 4 UUIDs, not passwords.
//
// 'personal' is the key the owner copies from their settings page. 'discord'
// is a separate key held by the Discord bot, so linking Discord doesn't
// replace the personal key.
export type ApiKeyLabel = 'personal' | 'discord'

export const hashApiKey = (apiKey: string) =>
  createHash('sha256').update(apiKey, 'utf8').digest('hex')

const INSERT_KEY = `insert into user_api_keys (key_hash, user_id, label)
  values ($1, $2, $3)
  on conflict (user_id, label) do nothing
  returning user_id`

const REPLACE_KEY = `insert into user_api_keys (key_hash, user_id, label)
  values ($1, $2, $3)
  on conflict (user_id, label)
  do update set key_hash = excluded.key_hash, created_time = now()
  returning user_id`

// Creates a new key for this user and label and returns it: it can't be read
// back later. With replace, any earlier key with the same label is deleted at
// once; API servers may still accept it for up to a minute (see the API's
// helpers/api-key-cache.ts). Without replace, nothing changes and the result is
// undefined if the user already has a key with that label.
export const createApiKey = async (
  pg: SupabaseDirectClient,
  userId: string,
  label: ApiKeyLabel,
  options: { replace: boolean }
): Promise<string | undefined> => {
  const apiKey = randomUUID()
  const created = await pg.tx(async (tx) => {
    if (label === 'personal') {
      // Lock the account row before the key row: the same order as the
      // trigger in migration 2026120702, so the two can't deadlock.
      await tx.one(`select 1 from private_users where id = $1 for update`, [
        userId,
      ])
    }
    const row = await tx.oneOrNone<{ user_id: string }>(
      options.replace ? REPLACE_KEY : INSERT_KEY,
      [hashApiKey(apiKey), userId, label]
    )
    if (!row) return false
    if (label === 'personal') {
      // Drop the old plaintext copy, if any, now rather than waiting for the
      // cleanup migration (2026120703).
      await tx.none(
        `update private_users set data = data - 'apiKey'
         where id = $1 and data ? 'apiKey'`,
        [userId]
      )
    }
    return true
  })
  return created ? apiKey : undefined
}

export const getApiKeyCreatedTime = async (
  pg: SupabaseDirectClient,
  userId: string,
  label: ApiKeyLabel
) => {
  const row = await pg.oneOrNone<{ created_time: number }>(
    `select ts_to_millis(created_time) as created_time from user_api_keys
     where user_id = $1 and label = $2`,
    [userId, label]
  )
  return row ? row.created_time : undefined
}
