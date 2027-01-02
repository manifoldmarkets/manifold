import * as admin from 'firebase-admin'

import { LOCAL_ONLY } from 'shared/utils'
import { WebsocketAuthenticator } from 'shared/websockets/server'
import { requireProfile } from './require-profile'

// Who a websocket connection is, from what it sent in `identify`. The same
// check that parseCredentials and lookupUser in ./endpoint make for a Bearer
// token, so a connection is only ever the user whose Firebase ID token it
// holds.
//
// API keys are not accepted: the only topics that need an identity are a
// user's own notifications, messages and settings, which bots can read over
// REST, and a key never expires the way a token does.
//
// It throws whenever it cannot vouch for the token, and does not try to say
// why. Firebase reports a bad signature and a failure to fetch Google's
// signing keys with the same code (auth/argument-error), so "this token is
// bad" cannot be told from "try again in a minute". The client retries every
// refusal with a growing wait instead.
export const authenticateWebsocket: WebsocketAuthenticator = async ({
  uid,
  token,
}) => {
  if (LOCAL_ONLY) {
    // LOCAL_ONLY is the one place a bare uid is believed, and for good: there
    // is no Firebase to ask, and endpoints trust the X-Local-User header the
    // same way. Anyone who can reach a LOCAL_ONLY API can be any of its users,
    // so it must only ever listen on a developer's own machine with made-up
    // data. shared/utils refuses to start with LOCAL_ONLY set on a deployed
    // instance.
    if (!uid) throw new Error('Missing uid (LOCAL_ONLY mode).')
    await requireProfile(uid)
    return { uid, expiresAt: Number.POSITIVE_INFINITY }
  }
  if (!token) throw new Error('Missing Firebase ID token.')
  const decoded = await admin.auth().verifyIdToken(token)
  if (typeof decoded.user_id !== 'string') {
    throw new Error('JWT must contain Manifold user ID.')
  }
  await requireProfile(decoded.user_id)
  return { uid: decoded.user_id, expiresAt: decoded.exp * 1000 }
}
