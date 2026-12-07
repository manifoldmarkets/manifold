import { APIError, authEndpoint, validate } from 'api/helpers/endpoint'
import {
  createSupabaseClient,
  createSupabaseDirectClient,
} from 'shared/supabase/init'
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
  // access.
  const apiKey = await createApiKey(pg, auth.uid, 'discord')

  const db = createSupabaseClient()
  const { error } = await db.from('discord_users').upsert({
    discord_user_id: discordId,
    api_key: apiKey,
    user_id: auth.uid,
  })
  if (error) throw new APIError(500, error.message)

  return { success: true }
})
