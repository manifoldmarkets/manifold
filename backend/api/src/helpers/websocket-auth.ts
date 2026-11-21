import * as admin from 'firebase-admin'

import { LOCAL_ONLY } from 'shared/utils'
import {
  InvalidCredentialError,
  WebsocketAuthenticator,
} from 'shared/websockets/server'

// What Firebase says about a token that is itself no good: malformed, signed
// by someone else, for another project, expired, revoked, or its user
// disabled. Any other failure (most often it could not fetch Google's keys)
// says nothing about the token.
const INVALID_TOKEN_CODES = [
  'auth/argument-error',
  'auth/invalid-argument',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/user-disabled',
]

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
    // LOCAL_ONLY is the one place a bare uid is believed, and for good: there
    // is no Firebase to ask, and endpoints trust the X-Local-User header the
    // same way. Anyone who can reach a LOCAL_ONLY API can be any of its users,
    // so it must only ever listen on a developer's own machine with made-up
    // data. shared/utils refuses to start with LOCAL_ONLY set on a deployed
    // instance.
    if (!uid) throw new InvalidCredentialError('Missing uid (LOCAL_ONLY mode).')
    return { uid, expiresAt: Number.POSITIVE_INFINITY }
  }
  if (!token) throw new InvalidCredentialError('Missing Firebase ID token.')
  let decoded: admin.auth.DecodedIdToken
  try {
    decoded = await admin.auth().verifyIdToken(token)
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (typeof code === 'string' && INVALID_TOKEN_CODES.includes(code)) {
      throw new InvalidCredentialError(code)
    }
    throw err
  }
  if (typeof decoded.user_id !== 'string') {
    throw new InvalidCredentialError('JWT must contain Manifold user ID.')
  }
  return { uid: decoded.user_id, expiresAt: decoded.exp * 1000 }
}
