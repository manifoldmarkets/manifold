// Who may receive each websocket topic.
//
// Every topic the server broadcasts on has to be listed here. `broadcast()`
// only accepts these patterns, and a topic that matches none of them is
// delivered to no one. So before adding a topic, decide who may read it:
//
// - public: anyone, signed in or not. Only for data that is already public
//   elsewhere (markets, bets, comments, positions, the public user row).
// - owner: only a connection that has proven it is that user (see `identify`
//   in ./websockets.ts). For anything about one user that others can't read.

// Topics that are exactly this string.
const PUBLIC_TOPICS = [
  'global',
  'tv_schedule',
  'public-chat',
  'refresh-all-clients',
] as const

// Topics that start with this. Everything under the prefix is public.
const PUBLIC_TOPIC_PREFIXES = [
  'global/',
  'contract/',
  'answer/',
  'post/',
  'contract-follow/',
] as const

// `user/<id>` is the public user row and `user/<id>/orders` that user's
// limit orders, both public. Nothing else under `user/` is delivered: a new
// per-user topic is far more likely to be private, so it has to be listed.
const PUBLIC_USER_PREFIX = 'user/'
const PUBLIC_USER_SUBTOPICS = ['orders']

// `<prefix><userId>`, delivered only to that user.
const OWNER_TOPIC_PREFIXES = [
  'private-user/',
  'private-user-messages/',
  'user-notifications/',
  'user-notification-status/',
] as const

export type WebsocketTopic =
  | (typeof PUBLIC_TOPICS)[number]
  | `${(typeof PUBLIC_TOPIC_PREFIXES)[number]}${string}`
  | `${typeof PUBLIC_USER_PREFIX}${string}`
  | `${(typeof OWNER_TOPIC_PREFIXES)[number]}${string}`

export type WebsocketTopicAccess =
  | { kind: 'public' }
  | { kind: 'owner'; userId: string }
  // Not a known topic: delivered to no one.
  | { kind: 'none' }

export function getWebsocketTopicAccess(topic: string): WebsocketTopicAccess {
  if ((PUBLIC_TOPICS as readonly string[]).includes(topic)) {
    return { kind: 'public' }
  }
  if (PUBLIC_TOPIC_PREFIXES.some((prefix) => topic.startsWith(prefix))) {
    return { kind: 'public' }
  }
  if (topic.startsWith(PUBLIC_USER_PREFIX)) {
    const [userId, subtopic, ...rest] = topic
      .slice(PUBLIC_USER_PREFIX.length)
      .split('/')
    const known =
      subtopic === undefined ||
      (PUBLIC_USER_SUBTOPICS.includes(subtopic) && rest.length === 0)
    return userId && known ? { kind: 'public' } : { kind: 'none' }
  }
  const ownerPrefix = OWNER_TOPIC_PREFIXES.find((prefix) =>
    topic.startsWith(prefix)
  )
  if (ownerPrefix !== undefined) {
    const userId = topic.slice(ownerPrefix.length)
    // A user id has no slash, so anything deeper is not a topic we know.
    return userId && !userId.includes('/')
      ? { kind: 'owner', userId }
      : { kind: 'none' }
  }
  return { kind: 'none' }
}

/**
 * Whether a connection may be sent broadcasts on `topic`. `verifiedUserId` is
 * the user the connection has proven it is, never an id the client only
 * claimed.
 */
export function canReceiveWebsocketTopic(
  topic: string,
  verifiedUserId: string | undefined
) {
  const access = getWebsocketTopicAccess(topic)
  if (access.kind === 'public') return true
  if (access.kind === 'owner') {
    return verifiedUserId !== undefined && verifiedUserId === access.userId
  }
  return false
}
