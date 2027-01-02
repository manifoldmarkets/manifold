import { isAdminId, isModId } from './envs/constants'
import { UNRANKED_GROUP_ID, UNSUBSIDIZED_GROUP_ID } from './supabase/groups'

// Topics that change how the platform treats a market. Unranked takes the
// market out of leagues, leaderboards and loans; Unsubsidized marks it as not
// subsidized. Site mods and admins use them to restrict a market.
export const MOD_REMOVED_TOPIC_IDS: readonly string[] = [
  UNRANKED_GROUP_ID,
  UNSUBSIDIZED_GROUP_ID,
]

export type MarketTopicChange = {
  action: 'add' | 'remove'
  userId: string
  // The topic's row in groups.
  group: { id: string; privacy_status: string | null }
  // The market being changed. Leave out when the user is creating a new
  // market: they are its creator.
  contract?: { creatorId: string }
  // The user's role in the topic (group_members.role), if they follow it.
  role?: string | null
  // False for an API-key caller: site admin and mod roles grant nothing.
  // Their role in the topic and their own markets count as for anyone.
  staffPowers?: boolean
}

// The same question with the user already resolved to what they are. The web
// uses it to ask what a user could do without their site mod powers.
export type MarketTopicFacts = Pick<
  MarketTopicChange,
  'action' | 'group' | 'role'
> & {
  // A Manifold mod or admin, acting with those powers.
  isSiteStaff: boolean
  // The market's creator. True while they are creating it.
  isMarketCreator: boolean
}

// Why this user may not add the topic to the market or remove it, or
// undefined when they may.
//
// - Site mods and admins: any topic, any market.
// - A topic's admins and moderators: add it to any market, and remove it from
//   any market unless it is Unranked or Unsubsidized.
// - A market's creator: remove any topic but those two from their market, and
//   add any public topic, or one of those two, to it. A curated topic is added
//   only by the people above; following it gives no rights.
// - Unranked and Unsubsidized come off only at the hands of a site mod or
//   admin, so a decision to restrict a market stays in force.
export function getMarketTopicErrorFromFacts(
  facts: MarketTopicFacts
): string | undefined {
  const { action, group, role, isSiteStaff, isMarketCreator } = facts

  if (isSiteStaff) return undefined

  // Same roles as has_moderator_or_above_role in the database.
  const curatesTopic = role === 'admin' || role === 'moderator'

  if (MOD_REMOVED_TOPIC_IDS.includes(group.id)) {
    if (action === 'remove')
      return 'Only a Manifold mod or admin can remove this topic from a question.'
    return isMarketCreator || curatesTopic
      ? undefined
      : "Only the question creator, the topic's admins and moderators, or a Manifold mod or admin can add this topic."
  }

  if (curatesTopic) return undefined

  if (action === 'add' && group.privacy_status === 'curated')
    return "Only this topic's admins and moderators can add questions to it."

  return isMarketCreator
    ? undefined
    : "Only the question creator or the topic's admins and moderators can change this topic."
}

export function getMarketTopicChangeError(
  change: MarketTopicChange
): string | undefined {
  const { action, userId, group, contract, role, staffPowers = true } = change
  return getMarketTopicErrorFromFacts({
    action,
    group,
    role,
    isSiteStaff: staffPowers && (isAdminId(userId) || isModId(userId)),
    isMarketCreator: !contract || contract.creatorId === userId,
  })
}

export const canChangeMarketTopic = (change: MarketTopicChange) =>
  getMarketTopicChangeError(change) === undefined
