// A finished football match whose market didn't settle is mana not paid
// out. Both paths that settle them report here: the 15-minute sports-resolve
// backstop and the 10s live poller (both on the main scheduler), so a market
// emails at once, then hourly while it keeps failing, and not once per path.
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
    const key = e.contractId ?? e.question
    if (e.status === 'resolved') settlementFailures.succeed(key)
    if (e.status !== 'error') continue
    const market = `${e.contractId ?? 'a market'} ("${e.question}")`
    const line =
      e.committed === true
        ? `[sports-resolve] ${code}: ${market} resolved, but a step after its resolution committed failed: ${e.result}`
        : e.committed === false
        ? `[sports-resolve] ${code}: ${market} finished but didn't settle (it failed before its resolution committed; the next run tries again): ${e.result}`
        : `[sports-resolve] ${code}: ${market} finished but didn't settle: ${e.result}`
    settlementFailures.fail(key, line, { props: { contractId: e.contractId } })
  }
}
