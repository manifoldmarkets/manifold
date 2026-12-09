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
  // API keys are never returned: they're stored as hashes in user_api_keys,
  // and a plaintext `apiKey` left on an older row is dropped here until
  // migration 2026120703 removes it. The Twitch control token is a separate
  // credential, returned to signed-in sessions only.
  if (auth.creds.kind !== 'jwt')
    return omit(privateUser, 'apiKey', 'twitchInfo') as PrivateUser
  return omit(privateUser, 'apiKey') as PrivateUser
}
