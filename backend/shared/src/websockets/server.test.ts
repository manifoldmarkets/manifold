// The real websocket server and the real client talking over a local socket,
// with a stand-in for the Firebase token check. (The real check has its own
// test in websocket-auth.test.ts.)

const mockEnv = { localDev: false }
jest.mock('shared/utils', () => ({
  __esModule: true,
  get LOCAL_DEV() {
    return mockEnv.localDev
  },
  log: Object.assign(jest.fn(), {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
  metrics: { inc: jest.fn(), set: jest.fn() },
}))

import { once } from 'node:events'
import { createServer, Server as HttpServer } from 'node:http'
import { AddressInfo } from 'node:net'
import { Server as WebSocketServer, WebSocket } from 'ws'
import { APIRealtimeClient, RealtimeUser } from 'common/api/websocket-client'
import {
  ServerMessage,
  WS_ACK_CODES,
  WS_MAX_PAYLOAD_BYTES,
  WS_MAX_TOPICS_PER_CONNECTION,
  WS_MAX_TOPIC_LENGTH,
} from 'common/api/websockets'
import { websocketTopic, WebsocketTopic } from 'common/api/websocket-topics'
import { log } from 'shared/utils'
import {
  broadcast,
  InvalidCredentialError,
  listen,
  MessageParseError,
  WebsocketAuthenticator,
} from './server'
import { ClientIdentity, IDENTITY_EXPIRY_GRACE_MS } from './switchboard'

const ALICE = 'alice'
const BOB = 'bob'
const HOUR = 60 * 60 * 1000
// Broadcast last, so a client that has seen it has seen everything before it.
const DONE = websocketTopic('test/:name', 'done')

// Stands in for a Firebase ID token: "valid|<uid>|<expiry in ms>|<n>". A
// token that starts with "down" is one the check cannot be made for just now.
// Anything else is no good.
let tokens = 0
const tokenFor = (uid: string, expiresAt = Date.now() + HOUR) =>
  `valid|${uid}|${expiresAt}|${tokens++}`
const authenticate = jest.fn<
  ReturnType<WebsocketAuthenticator>,
  Parameters<WebsocketAuthenticator>
>(async ({ token }) => {
  const [kind, uid, expiresAt] = (token ?? '').split('|')
  if (kind === 'down') throw new Error('Could not fetch the public keys.')
  if (kind !== 'valid') throw new InvalidCredentialError('Not one of ours.')
  return { uid, expiresAt: Number(expiresAt) }
})
/** Makes the next token check wait until `finish` is called. */
const holdNextCheck = () => {
  let finish: (identity: ClientIdentity) => void = () => {}
  authenticate.mockImplementationOnce(
    () => new Promise((resolve) => (finish = resolve))
  )
  return (uid: string) => finish({ uid, expiresAt: Date.now() + HOUR })
}

const signedIn = (uid: string, token = tokenFor(uid)): RealtimeUser => ({
  uid,
  getToken: async () => token,
})

let httpServer: HttpServer
let wss: WebSocketServer
let url: string
const clients: APIRealtimeClient[] = []
const sockets: WebSocket[] = []

beforeAll(async () => {
  delete process.env.REDIS_URL
  // Node 20 has no WebSocket global; the client expects the browser's.
  Object.assign(globalThis, { WebSocket })
  httpServer = createServer()
  wss = listen(httpServer, '/ws', authenticate)
  httpServer.listen(0, '127.0.0.1')
  await once(httpServer, 'listening')
  url = `ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}/ws`
})

afterEach(() => {
  for (const client of clients.splice(0)) client.close()
  for (const socket of sockets.splice(0)) socket.terminate()
  mockEnv.localDev = false
  jest.clearAllMocks()
  jest.restoreAllMocks()
})

afterAll(async () => {
  wss.close()
  await new Promise((resolve) => httpServer.close(resolve))
})

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 600 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  if (!condition()) throw new Error('Timed out waiting.')
}

/** A connected client, listening to `topics`. */
const connect = async (topics: string[], user?: RealtimeUser) => {
  const client = new APIRealtimeClient(url)
  clients.push(client)
  await until(() => client.state === WebSocket.OPEN)
  const received: ServerMessage<'broadcast'>[] = []
  await client.subscribe([...topics, DONE], (msg) => received.push(msg))
  if (user) await client.setUser(user)
  /** Waits for a socket the client has just opened to be subscribed again. */
  const ready = () =>
    until(() => client.state === WebSocket.OPEN && client.confirmed.has(DONE))
  /** The topics of everything delivered since the last call. */
  const delivered = async () => {
    broadcast(DONE, {})
    await until(() => received.some((msg) => msg.topic === DONE))
    return received
      .splice(0)
      .map((msg) => msg.topic)
      .filter((topic) => topic !== DONE)
  }
  return { client, received, ready, delivered }
}

/** A bare socket, for sending what the client class never would. */
const connectRaw = async () => {
  const ws = new WebSocket(url)
  sockets.push(ws)
  await once(ws, 'open')
  const topics: string[] = []
  const acks = new Map<number | undefined, ServerMessage<'ack'>>()
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString())
    if (msg.type === 'ack') acks.set(msg.txid, msg)
    else topics.push(msg.topic)
  })
  let nextTxid = 100
  /** Sends a message and waits for the answer with its number. */
  const send = async (msg: {
    type: string
    txid?: number
    [field: string]: unknown
  }): Promise<ServerMessage<'ack'>> => {
    const txid = msg.txid ?? nextTxid++
    ws.send(JSON.stringify({ ...msg, txid }))
    await until(() => acks.has(txid))
    return acks.get(txid)!
  }
  /** The topics of everything delivered so far. */
  const delivered = async () => {
    await send({ type: 'subscribe', topics: [DONE] })
    broadcast(DONE, {})
    await until(() => topics.includes(DONE))
    return topics.splice(0).filter((topic) => topic !== DONE)
  }
  return { ws, send, acks, delivered }
}

