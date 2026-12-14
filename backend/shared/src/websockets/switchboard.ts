import { WebSocket } from 'ws'
import {
  WS_ACK_CODES,
  WS_MAX_TOPICS_PER_CONNECTION,
} from 'common/api/websockets'
import { getWebsocketTopicAccess } from 'common/api/websocket-topics'

/** Who a connection has proven it is, and until when that proof holds. */
export type ClientIdentity = {
  uid: string
  // When the credential expires, in ms since epoch. A little after this (see
  // IDENTITY_EXPIRY_GRACE_MS) the connection counts as signed out again,
  // until it identifies with a newer one.
  expiresAt: number
}

export type ClientState = {
  identity?: ClientIdentity
  // Goes up with every identify message, so a slow check that finishes after
  // a newer message can tell it is out of date.
  identifySeq: number
  identifyWindowStart: number
  identifyCount: number
  lastSeen: number
  subscriptions: Set<string>
}

/** A request refused because of what the client sent, not a server fault. */
export class WebsocketRequestError extends Error {
  // One of WS_ACK_CODES, sent back on the ack with any `details`.
  code?: string
  details?: { accepted?: number }
  constructor(message: string, code?: string, details?: { accepted?: number }) {
    super(message)
    this.name = 'WebsocketRequestError'
    this.code = code
    this.details = details
  }
}

// A client identifies when it connects and about once an hour after that.
const MAX_IDENTIFIES_PER_WINDOW = 10
const IDENTIFY_WINDOW_MS = 60 * 1000

// How long past its expiry an identity still counts. A Firebase ID token
// lasts an hour and the browser only fetches the next one in its last half
// minute, then has to send it here. A tab in the background does that late.
export const IDENTITY_EXPIRY_GRACE_MS = 5 * 60 * 1000

/** Tracks the relationship of clients to websockets and subscription lists. */
export class Switchboard {
  clients: Map<WebSocket, ClientState>
  constructor() {
    this.clients = new Map()
  }
  getClient(ws: WebSocket) {
    const existing = this.clients.get(ws)
    if (existing == null) {
      throw new Error("Looking for a nonexistent client. Shouldn't happen.")
    }
    return existing
  }
  getAll() {
    return this.clients.entries()
  }
  /** The user this connection has proven it is, if that proof still holds. */
  getVerifiedUserId(ws: WebSocket, now = Date.now()) {
    return verifiedUserId(this.getClient(ws), now)
  }
  /** The subscribers who may be sent this topic (see websocket-topics.ts). */
  getSubscribers(topic: string, now = Date.now()) {
    const access = getWebsocketTopicAccess(topic)
    if (access.kind === 'none') return []
    const entries = Array.from(this.clients.entries())
    return entries.filter(
      ([_k, v]) =>
        v.subscriptions.has(topic) &&
        (access.kind === 'public' || verifiedUserId(v, now) === access.userId)
    )
  }
  /**
   * Everyone subscribed to a topic, with no check on whether they may read
   * it. Only for the local debugging wildcard, which has its own check.
   */
  getSubscribersUnchecked(topic: string) {
    const entries = Array.from(this.clients.entries())
    return entries.filter(([_k, v]) => v.subscriptions.has(topic))
  }
  connect(ws: WebSocket) {
    const existing = this.clients.get(ws)
    if (existing != null) {
      throw new Error("Client already connected! Shouldn't happen.")
    }
    this.clients.set(ws, {
      identifySeq: 0,
      identifyWindowStart: 0,
      identifyCount: 0,
      lastSeen: Date.now(),
      subscriptions: new Set(),
    })
  }
  disconnect(ws: WebSocket) {
    this.getClient(ws)
    this.clients.delete(ws)
  }
  markSeen(ws: WebSocket) {
    this.getClient(ws).lastSeen = Date.now()
  }
  /**
   * Call when an identify message with a credential arrives, before checking
   * it. `claimedUid` is who the client says it is.
   *
   * Whatever happens next, any check still running for an earlier message is
   * now out of date, and if the client says it is someone other than the
   * connection's current user, that user's access ends here. Both come before
   * the rate limit, so a refused message still has that effect.
   *
   * Returns a number to hand to `identify`. Throws if this connection is
   * sending too many.
   */
  startIdentify(
    ws: WebSocket,
    claimedUid: string | undefined,
    now = Date.now()
  ) {
    const client = this.getClient(ws)
    const seq = ++client.identifySeq
    if (client.identity != null && client.identity.uid !== claimedUid) {
      client.identity = undefined
    }
    this.markSeen(ws)

    if (now - client.identifyWindowStart >= IDENTIFY_WINDOW_MS) {
      client.identifyWindowStart = now
      client.identifyCount = 0
    }
    client.identifyCount++
    if (client.identifyCount > MAX_IDENTIFIES_PER_WINDOW) {
      throw new WebsocketRequestError(
        'Too many identify messages. Try again in a minute.',
        WS_ACK_CODES.rateLimited
      )
    }
    return seq
  }
  /**
   * Records who the connection is, once its credential has been checked.
   * Returns false, changing nothing, if the connection has closed or sent a
   * newer identify message since `seq` was handed out.
   */
  identify(ws: WebSocket, seq: number, identity: ClientIdentity) {
    const client = this.clients.get(ws)
    if (client == null || client.identifySeq !== seq) return false
    client.identity = identity
    return true
  }
  /**
   * Signs the connection out. Never refused, and any check still running for
   * an earlier identify message is now out of date.
   */
  deidentify(ws: WebSocket) {
    const client = this.getClient(ws)
    client.identifySeq++
    client.identity = undefined
    this.markSeen(ws)
  }
  /**
   * Subscribes to the topics in order, for as long as the connection has
   * room. Returns how many, from the start of the list, it is now subscribed
   * to. Fewer than all of them means the connection is full.
   */
  subscribe(ws: WebSocket, topics: string[]) {
    const client = this.getClient(ws)
    this.markSeen(ws)
    let accepted = 0
    for (const topic of topics) {
      if (!client.subscriptions.has(topic)) {
        if (client.subscriptions.size >= WS_MAX_TOPICS_PER_CONNECTION) break
        client.subscriptions.add(topic)
      }
      accepted++
    }
    return accepted
  }
  unsubscribe(ws: WebSocket, topics: string[]) {
    const client = this.getClient(ws)
    for (const topic of topics) {
      client.subscriptions.delete(topic)
    }
    this.markSeen(ws)
  }
}

const verifiedUserId = (client: ClientState, now: number) =>
  client.identity != null &&
  client.identity.expiresAt + IDENTITY_EXPIRY_GRACE_MS > now
    ? client.identity.uid
    : undefined
