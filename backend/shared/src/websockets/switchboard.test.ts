import { WebSocket } from 'ws'
import { WS_MAX_TOPICS_PER_CONNECTION } from 'common/api/websockets'
import {
  IDENTITY_EXPIRY_GRACE_MS,
  Switchboard,
  WebsocketRequestError,
} from './switchboard'

const ALICE = 'alice'
const BOB = 'bob'
const NOW = 1_800_000_000_000
const HOUR = 60 * 60 * 1000

// The switchboard only ever uses a socket as a map key.
const socket = () => ({} as WebSocket)

const setup = () => {
  const board = new Switchboard()
  const ws = socket()
  board.connect(ws)
  const identifyAs = (uid: string, expiresAt = NOW + HOUR) =>
    board.identify(ws, board.startIdentify(ws, NOW), { uid, expiresAt })
  const receives = (topic: string, now = NOW) =>
    board.getSubscribers(topic, now).some(([subscriber]) => subscriber === ws)
  return { board, ws, identifyAs, receives }
}

const PRIVATE_TOPICS = [
  `user-notifications/${ALICE}`,
  `user-notification-status/${ALICE}`,
  `private-user/${ALICE}`,
  `private-user-messages/${ALICE}`,
]

describe('who a topic is delivered to', () => {
  it.each(PRIVATE_TOPICS)(
    "%s: not to a connection that hasn't identified",
    (topic) => {
      const { board, ws, receives } = setup()
      board.subscribe(ws, topic)
      expect(receives(topic)).toBe(false)
    }
  )

  it.each(PRIVATE_TOPICS)('%s: not to another user', (topic) => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, topic)
    expect(identifyAs(BOB)).toBe(true)
    expect(receives(topic)).toBe(false)
  })

  it.each(PRIVATE_TOPICS)('%s: to its own user', (topic) => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, topic)
    identifyAs(ALICE)
    expect(receives(topic)).toBe(true)
    expect(board.getVerifiedUserId(ws, NOW)).toBe(ALICE)
  })

  it('delivers once the owner identifies, whichever came first', () => {
    const { board, ws, identifyAs, receives } = setup()
    const topic = `user-notifications/${ALICE}`
    board.subscribe(ws, topic)
    expect(receives(topic)).toBe(false)
    identifyAs(ALICE)
    expect(receives(topic)).toBe(true)
  })

  it('delivers public topics to everyone, identified or not', () => {
    const { board, ws, identifyAs, receives } = setup()
    const topics = [
      'global',
      'global/new-bet',
      'contract/c1',
      `contract/c1/user-metrics/${ALICE}`,
      `user/${ALICE}`,
      `user/${ALICE}/orders`,
      'refresh-all-clients',
    ]
    board.subscribe(ws, ...topics)
    for (const topic of topics) expect(receives(topic)).toBe(true)
    identifyAs(BOB)
    for (const topic of topics) expect(receives(topic)).toBe(true)
  })

  it('delivers a topic it does not know to no one', () => {
    const { board, ws, identifyAs, receives } = setup()
    const topics = ['made-up/thing', `user/${ALICE}/secrets`, '*']
    board.subscribe(ws, ...topics)
    identifyAs(ALICE)
    for (const topic of topics) expect(receives(topic)).toBe(false)
    // The local debugging wildcard reads its subscribers without the check.
    expect(board.getSubscribersUnchecked('*')).toHaveLength(1)
  })

  it('only delivers to connections subscribed to the topic', () => {
    const { identifyAs, receives } = setup()
    identifyAs(ALICE)
    expect(receives(`user-notifications/${ALICE}`)).toBe(false)
    expect(receives('global')).toBe(false)
  })

  it('keeps two connections apart', () => {
    const board = new Switchboard()
    const [alice, bob] = [socket(), socket()]
    board.connect(alice)
    board.connect(bob)
    const topic = `user-notifications/${ALICE}`
    board.subscribe(alice, topic)
    board.subscribe(bob, topic)
    const identity = (uid: string) => ({ uid, expiresAt: NOW + HOUR })
    board.identify(alice, board.startIdentify(alice, NOW), identity(ALICE))
    board.identify(bob, board.startIdentify(bob, NOW), identity(BOB))
    expect(board.getSubscribers(topic, NOW).map(([ws]) => ws)).toEqual([alice])
  })
})

