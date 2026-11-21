// The real websocket server and the real client talking over a local socket,
// with a stand-in for the Firebase token check.

jest.mock('shared/utils', () => ({
  __esModule: true,
  LOCAL_DEV: false,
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
import { APIRealtimeClient, RealtimeAuth } from 'common/api/websocket-client'
import {
  ServerMessage,
  WS_MAX_PAYLOAD_BYTES,
  WS_MAX_TOPICS_PER_MESSAGE,
} from 'common/api/websockets'
import { log } from 'shared/utils'
import { broadcast, listen, WebsocketAuthenticator } from './server'
import { IDENTITY_EXPIRY_GRACE_MS } from './switchboard'

const ALICE = 'alice'
const BOB = 'bob'
const HOUR = 60 * 60 * 1000
// Broadcast last, so a client that has seen it has seen everything before it.
const DONE = 'global/test-done'

// Stands in for a Firebase ID token: "valid|<uid>|<expiry in ms>".
const tokenFor = (uid: string, expiresAt = Date.now() + HOUR) =>
  `valid|${uid}|${expiresAt}`
const authenticate = jest.fn<
  ReturnType<WebsocketAuthenticator>,
  Parameters<WebsocketAuthenticator>
>(async ({ token }) => {
  const [kind, uid, expiresAt] = (token ?? '').split('|')
  if (kind !== 'valid') throw new Error('Not a token we issued.')
  return { uid, expiresAt: Number(expiresAt) }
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
  jest.clearAllMocks()
})

afterAll(async () => {
  wss.close()
  await new Promise((resolve) => httpServer.close(resolve))
})

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  if (!condition()) throw new Error('Timed out waiting.')
}

/** A connected client, listening to `topics`. `getAuth` is who is signed in. */
const connect = async (
  topics: string[],
  getAuth?: () => RealtimeAuth | undefined
) => {
  const client = new APIRealtimeClient(url)
  clients.push(client)
  await until(() => client.state === WebSocket.OPEN)
  const received: ServerMessage<'broadcast'>[] = []
  await client.subscribe([...topics, DONE], (msg) => received.push(msg))
  if (getAuth) await client.setAuth(async () => getAuth())
  /** The topics of everything delivered since the last call. */
  const delivered = async () => {
    broadcast(DONE, {})
    await until(() => received.some((msg) => msg.topic === DONE))
    return received
      .splice(0)
      .map((msg) => msg.topic)
      .filter((topic) => topic !== DONE)
  }
  return { client, delivered }
}

/** A bare socket, for sending what the client class never would. */
const connectRaw = async () => {
  const ws = new WebSocket(url)
  sockets.push(ws)
  await once(ws, 'open')
  const send = async (msg: object): Promise<ServerMessage<'ack'>> => {
    ws.send(JSON.stringify(msg))
    const [data] = await once(ws, 'message')
    return JSON.parse(data.toString())
  }
  return { ws, send }
}

const PRIVATE_TOPICS = [
  `user-notifications/${ALICE}`,
  `user-notification-status/${ALICE}`,
  `private-user/${ALICE}`,
  `private-user-messages/${ALICE}`,
] as const
const PUBLIC_TOPICS = ['global/new-bet', `user/${ALICE}`] as const
const ALL_TOPICS = [...PRIVATE_TOPICS, ...PUBLIC_TOPICS]
const broadcastAll = () => {
  for (const topic of ALL_TOPICS) broadcast(topic, { secret: topic })
}

describe('private topics', () => {
  it('sends a connection that never identifies the public topics only', async () => {
    // This is also every browser tab loaded before the client sent a token.
    const { delivered } = await connect(ALL_TOPICS)
    broadcastAll()
    expect(await delivered()).toEqual([...PUBLIC_TOPICS])
    expect(authenticate).not.toHaveBeenCalled()
  })

  it('sends a user their own topics, with the data', async () => {
    const client = new APIRealtimeClient(url)
    clients.push(client)
    await until(() => client.state === WebSocket.OPEN)
    const received: ServerMessage<'broadcast'>[] = []
    await client.subscribe([`user-notifications/${ALICE}`], (msg) =>
      received.push(msg)
    )
    await client.setAuth(async () => ({ uid: ALICE, token: tokenFor(ALICE) }))

    broadcast(`user-notifications/${ALICE}`, { notification: { id: 'n1' } })
    await until(() => received.length > 0)
    expect(received).toEqual([
      {
        type: 'broadcast',
        topic: `user-notifications/${ALICE}`,
        data: { notification: { id: 'n1' } },
      },
    ])
  })

  it("does not send a signed-in user someone else's topics", async () => {
    const alice = await connect(ALL_TOPICS, () => ({
      uid: ALICE,
      token: tokenFor(ALICE),
    }))
    const bob = await connect(ALL_TOPICS, () => ({
      uid: BOB,
      token: tokenFor(BOB),
    }))
    broadcastAll()
    expect(await alice.delivered()).toEqual(ALL_TOPICS)
    expect(await bob.delivered()).toEqual([...PUBLIC_TOPICS])
  })

  it('believes the token, not the uid sent beside it', async () => {
    const { delivered } = await connect(ALL_TOPICS, () => ({
      uid: ALICE,
      token: tokenFor(BOB),
    }))
    broadcastAll()
    expect(await delivered()).toEqual([...PUBLIC_TOPICS])
  })

  it('refuses a uid with no token, or with a token that does not check out', async () => {
    const { ws, send } = await connectRaw()
    expect(await send({ type: 'identify', txid: 1, uid: ALICE })).toEqual({
      type: 'ack',
      txid: 1,
      success: false,
      error: 'Could not verify that token.',
    })
    expect(
      await send({ type: 'identify', txid: 2, uid: ALICE, token: 'forged' })
    ).toMatchObject({ txid: 2, success: false })
    // Subscribing is still accepted; it just never delivers.
    expect(
      await send({ type: 'subscribe', txid: 3, topics: ALL_TOPICS })
    ).toEqual({ type: 'ack', txid: 3, success: true })

    expect(
      await send({ type: 'subscribe', txid: 4, topics: [DONE] })
    ).toMatchObject({ success: true })
    const got: string[] = []
    ws.on('message', (data) => got.push(JSON.parse(data.toString()).topic))
    broadcastAll()
    broadcast(DONE, {})
    await until(() => got.includes(DONE))
    expect(got).toEqual([...PUBLIC_TOPICS, DONE])
    // A refusal isn't a server error, and the token is never logged.
    expect(log.error).not.toHaveBeenCalled()
    expect(JSON.stringify(jest.mocked(log.debug).mock.calls)).not.toContain(
      'forged'
    )
  })

  it('keeps the earlier identity when a later token is refused', async () => {
    let token = tokenFor(ALICE)
    const { client, delivered } = await connect(ALL_TOPICS, () => ({
      uid: ALICE,
      token,
    }))
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})
    token = 'garbled'
    await client.syncIdentity()
    expect(error).toHaveBeenCalled()
    error.mockRestore()

    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
  })

  it('stops on sign-out, and starts for whoever signs in next', async () => {
    let auth: RealtimeAuth | undefined = { uid: ALICE, token: tokenFor(ALICE) }
    const topics = [...ALL_TOPICS, `user-notifications/${BOB}`]
    const { client, delivered } = await connect(topics, () => auth)
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)

    auth = undefined
    await client.syncIdentity()
    broadcastAll()
    expect(await delivered()).toEqual([...PUBLIC_TOPICS])

    auth = { uid: BOB, token: tokenFor(BOB) }
    await client.syncIdentity()
    broadcastAll()
    broadcast(`user-notifications/${BOB}`, {})
    expect(await delivered()).toEqual([
      ...PUBLIC_TOPICS,
      `user-notifications/${BOB}`,
    ])
  })

  it('stops once the token has expired, until the client sends a newer one', async () => {
    const lapsed = Date.now() - IDENTITY_EXPIRY_GRACE_MS - 1000
    let token = tokenFor(ALICE, lapsed)
    const { client, delivered } = await connect(ALL_TOPICS, () => ({
      uid: ALICE,
      token,
    }))
    broadcastAll()
    expect(await delivered()).toEqual([...PUBLIC_TOPICS])

    // What the client's heartbeat does once Firebase has refreshed the token.
    token = tokenFor(ALICE)
    await client.syncIdentity()
    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
  })

  it('identifies again by itself after a reconnect', async () => {
    const { client, delivered } = await connect(ALL_TOPICS, () => ({
      uid: ALICE,
      token: tokenFor(ALICE),
    }))
    const first = client.ws
    // Drop the connection from the server's side.
    for (const socket of wss.clients) socket.terminate()
    await until(() => client.state === WebSocket.CLOSED)
    client.connect()
    await until(() => client.ws !== first && client.state === WebSocket.OPEN)
    // On opening, the client subscribes again and identifies. The ping is
    // acked after the server has handled the subscribe sent before it.
    await client.sendMessage('ping', {})
    await client.identitySync

    broadcastAll()
    expect(await delivered()).toEqual(ALL_TOPICS)
    expect(authenticate).toHaveBeenCalledTimes(2)
  })

  it('survives a connection that closes while its token is being checked', async () => {
    let finish: (identity: {
      uid: string
      expiresAt: number
    }) => void = () => {}
    authenticate.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve))
    )
    const { ws } = await connectRaw()
    ws.send(
      JSON.stringify({ type: 'identify', txid: 1, uid: ALICE, token: 'slow' })
    )
    await until(() => authenticate.mock.calls.length === 1)
    ws.terminate()
    await until(() => wss.clients.size === 0)
    finish({ uid: ALICE, expiresAt: Date.now() + HOUR })

    const { delivered } = await connect(ALL_TOPICS)
    broadcastAll()
    expect(await delivered()).toEqual([...PUBLIC_TOPICS])
    expect(log.error).not.toHaveBeenCalled()
  })
})