const PRIVATE_TOPICS = [
  websocketTopic('user-notifications/:userId', ALICE),
  websocketTopic('user-notification-status/:userId', ALICE),
  websocketTopic('private-user/:userId', ALICE),
  websocketTopic('private-user-messages/:userId', ALICE),
]
const PUBLIC_TOPICS = [
  websocketTopic('global/new-bet'),
  websocketTopic('user/:userId', ALICE),
]
const ALL_TOPICS: string[] = [...PRIVATE_TOPICS, ...PUBLIC_TOPICS]
const PUBLIC: string[] = PUBLIC_TOPICS
const broadcastAll = () => {
  for (const topic of [...PRIVATE_TOPICS, ...PUBLIC_TOPICS])
    broadcast(topic, { secret: topic })
}

describe('private topics', () => {
  it('sends a connection that never identifies the public topics only', async () => {
    // This is also every browser tab loaded before the client sent a token.
    const { delivered } = await connect(ALL_TOPICS)
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
    expect(authenticate).not.toHaveBeenCalled()
  })

  it('sends a user their own topics, with the data', async () => {
    const topic = websocketTopic('user-notifications/:userId', ALICE)
    const { client, received } = await connect([topic], signedIn(ALICE))
    broadcast(topic, { notification: { id: 'n1' } })
    await until(() => received.length > 0)
    expect(received).toEqual([
      { type: 'broadcast', topic, data: { notification: { id: 'n1' } } },
    ])
    expect(client.identity.confirmed).toBeDefined()
  })

  it("does not send a signed-in user someone else's topics", async () => {
    const alice = await connect(ALL_TOPICS, signedIn(ALICE))
    const bob = await connect(ALL_TOPICS, signedIn(BOB))
    broadcastAll()
    expect(await alice.delivered()).toEqual(ALL_TOPICS)
    expect(await bob.delivered()).toEqual(PUBLIC)
  })

  it('believes the token, not the uid sent beside it', async () => {
    const { delivered } = await connect(
      ALL_TOPICS,
      signedIn(ALICE, tokenFor(BOB))
    )
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
  })

  it('refuses a uid with no token, or with a token that does not check out', async () => {
    const { send, delivered } = await connectRaw()
    expect(await send({ type: 'identify', txid: 1, uid: ALICE })).toEqual({
      type: 'ack',
      txid: 1,
      success: false,
      error: 'Could not verify that token.',
      code: WS_ACK_CODES.invalidCredential,
    })
    expect(
      await send({ type: 'identify', txid: 2, uid: ALICE, token: 'forged' })
    ).toMatchObject({ txid: 2, success: false })
    // Subscribing is still accepted; it just never delivers.
    expect(
      await send({ type: 'subscribe', txid: 3, topics: ALL_TOPICS })
    ).toEqual({ type: 'ack', txid: 3, success: true })

    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
    // A refusal isn't a server error, and the token is never logged.
    expect(log.error).not.toHaveBeenCalled()
    expect(JSON.stringify(jest.mocked(log.debug).mock.calls)).not.toContain(
      'forged'
    )
  })

  it('stops once the token has expired, until the client sends a newer one', async () => {
    const lapsed = Date.now() - IDENTITY_EXPIRY_GRACE_MS - 1000
    let token = tokenFor(ALICE, lapsed)
    const { client, delivered } = await connect(ALL_TOPICS, {
      uid: ALICE,
      getToken: async () => token,
    })
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)

    // What the client's heartbeat does once Firebase has refreshed the token.
    token = tokenFor(ALICE)
    await client.syncIdentity()
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
  })

  it('identifies again by itself after a reconnect', async () => {
    const { client, ready, delivered } = await connect(
      ALL_TOPICS,
      signedIn(ALICE)
    )
    const first = client.ws
    // Drop the connection from the server's side.
    for (const socket of wss.clients) socket.terminate()
    await until(() => client.state === WebSocket.CLOSED)
    client.connect()
    expect(client.ws).not.toBe(first)
    await ready()
    await until(() => client.identity.confirmed !== undefined)

    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
    expect(authenticate).toHaveBeenCalledTimes(2)
  })

  it('survives a connection that closes while its token is being checked', async () => {
    const finish = holdNextCheck()
    const { ws } = await connectRaw()
    ws.send(
      JSON.stringify({ type: 'identify', txid: 1, uid: ALICE, token: 'slow' })
    )
    await until(() => authenticate.mock.calls.length === 1)
    ws.terminate()
    await until(() => wss.clients.size === 0)
    finish(ALICE)

    const { delivered } = await connect(ALL_TOPICS)
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
    expect(log.error).not.toHaveBeenCalled()
  })
})

