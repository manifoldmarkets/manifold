import { PencilIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { Answer } from 'common/answer'
import { CPMMMultiContract, getMainBinaryMCAnswer } from 'common/contract'
import { readableTextColor } from 'common/sports-team-colors'
import { formatPercent } from 'common/util/format'
import { useState } from 'react'
import { BuyPanelBody } from 'web/components/bet/bet-panel'
import { Button, SizeType } from 'web/components/buttons/button'
import { useUser } from 'web/hooks/use-user'
import { useAnswerBetTrackingLocation } from 'web/hooks/use-answer-bet-tracking-location'
import { getAnswerColor } from '../charts/contract/choice'
import { Row } from '../layout/row'
import { MOD_ACTION_TEXT_CLASS } from '../moderation/mod-action'
import { onAnswerBetPress } from './answer-components'
import {
  AnswerComponent,
  EditAnswerModal,
  canEditAnswer,
  isModAnswerEdit,
} from './answers-panel'

export function BinaryMultiAnswersPanel(props: {
  contract: CPMMMultiContract
  feedReason?: string
}) {
  const { feedReason, contract } = props
  const answers = contract.answers
  const user = useUser()

  const [outcome, setOutcome] = useState<'YES' | 'NO'>()

  if (contract.isResolved) {
    return (
      <>
        {answers.map((answer) => (
          <AnswerComponent
            shouldShowLimitOrderChart={false}
            key={answer.id}
            user={null}
            answer={answer}
            contract={contract}
            color={getAnswerColor(answer)}
            feedReason={feedReason}
          />
        ))}
      </>
    )
  }

  return (
    <>
      {outcome === undefined ? (
        <div className="mx-[2px] mt-1 flex flex-col justify-between gap-2 sm:flex-row">
          {answers.map((answer, i) => (
            <BetButton
              outcome={i === 0 ? 'YES' : 'NO'}
              setOutcome={setOutcome}
              key={answer.id}
              answer={answer}
              contract={contract}
              color={getAnswerColor(answer)}
              canEdit={!!canEditAnswer(answer, contract, user)}
              modAction={isModAnswerEdit(answer, contract, user)}
            />
          ))}
        </div>
      ) : (
        <BinaryMultiChoiceBetPanel
          answer={outcome === 'YES' ? answers[0] : answers[1]}
          contract={contract}
          outcome={outcome}
          setOutcome={setOutcome}
          closePanel={() => setOutcome(undefined)}
        />
      )}
    </>
  )
}

const BetButton = (props: {
  answer: Answer
  contract: CPMMMultiContract
  outcome: 'YES' | 'NO'
  setOutcome: (outcome: 'YES' | 'NO') => void
  color?: string
  size?: SizeType
  canEdit?: boolean
  // Can only edit because the user is a mod or admin
  modAction?: boolean
}) => {
  const {
    answer,
    contract,
    size,
    outcome,
    setOutcome,
    color,
    canEdit,
    modAction,
  } = props
  const user = useUser()
  const isCreatorBanned =
    !!user &&
    user.id === contract.creatorId &&
    contract.creatorBannedFromBetting === true
  const [editing, setEditing] = useState(false)

  if (isCreatorBanned) {
    return (
      <div className="flex flex-1 items-center justify-center rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
        <span className="font-medium">Betting disabled</span>
      </div>
    )
  }

  return (
    <div className="group relative flex flex-1">
      <Button
        size={size ?? 'xl'}
        color="none"
        aria-label={`Bet ${outcome} on ${answer.text}`}
        aria-haspopup="dialog"
        style={
          color
            ? { backgroundColor: color, color: readableTextColor(color) }
            : undefined
        }
        className={'flex w-full items-center justify-between gap-1'}
        onClick={() => {
          onAnswerBetPress(contract, answer, outcome, user)
          setOutcome(outcome)
        }}
      >
        <span className="line-clamp-1 text-left sm:line-clamp-2">
          {answer.text}
        </span>
        <span className={'text-xl'}>{formatPercent(answer.prob)}</span>
      </Button>
      {canEdit && (
        <button
          className="bg-canvas-0/80 hover:bg-canvas-0 absolute right-1 top-1 rounded p-1 opacity-80 transition-opacity sm:opacity-0 sm:group-hover:opacity-100"
          aria-label={`Edit answer ${answer.text}`}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setEditing(true)
          }}
        >
          <PencilIcon
            className={clsx(
              'h-4 w-4',
              modAction ? MOD_ACTION_TEXT_CLASS : 'text-primary-700'
            )}
          />
        </button>
      )}
      <EditAnswerModal
        open={editing}
        setOpen={setEditing}
        contract={contract}
        answer={answer}
        color={color ?? getAnswerColor(answer)}
      />
    </div>
  )
}

function BinaryMultiChoiceBetPanel(props: {
  answer: Answer
  contract: CPMMMultiContract
  closePanel: () => void
  outcome: 'YES' | 'NO' | undefined
  setOutcome: (outcome: 'YES' | 'NO') => void
}) {
  const { answer, contract, closePanel, outcome, setOutcome } = props
  const location = useAnswerBetTrackingLocation()

  const [editing, setEditing] = useState(false)
  const color = getAnswerColor(answer)
  const user = useUser()
  const canEdit = canEditAnswer(answer, contract, user)
  const isModEdit = isModAnswerEdit(answer, contract, user)
  const mainAnswer = getMainBinaryMCAnswer(contract)!
  const otherAnswer = contract.answers.find((a) => a.id !== mainAnswer.id)!
  const mainAnswerColor = getAnswerColor(mainAnswer) as `#${string}`
  const otherAnswerColor = getAnswerColor(otherAnswer) as `#${string}`
  return (
    <BuyPanelBody
      contract={contract}
      multiProps={{
        answers: contract.answers,
        // Versus bets are always placed on the main answer: outcome YES backs
        // it, NO backs the other answer (see `versusSide` in common/versus).
        answerToBuy: mainAnswer,
      }}
      pseudonym={{
        YES: {
          pseudonymName: mainAnswer.text,
          pseudonymColor: mainAnswerColor,
        },
        NO: {
          pseudonymName: otherAnswer.text,
          pseudonymColor: otherAnswerColor,
        },
      }}
      outcome={outcome}
      setOutcome={setOutcome}
      onBuySuccess={() => setTimeout(closePanel, 500)}
      onClose={closePanel}
      location={location}
      className="bg-canvas-50"
      outcomeControl={
        <Row className="group min-w-0 flex-[1_1_16rem] items-center gap-2">
          <span className="min-w-0 break-words text-base font-semibold">
            {answer.text}
          </span>
          <span className="text-ink-600 shrink-0 text-base">
            {formatPercent(answer.prob)}
          </span>
          {canEdit && user && (
            <>
              <Button
                color="gray-white"
                aria-label={`Edit answer ${answer.text}`}
                className="shrink-0 sm:opacity-0 sm:focus-visible:opacity-100 sm:group-hover:opacity-100"
                size="xs"
                onClick={() => setEditing(true)}
              >
                <PencilIcon
                  className={clsx(
                    'h-4 w-4',
                    isModEdit ? MOD_ACTION_TEXT_CLASS : 'text-primary-700'
                  )}
                />
              </Button>
              <EditAnswerModal
                open={editing}
                setOpen={setEditing}
                contract={contract}
                answer={answer}
                color={color}
              />
            </>
          )}
        </Row>
      }
    />
  )
}