describe('what the client sends', () => {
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

  it('always includes a string uid, which API servers before the token require', async () => {
    const token = tokenFor(ALICE)
    let auth: RealtimeAuth | undefined = { uid: ALICE, token }
    const { client } = await connect([])
    const frames = identifyFrames(client)
    await client.setAuth(async () => auth)
    auth = undefined
    await client.syncIdentity()

    expect(frames).toHaveLength(2)
    expect(frames[0]).toMatchObject({ type: 'identify', uid: ALICE, token })
    // Signed out: an empty uid and no token.
    expect(frames[1]).toMatchObject({ uid: '' })
    expect(frames[1]).not.toHaveProperty('token')
  })

  it('sends nothing while signed out, and each token once', async () => {
    let auth: RealtimeAuth | undefined = undefined
    const { client } = await connect([])
    const frames = identifyFrames(client)
    await client.setAuth(async () => auth)
    await client.syncIdentity()
    expect(frames).toHaveLength(0)

    auth = { uid: ALICE, token: tokenFor(ALICE) }
    await Promise.all([client.syncIdentity(), client.syncIdentity()])
    await client.syncIdentity()
    expect(frames).toHaveLength(1)
  })

  it('gives up on a token the server keeps refusing', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = await connect([])
    const frames = identifyFrames(client)
    await client.setAuth(async () => ({ uid: ALICE, token: 'garbled' }))
    for (let i = 0; i < 5; i++) await client.syncIdentity()
    expect(frames).toHaveLength(3)
    error.mockRestore()
  })

  it('splits a large subscription across messages', async () => {
    const topics = Array.from({ length: 2500 }, (_, i) => `contract/${i}`)
    const { client, delivered } = await connect([])
    const sent: number[] = []
    const send = client.ws.send.bind(client.ws)
    client.ws.send = ((data: string) => {
      const frame = JSON.parse(data)
      if (frame.type === 'subscribe') sent.push(frame.topics.length)
      send(data)
    }) as typeof client.ws.send
    await client.subscribe(topics, () => {})
    expect(sent).toEqual([1000, 1000, 500])
    await delivered()
  })
})

