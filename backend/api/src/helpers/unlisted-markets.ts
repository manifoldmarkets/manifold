import { isAdminId } from 'common/envs/constants'
import { type AuthedUser } from './endpoint'

// An unlisted market is reachable by its link and must not turn up in a list.
// For a list tied to one user (their watchlist, their open orders) that user
// and admins still get every market in it; everyone else gets the public ones.
// The admin view needs a website session: a house account's key gets none.
export const canListUnlistedMarketsOf = (
  auth: AuthedUser | undefined,
  userId: string
) =>
  !!auth &&
  (auth.uid === userId || (auth.creds.kind === 'jwt' && isAdminId(auth.uid)))
