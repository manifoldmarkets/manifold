import { PrivateUser, User } from 'common/user'
import { ENV_CONFIG } from 'common/envs/constants'

// Twitch linking is paused. The bot kept each linked user's API key in its
// own database and identified users by it. API keys are now stored only as
// hashes and shown once, so turning linking back on needs the bot to hold a
// key of its own (as the Discord bot does, see register-discord-id.ts) and a
// server identity for its store. The removed linking code is in git history.
export const TWITCH_LINKING_PAUSED_MESSAGE = 'Twitch linking is paused for now.'

export async function linkTwitchAccountRedirect(
  _user: User,
  _privateUser: PrivateUser
): Promise<void> {
  throw new Error(TWITCH_LINKING_PAUSED_MESSAGE)
}

export async function updateBotEnabledForUser(
  _privateUser: PrivateUser,
  _botEnabled: boolean
): Promise<void> {
  throw new Error(TWITCH_LINKING_PAUSED_MESSAGE)
}

export function getOverlayURLForUser(privateUser: PrivateUser) {
  const controlToken = privateUser?.twitchInfo?.controlToken
  return `${ENV_CONFIG.twitchBotEndpoint}/overlay?t=${controlToken}`
}

export function getDockURLForUser(privateUser: PrivateUser) {
  const controlToken = privateUser?.twitchInfo?.controlToken
  return `${ENV_CONFIG.twitchBotEndpoint}/dock?t=${controlToken}`
}
