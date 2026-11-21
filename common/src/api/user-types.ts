import { BOT_USERNAMES, ENV_CONFIG, MOD_IDS } from 'common/envs/constants'
import { UserEntitlement } from 'common/shop/types'
import { User } from 'common/user'
import { toPublicUser } from 'common/user-admin-notes'

export type DisplayUser = {
  id: string
  name: string
  username: string
  avatarUrl: string
  isBot?: boolean
  isBannedFromPosting?: boolean
  entitlements?: UserEntitlement[]
}

export type FullUser = User & {
  url: string
  isBot?: boolean
  isAdmin?: boolean
  isTrustworthy?: boolean
}

/**
 * Convert user to API response format.
 *
 * Goes through toPublicUser, so admin-only notes can never reach the public
 * User surface even if a row still carries them. The user/:username and
 * user/by-id/:id endpoints are unauthenticated. Admins read the flag reason
 * via the admin-gated get-user-info endpoint instead.
 */
export function toUserAPIResponse(user: User): FullUser {
  return {
    ...toPublicUser(user),
    url: `https://${ENV_CONFIG.domain}/${user.username}`,
    isBot: user.isBot ?? BOT_USERNAMES.includes(user.username),
    isAdmin: ENV_CONFIG.adminIds.includes(user.id),
    isTrustworthy: MOD_IDS.includes(user.id),
  }
}
