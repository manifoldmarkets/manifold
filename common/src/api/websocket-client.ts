import { chunk } from 'lodash'
import {
  ClientMessage,
  ClientMessageType,
  ServerMessage,
  WS_ACK_CODES,
  WS_MAX_TOPIC_LENGTH,
} from './websockets'

// mqp: useful for debugging
const VERBOSE_LOGGING = false

// mqp: no way should our server ever take 5 seconds to reply
const TIMEOUT_MS = 5000
const HEARTBEAT_MS = 10_000
const RECONNECT_WAIT_MS = 5000
// Well under how many topics the server reads from one message.
const MAX_TOPICS_PER_MESSAGE = 1000
// How long the app gets to produce the user's token.
const TOKEN_TIMEOUT_MS = 30_000
// After an identify fails, the next one waits this long, then twice as long
// each time, up to the cap.
const IDENTIFY_RETRY_MS = 2000
const IDENTIFY_RETRY_MAX_MS = 60_000

type ConnectingState = typeof WebSocket.CONNECTING
type OpenState = typeof WebSocket.OPEN
type ClosingState = typeof WebSocket.CLOSING
type ClosedState = typeof WebSocket.CLOSED

export type ReadyState =
  | OpenState
  | ConnectingState
  | ClosedState
  | ClosingState

export function formatState(state: ReadyState) {
  switch (state) {
    case WebSocket.CONNECTING:
      return 'connecting'
    case WebSocket.OPEN:
      return 'open'
    case WebSocket.CLOSING:
      return 'closing'
    case WebSocket.CLOSED:
      return 'closed'
    default:
      throw new Error('Invalid websocket state.')
  }
}

export type BroadcastHandler = (msg: ServerMessage<'broadcast'>) => void

/** Who is signed in, as far as the app knows. */
export type RealtimeUser = {
  uid: string
  // Resolves to the user's current Firebase ID token. Left out only against a
  // server that trusts the uid (LOCAL_ONLY development).
  getToken?: () => Promise<string>
}

/** The server answered a request and refused it. */
export class RealtimeAckError extends Error {
  // One of WS_ACK_CODES, if the server gave one.
  code?: string
  // For a subscribe: how many topics, from the start of the list, it took.
  accepted?: number
  constructor(message: string, code?: string, accepted?: number) {
    super(message)
    this.name = 'RealtimeAckError'
    this.code = code
    this.accepted = accepted
  }
}

/** How long to wait before the next identify, after `failures` in a row. */
export const identifyRetryDelay = (failures: number) =>
  Math.min(IDENTIFY_RETRY_MAX_MS, IDENTIFY_RETRY_MS * 2 ** (failures - 1))

/**
 * Whether a sign-in token may be sent to this websocket URL: only over TLS, or
 * to this machine. For an hour the token is as good as the user's password.
 */
