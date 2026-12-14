import { z } from 'zod'
import { APIError, jsonEndpoint, validate } from './helpers/endpoint'
import { broadcast } from 'shared/websockets/server'
import { isWebsocketTopic } from 'common/api/websocket-topics'

const bodySchema = z.object({
  topic: z.string(),
  message: z.record(z.unknown()),
})

export const broadcastTest = jsonEndpoint(async (req) => {
  const params = validate(bodySchema, req.body)
  // Not a route; backend/scripts/websocket-test.ts is its only caller. It may
  // only send on the topics set aside for tests.
  const { topic } = params
  if (!isWebsocketTopic(topic) || !topic.startsWith('test/')) {
    throw new APIError(400, 'Topic must be of the form test/<name>.')
  }
  broadcast(topic, params.message)
  return { success: true }
})
