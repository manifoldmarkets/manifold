import { APIError, authEndpoint, validate } from 'api/helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { getPrivateUser } from 'shared/utils'
import { z } from 'zod'
import { createApiKey } from 'shared/api-keys'
import { updatePrivateUser } from 'shared/supabase/users'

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

  await updatePrivateUser(pg, auth.uid, { discordId })

  const privateUser = await getPrivateUser(auth.uid)
  if (!privateUser) throw new APIError(500, 'No private user found')
  // The bot gets its own 'discord' key, so linking (or relinking) Discord
  // never replaces the user's personal key. The bot has to send the key
  // itself, so discord_users keeps it in plaintext; that table has no client
  // access. Key and link are written together, and any older link of this
  // account goes, since its key no longer works.
  await pg.tx(async (tx) => {
    const apiKey = await createApiKey(tx, auth.uid, 'discord', {
      replace: true,
    })
    if (!apiKey) throw new APIError(500, "Couldn't make a key for Discord.")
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

  return { success: true }
})
