import { Contract, isMultiCpmm } from './contract'

export type MarketCondition = {
  contractId: string
  outcome: string
  answerId?: string
}

export function getConditionOptions(contract: Contract) {
  if (contract.outcomeType === 'BINARY')
    return ['YES', 'NO'].map((outcome) => ({
      outcome,
      label: outcome,
      answerId: undefined as string | undefined,
    }))
  if (isMultiCpmm(contract)) {
    if (contract.shouldAnswersSumToOne)
      return contract.answers.map((a) => ({
        outcome: a.id,
        label: a.text,
        answerId: undefined as string | undefined,
      }))
    return contract.answers.flatMap((a) =>
      ['YES', 'NO'].map((outcome) => ({
        outcome,
        label: a.text + ' — ' + outcome,
        answerId: a.id,
      }))
    )
  }
  return []
}

export function getConditionStatus(
  contract: Contract,
  condition: MarketCondition
): 'pending' | 'met' | 'failed' {
  if (contract.deleted) return 'failed'
  if (condition.answerId && isMultiCpmm(contract)) {
    const answer = contract.answers.find((a) => a.id === condition.answerId)
    if (!answer) return 'failed'
    if (!answer.resolutionTime) return 'pending'
    return answer.resolution === condition.outcome ? 'met' : 'failed'
  }
  if (!contract.isResolved) return 'pending'
  if (isMultiCpmm(contract) && contract.resolutions)
    return contract.resolutions[condition.outcome] === 100 ? 'met' : 'failed'
  return contract.resolution === condition.outcome ? 'met' : 'failed'
}
