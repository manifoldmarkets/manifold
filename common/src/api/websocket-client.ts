import { chunk } from 'lodash'
import { ClientMessage, ClientMessageType, ServerMessage } from './websockets'

// mqp: useful for debugging
const VERBOSE_LOGGING = false

// mqp: no way should our server ever take 5 seconds to reply
const TIMEOUT_MS = 5000
const HEARTBEAT_MS = 10_000
const RECONNECT_WAIT_MS = 5000
// Well under the server's cap on topics per message.
const MAX_TOPICS_PER_MESSAGE = 1000
// How often one credential is offered to one socket before giving up on it.
const MAX_IDENTIFY_TRIES = 3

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

/** The signed-in user. `token` is their Firebase ID token. */
export type RealtimeAuth = { uid: string; token?: string }
/** Resolves to the user signed in right now, or undefined if nobody is. */
export type RealtimeAuthGetter = () => Promise<RealtimeAuth | undefined>

type OutstandingTxn = {
  resolve: () => void
  reject: (err: Error) => void
  timeout?: NodeJS.Timeout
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
  // subscribers by the topic they are subscribed to
  subscriptions: Map<string, BroadcastHandler[]>
  connectTimeout?: NodeJS.Timeout
  heartbeat?: NodeJS.Timeout
  // Supplies the signed-in user, so the server sends this connection that
  // user's own topics (notifications and the like). Without it the connection
  // is anonymous and only gets public topics.
  getAuth?: RealtimeAuthGetter
  // What the current socket's server was last told about who this is, and the
  // credential it last refused.
  identity: { sent?: string; refused?: string; tries: number }
  identitySync: Promise<void>

  constructor(url: string) {
    this.url = url
    this.txid = 0
    this.txns = new Map()
    this.subscriptions = new Map()
    this.identity = { tries: 0 }
    this.identitySync = Promise.resolve()
    this.connect()
  }

  get state() {
    return this.ws.readyState as ReadyState
  }

  close() {
    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
    this.ws.close(1000, 'Closed manually.')
    clearTimeout(this.connectTimeout)
  }

  connect() {
    // you may wish to refer to https://websockets.spec.whatwg.org/
    // in order to check the semantics of events etc.
    this.ws = new WebSocket(this.url)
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
        // An ID token lasts an hour. This is what notices the next one.
        this.syncIdentity()
      }, HEARTBEAT_MS)
      if (this.subscriptions.size > 0) {
        this.sendTopics(
          'subscribe',
          Array.from(this.subscriptions.keys())
        ).catch(console.error)
      }
      // A new socket starts out anonymous.
      this.identity = { tries: 0 }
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
      for (const txn of Array.from(this.txns.values())) {
        clearTimeout(txn.timeout)
        txn.reject(new Error('Websocket was closed.'))
      }
      this.txns.clear()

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
              txn.reject(new Error(msg.error))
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

  // One message per MAX_TOPICS_PER_MESSAGE topics.
  async sendTopics(type: 'subscribe' | 'unsubscribe', topics: string[]) {
    await Promise.all(
      chunk(topics, MAX_TOPICS_PER_MESSAGE).map((part) =>
        this.sendMessage(type, { topics: part })
      )
    )
  }

  setAuth(getAuth: RealtimeAuthGetter) {
    this.getAuth = getAuth
    return this.syncIdentity()
  }

  /**
   * Tells the server who is signed in, if that changed since it was last told:
   * a sign-in, a sign-out, or a refreshed token. Cheap to call often. Runs one
   * at a time, each reading who is signed in when it starts, so the server
   * ends up with the latest.
   */
  syncIdentity() {
    this.identitySync = this.identitySync
      .then(() => this.sendIdentity())
      .catch((err) => console.error('API websocket identify failed: ', err))
    return this.identitySync
  }

  private async sendIdentity() {
    const { getAuth, ws } = this
    if (getAuth == null || this.state !== WebSocket.OPEN) return
    const auth = await getAuth()
    // The socket may have been replaced meanwhile. Its onopen syncs again.
    if (this.ws !== ws || this.state !== WebSocket.OPEN) return

    const next = auth ? `${auth.uid} ${auth.token ?? ''}` : undefined
    const { sent, refused, tries } = this.identity
    if (next === sent) return
    if (next === refused && tries >= MAX_IDENTIFY_TRIES) return
    try {
      // The uid proves nothing, but API servers from before the token was
      // checked reject an identify without one.
      await this.sendMessage('identify', {
        uid: auth?.uid ?? '',
        token: auth?.token,
      })
    } catch (err) {
      // Whoever the server had this socket down as before, it still does.
      if (this.ws === ws) {
        this.identity = {
          sent,
          refused: next,
          tries: next === refused ? tries + 1 : 1,
        }
      }
      throw err
    }
    if (this.ws === ws) this.identity = { sent: next, tries: 0 }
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
    if (newTopics.length > 0) {
      return await this.sendTopics('subscribe', newTopics)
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
    if (droppedTopics.length > 0) {
      return await this.sendTopics('unsubscribe', droppedTopics)
    }
  }
}
