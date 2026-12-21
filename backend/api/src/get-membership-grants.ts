import { APIError, APIHandler } from './helpers/endpoint'
import {
  advanceGrants,
  grantRetryOptions,
  hasDueMembershipGrant,
  readDbNowMs,
  runQueuedGrantTransition,
} from 'shared/membership-grants'
import { runTransactionWithRetries } from 'shared/transact-with-retries'
import { readOwnerGrantView } from 'shared/supabase/membership-grants'

export const getMembershipGrants: APIHandler<'get-membership-grants'> = async (
  { userId },
  auth
) => {
  if (userId && userId !== auth.uid)
    throw new APIError(403, 'You can only view your own membership grants')
  const view = await runTransactionWithRetries(async (tx) => {
    const now = await readDbNowMs(tx)
    return (await hasDueMembershipGrant(tx, auth.uid, now))
      ? null
      : readOwnerGrantView(tx, auth.uid, now)
  })
  if (view) return { userId: auth.uid, ...view }

  return runQueuedGrantTransition(auth.uid, () =>
    runTransactionWithRetries(
      async (tx) => {
        const now = await readDbNowMs(tx)
        // Another checkout may have settled the grant while we waited.
        const change = (await hasDueMembershipGrant(tx, auth.uid, now))
          ? await advanceGrants(tx, auth.uid, now)
          : null
        const view = await readOwnerGrantView(tx, auth.uid, now)
        return { change, result: { userId: auth.uid, ...view } }
      },
      3,
      grantRetryOptions
    )
  )
}
