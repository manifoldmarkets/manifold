import { isAdminId } from 'common/envs/constants'
import { type AuthedUser } from './endpoint'

// An unlisted market is reachable by its link and must not turn up in a list.
// For a list tied to one user (their watchlist, their open orders) that user
// and admins still get every market in it; everyone else gets the public ones.
export const canListUnlistedMarketsOf = (
  auth: AuthedUser | undefined,
  userId: string
) => !!auth && (auth.uid === userId || isAdminId(auth.uid))
