import type { Contract } from 'common/contract'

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
  >
) {
  return (
    contract.visibility === 'public' &&
    !contract.deleted &&
    contract.token !== 'CASH' &&
    (contract.volume > 0 || contract.uniqueBettorCount > 0) &&
    ['cpmm-1', 'cpmm-multi-1', 'cpmm-multi-2'].includes(contract.mechanism)
  )
}
