import { Contract, isMultiCpmm } from './contract'

export type MarketCondition = {
  contractId: string
  outcome: string
  answerId?: string
}

export type StoredMarketCondition = MarketCondition & {
  // Snapshot of the public source at creation, for rendering before it loads.
  source?: {
    question: string
    creatorUsername: string
    slug: string
    outcomeLabel: string
  }
}

const binaryOutcomes = [
  { outcome: 'YES', label: 'YES' },
  { outcome: 'NO', label: 'NO' },
  { outcome: 'CANCEL', label: 'N/A' },
]

export function getConditionOptions(contract: Contract) {
  if (contract.outcomeType === 'BINARY')
    return binaryOutcomes.map((option) => ({
      ...option,
      answerId: undefined as string | undefined,
    }))
  if (isMultiCpmm(contract)) {
    if (contract.shouldAnswersSumToOne)
      return [
        ...contract.answers.map((a) => ({
          outcome: a.id,
          label: a.text,
          answerId: undefined as string | undefined,
        })),
        { outcome: 'CANCEL', label: 'N/A', answerId: undefined },
      ]
    return contract.answers.flatMap((a) =>
      binaryOutcomes.map((option) => ({
        outcome: option.outcome,
        label: a.text + ' — ' + option.label,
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
  if (condition.answerId && isMultiCpmm(contract)) {
    const answer = contract.answers.find((a) => a.id === condition.answerId)
    if (!answer) return 'failed'
    if (!answer.resolutionTime) return contract.deleted ? 'failed' : 'pending'
    return answer.resolution === condition.outcome ? 'met' : 'failed'
  }
  if (!contract.isResolved) return contract.deleted ? 'failed' : 'pending'
  if (condition.outcome === 'CANCEL' || contract.resolution === 'CANCEL')
    return contract.resolution === condition.outcome ? 'met' : 'failed'
  if (isMultiCpmm(contract) && contract.resolutions)
    return contract.resolutions[condition.outcome] === 100 ? 'met' : 'failed'
  return contract.resolution === condition.outcome ? 'met' : 'failed'
}

export function getConditionOutcomeLabel(
  source: Contract | undefined,
  condition: StoredMarketCondition
) {
  return (
    (source &&
      getConditionOptions(source).find(
        (option) =>
          option.outcome === condition.outcome &&
          option.answerId === condition.answerId
      )?.label) ??
    condition.source?.outcomeLabel ??
    (condition.outcome === 'CANCEL' ? 'N/A' : condition.outcome)
  )
}
