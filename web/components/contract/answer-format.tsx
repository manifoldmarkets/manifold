import clsx from 'clsx'
import { LuListChecks, LuPieChart } from 'react-icons/lu'

import { Contract, CPMMMultiContract, tradingAllowed } from 'common/contract'
import { answerFormat, WELCOME_V3_ENABLED } from 'common/onboarding'
import { Tooltip } from 'web/components/widgets/tooltip'

export const answerFormats = {
  linked: {
    title: 'Linked answers',
    tone: 'bg-primary-500/10 text-primary-700',
    hint: 'Chances total 100%',
    text: 'If one answer has a 60% chance, the rest share 40%. Rounding can make the total look slightly off.',
    Icon: LuPieChart,
  },
  independent: {
    title: 'Independent answers',
    tone: 'bg-teal-600/10 text-teal-700',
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
  const { title, hint, tone, Icon } = answerFormats[kind]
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
          tone
        )}
      >
        <Icon aria-hidden className="h-4 w-4" />
        {title}
      </span>
      <span>{hint}</span>
    </div>
  )
}

// A passive part of the market link. Tapping it still opens the question.
export function BrowseAnswerIcon({ contract }: { contract: Contract }) {
  if (!WELCOME_V3_ENABLED || contract.outcomeType !== 'MULTIPLE_CHOICE')
    return null
  const format = answerFormat(
    contract.outcomeType,
    contract.answers.length,
    contract.shouldAnswersSumToOne
  )
  if (!format) return null
  const { title, hint, tone, Icon } = answerFormats[format.kind]
  const label = title + ' · ' + hint
  return (
    <Tooltip
      text={label}
      noTap
      className="ml-auto inline-flex shrink-0 self-start"
    >
      <span
        role="img"
        aria-label={label}
        className={clsx(
          'inline-flex h-6 w-6 items-center justify-center rounded-md',
          tone
        )}
      >
        <Icon aria-hidden className="h-4 w-4" />
      </span>
    </Tooltip>
  )
}