describe('signing out and switching accounts', () => {
  it('stops on sign-out, and starts for whoever signs in next', async () => {
    const topics = [...ALL_TOPICS, `user-notifications/${BOB}`]
    const { client, ready, delivered } = await connect(topics, signedIn(ALICE))
    const first = client.ws
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)

    await client.setUser(undefined)
    // The socket Alice was known on is gone, not just told to forget her.
    expect(client.ws).not.toBe(first)
    await ready()
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)

    await client.setUser(signedIn(BOB))
    await until(() => client.identity.confirmed !== undefined)
    broadcastAll()
    broadcast(websocketTopic('user-notifications/:userId', BOB), {})
    expect(await delivered()).toEqual([...PUBLIC, `user-notifications/${BOB}`])
  })

  it('does not become the user after sign-out, when their check finishes late', async () => {
    // The identify goes out, the server takes its time, the user signs out.
    const finish = holdNextCheck()
    const { client, ready, delivered } = await connect(ALL_TOPICS)
    const first = client.ws
    void client.setUser(signedIn(ALICE))
    await until(() => authenticate.mock.calls.length === 1)
    expect(client.identity).toMatchObject({ offered: true })
    expect(client.identity.confirmed).toBeUndefined()

    await client.setUser(undefined)
    expect(client.ws).not.toBe(first)
    await ready()
    finish(ALICE)

    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
  })

  it('ends the previous user at once on a switch, without waiting for the next token', async () => {
    const { client, ready, delivered } = await connect(
      ALL_TOPICS,
      signedIn(ALICE)
    )
    const first = client.ws
    // Bob's token doesn't arrive.
    let giveUp: (err: Error) => void = () => {}
    const stalled = new Promise<string>((_, reject) => (giveUp = reject))
    void client.setUser({ uid: BOB, getToken: () => stalled })
    expect(client.ws).not.toBe(first)
    await ready()
    await until(() => client.identityRun !== undefined)
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)

    // The stalled token holds nothing else up: a sign-in after it works.
    await client.setUser(signedIn(ALICE))
    await until(() => client.identity.confirmed !== undefined)
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)

    // Bob's token failing at last changes nothing for Alice.
    giveUp(new Error('offline'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.identity).toMatchObject({ failures: 0, retryAt: 0 })
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
  })

  it('ends the previous user on the server when the next credential is pending or refused', async () => {
    const { send, delivered } = await connectRaw()
    await send({ type: 'subscribe', topics: ALL_TOPICS })
    const alice = { type: 'identify', uid: ALICE, token: tokenFor(ALICE) }
    expect(await send(alice)).toMatchObject({ success: true })
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)

    // Refused.
    expect(
      await send({ type: 'identify', uid: BOB, token: 'forged' })
    ).toMatchObject({ success: false })
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)

    // Pending.
    expect(await send(alice)).toMatchObject({ success: true })
    const finish = holdNextCheck()
    const pending = send({ type: 'identify', uid: BOB, token: tokenFor(BOB) })
    await until(() => authenticate.mock.calls.length === 4)
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
    finish(BOB)
    expect(await pending).toMatchObject({ success: true })
  })

  it('keeps a user whose newer token is refused or cannot be checked', async () => {
    let token = tokenFor(ALICE)
    const { client, delivered } = await connect(ALL_TOPICS, {
      uid: ALICE,
      getToken: async () => token,
    })
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})
    for (const next of ['garbled', 'down']) {
      token = next
      client.identity.retryAt = 0
      await client.syncIdentity()
      broadcastAll()
      expect(await delivered()).toEqual(ALL_TOPICS)
    }
    expect(error).toHaveBeenCalledTimes(2)
  })

  it('signs out a connection that has used up its identify messages', async () => {
    const { send, delivered } = await connectRaw()
    await send({ type: 'subscribe', topics: ALL_TOPICS })
    const identify = () =>
      send({ type: 'identify', uid: ALICE, token: tokenFor(ALICE) })
    for (let i = 0; i < 10; i++) {
      expect(await identify()).toMatchObject({ success: true })
    }
    expect(await identify()).toMatchObject({
      success: false,
      code: WS_ACK_CODES.rateLimited,
    })
    expect(authenticate).toHaveBeenCalledTimes(10)
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)

    expect(await send({ type: 'identify', uid: '' })).toMatchObject({
      success: true,
    })
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
  })

  it('a sign-out cancels a check that is still under way', async () => {
    const { send, delivered } = await connectRaw()
    await send({ type: 'subscribe', topics: ALL_TOPICS })
    const finish = holdNextCheck()
    const pending = send({
      type: 'identify',
      uid: ALICE,
      token: tokenFor(ALICE),
    })
    await until(() => authenticate.mock.calls.length === 1)
    expect(await send({ type: 'identify' })).toMatchObject({ success: true })
    finish(ALICE)
    expect(await pending).toMatchObject({
      success: false,
      code: WS_ACK_CODES.superseded,
    })
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
  })
})

