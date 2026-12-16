import clsx from 'clsx'
import { LuListChecks, LuPieChart } from 'react-icons/lu'

import { CPMMMultiContract, tradingAllowed } from 'common/contract'
import { answerFormat } from 'common/onboarding'

export const answerFormats = {
  linked: {
    title: 'Linked answers',
    hint: 'Chances total 100%',
    text: 'If one answer has a 60% chance, the rest share 40%. Rounding can make the total look slightly off.',
    Icon: LuPieChart,
  },
  independent: {
    title: 'Independent answers',
    hint: 'No fixed total',
    text: 'Each row in a set market is its own Yes/No question. Two answers can both have an 80% chance.',
    Icon: LuListChecks,
  },
}

// The label stays after the first visit, including when the chart is hidden.
export function AnswerFormatLabel({
  contract,
}: {
  contract: CPMMMultiContract
}) {
  const format = answerFormat(
    contract.outcomeType,
    contract.answers.length,
    contract.shouldAnswersSumToOne
  )
  if (!format) return null
  const { kind, tip } = format
  const { title, hint, Icon } = answerFormats[kind]
  return (
    <div
      data-welcome-tip={
        contract.token === 'MANA' && tradingAllowed(contract) ? tip : undefined
      }
      className="text-ink-700 flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 self-center text-xs"
    >
      <span
        className={clsx(
          'inline-flex items-center gap-1.5 rounded-md px-2 py-1 font-semibold',
          kind === 'linked'
            ? 'bg-primary-500/10 text-primary-700'
            : 'bg-teal-600/10 text-teal-700'
        )}
      >
        <Icon aria-hidden className="h-4 w-4" />
        {title}
      </span>
      <span>{hint}</span>
    </div>
  )
}
