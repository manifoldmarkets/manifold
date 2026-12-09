import { WebSocket } from 'ws'
import {
  WS_ACK_CODES,
  WS_MAX_TOPICS_PER_CONNECTION,
} from 'common/api/websockets'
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
    board.identify(ws, board.startIdentify(ws, uid, NOW), { uid, expiresAt })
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
      board.subscribe(ws, [topic])
      expect(receives(topic)).toBe(false)
    }
  )

  it.each(PRIVATE_TOPICS)('%s: not to another user', (topic) => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, [topic])
    expect(identifyAs(BOB)).toBe(true)
    expect(receives(topic)).toBe(false)
  })

  it.each(PRIVATE_TOPICS)('%s: to its own user', (topic) => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, [topic])
    identifyAs(ALICE)
    expect(receives(topic)).toBe(true)
    expect(board.getVerifiedUserId(ws, NOW)).toBe(ALICE)
  })

  it('delivers once the owner identifies, whichever came first', () => {
    const { board, ws, identifyAs, receives } = setup()
    const topic = `user-notifications/${ALICE}`
    board.subscribe(ws, [topic])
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
    board.subscribe(ws, topics)
    for (const topic of topics) expect(receives(topic)).toBe(true)
    identifyAs(BOB)
    for (const topic of topics) expect(receives(topic)).toBe(true)
  })

  it('delivers a topic that is not declared to no one', () => {
    const { board, ws, identifyAs, receives } = setup()
    const topics = [
      'made-up/thing',
      'global/made-up',
      'contract/c1/made-up',
      `user/${ALICE}/secrets`,
      '*',
    ]
    board.subscribe(ws, topics)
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
    board.subscribe(alice, [topic])
    board.subscribe(bob, [topic])
    const identity = (uid: string) => ({ uid, expiresAt: NOW + HOUR })
    board.identify(
      alice,
      board.startIdentify(alice, ALICE, NOW),
      identity(ALICE)
    )
    board.identify(bob, board.startIdentify(bob, BOB, NOW), identity(BOB))
    expect(board.getSubscribers(topic, NOW).map(([ws]) => ws)).toEqual([alice])
  })
})

describe('an identity that changes', () => {
  const topic = `user-notifications/${ALICE}`
  const alice = { uid: ALICE, expiresAt: NOW + HOUR }

  it('stops delivering on sign-out', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, [topic])
    identifyAs(ALICE)
    board.deidentify(ws)
    expect(receives(topic)).toBe(false)
    expect(board.getVerifiedUserId(ws, NOW)).toBeUndefined()
  })

  it('stops delivering when the connection becomes someone else', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, [topic, `user-notifications/${BOB}`])
    identifyAs(ALICE)
    identifyAs(BOB)
    expect(receives(topic)).toBe(false)
    expect(receives(`user-notifications/${BOB}`)).toBe(true)
  })

  it('ends the current user as soon as a message names someone else, before any check', () => {
    for (const claimed of [BOB, undefined, '']) {
      const { board, ws, identifyAs, receives } = setup()
      board.subscribe(ws, [topic])
      identifyAs(ALICE)
      // The token for the other user is still being checked, or never passes.
      board.startIdentify(ws, claimed, NOW)
      expect(receives(topic)).toBe(false)
      expect(board.getVerifiedUserId(ws, NOW)).toBeUndefined()
    }
  })

  it('keeps the current user while a newer token for the same user is checked, and if it fails', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, [topic])
    identifyAs(ALICE)
    board.startIdentify(ws, ALICE, NOW)
    // No identify() follows: the check failed.
    expect(receives(topic)).toBe(true)
    // It still ends when its own token does.
    expect(receives(topic, NOW + HOUR + IDENTITY_EXPIRY_GRACE_MS)).toBe(false)
  })

  it('lapses a little after the token expires, and a new token restores it', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, [topic, 'global'])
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
    board.subscribe(ws, [topic])
    const slow = board.startIdentify(ws, ALICE, NOW)
    const newer = board.startIdentify(ws, ALICE, NOW)
    expect(board.identify(ws, slow, alice)).toBe(false)
    expect(receives(topic)).toBe(false)
    expect(board.identify(ws, newer, alice)).toBe(true)
  })

  it('ignores a check that finishes after sign-out', () => {
    const { board, ws, receives } = setup()
    board.subscribe(ws, [topic])
    const slow = board.startIdentify(ws, ALICE, NOW)
    // The user signs out while the token is still being checked.
    board.deidentify(ws)
    expect(board.identify(ws, slow, alice)).toBe(false)
    expect(receives(topic)).toBe(false)
  })

  it('ignores a check that finishes after the connection closed', () => {
    const { board, ws } = setup()
    const seq = board.startIdentify(ws, ALICE, NOW)
    board.disconnect(ws)
    expect(board.identify(ws, seq, alice)).toBe(false)
    expect(board.clients.size).toBe(0)
  })
})

