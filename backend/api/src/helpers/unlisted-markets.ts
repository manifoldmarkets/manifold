import { Request } from 'express'
import { isAdminId } from 'common/envs/constants'
import { type AuthedUser } from './endpoint'

// An unlisted market is reachable by its link and must not turn up in a list.
// For a list tied to one user (their watchlist, their open orders) that user
// and admins still get every market in it; everyone else gets the public ones.
export const canListUnlistedMarketsOf = (
  auth: AuthedUser | undefined,
  userId: string
) => !!auth && (auth.uid === userId || isAdminId(auth.uid))

// Those endpoints declare a public cache policy, and the API sits behind a CDN
// that stores public responses by URL alone. A signed-in caller can be given
// rows nobody else may see, so their response must never be stored where the
// next caller of the same URL would get it.
export const keepSignedInAnswerOutOfSharedCache = (
  req: Request,
  auth: AuthedUser | undefined
) => {
  if (auth) req.res?.setHeader('Cache-Control', 'private, no-store')
}