export const mayCarryToken = (url: string) => {
  if (/^wss:\/\//i.test(url)) return true
  const host = /^ws:\/\/(\[[^\]]*\]|[^/:?#]*)/i.exec(url)?.[1].toLowerCase()
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    (host?.endsWith('.localhost') ?? false)
  )
}

const withTimeout = <T>(promise: Promise<T>, ms: number) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out.')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })

type OutstandingTxn = {
  resolve: () => void
  reject: (err: Error) => void
  timeout?: NodeJS.Timeout
}

/**
 * One websocket, from the moment it is made until it is retired. Its requests,
 * its heartbeat and what the server knows it as all live here and nowhere
 * else. Once retired it does nothing more: a late event, answer or timer from
 * an old socket has nothing of the next one to touch.
 */
class Connection {
  ws: WebSocket
  retired = false
  private txid = 0
  // all txns that are in flight, with no ack/error/timeout
  private txns = new Map<number, OutstandingTxn>()
  private heartbeat?: ReturnType<typeof setInterval>
  // Whether this socket has begun telling the server who the user is. From
  // then on it is that user's and nobody else's: when the user changes, the
  // client retires it and opens another.
  identityStarted = false
  // The credential the server last confirmed on this socket.
  confirmed?: string
  // Identify failures in a row, and the time before which the credential that
  // failed is not sent again. A different one is tried at once. With none on
  // record (no token to be had, or the server said to slow down) all wait.
  failures = 0
  retryAt = 0
  private failed?: string
  private identifying?: Promise<void>
  private identifyAgain = false

  constructor(private client: APIRealtimeClient) {
    // you may wish to refer to https://websockets.spec.whatwg.org/
    // in order to check the semantics of events etc.
    const ws = new WebSocket(client.url)
    this.ws = ws
    ws.onmessage = (ev) => {
      if (!this.retired) this.receiveMessage(JSON.parse(ev.data))
    }
    ws.onerror = (ev) => {
      if (this.retired) return
      console.error('API websocket error: ', ev)
      // this can fire without an onclose if this is the first time we ever try
      // to connect, so we need to turn on our reconnect in that case
      client.waitAndReconnect()
    }
    ws.onopen = (_ev) => {
      if (this.retired) return
      if (VERBOSE_LOGGING) {
        console.info('API websocket opened.')
      }
      this.heartbeat = setInterval(() => {
        this.request('ping', {}).catch((error) => {
          if (this.retired) return
          console.error('Heartbeat failed, attempting to reconnect:', error)
          client.connectionFailed(this)
        })
        // Sends on a refreshed token (they last an hour).
        this.syncIdentity()
      }, HEARTBEAT_MS)
      client
        .sendTopics('subscribe', Array.from(client.subscriptions.keys()), this)
        .catch(console.error)
      this.syncIdentity()
    }
    ws.onclose = (ev) => {
      if (this.retired) return
      // note that if the connection closes due to an error, onerror fires and then this
      if (VERBOSE_LOGGING) {
        console.info(`API websocket closed with code=${ev.code}: ${ev.reason}`)
      }
      this.retire()
      // 1000 is RFC code for normal on-purpose closure
      if (ev.code !== 1000) {
        client.waitAndReconnect()
      }
    }
  }

  get isOpen() {
    return !this.retired && this.ws.readyState === WebSocket.OPEN
  }

  /** Ends this socket's part in anything. Safe to call more than once. */
  retire(reason = 'Retired.') {
    if (this.retired) return
    this.retired = true
    clearInterval(this.heartbeat)
    // mqp: we might need to change how the txn stuff works if we ever want to
    // implement "wait until i am subscribed, and then do something" in a component.
    // right now it cannot be reliably used to detect that in the presence of reconnects
    for (const txn of Array.from(this.txns.values())) {
      clearTimeout(txn.timeout)
      txn.reject(new Error('Websocket was closed.'))
    }
    this.txns.clear()
    const { ws } = this
    ws.onopen = null
    ws.onmessage = null
    ws.onclose = null
    // Closing a socket that is still connecting reports an error.
    ws.onerror = () => {}
    ws.close(1000, reason)
  }

  private receiveMessage(msg: ServerMessage) {
    if (VERBOSE_LOGGING) {
      console.info('< Incoming API websocket message: ', msg)
    }
    switch (msg.type) {
      case 'broadcast': {
        this.client.receiveBroadcast(msg)
        return
      }
      case 'ack': {
        if (msg.txid != null) {
          const txn = this.txns.get(msg.txid)
          if (txn == null) {
            // mqp: only reason this should happen is getting an ack after timeout
            console.warn(`Websocket message with old txid=${msg.txid}.`)
          } else {
            clearTimeout(txn.timeout)
            if (msg.error != null) {
              txn.reject(
                new RealtimeAckError(msg.error, msg.code, msg.accepted)
              )
            } else {
              txn.resolve()
            }
            this.txns.delete(msg.txid)
          }
        }
        return
      }
      default:
        console.warn(`Unknown API websocket message type received: ${msg}`)
    }
  }

  /**
   * Sends a message and resolves when the server has acknowledged it. Rejects
   * if the server refuses it, does not answer in time, or the socket is not
   * open: nothing counts as done without the server's word for it.
   */
  request<T extends ClientMessageType>(
    type: T,
    data: Omit<ClientMessage<T>, 'type' | 'txid'>
  ) {
    if (VERBOSE_LOGGING) {
      console.info(`> Outgoing API websocket ${type} message: `, data)
    }
    return new Promise<void>((resolve, reject) => {
      if (!this.isOpen) {
        reject(new Error('Websocket is not open.'))
        return
      }
      const txid = this.txid++
      const timeout = setTimeout(() => {
        this.txns.delete(txid)
        reject(new Error(`Websocket message with txid ${txid} timed out.`))
      }, TIMEOUT_MS)
      this.txns.set(txid, { resolve, reject, timeout })
      this.ws.send(JSON.stringify({ type, txid, ...data }))
    })
  }

  /**
   * Shows the server the signed-in user's token, if it has not confirmed that
   * token on this socket. Cheap to call often. One runs at a time; calls made
   * meanwhile are folded into one more run after it.
   */
  async syncIdentity(afterSignup = false) {
    if (afterSignup) {
      // A pre-signup refusal can arrive after the profile was created.
      await this.identifying
      if (this.retired) return
      // Retry the same credential, but still respect server rate limits.
      if (this.failed !== undefined) this.retryAt = 0
    }
    if (this.identifying) {
      this.identifyAgain = true
      return this.identifying
    }
    this.identifying = (async () => {
      do {
        this.identifyAgain = false
        try {
          await this.sendIdentity()
        } catch (err) {
          if (!this.retired) {
            console.error('API websocket identify failed: ', err)
          }
        }
      } while (this.identifyAgain && !this.retired)
      this.identifying = undefined
    })()
    return this.identifying
  }

  private async sendIdentity() {
    const { client } = this
    const user = client.user
    if (!user || !this.isOpen) return
    if (Date.now() < this.retryAt && this.failed === undefined) return

    let token: string | undefined
    if (user.getToken) {
      if (!mayCarryToken(client.url)) {
        client.warnNoTls()
        return
      }
      this.identityStarted = true
      try {
        token = await withTimeout(user.getToken(), TOKEN_TIMEOUT_MS)
      } catch (err) {
        this.identifyFailed()
        throw err
      }
      // Retired while the token was fetched: this socket is done.
      if (this.retired) return
    }
    const credential = `${user.uid} ${token ?? ''}`
    if (credential === this.confirmed) return
    if (Date.now() < this.retryAt && credential === this.failed) return

    this.identityStarted = true
    try {
      // The uid proves nothing. It tells the server whether this is the same
      // user with a newer token, and API servers from before the token was
      // checked reject an identify without one.
      await this.request('identify', { uid: user.uid, token })
    } catch (err) {
      // Whatever the reason (a bad token, a timeout, the server unable to
      // check it just now), it is tried again after a wait that grows.
      const slowDown =
        err instanceof RealtimeAckError && err.code === WS_ACK_CODES.rateLimited
      this.identifyFailed(slowDown ? undefined : credential)
      throw err
    }
    if (this.retired) return
    // A change of uid always gets a new socket. A new token alone doesn't.
    const firstConfirmation = this.confirmed === undefined
    this.confirmed = credential
    this.failures = 0
    this.retryAt = 0
    if (firstConfirmation) client.notifyIdentified(user.uid)
  }

  private identifyFailed(credential?: string) {
    this.failures++
    this.failed = credential
    this.retryAt = Date.now() + identifyRetryDelay(this.failures)
  }
}

/** Client for the API websocket realtime server. Automatically manages reconnection
 * and resubscription on disconnect, and allows subscribers to get a callback
 * when something is broadcasted. */
export class APIRealtimeClient {
  url: string
  // subscribers by the topic they are subscribed to
  subscriptions: Map<string, BroadcastHandler[]>
  // The socket in use. Every reconnect, and every change of signed-in user,
  // retires it and makes a new one.
  connection!: Connection
  connectTimeout?: NodeJS.Timeout
  // Who is signed in. With nobody, the connection is anonymous and only gets
  // public topics.
  user?: RealtimeUser
  private identifiedListeners = new Set<(uid: string) => void>()
  private warnedNoTls = false
  // Set by close(). Until connect() is called, nothing reopens the client.
  private closed = false

  constructor(url: string) {
    this.url = url
    this.subscriptions = new Map()
    this.connect()
  }

  get ws() {
    return this.connection.ws
  }

  get state() {
    return this.ws.readyState as ReadyState
  }

  close() {
    this.closed = true
    clearTimeout(this.connectTimeout)
    this.connectTimeout = undefined
    this.connection.retire('Closed manually.')
  }

  /** Opens a new socket. The one in use, if any, is retired first. */
  connect() {
    this.closed = false
    clearTimeout(this.connectTimeout)
    this.connectTimeout = undefined
    this.connection?.retire('Replaced.')
    this.connection = new Connection(this)
  }

  waitAndReconnect() {
    if (this.connectTimeout == null) {
      this.connectTimeout = setTimeout(() => {
        this.connectTimeout = undefined
        this.connect()
      }, RECONNECT_WAIT_MS)
    }
  }

  // For the connection in use to say its heartbeat went unanswered.
  connectionFailed(connection: Connection) {
    if (connection !== this.connection) return
    connection.retire('Heartbeat failed.')
    this.waitAndReconnect()
  }

  onConnectionIdentified(listener: (uid: string) => void) {
    this.identifiedListeners.add(listener)
    return () => {
      this.identifiedListeners.delete(listener)
    }
  }

  notifyIdentified(uid: string) {
    this.identifiedListeners.forEach((listener) => listener(uid))
  }

  // For the connection in use to hand over a broadcast.
  receiveBroadcast(msg: ServerMessage<'broadcast'>) {
    const handlers = this.subscriptions.get(msg.topic)
    if (handlers == null) {
      // it's not exceptional for a message to come in with no handlers --
      // maybe the server didn't get our unsubscribe yet
      return
    }
    for (const handler of handlers) {
      handler(msg)
    }
  }

  warnNoTls() {
    if (this.warnedNoTls) return
    this.warnedNoTls = true
    console.warn(
      'API websocket: not sending the sign-in token over an unencrypted connection to another machine. ' +
        'Your own notifications, messages and settings will not update live.'
    )
  }

  async sendMessage<T extends ClientMessageType>(
    type: T,
    data: Omit<ClientMessage<T>, 'type' | 'txid'>
  ) {
    if (type === 'identify') {
      // Sent from here, the client would not know the socket belongs to a
      // user, and a sign-out would leave it open.
      throw new Error('Use setUser() to say who is signed in.')
    }
    if (this.connection.isOpen) {
      return this.connection.request(type, data)
    } else {
      // expected if components in the code try to subscribe or unsubscribe
      // while the socket is closed -- in this case we expect to get the state
      // fixed up when the next socket opens
    }
  }

  /**
   * Tells the client who is signed in. Call it on every sign-in and sign-out,
   * and whenever the user's token changes.
   *
   * A socket that has begun identifying as one user is never used for another
   * user, or for nobody. When the user changes it is retired on the spot and a
   * new one opened, without waiting for a token. Whatever became of what the
   * old socket sent (confirmed, refused, still being checked, never answered),
   * the server can no longer take this client for the previous user, and
   * nothing still arriving on the old socket reaches the new one. The topics
   * the app is subscribed to are sent again when the new socket opens.
   */
  setUser(user: RealtimeUser | undefined, options?: { afterSignup: boolean }) {
    const changed = user?.uid !== this.user?.uid
    this.user = user
    // A sign-out also replaces a socket that has identified when no user was
    // on record here. A client closed by hand stays closed.
    if ((changed || !user) && this.connection.identityStarted && !this.closed) {
      this.connect()
    }
    return this.connection.syncIdentity(options?.afterSignup)
  }

  /** See Connection.syncIdentity. */
  syncIdentity() {
    return this.connection.syncIdentity()
  }

  // Sends topics to the server in messages of MAX_TOPICS_PER_MESSAGE. If the
  // socket is not open they go out when the next one opens.
  async sendTopics(
    type: 'subscribe' | 'unsubscribe',
    topics: string[],
    connection = this.connection
  ) {
    if (!connection.isOpen) return
    const failures: unknown[] = []
    await Promise.all(
      chunk(topics, MAX_TOPICS_PER_MESSAGE).map(async (part) => {
        try {
          await connection.request(type, { topics: part })
        } catch (err) {
          // Retired before the answer came (the user changed, say). The next
          // socket sends what is subscribed, so nothing has failed.
          if (connection.retired) return
          if (type === 'subscribe' && err instanceof RealtimeAckError) {
            // The server answered, and did not take all of them (the
            // connection is full, most likely). Asking again would get the
            // same answer, so they are dropped, and said to be.
            const refused = part.slice(err.accepted ?? 0)
            for (const topic of refused) this.subscriptions.delete(topic)
            console.warn(
              `API websocket: the server refused ${refused.length} topics (${err.message}) They will not update live.`
            )
          }
          failures.push(err)
        }
      })
    )
    if (failures.length > 0) throw failures[0]
  }

  async subscribe(topics: string[], handler: BroadcastHandler) {
    // The server refuses a whole message over one topic it cannot read, so
    // such a topic is never registered, whatever state the socket is in.
    const bad = topics.findIndex(
      (topic) => typeof topic !== 'string' || topic.length > WS_MAX_TOPIC_LENGTH
    )
    if (bad >= 0) {
      throw new Error(
        `A topic must be a string of at most ${WS_MAX_TOPIC_LENGTH} characters: ${String(
          topics[bad]
        ).slice(0, 40)}...`
      )
    }
    // Register every topic locally first, then tell the server about the new
    // ones in a single message. (Returning from inside the loop used to drop
    // every topic after the first new one when several were passed at once.)
    const newTopics: string[] = []
    for (const topic of new Set(topics)) {
      const existingHandlers = this.subscriptions.get(topic)
      if (existingHandlers == null) {
        this.subscriptions.set(topic, [handler])
        newTopics.push(topic)
      } else {
        existingHandlers.push(handler)
      }
    }
    if (newTopics.length > 0) {
      return await this.sendTopics('subscribe', newTopics)
    }
  }

  async unsubscribe(topics: string[], handler: BroadcastHandler) {
    const droppedTopics: string[] = []
    for (const topic of new Set(topics)) {
      const existingHandlers = this.subscriptions.get(topic)
      // Nothing to do for a topic that was never registered, or that was
      // dropped because the server refused it.
      if (existingHandlers == null) continue
      const remainingHandlers = existingHandlers.filter((h) => h != handler)
      if (remainingHandlers.length > 0) {
        this.subscriptions.set(topic, remainingHandlers)
      } else {
        this.subscriptions.delete(topic)
        droppedTopics.push(topic)
      }
    }
    if (droppedTopics.length > 0) {
      return await this.sendTopics('unsubscribe', droppedTopics)
    }
  }
}
