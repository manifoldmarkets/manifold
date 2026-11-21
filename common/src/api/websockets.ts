import { z } from 'zod'

// Limits on what one connection may send. For scale: the page that holds the
// most topics at once is the sports schedule (two per game, at most 400 games),
// a long scroll through browse adds up to four per market, and the longest
// topic, `contract/<id>/user-metrics/<userId>`, is about 75 characters.
export const WS_MAX_TOPIC_LENGTH = 200
export const WS_MAX_TOPICS_PER_MESSAGE = 5000
export const WS_MAX_TOPICS_PER_CONNECTION = 5000
// Room for the largest message the schemas below accept (a full subscribe).
// The server closes a connection that sends more (code 1009).
export const WS_MAX_PAYLOAD_BYTES = 1024 * 1024
const MAX_ID_TOKEN_LENGTH = 8192
const MAX_USER_ID_LENGTH = 128

const TOPICS_SCHEMA = z
  .array(z.string().max(WS_MAX_TOPIC_LENGTH))
  .max(WS_MAX_TOPICS_PER_MESSAGE)

export const CLIENT_MESSAGE_SCHEMAS = {
  // Says who the connection is, so it can be sent that user's own topics (see
  // ./websocket-topics.ts). `token` is the user's Firebase ID token, and is
  // the only thing believed. Send again when the token is refreshed, and with
  // an empty `uid` and no token on sign-out.
  identify: z.object({
    type: z.literal('identify'),
    txid: z.number(),
    // Never trusted. Servers from before `token` existed require it, so
    // clients still send it.
    uid: z.string().max(MAX_USER_ID_LENGTH).optional(),
    token: z.string().max(MAX_ID_TOKEN_LENGTH).optional(),
  }),
  subscribe: z.object({
    type: z.literal('subscribe'),
    txid: z.number(),
    topics: TOPICS_SCHEMA,
  }),
  unsubscribe: z.object({
    type: z.literal('unsubscribe'),
    txid: z.number(),
    topics: TOPICS_SCHEMA,
  }),
  ping: z.object({
    type: z.literal('ping'),
    txid: z.number(),
  }),
} as const

export const CLIENT_MESSAGE_SCHEMA = z.union([
  CLIENT_MESSAGE_SCHEMAS.identify,
  CLIENT_MESSAGE_SCHEMAS.subscribe,
  CLIENT_MESSAGE_SCHEMAS.unsubscribe,
  CLIENT_MESSAGE_SCHEMAS.ping,
])

// mqp: it may be not unusual for clients to subscribe to topics in ways such that they
// receive multiple messages at the same time if there is something like a new bet.
// in that case i'm not sure if it would be worthwhile to implement a message format
// so that multiple broadcasts can come down in a single websocket frame. for now,
// default to simplicity

export const SERVER_MESSAGE_SCHEMAS = {
  ack: z.object({
    type: z.literal('ack'),
    txid: z.number().optional(),
    success: z.boolean(),
    error: z.string().optional(),
  }),
  broadcast: z.object({
    type: z.literal('broadcast'),
    topic: z.string(),
    data: z.record(z.unknown()),
  }),
}

export const SERVER_MESSAGE_SCHEMA = z.union([
  SERVER_MESSAGE_SCHEMAS.ack,
  SERVER_MESSAGE_SCHEMAS.broadcast,
])

export type ClientMessageType = keyof typeof CLIENT_MESSAGE_SCHEMAS
export type ClientMessage<T extends ClientMessageType = ClientMessageType> =
  z.infer<(typeof CLIENT_MESSAGE_SCHEMAS)[T]>

export type ServerMessageType = keyof typeof SERVER_MESSAGE_SCHEMAS
export type ServerMessage<T extends ServerMessageType = ServerMessageType> =
  z.infer<(typeof SERVER_MESSAGE_SCHEMAS)[T]>

export type BroadcastPayload = ServerMessage<'broadcast'>['data']
