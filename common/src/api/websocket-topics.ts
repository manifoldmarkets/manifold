// Every websocket topic, and who may receive it.
//
// A topic the server broadcasts on has to be listed here, with its exact
// shape: `broadcast()` only takes topics built by `websocketTopic()` from one
// of these patterns, and at delivery a topic that matches none of them is sent
// to no one. So before adding a topic, decide who may read it:
//
// - public: anyone, signed in or not. Only for data that is already public
//   elsewhere (markets, bets, comments, positions, the public user row).
// - owner: only a connection that has proven it is that user (see `identify`
//   in ./websockets.ts). For anything about one user that others can't read.
//
// A segment that starts with `:` stands for one id. Ids have no `/` in them.

const PUBLIC_TOPIC_PATTERNS = [
  'global',
  'global/new-bet',
  'global/new-comment',
  'global/new-post-comment',
  'global/new-contract',
  'global/new-subsidy',
  'global/updated-contract',
  'contract/:contractId',
  'contract/:contractId/new-bet',
  'contract/:contractId/orders',
  'contract/:contractId/new-comment',
  'contract/:contractId/new-subsidy',
  'contract/:contractId/new-answer',
  'contract/:contractId/updated-answers',
  'contract/:contractId/chart-annotation',
  'contract/:contractId/pending-clarification',
  // Carries nothing, only that the market's answers awaiting approval
  // changed: each client then fetches the ones it may see.
  'contract/:contractId/pending-answers',
  'contract/:contractId/sports-live',
  'contract/:contractId/perp-quote',
  // Positions are public.
  'contract/:contractId/user-metrics/:userId',
  'answer/:answerId/update',
  'post/:postId/new-comment',
  // The public user row, and that user's limit orders.
  'user/:userId',
  'user/:userId/orders',
  'contract-follow/:contractId',
  'tv_schedule',
  'public-chat',
  'refresh-all-clients',
  // For tests and backend/scripts/websocket-test.ts. Nothing else sends on it.
  'test/:name',
] as const

// Delivered only to the user named by `:userId`.
const OWNER_TOPIC_PATTERNS = [
  'private-user/:userId',
  'private-user-messages/:userId',
  'user-notifications/:userId',
  'user-notification-status/:userId',
] as const

export type WebsocketTopicPattern =
  | (typeof PUBLIC_TOPIC_PATTERNS)[number]
  | (typeof OWNER_TOPIC_PATTERNS)[number]

/** A topic built by `websocketTopic()`, so it has a declared shape. */
export type WebsocketTopic = string & { readonly __websocketTopic: true }

// One string argument for each `:id` segment of the pattern.
type TopicIds<P extends string> = P extends `${infer Head}/${infer Rest}`
  ? [...TopicIds<Head>, ...TopicIds<Rest>]
  : P extends `:${string}`
  ? [id: string]
  : []

/**
 * Builds a topic to broadcast on, e.g.
 * `websocketTopic('contract/:contractId/new-bet', contract.id)`.
 */
export function websocketTopic<P extends WebsocketTopicPattern>(
  pattern: P,
  ...ids: TopicIds<P>
) {
  const rest: string[] = [...ids]
  return pattern
    .split('/')
    .map((segment) => (segment.startsWith(':') ? rest.shift() ?? '' : segment))
    .join('/') as WebsocketTopic
}

export type WebsocketTopicAccess =
  | { kind: 'public' }
  | { kind: 'owner'; userId: string }
  // Not a declared topic: delivered to no one.
  | { kind: 'none' }

type CompiledPattern = { segments: string[]; owner: boolean }
const compile = (patterns: readonly string[], owner: boolean) =>
  patterns.map((p): CompiledPattern => ({ segments: p.split('/'), owner }))
const PATTERNS = [
  ...compile(PUBLIC_TOPIC_PATTERNS, false),
  ...compile(OWNER_TOPIC_PATTERNS, true),
]

const matches = (pattern: CompiledPattern, parts: string[]) =>
  pattern.segments.length === parts.length &&
  pattern.segments.every((segment, i) =>
    segment.startsWith(':') ? parts[i] !== '' : segment === parts[i]
  )

export function getWebsocketTopicAccess(topic: string): WebsocketTopicAccess {
  const parts = topic.split('/')
  const pattern = PATTERNS.find((p) => matches(p, parts))
  if (!pattern) return { kind: 'none' }
  if (!pattern.owner) return { kind: 'public' }
  return { kind: 'owner', userId: parts[pattern.segments.indexOf(':userId')] }
}

/** Whether `topic` has a declared shape, e.g. before broadcasting user input. */
export function isWebsocketTopic(topic: string): topic is WebsocketTopic {
  return getWebsocketTopicAccess(topic).kind !== 'none'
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
