import { omit } from 'lodash'
import { PrivateUser } from 'common/user'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIError, APIHandler } from './helpers/endpoint'

export const getCurrentPrivateUser: APIHandler<'me/private'> = async (
  _,
  auth
) => {
  const pg = createSupabaseDirectClient()
  const privateUser = await pg.oneOrNone<PrivateUser | undefined>(
    `select data from private_users
            where id = $1`,
    [auth.uid],
    (r) => r?.data
  )
  if (!privateUser) throw new APIError(404, 'Your account was not found')
  // A caller using an API key already has it. Re-reading it here could hand
  // a key rotated after authentication back to the old, possibly stolen key.
  // The Twitch control token is a separate credential: also signed-in only.
  if (auth.creds.kind !== 'jwt')
    return omit(privateUser, 'apiKey', 'twitchInfo')
  return privateUser
}
