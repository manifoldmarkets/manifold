import {
  revalidateContractPages,
  scrubUserIdentityCaches,
} from 'shared/anonymize-user-caches'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updatePrivateUser, updateUser } from 'shared/supabase/users'
import { getPrivateUser, getUser } from 'shared/utils'
import { FieldVal } from 'shared/supabase/utils'
import { APIError, APIHandler } from './helpers/endpoint'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import { trackPublicEvent } from 'shared/analytics'
import { isAdminId } from 'common/envs/constants'
import { randomString } from 'common/util/random'

export const anonymizeUser: APIHandler<'anonymize-user'> = async (
  body,
  auth
) => {
  const { userId } = body

  // Only admins can anonymize user data
  throwErrorIfNotAdmin(auth.uid)

  // Prevent anonymizing admin accounts
  if (isAdminId(userId)) {
    throw new APIError(403, 'Cannot anonymize admin accounts')
  }

  const pg = createSupabaseDirectClient()

  // Get the user to verify they exist
  const user = await getUser(userId, pg)
  if (!user) {
    throw new APIError(404, 'User not found')
  }
  const previousUsername = user.username

  // Get private user info
  const privateUser = await getPrivateUser(userId, pg)
  if (!privateUser) {
    throw new APIError(404, 'Private user not found')
  }

  // Track the anonymize action
  await trackPublicEvent(auth.uid, 'anonymize user', { userId })

  const identity = {
    username: `deleted_${randomString(8)}`,
    name: `Deleted User ${randomString(4)}`,
    avatarUrl: '',
  }

  // Update public user data - remove all identifying information.
  // updateUser handles name/username as top-level columns automatically.
  await updateUser(pg, userId, {
    ...identity,
    userDeleted: true,
    bio: FieldVal.delete(),
    website: FieldVal.delete(),
    twitterHandle: FieldVal.delete(),
    discordHandle: FieldVal.delete(),
  } as any)

  await updatePrivateUser(pg, userId, {
    twitchInfo: FieldVal.delete(),
  })

  // Anonymization also removes both recovery email fields in the cache transaction.
  const { pages } = await scrubUserIdentityCaches(pg, userId, identity, {
    clearEmail: true,
    previousUsername,
  })

  return {
    result: {
      success: true,
      newUsername: identity.username,
      newName: identity.name,
    },
    continue: async () => revalidateContractPages(pages),
  }
}
