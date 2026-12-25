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

// Stands in for a Firebase ID token: "valid|<uid>|<expiry in ms>|<n>".
// Anything else is refused, as a bad token or a failed check would be.
let tokens = 0
const tokenFor = (uid: string, expiresAt = Date.now() + HOUR) =>
  `valid|${uid}|${expiresAt}|${tokens++}`
const authenticate = jest.fn<
  ReturnType<WebsocketAuthenticator>,
  Parameters<WebsocketAuthenticator>
>(async ({ token }) => {
  const [kind, uid, expiresAt] = (token ?? '').split('|')
  if (kind !== 'valid') throw new Error('Could not vouch for it.')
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
const quiet = () => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  return jest.spyOn(console, 'warn').mockImplementation(() => {})
}

/** A connected client, listening to `topics`. */
const connect = async (topics: string[], user?: RealtimeUser) => {
  const client = new APIRealtimeClient(url)
  clients.push(client)
  const received: ServerMessage<'broadcast'>[] = []
  /**
   * Waits for the client's current socket to be open and for the server to
   * have its topics. (The ping is answered after the subscribe sent before it.)
   */
  const ready = async () => {
    await until(() => client.state === WebSocket.OPEN)
    await client.sendMessage('ping', {})
  }
  await ready()
  await client.subscribe([...topics, DONE], (msg) => received.push(msg))
  if (user) await client.setUser(user)
  /** The topics of everything delivered since the last call. */
  const delivered = async () => {
    broadcast(DONE, {})
    await until(() => received.some((msg) => msg.topic === DONE))
    return received
      .splice(0)
      .map((msg) => msg.topic)
      .filter((topic) => topic !== DONE)
  }
  const identified = () =>
    until(() => client.connection.confirmed !== undefined)
  return { client, received, ready, delivered, identified }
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

/** The frames of one type that a client sends on its current socket. */
const framesSent = (client: APIRealtimeClient, type: string) => {
  const frames: Record<string, unknown>[] = []
  const { ws } = client
  const send = ws.send.bind(ws)
  ws.send = ((data: string) => {
    const frame = JSON.parse(data)
    if (frame.type === type) frames.push(frame)
    send(data)
  }) as typeof ws.send
  return frames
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
const many = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `contract/${from + i}`)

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
    expect(client.connection.confirmed).toBeDefined()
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
      code: WS_ACK_CODES.unverified,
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

  it('subscribes and identifies again by itself after a reconnect', async () => {
    const { client, ready, delivered, identified } = await connect(
      ALL_TOPICS,
      signedIn(ALICE)
    )
    const first = client.connection
    // Drop the connection from the server's side.
    for (const socket of wss.clients) socket.terminate()
    await until(() => first.retired)
    client.connect()
    expect(client.connection).not.toBe(first)
    await ready()
    await identified()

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
    const { client, ready, delivered, identified } = await connect(
      topics,
      signedIn(ALICE)
    )
    const first = client.connection
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)

    await client.setUser(undefined)
    // The socket Alice was known on is gone, not just told to forget her.
    expect(first.retired).toBe(true)
    expect(client.connection).not.toBe(first)
    // Public topics carry on, on the new socket.
    await ready()
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)

    await client.setUser(signedIn(BOB))
    await identified()
    broadcastAll()
    broadcast(websocketTopic('user-notifications/:userId', BOB), {})
    expect(await delivered()).toEqual([...PUBLIC, `user-notifications/${BOB}`])
  })

  it('makes a new connection for every change of user once one has identified, and only then', async () => {
    const token = tokenFor(ALICE)
    const { client, ready, identified } = await connect([])
    const first = client.connection

    // Nobody yet, and then the first sign-in: nothing to shed.
    await client.setUser(undefined)
    await client.setUser(signedIn(ALICE, token))
    expect(client.connection).toBe(first)
    expect(first.confirmed).toBeDefined()

    // The same user again, with the same or a newer token.
    await client.setUser(signedIn(ALICE, token))
    await client.setUser(signedIn(ALICE))
    expect(client.connection).toBe(first)

    // Someone else, and then nobody.
    void client.setUser(signedIn(BOB))
    const second = client.connection
    expect(second).not.toBe(first)
    expect(first.retired).toBe(true)
    await ready()
    await identified()
    void client.setUser(undefined)
    expect(client.connection).not.toBe(second)
    expect(second.retired).toBe(true)
    await until(() => wss.clients.size === 1)
  })

  it('does not become the user after sign-out, when their check finishes late', async () => {
    // The identify goes out, the server takes its time, the user signs out.
    const finish = holdNextCheck()
    const { client, ready, delivered } = await connect(ALL_TOPICS)
    const first = client.connection
    void client.setUser(signedIn(ALICE))
    await until(() => authenticate.mock.calls.length === 1)
    expect(first.identityStarted).toBe(true)
    expect(first.confirmed).toBeUndefined()

    await client.setUser(undefined)
    expect(client.connection).not.toBe(first)
    await ready()
    finish(ALICE)

    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
    expect(first.confirmed).toBeUndefined()
  })

  it('ends the previous user at once on a switch, without waiting for the next token', async () => {
    const { client, ready, delivered, identified } = await connect(
      ALL_TOPICS,
      signedIn(ALICE)
    )
    const first = client.connection
    // Bob's token doesn't arrive.
    let giveUp: (err: Error) => void = () => {}
    const stalled = new Promise<string>((_, reject) => (giveUp = reject))
    void client.setUser({ uid: BOB, getToken: () => stalled })
    expect(first.retired).toBe(true)
    await ready()
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)

    // The stalled token holds nothing else up: a sign-in after it works.
    const waiting = client.connection
    await client.setUser(signedIn(ALICE))
    expect(waiting.retired).toBe(true)
    await ready()
    await identified()
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)

    // Bob's token failing at last changes nothing for Alice.
    quiet()
    giveUp(new Error('offline'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(client.connection).toMatchObject({ failures: 0, retryAt: 0 })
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

  it('keeps a user whose newer token is refused', async () => {
    quiet()
    let token = tokenFor(ALICE)
    const { client, delivered } = await connect(ALL_TOPICS, {
      uid: ALICE,
      getToken: async () => token,
    })
    token = 'garbled'
    await client.syncIdentity()
    expect(client.connection.failures).toBe(1)
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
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

  it('identifies through setUser only, so a sign-out always knows to replace the socket', async () => {
    const { client, ready, delivered } = await connect(ALL_TOPICS)
    const frames = framesSent(client, 'identify')
    await expect(
      client.sendMessage('identify', { uid: ALICE, token: tokenFor(ALICE) })
    ).rejects.toThrow('setUser')
    expect(frames).toHaveLength(0)

    // A socket that has identified goes on sign-out even if the client has no
    // user on record by then.
    await client.setUser(signedIn(ALICE))
    const first = client.connection
    client.user = undefined
    await client.setUser(undefined)
    expect(first.retired).toBe(true)
    await ready()
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
  })

  it('stays closed after close(), whatever becomes of the user, until connect() is called', async () => {
    const { client, ready, delivered, identified } = await connect(
      ALL_TOPICS,
      signedIn(ALICE)
    )
    client.close()
    const closed = client.connection
    await client.setUser(undefined)
    await client.setUser(signedIn(BOB))
    expect(client.connection).toBe(closed)
    expect(client.connectTimeout).toBeUndefined()

    // connect() puts it back to work, for whoever is signed in by then.
    await client.setUser(signedIn(ALICE))
    client.connect()
    await ready()
    await identified()
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
    const reopened = client.connection
    await client.setUser(undefined)
    expect(reopened.retired).toBe(true)
  })
})

describe('a socket that has been replaced', () => {
  it('cannot start a reconnect or close its successor when its own end arrives late', async () => {
    // A heartbeat goes unanswered: the socket is given up on and another is
    // opened while the first is still closing.
    quiet()
    const { client, ready, delivered, identified } = await connect(
      ALL_TOPICS,
      signedIn(ALICE)
    )
    const first = client.connection
    const firstSocket = first.ws
    client.connectionFailed(first)
    expect(first.retired).toBe(true)
    client.connect()
    const second = client.connection
    await ready()
    await identified()

    // The first socket's close and error turn up now. So does a late report
    // that its heartbeat failed.
    firstSocket.onclose?.({ code: 1006 } as CloseEvent)
    firstSocket.onerror?.({} as Event)
    ;(firstSocket as unknown as WebSocket).emit('close', 1006, Buffer.from(''))
    client.connectionFailed(first)

    expect(client.connection).toBe(second)
    expect(second.retired).toBe(false)
    expect(client.connectTimeout).toBeUndefined()
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)

    // So a sign-out now leaves no socket behind that is still Alice.
    await client.setUser(undefined)
    await ready()
    await until(() => wss.clients.size === 1)
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
  })

  it('fails what it had outstanding, and none of that reaches its successor', async () => {
    quiet()
    const finish = holdNextCheck()
    const { client, ready } = await connect([])
    const first = client.connection
    const identifying = client.setUser(signedIn(ALICE))
    await until(() => authenticate.mock.calls.length === 1)

    client.connect()
    await identifying
    expect(first.confirmed).toBeUndefined()
    await ready()
    // The old socket's answer, had it come, would have nowhere to go.
    finish(ALICE)
    await until(() => client.connection.confirmed !== undefined)
    expect(first.confirmed).toBeUndefined()
    expect(authenticate).toHaveBeenCalledTimes(2)
  })

  it('does not count itself identified if it closed while the token was being fetched', async () => {
    let release: (token: string) => void = () => {}
    const getToken = jest.fn(
      () => new Promise<string>((resolve) => (release = resolve))
    )
    const { client } = await connect([])
    const first = client.connection
    const identifying = client.setUser({ uid: ALICE, getToken })
    await until(() => getToken.mock.calls.length === 1)

    for (const socket of wss.clients) socket.terminate()
    await until(() => first.retired)
    release(tokenFor(ALICE))
    await identifying

    expect(first.confirmed).toBeUndefined()
    expect(authenticate).not.toHaveBeenCalled()
  })

  it('does not fail a subscription it had not answered: the next socket sends the topics', async () => {
    const { client, ready } = await connect([], signedIn(ALICE))
    const got: string[] = []
    const subscribing = client.subscribe(PUBLIC, (msg) => got.push(msg.topic))
    // The user signs out before the server has answered.
    const signedOut = client.setUser(undefined)
    await expect(subscribing).resolves.toBeUndefined()
    await signedOut
    await ready()
    broadcastAll()
    await until(() => got.length === PUBLIC.length)
    expect(got).toEqual(PUBLIC)
  })
})

describe('what the client sends to identify', () => {
  it('always includes a string uid, which API servers before the token require', async () => {
    const token = tokenFor(ALICE)
    const { client } = await connect([])
    const frames = framesSent(client, 'identify')
    await client.setUser(signedIn(ALICE, token))
    expect(frames).toEqual([
      { type: 'identify', txid: expect.any(Number), uid: ALICE, token },
    ])
  })

  it('sends nothing while signed out, and each token once', async () => {
    const { client } = await connect([])
    const frames = framesSent(client, 'identify')
    await client.setUser(undefined)
    await client.syncIdentity()
    expect(frames).toHaveLength(0)

    const alice = signedIn(ALICE)
    await Promise.all([client.setUser(alice), client.syncIdentity()])
    await client.setUser(alice)
    await client.syncIdentity()
    expect(frames).toHaveLength(1)
  })

  it.each([
    ['a bad token', 'garbled'],
    // The server cannot tell this from a bad token, so neither can the client.
    ['a token that could not be checked just now', 'down'],
  ])(
    'offers %s again, waiting longer each time, for as long as it takes',
    async (_what, token) => {
      quiet()
      const { client, delivered } = await connect(ALL_TOPICS)
      const frames = framesSent(client, 'identify')
      const { connection } = client
      await client.setUser(signedIn(ALICE, token))
      expect(frames).toHaveLength(1)

      const waits: number[] = []
      for (let i = 0; i < 5; i++) {
        waits.push(connection.retryAt - Date.now())
        // Not before the wait is over.
        await client.syncIdentity()
        expect(frames).toHaveLength(1 + i)
        // The wait is over.
        connection.retryAt = 0
        await client.syncIdentity()
        expect(frames).toHaveLength(2 + i)
      }
      expect(waits.map((ms) => Math.round(ms / 1000))).toEqual([
        2, 4, 8, 16, 32,
      ])
      expect(connection.failures).toBe(6)

      // The same token is accepted once the server can vouch for it.
      authenticate.mockImplementationOnce(async () => ({
        uid: ALICE,
        expiresAt: Date.now() + HOUR,
      }))
      connection.retryAt = 0
      await client.syncIdentity()
      expect(connection).toMatchObject({ failures: 0, retryAt: 0 })
      broadcastAll()
      expect(await delivered()).toEqual(ALL_TOPICS)
    }
  )

  it('offers a new token at once, and waits only to repeat the one that failed', async () => {
    quiet()
    const { client, delivered } = await connect(ALL_TOPICS)
    const frames = framesSent(client, 'identify')
    await client.setUser(signedIn(ALICE, 'down'))
    await client.syncIdentity()
    expect(frames).toHaveLength(1)
    expect(client.connection.retryAt).toBeGreaterThan(Date.now())

    // Firebase hands over a fresh token while that wait is still running.
    await client.setUser(signedIn(ALICE))
    expect(frames).toHaveLength(2)
    expect(client.connection).toMatchObject({ failures: 0, retryAt: 0 })
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
  })

  it('holds back even a new token once the server says it has had too many', async () => {
    quiet()
    const { client } = await connect([])
    const frames = framesSent(client, 'identify')
    for (let i = 0; i < 11; i++) await client.setUser(signedIn(ALICE))
    expect(frames).toHaveLength(11)
    expect(client.connection.failures).toBe(1)

    await client.setUser(signedIn(ALICE))
    expect(frames).toHaveLength(11)
  })

  it('tries again later when the app cannot produce the token', async () => {
    quiet()
    let fail = true
    const token = tokenFor(ALICE)
    const { client } = await connect([])
    const frames = framesSent(client, 'identify')
    await client.setUser({
      uid: ALICE,
      getToken: async () => {
        if (fail) throw new Error('offline')
        return token
      },
    })
    expect(frames).toHaveLength(0)
    expect(client.connection.failures).toBe(1)

    fail = false
    client.connection.retryAt = 0
    await client.syncIdentity()
    expect(frames).toHaveLength(1)
  })

  it('does not send a token over an unencrypted connection to another machine', async () => {
    const warn = quiet()
    const getToken = jest.fn(async () => tokenFor(ALICE))
    const { client } = await connect([])
    const frames = framesSent(client, 'identify')
    // As web's dev:remote script would have it.
    client.url = 'ws://192.168.1.99:8088/ws'
    await client.setUser({ uid: ALICE, getToken })
    await client.syncIdentity()
    expect(frames).toHaveLength(0)
    expect(getToken).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(client.connection.identityStarted).toBe(false)

    // A uid with no token is no secret (LOCAL_ONLY development).
    await client.setUser({ uid: BOB })
    expect(frames).toEqual([expect.objectContaining({ uid: BOB })])
    expect(frames[0]).not.toHaveProperty('token')
  })
})

describe('a broadcast that cannot be sent', () => {
  const TOPIC = websocketTopic('contract/:contractId', 'c1')
  const failures = (level: 'warn' | 'error') =>
    jest
      .mocked(log[level])
      .mock.calls.filter(([message]) => message === 'Broadcast error')

  it('is a warning when the client is leaving', async () => {
    const { send } = await connectRaw()
    await send({ type: 'subscribe', topics: [TOPIC] })
    const [socket] = wss.clients
    // Subscribed until the client has answered and the socket has closed.
    socket.close()
    expect(socket.readyState).toBe(WebSocket.CLOSING)
    broadcast(TOPIC, {})
    await until(() => failures('warn').length > 0)
    expect(log.error).not.toHaveBeenCalled()
  })

  it('is an error on an open connection', async () => {
    const { send } = await connectRaw()
    await send({ type: 'subscribe', topics: [TOPIC] })
    const [socket] = wss.clients
    const error = new Error('Out of buffers.')
    jest
      .spyOn(socket, 'send')
      .mockImplementation(((_data: unknown, done: (err: Error) => void) =>
        done(error)) as typeof socket.send)
    broadcast(TOPIC, {})
    expect(failures('error')).toEqual([['Broadcast error', { error }]])
    expect(failures('warn')).toEqual([])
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

describe('how many topics the server takes', () => {
  it('fills a connection in order and says how far it got', async () => {
    const { send } = await connectRaw()
    expect(
      await send({
        type: 'subscribe',
        topics: many(WS_MAX_TOPICS_PER_CONNECTION - 2),
      })
    ).toMatchObject({ success: true })
    expect(
      await send({ type: 'subscribe', txid: 7, topics: many(5, 1_000_000) })
    ).toEqual({
      type: 'ack',
      txid: 7,
      success: false,
      error: expect.stringContaining('Too many subscriptions'),
      code: WS_ACK_CODES.overCapacity,
      accepted: 2,
    })
    expect(log.error).not.toHaveBeenCalled()
  })

  it('takes the first topics of a list longer than it reads, and keeps the connection', async () => {
    // A browser from before the client split its messages sends everything
    // it holds in one message when it reconnects.
    const { send, delivered } = await connectRaw()
    const topics = [
      ...PUBLIC,
      ...many(WS_MAX_TOPICS_PER_CONNECTION),
      'contract/last',
    ]
    expect(await send({ type: 'subscribe', topics })).toMatchObject({
      success: false,
      code: WS_ACK_CODES.messageTooLong,
      accepted: WS_MAX_TOPICS_PER_CONNECTION,
    })
    // It keeps what was read, public topics included.
    // (One topic is dropped so the helper has room for its own.)
    await send({ type: 'unsubscribe', topics: ['contract/1'] })
    broadcastAll()
    broadcast(websocketTopic('contract/:contractId', 'last'), {})
    broadcast(websocketTopic('contract/:contractId', '0'), {})
    expect(await delivered()).toEqual([...PUBLIC, 'contract/0'])
  })

  it('does not call a connection full when only the message was too long', async () => {
    const { send, delivered } = await connectRaw()
    const repeats = Array.from(
      { length: WS_MAX_TOPICS_PER_CONNECTION },
      () => 'global'
    )
    expect(
      await send({ type: 'subscribe', topics: [...repeats, 'global/new-bet'] })
    ).toMatchObject({
      success: false,
      code: WS_ACK_CODES.messageTooLong,
      accepted: WS_MAX_TOPICS_PER_CONNECTION,
    })
    // The rest can go straight out in another message.
    expect(
      await send({ type: 'subscribe', topics: ['global/new-bet'] })
    ).toMatchObject({ success: true })
    broadcastAll()
    expect(await delivered()).toEqual(['global/new-bet'])
  })

  it('looks at no more of a topic list than it reads', async () => {
    const { send } = await connectRaw()
    // Fits in the byte cap many times over, and is far too long.
    const topics = Array.from({ length: 300_000 }, () => 'a')
    for (const type of ['subscribe', 'unsubscribe']) {
      expect(await send({ type, topics })).toMatchObject({
        success: false,
        code: WS_ACK_CODES.messageTooLong,
        accepted: WS_MAX_TOPICS_PER_CONNECTION,
      })
    }
  })
})

describe('the topics a client asks for', () => {
  it('drops the ones the server refuses, says so, and keeps the rest working', async () => {
    const warn = quiet()
    const { client, delivered } = await connect(PUBLIC)
    // DONE and the two public topics are already held.
    await client.subscribe(many(WS_MAX_TOPICS_PER_CONNECTION - 3), () => {})
    expect(warn).not.toHaveBeenCalled()

    const handler = jest.fn()
    await expect(
      client.subscribe(['contract/extra', 'contract/more'], handler)
    ).rejects.toThrow('Too many subscriptions')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('refused 2 topics')
    expect(client.subscriptions.has('contract/extra')).toBe(false)
    expect(client.subscriptions.size).toBe(WS_MAX_TOPICS_PER_CONNECTION)

    // What it already had is untouched.
    broadcastAll()
    broadcast(websocketTopic('contract/:contractId', 'extra'), {})
    expect(await delivered()).toEqual(PUBLIC)
    expect(handler).not.toHaveBeenCalled()

    // Letting go of a dropped topic is nothing; asking again once there is
    // room works.
    const frames = framesSent(client, 'unsubscribe')
    await client.unsubscribe(['contract/extra', 'contract/more'], handler)
    expect(frames).toHaveLength(0)
    await client.unsubscribe(
      [PUBLIC[0]],
      client.subscriptions.get(PUBLIC[0])![0]
    )
    await client.subscribe(['contract/extra'], handler)
    broadcast(websocketTopic('contract/:contractId', 'extra'), { n: 2 })
    await until(() => handler.mock.calls.length > 0)
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ data: { n: 2 } })
    )
  })

  it('splits a long list across messages, and drops only what did not fit', async () => {
    const warn = quiet()
    const { client } = await connect([])
    const topics = many(WS_MAX_TOPICS_PER_CONNECTION + 1500)
    const sent = framesSent(client, 'subscribe')

    await expect(client.subscribe(topics, () => {})).rejects.toThrow(
      'Too many subscriptions'
    )
    expect(sent.map((frame) => (frame.topics as string[]).length)).toEqual([
      ...Array(11).fill(1000),
      500,
    ])
    // DONE took one place, so all but the last 1,501 fitted.
    expect(client.subscriptions.size).toBe(WS_MAX_TOPICS_PER_CONNECTION)
    expect(
      client.subscriptions.has(topics[WS_MAX_TOPICS_PER_CONNECTION - 2])
    ).toBe(true)
    expect(
      client.subscriptions.has(topics[WS_MAX_TOPICS_PER_CONNECTION - 1])
    ).toBe(false)
    expect(warn).toHaveBeenCalledTimes(3)
  })

  it('never registers a topic that is too long, so it cannot hold up the others', async () => {
    const { client, ready, delivered } = await connect([])
    const frames = framesSent(client, 'subscribe')
    const tooLong = 'contract/'.padEnd(WS_MAX_TOPIC_LENGTH + 1, 'x')
    await expect(
      client.subscribe([PUBLIC[0], tooLong], () => {})
    ).rejects.toThrow('at most 200 characters')
    expect(frames).toHaveLength(0)
    expect(client.subscriptions.has(tooLong)).toBe(false)
    expect(client.subscriptions.has(PUBLIC[0])).toBe(false)

    // Later subscriptions go through, now and on the next socket.
    const got: string[] = []
    await client.subscribe(PUBLIC, (msg) => got.push(msg.topic))
    broadcastAll()
    await delivered()
    expect(got).toEqual(PUBLIC)

    client.connect()
    await ready()
    broadcastAll()
    await delivered()
    expect(got).toEqual([...PUBLIC, ...PUBLIC])
  })

  it('turns away a topic that is not a string before registering anything, even while connecting', async () => {
    const client = new APIRealtimeClient(url)
    clients.push(client)
    expect(client.state).toBe(WebSocket.CONNECTING)
    await expect(
      client.subscribe([PUBLIC[1], 42 as unknown as string], () => {})
    ).rejects.toThrow('must be a string')
    const got: string[] = []
    await client.subscribe([PUBLIC[0]], (msg) => got.push(msg.topic))
    expect(Array.from(client.subscriptions.keys())).toEqual([PUBLIC[0]])

    // So the list sent when the socket opens is one the server takes whole.
    await until(() => client.state === WebSocket.OPEN)
    await client.sendMessage('ping', {})
    broadcastAll()
    await until(() => got.length > 0)
    expect(got).toEqual([PUBLIC[0]])
    expect(client.subscriptions.has(PUBLIC[0])).toBe(true)
  })

  it('are sent again on a new socket', async () => {
    const { client, ready, delivered } = await connect(PUBLIC)
    const first = client.connection
    for (const socket of wss.clients) socket.terminate()
    await until(() => first.retired)
    client.connect()
    await ready()
    broadcastAll()
    expect(await delivered()).toEqual(PUBLIC)
  })
})

describe('limits on a message', () => {
  // Whatever a client sends, it is not the server that is at fault.
  afterEach(() => expect(log.error).not.toHaveBeenCalled())

  const bad = Array.from({ length: 300_000 }, () => 7)
  const loggedDetails = () =>
    jest
      .mocked(log.warn)
      .mock.calls.map(([error]) => error)
      .filter(
        (error): error is MessageParseError =>
          error instanceof MessageParseError
      )
      .map((error) => error.details)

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
    expect(await send({ type: 'nonsense', txid: 43 })).toEqual({
      type: 'ack',
      txid: 43,
      success: false,
      error: 'Unknown message type.',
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

  it.each(['subscribe', 'unsubscribe', 'ping', 'identify'])(
    'refuses a %s carrying a long list of bad topics with one error, not one each',
    async (type) => {
      const { send } = await connectRaw()
      expect(await send({ type, txid: 9, topics: bad })).toEqual({
        type: 'ack',
        txid: 9,
        success: false,
        error: 'Error parsing message.',
      })
      expect(loggedDetails()).toEqual([
        [{ field: 'topics.0', error: expect.any(String) }],
      ])
    }
  )

  it.each(['nonsense', 'constructor', 'toString', '__proto__', 7, null])(
    'refuses a message of type %p at once, whatever else is in it',
    async (type) => {
      const { ws, acks } = await connectRaw()
      ws.send(JSON.stringify({ type, txid: 9, topics: bad }))
      await until(() => acks.has(9))
      expect(acks.get(9)).toEqual({
        type: 'ack',
        txid: 9,
        success: false,
        error: 'Unknown message type.',
      })
      // No schema ran over it.
      expect(loggedDetails()).toEqual([undefined])
    }
  )

  it('ignores a list of good topics on a message that has no use for one', async () => {
    const { send, delivered } = await connectRaw()
    expect(
      await send({ type: 'ping', topics: [...PUBLIC, ...many(100_000)] })
    ).toMatchObject({ success: true })
    broadcastAll()
    expect(await delivered()).toEqual([])
  })

  it('closes a connection that sends a message over the payload cap', async () => {
    const { ws } = await connectRaw()
    ws.send('x'.repeat(WS_MAX_PAYLOAD_BYTES + 1))
    const [code] = await once(ws, 'close')
    expect(code).toBe(1009)
    expect(log.warn).toHaveBeenCalledWith('Error on websocket connection.', {
      error: expect.objectContaining({
        code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH',
      }),
    })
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