describe('identify rate limit', () => {
  const topic = `user-notifications/${ALICE}`
  const alice = { uid: ALICE, expiresAt: NOW + HOUR }
  // Sends identify messages until one is refused.
  const useUpBudget = (board: Switchboard, ws: WebSocket) => {
    try {
      for (let i = 0; i < 20; i++) board.startIdentify(ws, ALICE, NOW + i)
    } catch {
      return
    }
    throw new Error('The limit never applied.')
  }

  it('refuses a burst of identify messages, then allows them again', () => {
    const { board, ws } = setup()
    for (let i = 0; i < 10; i++) board.startIdentify(ws, ALICE, NOW + i)
    const refusal = (now: number): unknown => {
      try {
        board.startIdentify(ws, ALICE, now)
        return undefined
      } catch (err) {
        return err
      }
    }
    expect(refusal(NOW + 10)).toBeInstanceOf(WebsocketRequestError)
    expect(refusal(NOW + 59_999)).toMatchObject({
      code: WS_ACK_CODES.rateLimited,
    })
    expect(refusal(NOW + 60_000)).toBeUndefined()
  })

  it('never refuses sign-out', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, [topic])
    identifyAs(ALICE)
    useUpBudget(board, ws)
    expect(() => board.startIdentify(ws, ALICE, NOW + 20)).toThrow()

    board.deidentify(ws)
    expect(receives(topic)).toBe(false)
  })

  it('a sign-out past the limit still cancels a check that is under way', () => {
    const { board, ws, receives } = setup()
    board.subscribe(ws, [topic])
    for (let i = 0; i < 9; i++) board.startIdentify(ws, ALICE, NOW + i)
    const slow = board.startIdentify(ws, ALICE, NOW + 9)
    board.deidentify(ws)
    expect(board.identify(ws, slow, alice)).toBe(false)
    expect(receives(topic)).toBe(false)
  })

  it('a refused message still cancels the earlier check, and still ends a different user', () => {
    const { board, ws, identifyAs, receives } = setup()
    board.subscribe(ws, [topic])
    identifyAs(ALICE)
    for (let i = 0; i < 8; i++) board.startIdentify(ws, ALICE, NOW + i)
    const slow = board.startIdentify(ws, ALICE, NOW + 9)
    expect(receives(topic)).toBe(true)

    // Over the limit, and naming someone else.
    expect(() => board.startIdentify(ws, BOB, NOW + 10)).toThrow(
      WebsocketRequestError
    )
    expect(receives(topic)).toBe(false)
    expect(board.identify(ws, slow, alice)).toBe(false)
    expect(receives(topic)).toBe(false)
  })
})

describe('subscription cap', () => {
  const topics = (n: number, prefix = 'contract/') =>
    Array.from({ length: n }, (_, i) => `${prefix}${i}`)

  it('takes a list as far as the connection has room, in order', () => {
    const { board, ws } = setup()
    const first = topics(WS_MAX_TOPICS_PER_CONNECTION - 1)
    expect(board.subscribe(ws, first)).toBe(first.length)

    expect(board.subscribe(ws, ['answer/1/update', 'answer/2/update'])).toBe(1)
    const held = board.getClient(ws).subscriptions
    expect(held.size).toBe(WS_MAX_TOPICS_PER_CONNECTION)
    expect(held.has('answer/1/update')).toBe(true)
    expect(held.has('answer/2/update')).toBe(false)

    expect(board.subscribe(ws, ['answer/2/update'])).toBe(0)
  })

  it('takes the first topics of a list longer than a connection holds', () => {
    // What a browser from before the client split its messages sends when
    // it reconnects with everything it held.
    const { board, ws } = setup()
    const all = topics(WS_MAX_TOPICS_PER_CONNECTION + 500)
    expect(board.subscribe(ws, all)).toBe(WS_MAX_TOPICS_PER_CONNECTION)
    const held = board.getClient(ws).subscriptions
    expect(held.has(all[0])).toBe(true)
    expect(held.has(all[WS_MAX_TOPICS_PER_CONNECTION - 1])).toBe(true)
    expect(held.has(all[WS_MAX_TOPICS_PER_CONNECTION])).toBe(false)
  })

  it('does not count topics the connection already has, or repeats', () => {
    const { board, ws } = setup()
    const full = topics(WS_MAX_TOPICS_PER_CONNECTION)
    board.subscribe(ws, full)
    expect(board.subscribe(ws, full)).toBe(full.length)
    board.unsubscribe(ws, ['contract/0'])
    expect(board.subscribe(ws, ['answer/1/update', 'answer/1/update'])).toBe(2)
    expect(board.getClient(ws).subscriptions.size).toBe(
      WS_MAX_TOPICS_PER_CONNECTION
    )
  })
})