describe('limits', () => {
  it('refuses more topics in one message than the cap, and stays connected', async () => {
    const { ws, send } = await connectRaw()
    const topics = Array.from(
      { length: WS_MAX_TOPICS_PER_MESSAGE + 1 },
      (_, i) => `contract/${i}`
    )
    expect(await send({ type: 'subscribe', txid: 1, topics })).toMatchObject({
      success: false,
    })
    expect(await send({ type: 'ping', txid: 2 })).toMatchObject({
      txid: 2,
      success: true,
    })
    expect(ws.readyState).toBe(WebSocket.OPEN)
  })

  it('refuses topics past what one connection can hold', async () => {
    const { send } = await connectRaw()
    const topics = (from: number) =>
      Array.from(
        { length: WS_MAX_TOPICS_PER_MESSAGE },
        (_, i) => `contract/${from + i}`
      )
    expect(
      await send({ type: 'subscribe', txid: 1, topics: topics(0) })
    ).toMatchObject({ success: true })
    expect(
      await send({ type: 'subscribe', txid: 2, topics: ['contract/extra'] })
    ).toMatchObject({ txid: 2, success: false })
    expect(log.error).not.toHaveBeenCalled()
  })

  it('refuses an eleventh identify within a minute', async () => {
    const { send } = await connectRaw()
    const identify = (txid: number) =>
      send({ type: 'identify', txid, uid: ALICE, token: tokenFor(ALICE) })
    for (let i = 0; i < 10; i++) {
      expect(await identify(i)).toMatchObject({ success: true })
    }
    expect(await identify(10)).toMatchObject({ success: false })
    expect(authenticate).toHaveBeenCalledTimes(10)
  })

  it('closes a connection that sends a message over the payload cap', async () => {
    const { ws } = await connectRaw()
    ws.send('x'.repeat(WS_MAX_PAYLOAD_BYTES + 1))
    const [code] = await once(ws, 'close')
    expect(code).toBe(1009)
  })
})
