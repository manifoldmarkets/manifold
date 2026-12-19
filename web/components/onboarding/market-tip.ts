import { Contract, tradingAllowed } from 'common/contract'
import { welcome } from 'web/lib/welcome-rollout'
import { welcomeQuestionRank } from 'common/welcome-flow'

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
    'data-welcome-rank':
      contract.outcomeType === 'BINARY'
        ? welcomeQuestionRank(contract.question, new Date().getUTCFullYear())
        : 4,
  }
}
