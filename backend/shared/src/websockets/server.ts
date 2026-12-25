import { randomUUID } from 'node:crypto'
import { Server as HttpServer } from 'node:http'
import { createClient } from '@redis/client'
import { Server as WebSocketServer, RawData, WebSocket } from 'ws'
import { isError } from 'lodash'
import { LOCAL_DEV, log, metrics } from 'shared/utils'
import {
  ClientIdentity,
  Switchboard,
  WebsocketRequestError,
} from './switchboard'
import {
  BroadcastPayload,
  ClientMessage,
  ClientMessageType,
  ServerMessage,
  CLIENT_MESSAGE_SCHEMAS,
  WS_ACK_CODES,
  WS_MAX_PAYLOAD_BYTES,
  WS_MAX_TOPIC_LENGTH,
  WS_MAX_TOPICS_PER_CONNECTION,
} from 'common/api/websockets'
import {
  getWebsocketTopicAccess,
  WebsocketTopic,
} from 'common/api/websocket-topics'

const SWITCHBOARD = new Switchboard()

/**
 * Checks the credential from an identify message and says who it belongs to.
 * `uid` is only what the client claimed. Throws if it cannot vouch for the
 * credential, for whatever reason.
 */
export type WebsocketAuthenticator = (credential: {
  uid?: string
  token?: string
}) => Promise<ClientIdentity>

// if a connection doesn't ping for this long, we assume the other side is toast
const CONNECTION_TIMEOUT_MS = 60 * 1000
const DEFAULT_REDIS_BROADCAST_CHANNEL_PREFIX = 'api-websocket-broadcasts'
const REDIS_SUBSCRIBER_INITIAL_RETRY_DELAY_MS = 1_000
const REDIS_SUBSCRIBER_MAX_RETRY_DELAY_MS = 60_000
const WEBSOCKET_INSTANCE_ID = randomUUID()

type RedisBroadcast = {
  originInstanceId?: string
  topics: string[]
  data: BroadcastPayload
}

type RedisClient = ReturnType<typeof createClient>

let redisPublisher: RedisClient | undefined
let redisPublisherConnect: Promise<RedisClient> | undefined
let redisSubscriber: RedisClient | undefined
let redisSubscriberConnect: Promise<void> | undefined
let redisSubscriberShouldRun = false
let redisSubscriberRetryTimeout: NodeJS.Timeout | undefined
let redisSubscriberRetryDelayMs = REDIS_SUBSCRIBER_INITIAL_RETRY_DELAY_MS

// Categorize topics to avoid unbounded metric cardinality
function getTopicCategory(topic: string): string {
  if (topic.startsWith('answer/')) {
    return 'answer'
  } else if (topic.startsWith('contract/')) {
    return 'contract'
  } else if (topic.startsWith('user/')) {
    return 'user'
  } else if (topic.startsWith('private-user/')) {
    return 'private-user'
  } else if (topic === 'global' || topic.startsWith('global/')) {
    return 'global'
  } else if (topic.startsWith('post/')) {
    return 'post'
  } else {
    return 'other'
  }
}

export class MessageParseError extends Error {
  details?: unknown
  constructor(message: string, details?: unknown) {
    super(message)
    this.name = 'MessageParseError'
    this.details = details
  }
}

