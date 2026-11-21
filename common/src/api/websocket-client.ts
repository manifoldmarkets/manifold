import { chunk } from 'lodash'
import {
  ClientMessage,
  ClientMessageType,
  ServerMessage,
  WS_ACK_CODES,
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
// After an identify fails for a reason other than the token being bad, the
// next one waits this long, then twice as long each time, up to the cap.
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

/** The server refused a request. `code` is one of WS_ACK_CODES, if it gave one. */
export class RealtimeAckError extends Error {
  code?: string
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

// What has become of the identify messages sent on one socket.
type IdentityState = {
  // One has gone out. Answered or not, the server may be holding it.
  offered: boolean
  // The credential the server last confirmed.
  confirmed?: string
  // The credential the server last called invalid. It isn't offered again.
  invalid?: string
  // Failures in a row that were not the credential's fault, and the time
  // before which no other is sent.
  failures: number
  retryAt: number
}

/** Client for the API websocket realtime server. Automatically manages reconnection
 * and resubscription on disconnect, and allows subscribers to get a callback
 * when something is broadcasted. */
export class APIRealtimeClient {
  ws!: WebSocket
  url: string
  txid: number
  // all txns that are in flight, with no ack/error/timeout
  txns: Map<number, OutstandingTxn>
  // subscribers by the topic they are subscribed to. This is what the app
  // wants, whether or not the server has taken it.
  subscriptions: Map<string, BroadcastHandler[]>
  // For the current socket: the topics the server has confirmed, the topics
  // sent and not yet answered, and whether the server has said it is full.
  confirmed: Set<string>
  sending: Set<string>
  full: boolean
  connectTimeout?: NodeJS.Timeout
  heartbeat?: NodeJS.Timeout
  // Who is signed in. With nobody, the connection is anonymous and only gets
  // public topics.
  user?: RealtimeUser
  identity: IdentityState
  // Goes up whenever the user changes or the socket is replaced. An identify
  // that started under an earlier number is for someone or something that is
  // gone, and its outcome is ignored.
  identityEpoch: number
  identityRun?: { epoch: number; again: boolean; promise: Promise<void> }
  identifiedListeners: Set<() => void>
  warnedNoTls: boolean

  constructor(url: string) {
    this.url = url
    this.txid = 0
    this.txns = new Map()
    this.subscriptions = new Map()
    this.confirmed = new Set()
    this.sending = new Set()
    this.full = false
    this.identity = { offered: false, failures: 0, retryAt: 0 }
    this.identityEpoch = 0
    this.identifiedListeners = new Set()
    this.warnedNoTls = false
    this.connect()
  }

  get state() {
    return this.ws.readyState as ReadyState
  }

  close() {
    this.dropSocket('Closed manually.')
  }

  // Closes the socket for good: nothing it does from here on is listened to,
  // so it can't bring about a reconnect.
  private dropSocket(reason: string) {
    const { ws } = this
    ws.onopen = null
    ws.onmessage = null
    ws.onclose = null
    // Closing a socket that is still connecting reports an error.
    ws.onerror = () => {}
    clearInterval(this.heartbeat)
    this.heartbeat = undefined
    clearTimeout(this.connectTimeout)
    this.connectTimeout = undefined
    this.failOutstanding()
    ws.close(1000, reason)
  }

  connect() {
    // you may wish to refer to https://websockets.spec.whatwg.org/
    // in order to check the semantics of events etc.
    this.ws = new WebSocket(this.url)
    // To the server a new socket is nobody, subscribed to nothing.
    this.identity = { offered: false, failures: 0, retryAt: 0 }
    this.identityEpoch++
    this.confirmed.clear()
    this.sending.clear()
    this.full = false

    this.ws.onmessage = (ev) => {
      this.receiveMessage(JSON.parse(ev.data))
    }
    this.ws.onerror = (ev) => {
      console.error('API websocket error: ', ev)
      // this can fire without an onclose if this is the first time we ever try
      // to connect, so we need to turn on our reconnect in that case
      this.waitAndReconnect()
    }
    this.ws.onopen = (_ev) => {
      if (VERBOSE_LOGGING) {
        console.info('API websocket opened.')
      }
      if (this.heartbeat) {
        clearInterval(this.heartbeat)
      }
      this.heartbeat = setInterval(async () => {
        this.sendMessage('ping', {}).catch(console.error)
        // Sends on a refreshed token (they last an hour), and sends again
        // whatever the server has not confirmed.
        this.syncIdentity()
        this.syncSubscriptions()
      }, HEARTBEAT_MS)
      this.syncSubscriptions()
      this.syncIdentity()
    }
    this.ws.onclose = (ev) => {
      // note that if the connection closes due to an error, onerror fires and then this
      if (VERBOSE_LOGGING) {
        console.info(`API websocket closed with code=${ev.code}: ${ev.reason}`)
      }
      clearInterval(this.heartbeat)

      // mqp: we might need to change how the txn stuff works if we ever want to
      // implement "wait until i am subscribed, and then do something" in a component.
      // right now it cannot be reliably used to detect that in the presence of reconnects
      this.failOutstanding()

      // 1000 is RFC code for normal on-purpose closure
      if (ev.code !== 1000) {
        this.waitAndReconnect()
      }
    }
  }

  waitAndReconnect() {
    if (this.connectTimeout == null) {
      this.connectTimeout = setTimeout(() => {
        this.connectTimeout = undefined
        this.connect()
      }, RECONNECT_WAIT_MS)
    }
  }

  private failOutstanding() {
    for (const txn of Array.from(this.txns.values())) {
      clearTimeout(txn.timeout)
      txn.reject(new Error('Websocket was closed.'))
    }
    this.txns.clear()
  }

  // Drops the socket and opens another at once. The app's subscriptions are
  // sent again when it opens.
  private replaceSocket() {
    this.dropSocket('Signed-in user changed.')
    this.connect()
  }

  receiveMessage(msg: ServerMessage) {
    if (VERBOSE_LOGGING) {
      console.info('< Incoming API websocket message: ', msg)
    }
    switch (msg.type) {
      case 'broadcast': {
        const handlers = this.subscriptions.get(msg.topic)
        if (handlers == null) {
          // it's not exceptional for a message to come in with no handlers --
          // maybe the server didn't get our unsubscribe yet
          return
        }
        for (const handler of handlers) {
          handler(msg)
        }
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

  async sendMessage<T extends ClientMessageType>(
    type: T,
    data: Omit<ClientMessage<T>, 'type' | 'txid'>
  ) {
    if (VERBOSE_LOGGING) {
      console.info(`> Outgoing API websocket ${type} message: `, data)
    }
    if (this.state === WebSocket.OPEN) {
      return new Promise<void>((resolve, reject) => {
        const txid = this.txid++
        const timeout = setTimeout(() => {
          this.txns.delete(txid)
          reject(new Error(`Websocket message with txid ${txid} timed out.`))
        }, TIMEOUT_MS)
        this.txns.set(txid, { resolve, reject, timeout })
        this.ws.send(JSON.stringify({ type, txid, ...data }))
      }).catch((error) => {
        // If this is a heartbeat message that failed, trigger reconnection
        if (type === 'ping') {
          console.error('Heartbeat failed, attempting to reconnect:', error)
          this.ws.close()
          this.waitAndReconnect()
        }
        throw error // Re-throw the error for other message types
      })
    } else {
      // expected if components in the code try to subscribe or unsubscribe
      // while the socket is closed -- in this case we expect to get the state
      // fixed up in the websocket onopen handler when we reconnect
    }
  }

  /**
   * Tells the client who is signed in. Call it on every sign-in and sign-out,
   * and whenever the user's token changes.
   *
   * When the user changes, a socket that was ever offered the previous user's
   * token is dropped for a new one, there and then. Whatever became of that
   * offer (confirmed, refused, still being checked, never answered), the
   * server can no longer take this connection for the previous user.
   */
  setUser(user: RealtimeUser | undefined) {
    const changed = user?.uid !== this.user?.uid
    this.user = user
    if (changed) {
      this.identityEpoch++
      if (this.identity.offered) this.replaceSocket()
    }
    return this.syncIdentity()
  }

  /**
   * Calls `listener` each time the server starts treating this connection as
   * the signed-in user, which is when their own topics start to arrive.
   * Anything sent on those topics before then was not delivered. Returns a
   * function that removes the listener.
   */
  onIdentified(listener: () => void) {
    this.identifiedListeners.add(listener)
    return () => {
      this.identifiedListeners.delete(listener)
    }
  }

  /**
   * Shows the server the signed-in user's token, if it has not confirmed that
   * token on this socket. Cheap to call often. Calls made while one is under
   * way are folded into one more run after it.
   */
  syncIdentity() {
    const epoch = this.identityEpoch
    const running = this.identityRun
    if (running && running.epoch === epoch) {
      running.again = true
      return running.promise
    }
    const run = { epoch, again: false, promise: Promise.resolve() }
    run.promise = (async () => {
      do {
        run.again = false
        try {
          await this.sendIdentity(epoch)
        } catch (err) {
          // If the user or the socket has changed since, it no longer matters.
          if (epoch === this.identityEpoch) {
            console.error('API websocket identify failed: ', err)
          }
        }
      } while (run.again && this.identityEpoch === epoch)
      if (this.identityRun === run) this.identityRun = undefined
    })()
    this.identityRun = run
    return run.promise
  }

  private async sendIdentity(epoch: number) {
    const { user, identity } = this
    if (!user || this.state !== WebSocket.OPEN) return
    if (Date.now() < identity.retryAt) return

    let token: string | undefined
    if (user.getToken) {
      if (!mayCarryToken(this.url)) {
        if (!this.warnedNoTls) {
          this.warnedNoTls = true
          console.warn(
            'API websocket: not sending the sign-in token over an unencrypted connection to another machine. ' +
              'Your own notifications, messages and settings will not update live.'
          )
        }
        return
      }
      try {
        token = await withTimeout(user.getToken(), TOKEN_TIMEOUT_MS)
      } catch (err) {
        if (epoch === this.identityEpoch) this.identifyFailed(identity)
        throw err
      }
      // The user or the socket changed while the token was fetched.
      if (epoch !== this.identityEpoch) return
    }
    const credential = `${user.uid} ${token ?? ''}`
    if (credential === identity.confirmed || credential === identity.invalid) {
      return
    }

    identity.offered = true
    try {
      // The uid proves nothing. It tells the server whether this is the same
      // user with a newer token, and API servers from before the token was
      // checked reject an identify without one.
      await this.sendMessage('identify', { uid: user.uid, token })
    } catch (err) {
      if (epoch === this.identityEpoch) {
        if (
          err instanceof RealtimeAckError &&
          err.code === WS_ACK_CODES.invalidCredential
        ) {
          // No use sending this one again. The next token gets its own try.
          identity.invalid = credential
        } else {
          // A timeout, the rate limit, or the server unable to check. The
          // token may be fine, so it is offered again after a wait.
          this.identifyFailed(identity)
        }
      }
      throw err
    }
    if (epoch !== this.identityEpoch) return

    const wasIdentified = identity.confirmed !== undefined
    identity.confirmed = credential
    identity.invalid = undefined
    identity.failures = 0
    identity.retryAt = 0
    if (!wasIdentified) {
      for (const listener of Array.from(this.identifiedListeners)) {
        try {
          listener()
        } catch (err) {
          console.error('API websocket identified listener failed: ', err)
        }
      }
    }
  }

  private identifyFailed(identity: IdentityState) {
    identity.failures++
    identity.retryAt = Date.now() + identifyRetryDelay(identity.failures)
  }

  /**
   * Sends the server every topic the app wants that it has not confirmed on
   * this socket. Resolves when each has been answered; `confirmed` has the
   * outcome. Topics that failed are sent again on the next heartbeat, and
   * topics the server had no room for once it has room.
   */
  async syncSubscriptions() {
    if (this.state !== WebSocket.OPEN || this.full) return
    const ws = this.ws
    const topics = Array.from(this.subscriptions.keys()).filter(
      (topic) => !this.confirmed.has(topic) && !this.sending.has(topic)
    )
    await Promise.all(
      chunk(topics, MAX_TOPICS_PER_MESSAGE).map((part) =>
        this.sendSubscribe(ws, part)
      )
    )
  }

  // Never rejects: what the server took is recorded, and the rest stays
  // unconfirmed.
  private async sendSubscribe(ws: WebSocket, topics: string[]) {
    for (const topic of topics) this.sending.add(topic)
    let accepted = 0
    let full = false
    try {
      await this.sendMessage('subscribe', { topics })
      accepted = topics.length
    } catch (err) {
      if (
        err instanceof RealtimeAckError &&
        err.code === WS_ACK_CODES.overCapacity
      ) {
        // The server took the first `accepted` of them and has no more room.
        accepted = err.accepted ?? 0
        full = true
      }
    }
    // A socket opened since has its own record.
    if (this.ws !== ws) return
    topics.forEach((topic, i) => {
      this.sending.delete(topic)
      if (i < accepted) this.confirmed.add(topic)
    })
    if (full) this.full = true
  }

  async subscribe(topics: string[], handler: BroadcastHandler) {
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
    if (newTopics.length === 0) return
    await this.syncSubscriptions()
    // If the socket is closed, they are sent when the next one opens.
    if (this.state !== WebSocket.OPEN) return
    const unconfirmed = newTopics.filter(
      (topic) =>
        this.subscriptions.has(topic) &&
        !this.confirmed.has(topic) &&
        !this.sending.has(topic)
    )
    if (unconfirmed.length > 0) {
      // They stay wanted, and are sent again when that can work.
      throw new Error(
        this.full
          ? `The server has no room on this connection for ${unconfirmed.length} more topics.`
          : `Subscribing to ${unconfirmed.length} topics failed.`
      )
    }
  }

  async unsubscribe(topics: string[], handler: BroadcastHandler) {
    const droppedTopics: string[] = []
    for (const topic of new Set(topics)) {
      const existingHandlers = this.subscriptions.get(topic)
      if (existingHandlers == null) {
        console.error(`Subscription mapping busted -- ${topic} handlers null.`)
      } else {
        const remainingHandlers = existingHandlers.filter((h) => h != handler)
        if (remainingHandlers.length > 0) {
          this.subscriptions.set(topic, remainingHandlers)
        } else {
          this.subscriptions.delete(topic)
          droppedTopics.push(topic)
        }
      }
    }
    if (droppedTopics.length === 0) return
    const ws = this.ws
    try {
      await Promise.all(
        chunk(droppedTopics, MAX_TOPICS_PER_MESSAGE).map((part) =>
          this.sendMessage('unsubscribe', { topics: part })
        )
      )
      // That made room on the server.
      if (this.ws === ws) this.full = false
    } finally {
      if (this.ws === ws) {
        // Whether or not the server answered, don't count on it still having
        // them: one that is wanted again gets sent again.
        for (const topic of droppedTopics) this.confirmed.delete(topic)
        this.syncSubscriptions()
      }
    }
  }
}
