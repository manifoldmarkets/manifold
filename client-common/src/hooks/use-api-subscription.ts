import { useEffect } from 'react'
import { getWebsocketUrl } from 'common/api/utils'
import { ServerMessage } from 'common/api/websockets'
import { APIRealtimeClient, RealtimeUser } from 'common/api/websocket-client'

const client =
  typeof window !== 'undefined'
    ? new APIRealtimeClient(getWebsocketUrl())
    : undefined

type SignupListener = (uid: string, isCurrent: () => boolean) => void
const signupListeners = new Set<SignupListener>()

export function onSignupIdentified(listener: SignupListener) {
  signupListeners.add(listener)
  return () => {
    signupListeners.delete(listener)
  }
}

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
  if (!client) return
  const user: RealtimeUser | undefined = fbUser
    ? { uid: fbUser.uid, getToken: () => fbUser.getIdToken() }
    : undefined
  if (user && options?.afterSignup) {
    user.onIdentified = () => {
      user.onIdentified = undefined
      // Each Firebase notification supplies a new user, even for the same uid.
      const isCurrent = () => client.user === user
      signupListeners.forEach((listener) => listener(user.uid, isCurrent))
    }
  }
  client.setUser(user, options)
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