function serializeError(err: unknown) {
  return isError(err) ? err.message : 'Unexpected error.'
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parseJson(data: RawData): unknown {
  try {
    return JSON.parse(data.toString())
  } catch (err) {
    log.warn(err)
    throw new MessageParseError('Message was not valid UTF-8 encoded JSON.')
  }
}

// The number the client gave the message, if it gave one. Read before the rest
// of the message is checked, so a refusal can still be matched to its request.
function readTxid(raw: unknown) {
  const txid = isRecord(raw) ? raw.txid : undefined
  return typeof txid === 'number' ? txid : undefined
}

/**
 * Checks a message. `requested` is how many topics it named; `msg.topics`
 * holds at most as many as a connection can hold, from the start of the list.
 */
function parseMessage(raw: unknown): { msg: ClientMessage; requested: number } {
  // The type picks the one schema the message is held to. Trying each schema
  // in turn would let a message of one type be walked by the others.
  const type = isRecord(raw) ? raw.type : undefined
  if (
    !isRecord(raw) ||
    typeof type !== 'string' ||
    !Object.prototype.hasOwnProperty.call(CLIENT_MESSAGE_SCHEMAS, type)
  ) {
    throw new MessageParseError('Unknown message type.')
  }
  let candidate = raw
  let requested = 0
  // A topic list, on any type of message, is cut to size and checked by hand
  // first. A schema would walk a list of any length and collect an error for
  // each bad entry before refusing it.
  if (Array.isArray(raw.topics)) {
    requested = raw.topics.length
    const topics: unknown[] = raw.topics.slice(0, WS_MAX_TOPICS_PER_CONNECTION)
    const bad = topics.findIndex(
      (topic) => typeof topic !== 'string' || topic.length > WS_MAX_TOPIC_LENGTH
    )
    if (bad !== -1) {
      throw new MessageParseError('Error parsing message.', [
        {
          field: `topics.${bad}`,
          error: `Must be a string of at most ${WS_MAX_TOPIC_LENGTH} characters.`,
        },
      ])
    }
    candidate = { ...raw, topics }
  }
  const schema = CLIENT_MESSAGE_SCHEMAS[type as ClientMessageType]
  const result = schema.safeParse(candidate)
  if (!result.success) {
    const issues = result.error.issues.map((i) => {
      return {
        field: i.path.join('.') || null,
        error: i.message,
      }
    })
    throw new MessageParseError('Error parsing message.', issues)
  }
  return { msg: result.data, requested }
}

async function identify(
  ws: WebSocket,
  msg: ClientMessage<'identify'>,
  authenticate: WebsocketAuthenticator
) {
  const { uid, token } = msg
  if (!uid && !token) {
    // Signed out. Never refused, whatever else the connection has sent.
    SWITCHBOARD.deidentify(ws)
    return
  }
  // From here any earlier check still running is out of date. If the client
  // says it is someone else now, the connection's current user is already
  // gone. If it says it is the same user with a newer token, that user stays
  // while the token is checked, and stays if the check fails.
  const seq = SWITCHBOARD.startIdentify(ws, uid)
  let identity: ClientIdentity
  try {
    identity = await authenticate({ uid, token })
  } catch (err) {
    // A bad token, or a check that could not be made: the two look alike.
    log.debug('Websocket identify refused.', { error: serializeError(err) })
    throw new WebsocketRequestError(
      'Could not verify that token.',
      WS_ACK_CODES.unverified
    )
  }
  if (!SWITCHBOARD.identify(ws, seq, identity)) {
    throw new WebsocketRequestError(
      'Replaced by a later identify message.',
      WS_ACK_CODES.superseded
    )
  }
}

// The list was longer than is read from one message. What was read was dealt
// with, and the connection may well have room for the rest.
const messageTooLong = (accepted: number) =>
  new WebsocketRequestError(
    `Only the first ${WS_MAX_TOPICS_PER_CONNECTION} topics of a message are read. Send the rest in another message.`,
    WS_ACK_CODES.messageTooLong,
    { accepted }
  )

async function processMessage(
  ws: WebSocket,
  data: RawData,
  authenticate: WebsocketAuthenticator
): Promise<ServerMessage<'ack'>> {
  let txid: number | undefined
  try {
    const raw = parseJson(data)
    txid = readTxid(raw)
    const { msg, requested } = parseMessage(raw)
    switch (msg.type) {
      case 'identify': {
        await identify(ws, msg, authenticate)
        break
      }
      case 'subscribe': {
        const accepted = SWITCHBOARD.subscribe(ws, msg.topics)
        if (accepted < msg.topics.length) {
          throw new WebsocketRequestError(
            `Too many subscriptions: a connection can hold ${WS_MAX_TOPICS_PER_CONNECTION} topics.`,
            WS_ACK_CODES.overCapacity,
            { accepted }
          )
        }
        if (msg.topics.length < requested) throw messageTooLong(accepted)
        break
      }
      case 'unsubscribe': {
        SWITCHBOARD.unsubscribe(ws, msg.topics)
        if (msg.topics.length < requested) {
          throw messageTooLong(msg.topics.length)
        }
        break
      }
      case 'ping': {
        SWITCHBOARD.markSeen(ws)
        break
      }
      default:
        throw new Error("Unknown message type; shouldn't be possible here.")
    }
    return { type: 'ack', txid, success: true }
  } catch (err) {
    if (err instanceof WebsocketRequestError) {
      // A refusal is the client's doing, and not worth an error in the logs.
      const { message, code, details } = err
      return {
        type: 'ack',
        txid,
        success: false,
        error: message,
        code,
        ...details,
      }
    }
    // A malformed message is the client's doing too, but worth a line.
    if (err instanceof MessageParseError) log.warn(err)
    else log.error(err)
    return { type: 'ack', txid, success: false, error: serializeError(err) }
  }
}

function getRedisUrl() {
  const url = process.env.REDIS_URL
  return url && url.trim().length > 0 ? url : undefined
}

function getRedisUrlForLogging() {
  const url = getRedisUrl()
  if (url == null) return undefined

  try {
    const parsed = new URL(url)
    const auth = parsed.username || parsed.password ? '<redacted>@' : ''
    return `${parsed.protocol}//${auth}${parsed.hostname}:${
      parsed.port || '6379'
    }`
  } catch {
    return '<invalid redis url>'
  }
}

function getRedisErrorDetails(err: unknown) {
  if (err == null || typeof err !== 'object') return { error: err }
  const e = err as {
    name?: unknown
    message?: unknown
    code?: unknown
    errno?: unknown
    syscall?: unknown
    address?: unknown
    port?: unknown
    command?: unknown
    cause?: unknown
  }
  return {
    name: e.name,
    message: e.message,
    code: e.code,
    errno: e.errno,
    syscall: e.syscall,
    address: e.address,
    port: e.port,
    command: e.command,
    cause: e.cause,
  }
}

function getRedisLogContext() {
  return {
    component: 'websocket-broadcast',
    enabled: redisBroadcastsEnabled(),
    url: getRedisUrlForLogging(),
    channel: getRedisBroadcastChannel(),
    env: getRedisBroadcastEnvironment(),
    project: process.env.GOOGLE_CLOUD_PROJECT,
    firebaseEnv: process.env.NEXT_PUBLIC_FIREBASE_ENV,
    instanceId: WEBSOCKET_INSTANCE_ID,
  }
}

function getRedisBroadcastEnvironment() {
  const firebaseEnv = process.env.NEXT_PUBLIC_FIREBASE_ENV
  if (firebaseEnv != null && firebaseEnv.trim().length > 0) {
    return firebaseEnv.trim().toLowerCase()
  }

  return process.env.GOOGLE_CLOUD_PROJECT === 'mantic-markets' ? 'prod' : 'dev'
}

function getRedisBroadcastChannel() {
  return `${DEFAULT_REDIS_BROADCAST_CHANNEL_PREFIX}-${getRedisBroadcastEnvironment()}`
}

function redisBroadcastsEnabled() {
  return getRedisUrl() != null
}

function recordBroadcastMetrics(topics: string[]) {
  for (const topic of topics) {
    const topicCategory = getTopicCategory(topic)
    metrics.inc('ws/broadcasts_sent', { category: topicCategory })
  }
}

function sendToLocalSubscribers(
  topic: string,
  msg: ServerMessage<'broadcast'> & { topics?: string[] },
  // Only the subscribers who are allowed to read the topic, unless told otherwise.
  subscribers = SWITCHBOARD.getSubscribers(topic)
) {
  const json = JSON.stringify(msg)
  return Promise.allSettled(
    subscribers.map(
      ([ws, _]) =>
        new Promise<void>((resolve) =>
          ws.send(json, (err) => {
            if (err) {
              // The client is leaving, and had not been dropped from the
              // subscribers yet. Failing to send to an open socket is a fault.
              const isLeaving = ws.readyState !== WebSocket.OPEN
              log[isLeaving ? 'warn' : 'error']('Broadcast error', {
                error: err,
              })
            }
            resolve()
          })
        )
    )
  ).catch((err) => log.error('Broadcast failed', { error: err }))
}

function sendToLocalSubscribersMulti(topics: string[], data: BroadcastPayload) {
  // ian: Don't await this: we don't need to hear back from all the clients and can take a dozen ms

  // mqp: it isn't secure to do this in prod because we rely on security-through-
  // topic-id-obscurity for unlisted contracts. but it's super convenient for testing
  if (LOCAL_DEV) {
    // The wildcard's listeners are anonymous, so it only carries what anyone
    // may read: a broadcast that goes out on at least one public topic.
    const publicTopics = topics.filter(
      (topic) => getWebsocketTopicAccess(topic).kind === 'public'
    )
    if (publicTopics.length > 0) {
      sendToLocalSubscribers(
        '*',
        { type: 'broadcast', topic: '*', topics: publicTopics, data },
        SWITCHBOARD.getSubscribersUnchecked('*')
      )
    }
  }

  for (const topic of topics) {
    sendToLocalSubscribers(topic, { type: 'broadcast', topic, data })
  }
}

function parseRedisBroadcast(message: string) {
  const parsed = JSON.parse(message) as RedisBroadcast
  if (!Array.isArray(parsed.topics)) {
    throw new Error('Redis websocket broadcast has no topics array.')
  }
  for (const topic of parsed.topics) {
    if (typeof topic !== 'string') {
      throw new Error('Redis websocket broadcast topic is not a string.')
    }
  }
  if (parsed.data == null || typeof parsed.data !== 'object') {
    throw new Error('Redis websocket broadcast has invalid data.')
  }
  if (
    parsed.originInstanceId != null &&
    typeof parsed.originInstanceId !== 'string'
  ) {
    throw new Error('Redis websocket broadcast origin instance ID is invalid.')
  }
  return parsed
}

function resetRedisPublisher() {
  redisPublisher = undefined
  redisPublisherConnect = undefined
}

async function getRedisPublisher() {
  if (!redisBroadcastsEnabled()) return undefined
  if (redisPublisherConnect != null) return await redisPublisherConnect

  const url = getRedisUrl()
  if (url == null) return undefined

  log.info(
    'Starting Redis websocket publisher connection.',
    getRedisLogContext()
  )
  redisPublisher = createClient({ url })
  redisPublisher.on('error', (err: unknown) => {
    log.error('Redis websocket publisher error.', {
      ...getRedisErrorDetails(err),
      ...getRedisLogContext(),
    })
    metrics.inc('ws/redis_publisher_errors')
  })
  redisPublisher.on('reconnecting', () => {
    log.warn('Redis websocket publisher reconnecting.', getRedisLogContext())
  })

  redisPublisherConnect = redisPublisher
    .connect()
    .then(() => {
      log.info('Redis websocket publisher connected.', getRedisLogContext())
      return redisPublisher!
    })
    .catch((err: unknown) => {
      resetRedisPublisher()
      log.error('Failed to start Redis websocket publisher.', {
        ...getRedisErrorDetails(err),
        ...getRedisLogContext(),
      })
      throw err
    })

  return await redisPublisherConnect
}

async function publishRedisBroadcast(topics: string[], data: BroadcastPayload) {
  const publisher = await getRedisPublisher()
  if (publisher == null) return

  const broadcast: RedisBroadcast = {
    originInstanceId: WEBSOCKET_INSTANCE_ID,
    topics,
    data,
  }
  await publisher.publish(getRedisBroadcastChannel(), JSON.stringify(broadcast))
  metrics.inc('ws/redis_broadcasts_published')
}

function handleRedisBroadcast(message: string) {
  try {
    const { originInstanceId, topics, data } = parseRedisBroadcast(message)
    metrics.inc('ws/redis_broadcasts_received')
    if (originInstanceId === WEBSOCKET_INSTANCE_ID) return
    sendToLocalSubscribersMulti(topics, data)
  } catch (err: unknown) {
    log.error('Error handling Redis websocket broadcast.', {
      ...getRedisErrorDetails(err),
      ...getRedisLogContext(),
    })
    metrics.inc('ws/redis_broadcast_parse_errors')
  }
}

function clearRedisSubscriberRetry() {
  if (redisSubscriberRetryTimeout != null) {
    clearTimeout(redisSubscriberRetryTimeout)
    redisSubscriberRetryTimeout = undefined
  }
}

function resetRedisSubscriberRetryDelay() {
  redisSubscriberRetryDelayMs = REDIS_SUBSCRIBER_INITIAL_RETRY_DELAY_MS
}

function scheduleRedisSubscriberRetry() {
  if (!redisSubscriberShouldRun || !redisBroadcastsEnabled()) return
  if (redisSubscriberRetryTimeout != null) return

  const delayMs = redisSubscriberRetryDelayMs
  redisSubscriberRetryDelayMs = Math.min(
    redisSubscriberRetryDelayMs * 2,
    REDIS_SUBSCRIBER_MAX_RETRY_DELAY_MS
  )
  log.warn('Retrying Redis websocket subscriber.', {
    delayMs,
    ...getRedisLogContext(),
  })
  redisSubscriberRetryTimeout = setTimeout(() => {
    redisSubscriberRetryTimeout = undefined
    startRedisBroadcastSubscriber()
  }, delayMs)
}

function startRedisBroadcastSubscriber() {
  if (!redisBroadcastsEnabled()) {
    log.info('Redis websocket broadcasts disabled.', getRedisLogContext())
    return
  }
  redisSubscriberShouldRun = true
  if (redisSubscriberConnect != null || redisSubscriberRetryTimeout != null)
    return

  const url = getRedisUrl()
  if (url == null) return

  const channel = getRedisBroadcastChannel()
  log.info(
    'Starting Redis websocket subscriber connection.',
    getRedisLogContext()
  )
  const subscriber = createClient({ url })
  redisSubscriber = subscriber
  subscriber.on('error', (err: unknown) => {
    log.error('Redis websocket subscriber error.', {
      ...getRedisErrorDetails(err),
      ...getRedisLogContext(),
    })
    metrics.inc('ws/redis_subscriber_errors')
  })
  subscriber.on('reconnecting', () => {
    log.warn('Redis websocket subscriber reconnecting.', getRedisLogContext())
  })

  redisSubscriberConnect = subscriber
    .connect()
    .then(() => subscriber.subscribe(channel, handleRedisBroadcast))
    .then(() => {
      resetRedisSubscriberRetryDelay()
      log.info('Redis websocket subscriber connected.', getRedisLogContext())
      log.info('Redis websocket subscriber listening.', getRedisLogContext())
    })
    .catch((err: unknown) => {
      if (redisSubscriber === subscriber) redisSubscriber = undefined
      redisSubscriberConnect = undefined
      subscriber.quit().catch((quitErr: unknown) => {
        log.error('Failed to quit Redis websocket subscriber.', {
          ...getRedisErrorDetails(quitErr),
          ...getRedisLogContext(),
        })
      })
      log.error('Failed to start Redis websocket subscriber.', {
        ...getRedisErrorDetails(err),
        ...getRedisLogContext(),
      })
      metrics.inc('ws/redis_subscriber_start_errors')
      scheduleRedisSubscriberRetry()
    })
}

function stopRedisBroadcastSubscriber() {
  log.info('Stopping Redis websocket subscriber.', getRedisLogContext())
  redisSubscriberShouldRun = false
  clearRedisSubscriberRetry()
  resetRedisSubscriberRetryDelay()
  const subscriber = redisSubscriber
  redisSubscriber = undefined
  redisSubscriberConnect = undefined
  subscriber?.quit().catch((err: unknown) => {
    log.error('Failed to quit Redis websocket subscriber.', {
      ...getRedisErrorDetails(err),
      ...getRedisLogContext(),
    })
  })
}

export function broadcastMulti(
  topics: WebsocketTopic[],
  data: BroadcastPayload
) {
  for (const topic of topics) {
    if (getWebsocketTopicAccess(topic).kind === 'none') {
      log.error(
        'Broadcast on a topic nobody may receive. List it in common/src/api/websocket-topics.ts.',
        { topic }
      )
    }
  }
  recordBroadcastMetrics(topics)
  sendToLocalSubscribersMulti(topics, data)

  if (redisBroadcastsEnabled()) {
    publishRedisBroadcast(topics, data).catch((err: unknown) => {
      log.error('Redis websocket broadcast failed.', {
        ...getRedisErrorDetails(err),
        ...getRedisLogContext(),
      })
      metrics.inc('ws/redis_broadcast_publish_errors')
    })
  }
}

export function broadcast(topic: WebsocketTopic, data: BroadcastPayload) {
  return broadcastMulti([topic], data)
}

export function listen(
  server: HttpServer,
  path: string,
  authenticate: WebsocketAuthenticator
) {
  startRedisBroadcastSubscriber()
  const wss = new WebSocketServer({
    server,
    path,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
  })
  let deadConnectionCleaner: NodeJS.Timeout | undefined
  wss.on('listening', () => {
    log.info(`Web socket server listening on ${path}.`)
    deadConnectionCleaner = setInterval(function ping() {
      const now = Date.now()
      for (const ws of wss.clients) {
        const lastSeen = SWITCHBOARD.getClient(ws).lastSeen
        if (lastSeen < now - CONNECTION_TIMEOUT_MS) {
          ws.terminate()
        }
      }
    }, CONNECTION_TIMEOUT_MS)
  })
  wss.on('error', (err) => {
    log.error('Error on websocket server.', { error: err })
  })
  wss.on('connection', (ws) => {
    // todo: should likely kill connections that haven't sent any ping for a long time
    metrics.inc('ws/connections_established')
    metrics.set('ws/open_connections', wss.clients.size)
    log.debug('WS client connected.')
    SWITCHBOARD.connect(ws)
    ws.on('message', async (data) => {
      const result = await processMessage(ws, data, authenticate)
      // Checking an identify takes a moment, and the client may be gone by then.
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(result))
    })
    ws.on('close', (code, reason) => {
      metrics.inc('ws/connections_terminated')
      metrics.set('ws/open_connections', wss.clients.size)
      log.debug(`WS client disconnected.`, { code, reason: reason.toString() })
      SWITCHBOARD.disconnect(ws)
    })
    ws.on('error', (err) => {
      // ws gives these codes to a frame that breaks the protocol or is over
      // the size limit, and closes the connection.
      const isBadFrame = (err as { code?: string }).code?.startsWith('WS_ERR_')
      log[isBadFrame ? 'warn' : 'error']('Error on websocket connection.', {
        error: err,
      })
    })
  })
  wss.on('close', function close() {
    clearInterval(deadConnectionCleaner)
    stopRedisBroadcastSubscriber()
  })
  return wss
}
