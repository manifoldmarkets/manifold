import { PrivateUser, toAdminPrivateUserView } from 'common/user'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIError, APIHandler } from './helpers/endpoint'

export const getUserPrivateData: APIHandler<'get-user-private-data'> = async (
  { userId },
  auth
) => {
  // throwErrorIfNotAdmin names the caller in the error, so refused attempts
  // show up in the logs with a user id.
  throwErrorIfNotAdmin(auth.uid)

  const pg = createSupabaseDirectClient()
  const privateUser = await pg.oneOrNone<PrivateUser | undefined>(
    `select data from private_users
            where id = $1`,
    [userId],
    (r) => r?.data
  )
  if (!privateUser) throw new APIError(404, 'User not found')
  // Only the fields the admin panel shows. Never another user's API key or
  // other credentials: one stolen admin key would otherwise yield every key.
  return toAdminPrivateUserView(privateUser)
}
