import { useEffect } from 'react'
import { getWebsocketUrl } from 'common/api/utils'
import { ServerMessage } from 'common/api/websockets'
import {
  APIRealtimeClient,
  RealtimeAuthGetter,
} from 'common/api/websocket-client'

const client =
  typeof window !== 'undefined'
    ? new APIRealtimeClient(getWebsocketUrl())
    : undefined

// The server only sends a user's own topics (their notifications, private
// user and messages) to a connection that has shown it is that user. Call
// this once with a way to get the signed-in user's Firebase ID token.
export function setWebsocketAuth(getAuth: RealtimeAuthGetter) {
  client?.setAuth(getAuth)
}

// Call when someone signs in or out, so the server hears of it right away.
export function syncWebsocketIdentity() {
  client?.syncIdentity()
}

export type SubscriptionOptions = {
  topics: string[]
  onBroadcast: (msg: ServerMessage<'broadcast'>) => void
  onError?: (err: Error) => void
  enabled?: boolean
}

export function useApiSubscription(opts: SubscriptionOptions) {
  useEffect(() => {
    const ws = client
    if (ws != null && (opts.enabled ?? true)) {
      ws.subscribe(opts.topics, opts.onBroadcast).catch(opts.onError)
      return () => {
        ws.unsubscribe(opts.topics, opts.onBroadcast).catch(opts.onError)
      }
    }
  }, [opts.enabled, JSON.stringify(opts.topics)])
}
