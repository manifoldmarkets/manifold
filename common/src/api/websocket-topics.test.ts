import {
  canReceiveWebsocketTopic,
  getWebsocketTopicAccess,
} from './websocket-topics'
import {
  CLIENT_MESSAGE_SCHEMA,
  WS_MAX_PAYLOAD_BYTES,
  WS_MAX_TOPICS_PER_MESSAGE,
  WS_MAX_TOPIC_LENGTH,
} from './websockets'

const ALICE = 'aliceUserId0123456789abcdef'
const BOB = 'bobUserId0123456789abcdefgh'

// Every topic the backend broadcasts on today (grep `broadcast(` and
// `broadcastMulti(` under backend/), with made-up ids.
const PUBLIC_TOPICS = [
  'global',
  'global/new-bet',
  'global/new-comment',
  'global/new-post-comment',
  'global/new-contract',
  'global/new-subsidy',
  'global/updated-contract',
  'contract/c1',
  'contract/c1/new-bet',
  'contract/c1/orders',
  `contract/c1/user-metrics/${ALICE}`,
  'contract/c1/new-comment',
  'contract/c1/new-subsidy',
  'contract/c1/sports-live',
  'contract/c1/perp-quote',
  'contract/c1/new-answer',
  'contract/c1/updated-answers',
  'contract/c1/chart-annotation',
  'contract/c1/pending-clarification',
  'answer/a1/update',
  'post/p1/new-comment',
  `user/${ALICE}`,
  `user/${ALICE}/orders`,
  'contract-follow/c1',
  'tv_schedule',
  'public-chat',
  'refresh-all-clients',
]
const OWNER_TOPICS = [
  `private-user/${ALICE}`,
  `private-user-messages/${ALICE}`,
  `user-notifications/${ALICE}`,
  `user-notification-status/${ALICE}`,
]

describe('getWebsocketTopicAccess', () => {
  it.each(PUBLIC_TOPICS)('%s is public', (topic) => {
    expect(getWebsocketTopicAccess(topic)).toEqual({ kind: 'public' })
  })

  it.each(OWNER_TOPICS)('%s belongs to its user', (topic) => {
    expect(getWebsocketTopicAccess(topic)).toEqual({
      kind: 'owner',
      userId: ALICE,
    })
  })

  it.each([
    // Nobody broadcasts these.
    'something-new/c1',
    `gidx-checkout-session/${ALICE}`,
    '*',
    '',
    // Prefixes without their slash, or the wrong case.
    'globally',
    'contracts/c1',
    'Global',
    `User-Notifications/${ALICE}`,
    // Anything under user/ beyond the two public topics.
    'user/',
    `user/${ALICE}/`,
    `user/${ALICE}/notifications`,
    `user/${ALICE}/orders/extra`,
    // An owner topic needs exactly one user id.
    'private-user/',
    'user-notifications/',
    `user-notifications/${ALICE}/`,
    `user-notifications/${ALICE}/${BOB}`,
    `private-user-messages/${ALICE}/1`,
  ])('%s is delivered to no one', (topic) => {
    expect(getWebsocketTopicAccess(topic)).toEqual({ kind: 'none' })
    expect(canReceiveWebsocketTopic(topic, ALICE)).toBe(false)
    expect(canReceiveWebsocketTopic(topic, undefined)).toBe(false)
  })
})

describe('canReceiveWebsocketTopic', () => {
  it.each(PUBLIC_TOPICS)('%s reaches signed-out visitors', (topic) => {
    expect(canReceiveWebsocketTopic(topic, undefined)).toBe(true)
    expect(canReceiveWebsocketTopic(topic, BOB)).toBe(true)
  })

  it.each(OWNER_TOPICS)('%s reaches only its user', (topic) => {
    expect(canReceiveWebsocketTopic(topic, ALICE)).toBe(true)
    expect(canReceiveWebsocketTopic(topic, BOB)).toBe(false)
    expect(canReceiveWebsocketTopic(topic, undefined)).toBe(false)
  })

  it('does not match a user by prefix, case or an empty id', () => {
    const topic = `user-notifications/${ALICE}`
    expect(canReceiveWebsocketTopic(topic, ALICE.slice(0, -1))).toBe(false)
    expect(canReceiveWebsocketTopic(topic, ALICE + 'x')).toBe(false)
    expect(canReceiveWebsocketTopic(topic, ALICE.toUpperCase())).toBe(false)
    expect(canReceiveWebsocketTopic('user-notifications/', '')).toBe(false)
    // The placeholder the web client subscribes to while signed out.
    expect(canReceiveWebsocketTopic('private-user/_', undefined)).toBe(false)
  })
})

describe('client message limits', () => {
  const parses = (msg: unknown) => CLIENT_MESSAGE_SCHEMA.safeParse(msg).success
  const topicOfLength = (n: number) => 'contract/'.padEnd(n, 'x')

  it('accepts a topic up to the length cap and no longer', () => {
    const subscribe = (topic: string) =>
      parses({ type: 'subscribe', txid: 1, topics: [topic] })
    expect(subscribe(topicOfLength(WS_MAX_TOPIC_LENGTH))).toBe(true)
    expect(subscribe(topicOfLength(WS_MAX_TOPIC_LENGTH + 1))).toBe(false)
    expect(
      parses({
        type: 'unsubscribe',
        txid: 1,
        topics: [topicOfLength(WS_MAX_TOPIC_LENGTH + 1)],
      })
    ).toBe(false)
  })

  it('accepts as many topics as the cap in one message and no more', () => {
    const topics = (n: number) =>
      Array.from({ length: n }, (_, i) => `contract/${i}`)
    expect(
      parses({
        type: 'subscribe',
        txid: 1,
        topics: topics(WS_MAX_TOPICS_PER_MESSAGE),
      })
    ).toBe(true)
    for (const type of ['subscribe', 'unsubscribe']) {
      expect(
        parses({ type, txid: 1, topics: topics(WS_MAX_TOPICS_PER_MESSAGE + 1) })
      ).toBe(false)
    }
  })

  it('leaves room in the payload cap for the largest message it accepts', () => {
    const largest = JSON.stringify({
      type: 'unsubscribe',
      txid: Number.MAX_SAFE_INTEGER,
      topics: Array.from({ length: WS_MAX_TOPICS_PER_MESSAGE }, () =>
        topicOfLength(WS_MAX_TOPIC_LENGTH)
      ),
    })
    expect(Buffer.byteLength(largest)).toBeLessThan(WS_MAX_PAYLOAD_BYTES)
  })

  it('accepts an identify with a token, with only a uid, or with neither', () => {
    expect(
      parses({ type: 'identify', txid: 1, uid: ALICE, token: 'a.b.c' })
    ).toBe(true)
    // What a signed-out client sends, and all an older client ever sent.
    expect(parses({ type: 'identify', txid: 1, uid: '' })).toBe(true)
    expect(parses({ type: 'identify', txid: 1 })).toBe(true)
    expect(
      parses({ type: 'identify', txid: 1, uid: ALICE, token: 'x'.repeat(9000) })
    ).toBe(false)
  })
})
