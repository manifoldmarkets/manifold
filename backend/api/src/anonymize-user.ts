import { isAdminId } from 'common/envs/constants'
import { User } from 'common/user'
import { randomString } from 'common/util/random'
import { trackPublicEvent } from 'shared/analytics'
import {
  revalidateUserPages,
  scrubUserIdentityCaches,
} from 'shared/anonymize-user-caches'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updatePrivateUser, updateUser } from 'shared/supabase/users'
import { DataUpdate, FieldVal } from 'shared/supabase/utils'
import {
  broadcastUpdatedPrivateUser,
  broadcastUpdatedUser,
} from 'shared/websockets/helpers'
import { APIError, APIHandler } from './helpers/endpoint'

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

  const identity = {
    username: `deleted_${randomString(8)}`,
    name: `Deleted User ${randomString(4)}`,
    avatarUrl: '',
  }

  const update: DataUpdate<'users'> = {
    ...identity,
    userDeleted: true,
    bio: FieldVal.delete(),
    website: FieldVal.delete(),
    twitterHandle: FieldVal.delete(),
    discordHandle: FieldVal.delete(),
  }

  const affected = await pg.tx(async (tx) => {
    const user = await tx.oneOrNone<{ username: string }>(
      'select username from users where id = $1 for update',
      [userId]
    )
    if (!user) throw new APIError(404, 'User not found')

    const privateUser = await tx.oneOrNone(
      'select 1 from private_users where id = $1 for update',
      [userId]
    )
    if (!privateUser) throw new APIError(404, 'Private user not found')

    // updateUser forwards JSON fields, including deletion operations, to
    // updateData. Clients hear about the change only once it has committed.
    await updateUser(tx, userId, update as Partial<User>, { broadcast: false })
    await updatePrivateUser(
      tx,
      userId,
      { twitchInfo: FieldVal.delete() },
      { broadcast: false }
    )

    // Remove both recovery emails and all cached identities in the same transaction.
    return scrubUserIdentityCaches(tx, userId, identity, {
      clearEmail: true,
      previousUsername: user.username,
    })
  })

  broadcastUpdatedUser({ id: userId, ...(update as Partial<User>) })
  broadcastUpdatedPrivateUser(userId)
  await trackPublicEvent(auth.uid, 'anonymize user', { userId })
  return {
    result: {
      success: true,
      newUsername: identity.username,
      newName: identity.name,
    },
    continue: async () => revalidateUserPages(affected),
  }
}
