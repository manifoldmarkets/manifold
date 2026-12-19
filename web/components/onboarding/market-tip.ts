import { Contract, tradingAllowed } from 'common/contract'
import { WELCOME_V3_ENABLED } from 'common/onboarding'
import { welcomeQuestionRank } from 'common/welcome-flow'

export function marketTipProps(contract: Contract) {
  if (
    !WELCOME_V3_ENABLED ||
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
