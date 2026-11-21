import { useEffect, useRef } from 'react'
import { getWebsocketUrl } from 'common/api/utils'
import { ServerMessage } from 'common/api/websockets'
import { APIRealtimeClient } from 'common/api/websocket-client'

const client =
  typeof window !== 'undefined'
    ? new APIRealtimeClient(getWebsocketUrl())
    : undefined

// The server only sends a user's own topics (their notifications, private
// user and messages) to a connection that has shown it is that user.
//
// Call this from Firebase's onIdTokenChanged with auth.currentUser, so the
// socket hears of every sign-in, sign-out and new token. On a change of user
// the socket is replaced at once, without waiting for any token.
export function setWebsocketFirebaseUser(
  fbUser: { uid: string; getIdToken: () => Promise<string> } | null | undefined
) {
  client?.setUser(
    fbUser
      ? { uid: fbUser.uid, getToken: () => fbUser.getIdToken() }
      : undefined
  )
}

// For a local API that trusts the uid (LOCAL_ONLY), where nobody has a token.
export function setWebsocketLocalUser(uid: string) {
  client?.setUser({ uid })
}

// Runs `onActive` each time the server starts sending this connection the
// signed-in user's own topics: after a page load, a reconnect, or a sign-in.
// Whatever was sent on those topics before then did not arrive, so a hook
// that listens to one should fetch its data again here.
export function useOwnTopicsActive(onActive: () => void) {
  const latest = useRef(onActive)
  latest.current = onActive
  useEffect(() => client?.onIdentified(() => latest.current()), [])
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
