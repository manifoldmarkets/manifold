import * as admin from 'firebase-admin'

import { LOCAL_ONLY } from 'shared/utils'
import { WebsocketAuthenticator } from 'shared/websockets/server'

// Who a websocket connection is, from what it sent in `identify`. The same
// check that parseCredentials and lookupUser in ./endpoint make for a Bearer
// token, so a connection is only ever the user whose Firebase ID token it
// holds.
//
// API keys are not accepted: the only topics that need an identity are a
// user's own notifications, messages and settings, which bots can read over
// REST, and a key never expires the way a token does.
export const authenticateWebsocket: WebsocketAuthenticator = async ({
  uid,
  token,
}) => {
  if (LOCAL_ONLY) {
    // There is no Firebase in LOCAL_ONLY mode. Trust the id, as endpoints
    // trust the X-Local-User header.
    if (!uid) throw new Error('Missing uid (LOCAL_ONLY mode).')
    return { uid, expiresAt: Number.POSITIVE_INFINITY }
  }
  if (!token) throw new Error('Missing Firebase ID token.')
  const decoded = await admin.auth().verifyIdToken(token)
  if (typeof decoded.user_id !== 'string') {
    throw new Error('JWT must contain Manifold user ID.')
  }
  return { uid: decoded.user_id, expiresAt: decoded.exp * 1000 }
}
