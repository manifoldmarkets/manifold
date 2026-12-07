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

// Creates a new key for this user and label, replacing any earlier key with
// the same label (which stops working at once). Returns the key itself: it
// can't be read back later.
export const createApiKey = async (
  pg: SupabaseDirectClient,
  userId: string,
  label: ApiKeyLabel
) => {
  const apiKey = randomUUID()
  await pg.tx(async (tx) => {
    await tx.none(
      `insert into user_api_keys (key_hash, user_id, label)
       values ($1, $2, $3)
       on conflict (user_id, label)
       do update set key_hash = excluded.key_hash, created_time = now()`,
      [hashApiKey(apiKey), userId, label]
    )
    if (label === 'personal') {
      // Drop the old plaintext copy, if any, so the cleanup migration
      // (2026120703) can't restore the replaced key from it.
      await tx.none(
        `update private_users set data = data - 'apiKey'
         where id = $1 and data ? 'apiKey'`,
        [userId]
      )
    }
  })
  return apiKey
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
