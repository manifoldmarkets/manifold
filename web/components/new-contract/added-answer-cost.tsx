import { getAnte } from 'common/economy'
import { formatMoney } from 'common/util/format'
import type { PreviewContractData } from './market-preview'
import { getAnteAnswerCount } from './utils/get-ante-answer-count'

/** What one more answer adds to the price of the market. */
export function AddedAnswerCost(props: { data: PreviewContractData }) {
  const { outcomeType, liquidityTier } = props.data
  if (!liquidityTier) return null

  const count = getAnteAnswerCount(
    (props.data.answers ?? []).map((a) => a.text),
    props.data.addAnswersMode,
    props.data.shouldAnswersSumToOne,
    outcomeType
  )
  const addedCost =
    getAnte(outcomeType, count + 1, liquidityTier) -
    getAnte(outcomeType, count, liquidityTier)
  if (addedCost <= 0) return null

  return <span className="text-ink-500 text-xs">+{formatMoney(addedCost)}</span>
}
