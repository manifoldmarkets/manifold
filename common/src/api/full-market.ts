import { Contract, isMultiCpmm } from 'common/contract'
import { richTextToString } from 'common/util/parse'
import {
  augmentAnswerWithProbability,
  FullMarket,
  toLiteMarket,
} from './market-types'

// Kept out of market-types.ts, which every web page loads through the API
// schema: richTextToString brings in the whole text editor.
export function toFullMarket(contract: Contract): FullMarket {
  const liteMarket = toLiteMarket(contract)
  const { outcomeType } = contract
  const answers = isMultiCpmm(contract)
    ? contract.answers.map((answer) =>
        augmentAnswerWithProbability(contract, answer)
      )
    : undefined

  let multiValues = {}
  if (isMultiCpmm(contract)) {
    multiValues = {
      shouldAnswersSumToOne: contract.shouldAnswersSumToOne,
      addAnswersMode: contract.addAnswersMode,
    }
  } else if (outcomeType === 'MULTIPLE_CHOICE') {
    multiValues = {
      shouldAnswersSumToOne: true,
      addAnswersMode: 'DISABLED',
    }
  }
  const options =
    outcomeType === 'POLL'
      ? contract.options.map(({ text, votes }) => ({ text, votes }))
      : undefined

  const bountyValues =
    outcomeType === 'BOUNTIED_QUESTION'
      ? {
          totalBounty: contract.totalBounty,
          bountyLeft: contract.bountyLeft,
        }
      : {}

  const { description, coverImageUrl, groupSlugs } = contract

  return {
    ...liteMarket,
    ...bountyValues,
    ...multiValues,
    answers,
    options,
    description,
    coverImageUrl,
    groupSlugs,
    textDescription:
      typeof description === 'string'
        ? description
        : richTextToString(description),
  }
}
