import { useEffect } from 'react'
import { getWebsocketUrl } from 'common/api/utils'
import { ServerMessage } from 'common/api/websockets'
import { APIRealtimeClient } from 'common/api/websocket-client'

const client =
  typeof window !== 'undefined'
    ? new APIRealtimeClient(getWebsocketUrl())
    : undefined

export const onConnectionIdentified = (listener: (uid: string) => void) =>
  client?.onConnectionIdentified(listener)

// The server only sends a user's own topics (their notifications, private
// user and messages) to a connection that has shown it is that user.
//
// Call this from Firebase's onIdTokenChanged with auth.currentUser, so the
// socket hears of every sign-in, sign-out and new token. On a change of user
// the socket is replaced at once, without waiting for any token, and every
// topic the page is subscribed to is sent again on the new one.
export function setWebsocketFirebaseUser(
  fbUser: { uid: string; getIdToken: () => Promise<string> } | null | undefined,
  options?: { afterSignup: boolean }
) {
  client?.setUser(
    fbUser
      ? { uid: fbUser.uid, getToken: () => fbUser.getIdToken() }
      : undefined,
    options
  )
}

// For a local API that trusts the uid (LOCAL_ONLY), where nobody has a token.
export function setWebsocketLocalUser(uid: string) {
  client?.setUser({ uid })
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
      // A socket replaced mid-request (a change of user, say) is not an error
      // and does not reject. Anything that does is reported somewhere.
      const onError = opts.onError ?? console.error
      ws.subscribe(opts.topics, opts.onBroadcast).catch(onError)
      return () => {
        ws.unsubscribe(opts.topics, opts.onBroadcast).catch(onError)
      }
    }
  }, [opts.enabled, JSON.stringify(opts.topics)])
}
