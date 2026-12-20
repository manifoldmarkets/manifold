import {
  canReceiveWebsocketTopic,
  getWebsocketTopicAccess,
  isWebsocketTopic,
  websocketTopic,
} from './websocket-topics'
import { identifyRetryDelay, mayCarryToken } from './websocket-client'
import {
  CLIENT_MESSAGE_SCHEMA,
  WS_MAX_PAYLOAD_BYTES,
  WS_MAX_TOPICS_PER_CONNECTION,
  WS_MAX_TOPIC_LENGTH,
} from './websockets'

const ALICE = 'aliceUserId0123456789abcdef'
const BOB = 'bobUserId0123456789abcdefgh'

// Every topic the backend broadcasts on (grep `websocketTopic(` under
// backend/), with made-up ids.
const PUBLIC_TOPICS = [
  websocketTopic('global'),
  websocketTopic('global/new-bet'),
  websocketTopic('global/new-comment'),
  websocketTopic('global/new-post-comment'),
  websocketTopic('global/new-contract'),
  websocketTopic('global/new-subsidy'),
  websocketTopic('global/updated-contract'),
  websocketTopic('contract/:contractId', 'c1'),
  websocketTopic('contract/:contractId/new-bet', 'c1'),
  websocketTopic('contract/:contractId/orders', 'c1'),
  websocketTopic('contract/:contractId/user-metrics/:userId', 'c1', ALICE),
  websocketTopic('contract/:contractId/new-comment', 'c1'),
  websocketTopic('contract/:contractId/new-subsidy', 'c1'),
  websocketTopic('contract/:contractId/sports-live', 'c1'),
  websocketTopic('contract/:contractId/perp-quote', 'c1'),
  websocketTopic('contract/:contractId/new-answer', 'c1'),
  websocketTopic('contract/:contractId/updated-answers', 'c1'),
  websocketTopic('contract/:contractId/chart-annotation', 'c1'),
  websocketTopic('contract/:contractId/chart-annotation-change', 'c1'),
  websocketTopic('contract/:contractId/pending-clarification', 'c1'),
  websocketTopic('answer/:answerId/update', 'a1'),
  websocketTopic('post/:postId/new-comment', 'p1'),
  websocketTopic('user/:userId', ALICE),
  websocketTopic('user/:userId/orders', ALICE),
  websocketTopic('contract-follow/:contractId', 'c1'),
  websocketTopic('tv_schedule'),
  websocketTopic('public-chat'),
  websocketTopic('refresh-all-clients'),
  websocketTopic('test/:name', 'anything'),
]
const OWNER_TOPICS = [
  websocketTopic('private-user/:userId', ALICE),
  websocketTopic('private-user-messages/:userId', ALICE),
  websocketTopic('user-notifications/:userId', ALICE),
  websocketTopic('user-notification-status/:userId', ALICE),
]

describe('websocketTopic', () => {
  it('fills each id into its place', () => {
    expect(websocketTopic('global/new-bet')).toBe('global/new-bet')
    expect(websocketTopic('contract/:contractId', 'c1')).toBe('contract/c1')
    expect(
      websocketTopic('contract/:contractId/user-metrics/:userId', 'c1', 'u1')
    ).toBe('contract/c1/user-metrics/u1')
    expect(websocketTopic('user-notifications/:userId', ALICE)).toBe(
      `user-notifications/${ALICE}`
    )
  })

  it('builds a topic nobody gets from an id that is empty or has a slash', () => {
    for (const id of ['', 'a/b', '/', 'c1/new-bet']) {
      const topic = websocketTopic('user-notifications/:userId', id)
      expect(getWebsocketTopicAccess(topic)).toEqual({ kind: 'none' })
      expect(isWebsocketTopic(topic)).toBe(false)
    }
    // A topic's first word is fixed, so no id can make a public pattern into
    // somebody's own topic.
    for (const id of [
      `c1/user-notifications/${ALICE}`,
      `../user-notifications/${ALICE}`,
      `user-notifications/${ALICE}`,
    ]) {
      const access = getWebsocketTopicAccess(
        websocketTopic('contract/:contractId', id)
      )
      expect(access.kind).not.toBe('owner')
    }
  })
})

