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

// Stricter: also someone else's market. Unresolving reverses payouts, and on
// another creator's market it is a moderator power, so a key may only
// unresolve its own mana markets.
export const requireSignedInSessionUnlessOwnManaMarket = async (
  auth: Pick<AuthedUser, 'uid'> & { creds?: { kind: string } },
  contractId: string,
  action: string
) => {
  if (auth.creds?.kind !== 'key') return
  const pg = createSupabaseDirectClient()
  const row = await pg.oneOrNone<{ token: string; creator_id: string }>(
    `select token, creator_id from contracts where id = $1`,
    [contractId]
  )
  if (row && (row.token === 'CASH' || row.creator_id !== auth.uid)) {
    throw new APIError(
      403,
      `Sign in on the website to ${action} a prize cash market or someone else's market.`
    )
  }
}
