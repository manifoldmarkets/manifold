import { Contract, tradingAllowed } from 'common/contract'
import { welcome } from 'web/lib/welcome-rollout'
import { welcomeTipRank } from 'common/welcome-picks'

export function marketTipProps(contract: Contract) {
  if (
    !welcome.tips ||
    contract.token !== 'MANA' ||
    !tradingAllowed(contract) ||
    (contract.outcomeType !== 'BINARY' &&
      contract.outcomeType !== 'MULTIPLE_CHOICE')
  )
    return {}
  return {
    'data-welcome-tip': 'market',
    'data-welcome-rank': welcomeTipRank(contract, Date.now()),
  }
}
