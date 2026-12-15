import { z } from 'zod'

// Limits on what one connection may send.
//
// For scale: the page that holds the most topics at once is the sports
// schedule (two per game, at most 400 games). Browse keeps the cards a user
// has scrolled past, at up to four topics a card and 40 cards a page, so
// 10,000 topics is more than 60 pages. The longest topic,
// `contract/<id>/user-metrics/<userId>`, is about 75 characters.
export const WS_MAX_TOPIC_LENGTH = 200
// A connection holds this many topics, about ten times what the largest page
// asks for. A subscribe that would pass it is taken as far as it fits (see
// `accepted` on the ack), not refused whole: browsers from before the client
// split its messages send every topic they hold in one message when they
// reconnect. Only this many topics of one message are looked at.
export const WS_MAX_TOPICS_PER_CONNECTION = 10_000
// The server closes a connection that sends a larger message (code 1009),
// before anything is parsed. This counts bytes and is separate from the two
// limits above, which count topics and UTF-16 code units: a message of the
// most topics at the greatest length fits only if it is ASCII, as real topics
// are (10,000 of them at 80 bytes are under half of this).
export const WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024
const MAX_ID_TOKEN_LENGTH = 8192
const MAX_USER_ID_LENGTH = 128

const TOPICS_SCHEMA = z
  .array(z.string().max(WS_MAX_TOPIC_LENGTH))
  .max(WS_MAX_TOPICS_PER_CONNECTION)

export const CLIENT_MESSAGE_SCHEMAS = {
  // Says who the connection is, so it can be sent that user's own topics (see
  // ./websocket-topics.ts). `token` is the user's Firebase ID token, and is
  // the only thing believed. Send again when the token is refreshed. An empty
  // `uid` with no token signs the connection out.
  identify: z.object({
    type: z.literal('identify'),
    txid: z.number(),
    // Who the client says it is. Never grants anything, but if it names
    // someone other than the connection's current user, that user's access
    // ends at once, before the token is checked. Servers from before `token`
    // existed require it, so clients always send it.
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
    // Why a request was refused. See WS_ACK_CODES.
    code: z.string().optional(),
    // On a refused subscribe or unsubscribe: how many topics, from the start
    // of the message, were dealt with. The rest were not.
    accepted: z.number().optional(),
  }),
  broadcast: z.object({
    type: z.literal('broadcast'),
    topic: z.string(),
    data: z.record(z.unknown()),
  }),
}

export const WS_ACK_CODES = {
  // The server could not vouch for the token: it is bad, or it could not be
  // checked just now. The two can't be told apart, so try again after a wait.
  unverified: 'unverified',
  rateLimited: 'rate-limited',
  // A later identify message on the same connection took this one's place.
  superseded: 'superseded',
  // The connection holds as many topics as it may. Unsubscribing makes room.
  overCapacity: 'over-capacity',
  // The message listed more topics than are read from one message. Nothing is
  // wrong with the connection: send the rest in another message.
  messageTooLong: 'message-too-long',
} as const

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
