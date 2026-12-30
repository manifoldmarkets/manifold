import clsx from 'clsx'
import { getProbability } from 'common/calculate'
import {
  BinaryContract,
  Contract,
  // getMainBinaryMCAnswer,
  // MultiContract,
  OutcomeType,
  resolution,
  isMultiCpmmMechanism,
} from 'common/contract'
import { formatLargeNumber, formatPercent } from 'common/util/format'
import { Bet } from 'common/bet'
import { STONK_NO, STONK_YES } from 'common/stonk'
import { AnswerLabel } from './answers/answer-components'
import { AnswerColorText } from './widgets/answer-color-text'
import { Answer } from 'common/answer'

export function OutcomeLabel(props: {
  contract: Pick<Contract, 'outcomeType' | 'mechanism'>
  outcome: resolution | string
  truncate: 'short' | 'long' | 'none'
  answer?: Pick<Answer, 'text'>
  pseudonym?: {
    YES: {
      pseudonymName: string
      pseudonymColor: string
    }
    NO: {
      pseudonymName: string
      pseudonymColor: string
    }
  }
}) {
  const { outcome, contract, truncate, answer, pseudonym } = props
  const answerText = answer?.text
  const { outcomeType, mechanism } = contract
  // const mainBinaryMCAnswer = getMainBinaryMCAnswer(contract)
  const { pseudonymName, pseudonymColor } =
    pseudonym?.[outcome as 'YES' | 'NO'] ?? {}

  if (pseudonymName && pseudonymColor) {
    // An answer's own colour, rather than a colour name.
    if (pseudonymColor.startsWith('#'))
      return (
        <AnswerColorText color={pseudonymColor}>
          {pseudonymName}
        </AnswerColorText>
      )
    return (
      <span
        className={clsx(
          pseudonymColor == 'azure'
            ? 'text-azure-600 dark:text-azure-400'
            : pseudonymColor == 'sienna'
            ? 'text-sienna-600 dark:text-sienna-400'
            : ''
        )}
        style={
          pseudonymColor !== 'azure' && pseudonymColor !== 'sienna'
            ? {
                color: pseudonymColor,
              }
            : {}
        }
      >
        {pseudonymName}
      </span>
    )
  }

  if (outcomeType === 'PSEUDO_NUMERIC')
    return <PseudoNumericOutcomeLabel outcome={outcome as any} />

  if (outcomeType === 'BINARY')
    return <BinaryOutcomeLabel outcome={outcome as any} />

  if (outcomeType === 'QUADRATIC_FUNDING') return <></>

  if (outcomeType === 'STONK') {
    return <StonkOutcomeLabel outcome={outcome as any} />
  }
  if (outcomeType === 'NUMBER') {
    return (
      <span>
        {answerText && (
          <MultiOutcomeLabel
            answerText={answerText}
            resolution={outcome}
            truncate={truncate}
            answerClassName={'font-bold text-base-400 !break-normal'}
          />
        )}{' '}
        <BinaryOutcomeLabel outcome={outcome as any} />
      </span>
    )
  }

  if (isMultiCpmmMechanism(mechanism)) {
    return (
      <span>
        {answerText && (
          <MultiOutcomeLabel
            answerText={answerText}
            resolution={outcome}
            truncate={truncate}
            answerClassName={'font-bold text-base-400 !break-normal'}
          />
        )}{' '}
        <BinaryOutcomeLabel outcome={outcome as any} />
      </span>
    )
  }

  if (outcomeType === 'BOUNTIED_QUESTION') {
    return <></>
  }

  if (outcomeType == 'POLL') {
    return <></>
  }

  return <>???</>
}

export function BinaryOutcomeLabel(props: { outcome: resolution }) {
  const { outcome } = props

  if (outcome === 'YES') return <YesLabel />
  if (outcome === 'NO') return <NoLabel />
  if (outcome === 'MKT') return <ProbLabel />
  return <CancelLabel />
}

export function PseudoNumericOutcomeLabel(props: { outcome: resolution }) {
  const { outcome } = props

  if (outcome === 'YES') return <HigherLabel />
  if (outcome === 'NO') return <LowerLabel />
  if (outcome === 'MKT') return <ProbLabel />
  return <CancelLabel />
}
export function StonkOutcomeLabel(props: { outcome: resolution }) {
  const { outcome } = props

  if (outcome === 'YES') return <BuyLabel />
  if (outcome === 'NO') return <ShortLabel />
  if (outcome === 'MKT') return <ProbLabel />
  return <CancelLabel />
}

export function BinaryContractOutcomeLabel(props: {
  contract: BinaryContract
  resolution: resolution
}) {
  const { contract, resolution } = props

  if (resolution === 'MKT') {
    const prob = contract.resolutionProbability ?? getProbability(contract)
    return <ProbPercentLabel prob={prob} />
  }

  return <BinaryOutcomeLabel outcome={resolution} />
}

export function MultiOutcomeLabel(props: {
  answerText: string
  resolution: string | 'CANCEL' | 'MKT'
  truncate: 'short' | 'long' | 'none'
  answerClassName?: string
}) {
  const { answerText, resolution, truncate, answerClassName } = props

  if (resolution === 'CANCEL') return <CancelLabel />
  if (resolution === 'MKT' || resolution === 'CHOOSE_MULTIPLE')
    return <MultiLabel />

  return (
    <AnswerLabel
      text={answerText}
      truncate={truncate}
      className={answerClassName}
    />
  )
}

export function YesLabel() {
  return <span className="text-teal-600">YES</span>
}

export function HigherLabel() {
  return <span className="text-teal-600">HIGHER</span>
}

export function LowerLabel() {
  return <span className="text-scarlet-600">LOWER</span>
}

export function BuyLabel() {
  return <span className="text-teal-600">{STONK_YES}</span>
}

export function ShortLabel() {
  return <span className="text-scarlet-600">{STONK_NO}</span>
}

export function NoLabel() {
  return <span className="text-scarlet-600">NO</span>
}

export function CancelLabel() {
  return <span className="text-yellow-600">N/A</span>
}

export function ProbLabel() {
  return <span className="text-sky-600">PROB</span>
}

export function MultiLabel() {
  return <span className="text-sky-600">MANY</span>
}

export function ProbPercentLabel(props: { prob: number }) {
  const { prob } = props
  return <span className="text-sky-600">{formatPercent(prob)}</span>
}

export function NumericValueLabel(props: { value: number }) {
  const { value } = props
  return <span className="text-sky-600">{formatLargeNumber(value)}</span>
}

export function MultiNumericValueLabel(props: { formattedValue: string }) {
  const { formattedValue } = props
  return <span className="text-sky-600">{formattedValue}</span>
}

export function BetOutcomeLabel(props: {
  contractOutcomeType: OutcomeType
  bet: Bet
  answerText?: string
}) {
  const { contractOutcomeType, bet, answerText } = props
  if (contractOutcomeType === 'BINARY') {
    return <BinaryOutcomeLabel outcome={bet.outcome as resolution} />
  }
  if (contractOutcomeType === 'PSEUDO_NUMERIC') {
    return <PseudoNumericOutcomeLabel outcome={bet.outcome as resolution} />
  }
  if (
    contractOutcomeType === 'MULTIPLE_CHOICE' ||
    contractOutcomeType === 'NUMBER'
  ) {
    return (
      <span className={clsx('text-primary-700')}>
        {answerText ?? bet.outcome}
      </span>
    )
  }
  return <span className={'text-primary-700'}>{bet.outcome}</span>
}
