import { APIError, authEndpoint, validate } from 'api/helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getPrivateUser } from 'shared/utils'
import { z } from 'zod'
import { createApiKey } from 'shared/api-keys'
import { updateData } from 'shared/supabase/utils'
import { broadcastUpdatedPrivateUser } from 'shared/websockets/helpers'

const bodySchema = z
  .object({
    discordId: z.string(),
  })
  .strict()

export const registerdiscordid = authEndpoint(async (req, auth) => {
  // Linking makes an API key for the Discord bot. Only a signed-in session
  // may do that, never another key.
  if (auth.creds.kind !== 'jwt') {
    throw new APIError(403, 'Sign in on the website to link Discord.')
  }
  const { discordId } = validate(bodySchema, req.body)
  const pg = createSupabaseDirectClient()

  const privateUser = await getPrivateUser(auth.uid)
  if (!privateUser) throw new APIError(500, 'No private user found')
  // The bot gets its own 'discord' key, so linking (or relinking) Discord
  // never replaces the user's personal key. The bot has to send the key
  // itself, so discord_users keeps it in plaintext; that table has no client
  // access. Everything below is written together or not at all.
  await pg.tx(async (tx) => {
    // One link at a time, site-wide. Linking is rare, and this stops two
    // links of the same Discord account from racing, or two accounts that
    // swap Discord accounts from deadlocking.
    await tx.one(`select pg_advisory_xact_lock(hashtext('discord-link'))`)
    await updateData(tx, 'private_users', 'id', { id: auth.uid, discordId })
    const apiKey = await createApiKey(tx, auth.uid, 'discord', {
      replace: true,
    })
    if (!apiKey) throw new APIError(500, "Couldn't make a key for Discord.")
    // If this Discord account was linked to another Manifold account, the key
    // that link held stops working, so the bot can't keep acting for it.
    // Only that key: the other account may have a different, valid link.
    await tx.none(
      `delete from user_api_keys k
       using discord_users d
       where d.discord_user_id = $1 and d.user_id <> $2
       and k.user_id = d.user_id and k.label = 'discord'
       and k.key_hash = encode(sha256(convert_to(d.api_key, 'UTF8')), 'hex')`,
      [discordId, auth.uid]
    )
    // Older links of this account held its previous Discord key, which no
    // longer works.
    await tx.none(
      `delete from discord_users where user_id = $1 and discord_user_id <> $2`,
      [auth.uid, discordId]
    )
    await tx.none(
      `insert into discord_users (discord_user_id, api_key, user_id)
       values ($1, $2, $3)
       on conflict (discord_user_id)
       do update set api_key = excluded.api_key, user_id = excluded.user_id`,
      [discordId, apiKey, auth.uid]
    )
  })
  broadcastUpdatedPrivateUser(auth.uid)

  return { success: true }
})
