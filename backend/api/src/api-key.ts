import { APIError } from 'common/api/utils'
import { createApiKey, getApiKeyCreatedTime } from 'shared/api-keys'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIHandler, requireSignedInSession } from './helpers/endpoint'

export const getApiKeyStatus: APIHandler<'me/api-key'> = async (_, auth) => {
  const pg = createSupabaseDirectClient()
  const createdTime = await getApiKeyCreatedTime(pg, auth.uid, 'personal')
  return createdTime === undefined ? {} : { createdTime }
}

// A key can only be made from a signed-in session. Otherwise anyone holding a
// stolen key could swap in a key of their own and keep access after the owner
// notices.
export const createPersonalApiKey: APIHandler<'me/api-key/create'> = async (
  { replace },
  auth
) => {
  requireSignedInSession(auth, 'create an API key')
  const pg = createSupabaseDirectClient()
  const apiKey = await pg.tx(async (tx) => {
    const key = await createApiKey(tx, auth.uid, 'personal', {
      replace: replace === true,
    })
    if (key && replace) {
      // "New key" cuts off everything that acts for the account with a key,
      // the Discord bot included, so it works as a panic button. The user
      // links Discord again if they want it.
      await tx.none(
        `delete from user_api_keys where user_id = $1 and label = 'discord'`,
        [auth.uid]
      )
      await tx.none(`delete from discord_users where user_id = $1`, [auth.uid])
      await tx.none(
        `update private_users set data = data - 'discordId'
         where id = $1 and data ? 'discordId'`,
        [auth.uid]
      )
    }
    return key
  })
  // Without replace, an existing key is never swapped out: a page that
  // still shows "Create key" after a key was made elsewhere must not
  // replace it without the warning.
  if (!apiKey) {
    throw new APIError(
      409,
      'You already have a key. Reload the page, then use New key to replace it.'
    )
  }
  return { apiKey }
}
