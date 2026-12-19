// A finished football match whose market didn't settle is mana not paid
// out. Both paths that settle them report here: the 15-minute sports-resolve
// backstop and the 10s live poller (both on the main scheduler), so a market
// emails at once, then hourly while it keeps failing, and not once per path.
// When the two race on one market, the one that loses finds it resolved: the
// same payout is settled, a different one ERRORs (otherOutcome) under its own
// key, so an earlier failure's hourly email can't hold it to the digest; the
// market is resolved, so no later run reports it again.
//
// Accepted: failures are reported when a run's batch of markets returns, not
// as each market fails, so a slow batch reports late, and a batch that throws
// as a whole (its markets never read) reports none here: its job ERRORs on
// the throw instead.
import { createFailureTracker } from './ops-alerts'
import type { ResolveLogEntry } from './sports-markets'

const settlementFailures = createFailureTracker({
  label: '[sports-resolve] settlement',
  afterFailures: 1,
})

/** ERROR for each market in `entries` that failed to settle, by contract ID. */
export function reportTournamentSettlements(
  code: string,
  entries: ResolveLogEntry[]
) {
  for (const e of entries) {
    const marketKey = e.contractId ?? e.question
    if (e.status === 'resolved') settlementFailures.succeed(marketKey)
    if (e.status !== 'error') continue
    const key =
      e.otherOutcome !== undefined ? `${marketKey} outcome conflict` : marketKey
    const market = `${e.contractId ?? 'a market'} ("${e.question}")`
    const line =
      e.otherOutcome !== undefined
        ? `[sports-resolve] ${code}: ${market} is already resolved to ${e.otherOutcome}, by the other path or by hand, but this run read the final as ${e.result}`
        : e.committed === true
        ? `[sports-resolve] ${code}: ${market} resolved, but a step after its resolution committed failed: ${e.result}`
        : e.committed === false
        ? `[sports-resolve] ${code}: ${market} finished but didn't settle (it failed before its resolution committed; the next run tries again): ${e.result}`
        : `[sports-resolve] ${code}: ${market} finished but didn't settle: ${e.result}`
    settlementFailures.fail(key, line, { props: { contractId: e.contractId } })
  }
}