describe('what the client sends to identify', () => {
  const identifyFrames = (client: APIRealtimeClient) => {
    const frames: Record<string, unknown>[] = []
    const send = client.ws.send.bind(client.ws)
    client.ws.send = ((data: string) => {
      const frame = JSON.parse(data)
      if (frame.type === 'identify') frames.push(frame)
      send(data)
    }) as typeof client.ws.send
    return frames
  }
  const quiet = () => jest.spyOn(console, 'error').mockImplementation(() => {})

  it('always includes a string uid, which API servers before the token require', async () => {
    const token = tokenFor(ALICE)
    const { client } = await connect([])
    const frames = identifyFrames(client)
    await client.setUser(signedIn(ALICE, token))
    expect(frames).toEqual([
      { type: 'identify', txid: expect.any(Number), uid: ALICE, token },
    ])
  })

  it('sends nothing while signed out, and each token once', async () => {
    const { client } = await connect([])
    const first = client.ws
    const frames = identifyFrames(client)
    await client.setUser(undefined)
    await client.syncIdentity()
    expect(frames).toHaveLength(0)
    // Nothing was ever offered on this socket, so there is nothing to drop.
    expect(client.ws).toBe(first)

    const alice = signedIn(ALICE)
    await Promise.all([client.setUser(alice), client.syncIdentity()])
    await client.setUser(alice)
    await client.syncIdentity()
    expect(frames).toHaveLength(1)
  })

  it('sends a token the server calls invalid once, and the next token once', async () => {
    quiet()
    let token = 'garbled'
    const { client } = await connect([])
    const frames = identifyFrames(client)
    await client.setUser({ uid: ALICE, getToken: async () => token })
    for (let i = 0; i < 4; i++) await client.syncIdentity()
    expect(frames).toHaveLength(1)
    expect(client.identity).toMatchObject({ failures: 0, retryAt: 0 })

    token = tokenFor(ALICE)
    await client.syncIdentity()
    expect(frames).toHaveLength(2)
    expect(client.identity.confirmed).toBeDefined()
  })

  it('keeps trying a token that could not be checked, waiting longer each time', async () => {
    quiet()
    const { client, delivered } = await connect(ALL_TOPICS)
    const frames = identifyFrames(client)
    await client.setUser(signedIn(ALICE, 'down'))
    expect(frames).toHaveLength(1)

    // Not again before the wait is over.
    const waits: number[] = []
    for (let i = 0; i < 5; i++) {
      waits.push(client.identity.retryAt - Date.now())
      await client.syncIdentity()
      expect(frames).toHaveLength(1 + i)
      // The wait is over.
      client.identity.retryAt = 0
      await client.syncIdentity()
      expect(frames).toHaveLength(2 + i)
    }
    expect(waits.map((ms) => Math.round(ms / 1000))).toEqual([2, 4, 8, 16, 32])
    expect(client.identity.failures).toBe(6)

    // The same token works once the check can be made.
    authenticate.mockImplementationOnce(async () => ({
      uid: ALICE,
      expiresAt: Date.now() + HOUR,
    }))
    client.identity.retryAt = 0
    await client.syncIdentity()
    expect(client.identity).toMatchObject({ failures: 0, retryAt: 0 })
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
  })

  it('tries again later when the app cannot produce the token', async () => {
    quiet()
    let fail = true
    const token = tokenFor(ALICE)
    const { client } = await connect([])
    const frames = identifyFrames(client)
    await client.setUser({
      uid: ALICE,
      getToken: async () => {
        if (fail) throw new Error('offline')
        return token
      },
    })
    expect(frames).toHaveLength(0)
    expect(client.identity.failures).toBe(1)

    fail = false
    client.identity.retryAt = 0
    await client.syncIdentity()
    expect(frames).toHaveLength(1)
  })

  it('does not send a token over an unencrypted connection to another machine', async () => {
    quiet()
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const getToken = jest.fn(async () => tokenFor(ALICE))
    const { client } = await connect([])
    const frames = identifyFrames(client)
    // As web's dev:remote script would have it.
    client.url = 'ws://192.168.1.99:8088/ws'
    await client.setUser({ uid: ALICE, getToken })
    await client.syncIdentity()
    expect(frames).toHaveLength(0)
    expect(getToken).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)

    // A uid with no token is no secret (LOCAL_ONLY development).
    await client.setUser({ uid: BOB })
    expect(frames).toEqual([expect.objectContaining({ uid: BOB })])
    expect(frames[0]).not.toHaveProperty('token')
  })
})

