import type { Contract } from 'common/contract'

// Includes price-only rows for linked answers, not just visible trades.
export const MAX_REPLAY_RECORDS = 50_000

// Only public markets with executed play-money trades have a shareable tape.
// A closed market can still be awaiting resolution. Only isResolved gets the prompt.
export function canCreateReplay(
  contract: Pick<
    Contract,
    | 'visibility'
    | 'token'
    | 'mechanism'
    | 'deleted'
    | 'volume'
    | 'uniqueBettorCount'
  >,
  knownTrades = 0
) {
  return (
    knownTrades <= MAX_REPLAY_RECORDS &&
    (contract.uniqueBettorCount ?? 0) <= MAX_REPLAY_RECORDS &&
    contract.visibility === 'public' &&
    !contract.deleted &&
    contract.token !== 'CASH' &&
    (contract.volume > 0 || contract.uniqueBettorCount > 0) &&
    ['cpmm-1', 'cpmm-multi-1', 'cpmm-multi-2'].includes(contract.mechanism)
  )
}