describe('getWebsocketTopicAccess', () => {
  it.each(PUBLIC_TOPICS)('%s is public', (topic) => {
    expect(getWebsocketTopicAccess(topic)).toEqual({ kind: 'public' })
    expect(isWebsocketTopic(topic)).toBe(true)
  })

  it.each(OWNER_TOPICS)('%s belongs to its user', (topic) => {
    expect(getWebsocketTopicAccess(topic)).toEqual({
      kind: 'owner',
      userId: ALICE,
    })
    expect(isWebsocketTopic(topic)).toBe(true)
  })

  it.each([
    // Nobody broadcasts these.
    'something-new/c1',
    `gidx-checkout-session/${ALICE}`,
    '*',
    '',
    // Not declared under a namespace that has other topics.
    'global/new-thing',
    'global/new-bet/extra',
    'contract/c1/new-bat',
    'contract/c1/new-bet/extra',
    'contract/c1/user-metrics',
    `contract/c1/user-metrics/${ALICE}/extra`,
    'answer/a1',
    'answer/a1/updated',
    'post/p1',
    'contract-follow/c1/extra',
    'test/a/b',
    // Close to a declared topic, but not it.
    'globally',
    'contracts/c1',
    'Global',
    `User-Notifications/${ALICE}`,
    'tv_schedule/1',
    // A declared shape with an id missing.
    'contract/',
    'contract//new-bet',
    'user/',
    `user/${ALICE}/`,
    'user//orders',
    // Anything under user/ beyond the two public topics.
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
    expect(isWebsocketTopic(topic)).toBe(false)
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
  const topicOfLength = (n: number, fill = 'x') => 'contract/'.padEnd(n, fill)
  const bytes = (topics: string[]) =>
    Buffer.byteLength(
      JSON.stringify({
        type: 'unsubscribe',
        txid: Number.MAX_SAFE_INTEGER,
        topics,
      })
    )
  const full = (topic: string) =>
    Array.from({ length: WS_MAX_TOPICS_PER_CONNECTION }, () => topic)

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

  it('accepts as many topics in one message as a connection holds, and no more', () => {
    const topics = (n: number) =>
      Array.from({ length: n }, (_, i) => `contract/${i}`)
    expect(
      parses({
        type: 'subscribe',
        txid: 1,
        topics: topics(WS_MAX_TOPICS_PER_CONNECTION),
      })
    ).toBe(true)
    for (const type of ['subscribe', 'unsubscribe']) {
      expect(
        parses({
          type,
          txid: 1,
          topics: topics(WS_MAX_TOPICS_PER_CONNECTION + 1),
        })
      ).toBe(false)
    }
  })

  it('fits a full list of the longest real topics several times over in the byte cap', () => {
    const longest = websocketTopic(
      'contract/:contractId/user-metrics/:userId',
      'x'.repeat(20),
      ALICE
    )
    expect(bytes(full(longest))).toBeLessThan(WS_MAX_PAYLOAD_BYTES / 2)
  })

  it('fits a full list at the length cap in the byte cap only when it is ASCII', () => {
    // The two limits are separate: topics are capped in characters, the
    // message in bytes.
    const ascii = full(topicOfLength(WS_MAX_TOPIC_LENGTH))
    expect(bytes(ascii)).toBeLessThan(WS_MAX_PAYLOAD_BYTES)

    for (const fill of ['é', '漢', '"', '\\']) {
      const wide = full(topicOfLength(WS_MAX_TOPIC_LENGTH, fill))
      expect(parses({ type: 'subscribe', txid: 1, topics: wide })).toBe(true)
      expect(bytes(wide)).toBeGreaterThan(WS_MAX_PAYLOAD_BYTES)
    }
  })

  it('accepts an identify with a token, with only a uid, or with neither', () => {
    expect(
      parses({ type: 'identify', txid: 1, uid: ALICE, token: 'a.b.c' })
    ).toBe(true)
    // What signs a connection out, and all an older client ever sent.
    expect(parses({ type: 'identify', txid: 1, uid: '' })).toBe(true)
    expect(parses({ type: 'identify', txid: 1 })).toBe(true)
    expect(
      parses({ type: 'identify', txid: 1, uid: ALICE, token: 'x'.repeat(9000) })
    ).toBe(false)
  })
})

describe('mayCarryToken', () => {
  it.each([
    'wss://api.manifold.markets/ws',
    'WSS://api.dev.manifold.markets/ws',
    'ws://localhost:8088/ws',
    'ws://localhost/ws',
    'ws://127.0.0.1:8088/ws',
    'ws://[::1]:8088/ws',
    'ws://api.localhost:8088/ws',
  ])('lets a token go to %s', (url) => {
    expect(mayCarryToken(url)).toBe(true)
  })

  it.each([
    // What web's dev:remote script points at.
    'ws://192.168.1.99:8088/ws',
    'ws://api.manifold.markets/ws',
    'ws://localhost.example.com/ws',
    'ws://example.com/localhost',
    'ws://user@localhost/ws',
    'ws://127.0.0.1.example.com/ws',
    'http://localhost/ws',
    'localhost:8088',
    '',
  ])('keeps a token from %s', (url) => {
    expect(mayCarryToken(url)).toBe(false)
  })
})

describe('identifyRetryDelay', () => {
  it('doubles from two seconds and stops at a minute', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(identifyRetryDelay)).toEqual([
      2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
    ])
  })
})