describe("when the user's own topics start to arrive", () => {
  it('tells listeners once per socket, not on every new token', async () => {
    let token = tokenFor(ALICE)
    const { client, ready } = await connect(ALL_TOPICS)
    const active = jest.fn()
    const stop = client.onIdentified(active)

    await client.setUser({ uid: ALICE, getToken: async () => token })
    expect(active).toHaveBeenCalledTimes(1)

    // A refreshed token: the topics never stopped.
    token = tokenFor(ALICE)
    await client.syncIdentity()
    expect(active).toHaveBeenCalledTimes(1)

    // A new socket starts from nothing.
    for (const socket of wss.clients) socket.terminate()
    await until(() => client.state === WebSocket.CLOSED)
    client.connect()
    await ready()
    await until(() => active.mock.calls.length === 2)

    stop()
    await client.setUser(undefined)
    await client.setUser({ uid: ALICE, getToken: async () => token })
    expect(active).toHaveBeenCalledTimes(2)
  })

  it('has delivery working by the time it tells them', async () => {
    const topic = websocketTopic('user-notifications/:userId', ALICE)
    const { client, received } = await connect([topic])
    // A notification made while the token is still being checked is missed.
    const finish = holdNextCheck()
    const identified = client.setUser(signedIn(ALICE))
    await until(() => authenticate.mock.calls.length === 1)
    broadcast(topic, { notification: { id: 'missed' } })

    // The listener is where a hook fetches again, to pick that one up.
    client.onIdentified(() =>
      broadcast(topic, { notification: { id: 'after' } })
    )
    finish(ALICE)
    await identified
    await until(() => received.length > 0)
    expect(received.map((msg) => msg.data)).toEqual([
      { notification: { id: 'after' } },
    ])
  })

  it('does not tell them when the token is refused', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = await connect([])
    const active = jest.fn()
    client.onIdentified(active)
    await client.setUser(signedIn(ALICE, 'garbled'))
    await client.setUser(signedIn(BOB, 'down'))
    expect(active).not.toHaveBeenCalled()
  })
})