describe('an identity that changes', () => {
  const topic = `user-notifications/${ALICE}`

  it('stops delivering on sign-out', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, topic)
    identifyAs(ALICE)
    board.deidentify(ws)
    expect(receives(topic)).toBe(false)
    expect(board.getVerifiedUserId(ws, NOW)).toBeUndefined()
  })

  it('stops delivering when the connection becomes someone else', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, topic, `user-notifications/${BOB}`)
    identifyAs(ALICE)
    identifyAs(BOB)
    expect(receives(topic)).toBe(false)
    expect(receives(`user-notifications/${BOB}`)).toBe(true)
  })

  it('lapses a little after the token expires, and a new token restores it', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, topic, 'global')
    const expiresAt = NOW + HOUR
    identifyAs(ALICE, expiresAt)

    expect(receives(topic, expiresAt - 1)).toBe(true)
    expect(receives(topic, expiresAt + IDENTITY_EXPIRY_GRACE_MS - 1)).toBe(true)
    const lapsed = expiresAt + IDENTITY_EXPIRY_GRACE_MS
    expect(receives(topic, lapsed)).toBe(false)
    expect(board.getVerifiedUserId(ws, lapsed)).toBeUndefined()
    // Public topics don't depend on it, and the subscription is kept.
    expect(receives('global', lapsed)).toBe(true)

    identifyAs(ALICE, lapsed + HOUR)
    expect(receives(topic, lapsed)).toBe(true)
  })

  it('ignores a check that finishes after a newer identify message', () => {
    const { board, ws, receives } = setup()
    board.subscribe(ws, topic)
    const slow = board.startIdentify(ws, NOW)
    // The user signs out while the first token is still being checked.
    board.startIdentify(ws, NOW)
    board.deidentify(ws)
    expect(
      board.identify(ws, slow, { uid: ALICE, expiresAt: NOW + HOUR })
    ).toBe(false)
    expect(receives(topic)).toBe(false)
  })

  it('ignores a check that finishes after the connection closed', () => {
    const { board, ws } = setup()
    const seq = board.startIdentify(ws, NOW)
    board.disconnect(ws)
    expect(board.identify(ws, seq, { uid: ALICE, expiresAt: NOW + HOUR })).toBe(
      false
    )
    expect(board.clients.size).toBe(0)
  })

  it('refuses a burst of identify messages, then allows them again', () => {
    const { board, ws } = setup()
    for (let i = 0; i < 10; i++) board.startIdentify(ws, NOW + i)
    expect(() => board.startIdentify(ws, NOW + 10)).toThrow(
      WebsocketRequestError
    )
    expect(() => board.startIdentify(ws, NOW + 59_999)).toThrow(
      WebsocketRequestError
    )
    expect(() => board.startIdentify(ws, NOW + 60_000)).not.toThrow()
  })
})

describe('subscription cap', () => {
  const topics = (n: number, prefix = 'contract/') =>
    Array.from({ length: n }, (_, i) => `${prefix}${i}`)

  it('holds up to the cap and refuses a message that would pass it', () => {
    const { board, ws } = setup()
    board.subscribe(ws, ...topics(WS_MAX_TOPICS_PER_CONNECTION - 1))
    expect(() => board.subscribe(ws, 'answer/1', 'answer/2')).toThrow(
      WebsocketRequestError
    )
    // Nothing from the refused message was added.
    expect(board.getClient(ws).subscriptions.size).toBe(
      WS_MAX_TOPICS_PER_CONNECTION - 1
    )
    board.subscribe(ws, 'answer/1')
    expect(board.getClient(ws).subscriptions.size).toBe(
      WS_MAX_TOPICS_PER_CONNECTION
    )
    expect(() => board.subscribe(ws, 'answer/2')).toThrow(/Too many/)
  })

  it('does not count topics the connection already has, or repeats', () => {
    const { board, ws } = setup()
    const full = topics(WS_MAX_TOPICS_PER_CONNECTION)
    board.subscribe(ws, ...full)
    // What a client sends when it reconnects on the same socket state.
    expect(() => board.subscribe(ws, ...full)).not.toThrow()
    board.unsubscribe(ws, 'contract/0')
    expect(() => board.subscribe(ws, 'answer/1', 'answer/1')).not.toThrow()
    expect(board.getClient(ws).subscriptions.size).toBe(
      WS_MAX_TOPICS_PER_CONNECTION
    )
  })
})
