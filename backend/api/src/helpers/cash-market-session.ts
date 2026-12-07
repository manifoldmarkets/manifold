import { createSupabaseDirectClient } from 'shared/supabase/init'
import { APIError, type AuthedUser } from './endpoint'

// Prize cash (CASH) markets pay out real money, so a leaked API key must not
// fund, withdraw from or unresolve one: only a signed-in website session may.
// For handlers that don't load the market themselves. A market's token never
// changes, so checking it outside the handler's transaction is safe. Only API
// keys are restricted: signed-in sessions, and internal callers such as
// scripts that pass no credentials, skip the lookup.
export const requireSignedInSessionForCashMarket = async (
  auth: Pick<AuthedUser, 'uid'> & { creds?: { kind: string } },
  contractId: string,
  action: string
) => {
  if (auth.creds?.kind !== 'key') return
  const pg = createSupabaseDirectClient()
  const row = await pg.oneOrNone<{ token: string }>(
    `select token from contracts where id = $1`,
    [contractId]
  )
  if (row?.token === 'CASH') {
    throw new APIError(
      403,
      `Sign in on the website to ${action} on a prize cash market.`
    )
  }
}