describe('the local debugging wildcard', () => {
  it('carries public broadcasts only', async () => {
    mockEnv.localDev = true
    const { send, acks, ws } = await connectRaw()
    const seen: { topics: string[]; data: unknown }[] = []
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.topic === '*') seen.push({ topics: msg.topics, data: msg.data })
    })
    await send({ type: 'subscribe', topics: ['*'] })

    broadcastAll()
    // Not declared anywhere, so not known to be public.
    broadcast('made-up/topic' as WebsocketTopic, { secret: 'made-up' })
    broadcast(DONE, {})
    await until(() => seen.some(({ topics }) => topics.includes(DONE)))

    expect(seen.map(({ topics }) => topics)).toEqual([
      ...PUBLIC.map((topic) => [topic]),
      [DONE],
    ])
    expect(JSON.stringify(seen)).not.toContain('user-notifications')
    expect(JSON.stringify(seen)).not.toContain('made-up')
    expect(acks.size).toBe(1)
  })

  it('is off outside local development', async () => {
    const { send, ws } = await connectRaw()
    const seen: string[] = []
    ws.on('message', (data) => seen.push(JSON.parse(data.toString()).topic))
    await send({ type: 'subscribe', topics: ['*', DONE] })
    broadcastAll()
    broadcast(DONE, {})
    await until(() => seen.includes(DONE))
    expect(seen).not.toContain('*')
  })
})

