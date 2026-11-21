import { z } from 'zod'
import { jsonEndpoint, validate } from './helpers/endpoint'
import { broadcast } from 'shared/websockets/server'
import { WebsocketTopic } from 'common/api/websocket-topics'

const bodySchema = z.object({
  topic: z.string(),
  message: z.record(z.unknown()),
})

export const broadcastTest = jsonEndpoint(async (req) => {
  const params = validate(bodySchema, req.body)
  // Not a route (see backend/scripts/websocket-test.ts). A topic that isn't
  // listed in common/src/api/websocket-topics.ts reaches no one.
  broadcast(params.topic as WebsocketTopic, params.message)
  return { success: true }
})