describe('subscriptions the server has no room for', () => {
  const many = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => `contract/${from + i}`)

  it('takes the first topics of a list longer than a connection holds, and says how many', async () => {
    // A browser from before the client split its messages sends everything
    // it holds in one message when it reconnects.
    const { send, delivered } = await connectRaw()
    const topics = [
      ...PUBLIC,
      ...many(WS_MAX_TOPICS_PER_CONNECTION),
      'contract/last',
    ]
    expect(await send({ type: 'subscribe', txid: 7, topics })).toEqual({
      type: 'ack',
      txid: 7,
      success: false,
      error: expect.stringContaining('Too many subscriptions'),
      code: WS_ACK_CODES.overCapacity,
      accepted: WS_MAX_TOPICS_PER_CONNECTION,
    })
    // It keeps what fitted, public topics included, and stays connected.
    // (One topic is dropped so the helper has room for its own.)
    await send({ type: 'unsubscribe', topics: ['contract/1'] })
    broadcastAll()
    broadcast(websocketTopic('contract/:contractId', 'last'), {})
    broadcast(websocketTopic('contract/:contractId', '0'), {})
    expect(await delivered()).toEqual([...PUBLIC, 'contract/0'])
    expect(log.error).not.toHaveBeenCalled()
  })

  it('takes part of a message that passes the limit, and says how much', async () => {
    const { send } = await connectRaw()
    expect(
      await send({
        type: 'subscribe',
        topics: many(WS_MAX_TOPICS_PER_CONNECTION - 2),
      })
    ).toMatchObject({ success: true })
    expect(
      await send({ type: 'subscribe', topics: many(5, 1_000_000) })
    ).toMatchObject({
      success: false,
      code: WS_ACK_CODES.overCapacity,
      accepted: 2,
    })
  })

  it('keeps a refused topic wanted, and subscribes to it once there is room', async () => {
    const { client } = await connect([])
    const handler = jest.fn()
    // DONE is the one topic it already has.
    await client.subscribe(many(WS_MAX_TOPICS_PER_CONNECTION - 1), () => {})
    expect(client.confirmed.size).toBe(WS_MAX_TOPICS_PER_CONNECTION)

    await expect(client.subscribe(['contract/extra'], handler)).rejects.toThrow(
      'no room'
    )
    expect(client.full).toBe(true)
    expect(client.subscriptions.has('contract/extra')).toBe(true)
    expect(client.confirmed.has('contract/extra')).toBe(false)

    // A second listener on the same topic doesn't make it look subscribed.
    const second = jest.fn()
    await client.subscribe(['contract/extra'], second)
    expect(client.confirmed.has('contract/extra')).toBe(false)
    broadcast(websocketTopic('contract/:contractId', 'extra'), { n: 1 })

    // Room is made, and the client asks again by itself.
    await client.unsubscribe([DONE], client.subscriptions.get(DONE)![0])
    await until(() => client.confirmed.has('contract/extra'))
    expect(client.full).toBe(false)
    broadcast(websocketTopic('contract/:contractId', 'extra'), { n: 2 })
    await until(() => handler.mock.calls.length > 0)
    expect(handler.mock.calls).toEqual([
      [expect.objectContaining({ data: { n: 2 } })],
    ])
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('records which part of a split subscribe the server took', async () => {
    const { client } = await connect([])
    const topics = many(WS_MAX_TOPICS_PER_CONNECTION + 1500)
    const sent: number[] = []
    const send = client.ws.send.bind(client.ws)
    client.ws.send = ((data: string) => {
      const frame = JSON.parse(data)
      if (frame.type === 'subscribe') sent.push(frame.topics.length)
      send(data)
    }) as typeof client.ws.send

    await expect(client.subscribe(topics, () => {})).rejects.toThrow('1501')
    expect(sent).toEqual([...Array(11).fill(1000), 500])
    // DONE took one place, so all but the last 1,501 fitted.
    expect(client.confirmed.size).toBe(WS_MAX_TOPICS_PER_CONNECTION)
    expect(client.confirmed.has(topics[WS_MAX_TOPICS_PER_CONNECTION - 2])).toBe(
      true
    )
    expect(client.confirmed.has(topics[WS_MAX_TOPICS_PER_CONNECTION - 1])).toBe(
      false
    )
    expect(client.sending.size).toBe(0)
  })

  it('sends again what a new socket has not confirmed', async () => {
    const { client, ready, delivered } = await connect(PUBLIC)
    for (const socket of wss.clients) socket.terminate()
    await until(() => client.state === WebSocket.CLOSED)
    expect(client.confirmed.size).toBeGreaterThan(0)
    client.connect()
    expect(client.confirmed.size).toBe(0)
    await ready()
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
  })
})

describe('limits on a message', () => {
  it('answers a refused message with its number', async () => {
    const { send, ws } = await connectRaw()
    const long = 'contract/'.padEnd(WS_MAX_TOPIC_LENGTH + 1, 'x')
    expect(
      await send({ type: 'subscribe', txid: 41, topics: ['contract/c1', long] })
    ).toEqual({
      type: 'ack',
      txid: 41,
      success: false,
      error: 'Error parsing message.',
    })
    expect(
      await send({ type: 'identify', txid: 42, token: 'x'.repeat(9000) })
    ).toMatchObject({ txid: 42, success: false })
    expect(await send({ type: 'nonsense', txid: 43 })).toMatchObject({
      txid: 43,
      success: false,
    })
    expect(await send({ type: 'ping', txid: 44 })).toEqual({
      type: 'ack',
      txid: 44,
      success: true,
    })
    expect(ws.readyState).toBe(WebSocket.OPEN)
  })

  it('answers without a number only when the message had none', async () => {
    const { ws, acks } = await connectRaw()
    ws.send(JSON.stringify({ type: 'ping', txid: 'seven' }))
    ws.send('not json')
    ws.send(JSON.stringify([1, 2, 3]))
    await until(() => acks.has(undefined))
    expect(acks.get(undefined)).toMatchObject({ success: false })
    expect(acks.size).toBe(1)
  })

  it('looks at no more of a topic list than a connection can hold', async () => {
    const { send } = await connectRaw()
    // Fits in the byte cap many times over, and is far too long.
    const topics = Array.from({ length: 300_000 }, () => 'a')
    expect(await send({ type: 'subscribe', topics })).toMatchObject({
      success: false,
      code: WS_ACK_CODES.overCapacity,
      accepted: WS_MAX_TOPICS_PER_CONNECTION,
    })
    expect(await send({ type: 'unsubscribe', topics })).toMatchObject({
      success: false,
      code: WS_ACK_CODES.overCapacity,
      accepted: WS_MAX_TOPICS_PER_CONNECTION,
    })
  })

  it('refuses a list of bad topics with one error, not one each', async () => {
    const { send } = await connectRaw()
    const topics = Array.from({ length: 300_000 }, () => 7)
    expect(await send({ type: 'subscribe', txid: 9, topics })).toEqual({
      type: 'ack',
      txid: 9,
      success: false,
      error: 'Error parsing message.',
    })
    const [error] = jest.mocked(log.error).mock.calls[0]
    expect(error).toBeInstanceOf(MessageParseError)
    expect((error as MessageParseError).details).toEqual([
      { field: 'topics.0', error: expect.any(String) },
    ])
  })

  it('closes a connection that sends a message over the payload cap', async () => {
    const { ws } = await connectRaw()
    ws.send('x'.repeat(WS_MAX_PAYLOAD_BYTES + 1))
    const [code] = await once(ws, 'close')
    expect(code).toBe(1009)
  })

  it('closes on a full list of long non-ASCII topics, which the byte cap catches first', async () => {
    // Each topic is within the length limit and the list within the count,
    // but together they are more bytes than a message may be.
    const { ws } = await connectRaw()
    const topics = Array.from({ length: WS_MAX_TOPICS_PER_CONNECTION }, () =>
      'é'.repeat(WS_MAX_TOPIC_LENGTH)
    )
    ws.send(JSON.stringify({ type: 'subscribe', txid: 1, topics }))
    const [code] = await once(ws, 'close')
    expect(code).toBe(1009)
  })
})
