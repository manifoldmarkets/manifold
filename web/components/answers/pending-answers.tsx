import {
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  XIcon,
} from '@heroicons/react/solid'
import { useState } from 'react'
import toast from 'react-hot-toast'

import { fromNow } from 'client-common/lib/time'
import { MultiContract } from 'common/contract'
import { isAdminId, isModId } from 'common/envs/constants'
import {
  ANSWER_AUTO_APPROVE_GIVE_UP_MS,
  PendingAnswer,
} from 'common/pending-answer'
import { useDisplayUserById } from 'web/hooks/use-user-supabase'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { MoneyDisplay } from '../bet/money-display'
import { Button } from '../buttons/button'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import { MOD_ACTION_TEXT_CLASS, ModActionBadge } from '../moderation/mod-action'
import { RelativeTimestamp } from '../relative-timestamp'
import { Avatar } from '../widgets/avatar'
import { InfoTooltip } from '../widgets/info-tooltip'
import { UserLink } from '../widgets/user-link'

// How many are listed before the rest fold away.
const PENDING_ANSWERS_SHOWN = 5

// The answers held for the creator's approval on a market that reviews new
// answers (common/pending-answer.ts). The creator, and mods, get all of them
// to approve or decline; anyone else gets their own, to withdraw.
export function PendingAnswers(props: {
  contract: MultiContract
  pendingAnswers: PendingAnswer[]
  refresh: () => void
}) {
  const { contract, pendingAnswers, refresh } = props
  const user = useUser()
  const [showAll, setShowAll] = useState(false)
  if (!user || pendingAnswers.length === 0) return null

  const isCreator = user.id === contract.creatorId
  const canReview = isCreator || isAdminId(user.id) || isModId(user.id)
  // A long queue doesn't push the answers themselves off the page.
  const shown = showAll
    ? pendingAnswers
    : pendingAnswers.slice(0, PENDING_ANSWERS_SHOWN)
  const moreCount = pendingAnswers.length - shown.length

  return (
    <Col className="mb-1 mt-2 gap-2">
      <Row
        className={
          canReview && !isCreator
            ? `${MOD_ACTION_TEXT_CLASS} items-center gap-1 text-sm font-semibold`
            : 'text-ink-600 items-center gap-1 text-sm font-semibold'
        }
      >
        {canReview && !isCreator && <ModActionBadge />}
        {canReview
          ? 'Answers awaiting approval'
          : 'Your answers awaiting approval'}
        <InfoTooltip
          size="sm"
          text={
            canReview
              ? 'Approving an answer adds it to the question. Whoever submitted it pays for it, as if they had added it themselves.'
              : "This question's creator reviews new answers. You only pay for yours if it's approved."
          }
        />
      </Row>
      {shown.map((pendingAnswer) => (
        <PendingAnswerCard
          key={pendingAnswer.id}
          pendingAnswer={pendingAnswer}
          canReview={canReview}
          isCashContract={contract.token === 'CASH'}
          onAction={refresh}
        />
      ))}
      {moreCount > 0 && (
        <Button color="gray-white" size="xs" onClick={() => setShowAll(true)}>
          <ChevronDownIcon className="mr-1 h-4 w-4" />
          Show {moreCount} more awaiting approval
        </Button>
      )}
    </Col>
  )
}

function PendingAnswerCard(props: {
  pendingAnswer: PendingAnswer
  canReview: boolean
  isCashContract: boolean
  onAction: () => void
}) {
  const { pendingAnswer, canReview, isCashContract, onAction } = props
  const { id, userId, text, createdTime, maxCost, autoApproveTime } =
    pendingAnswer
  // Reviewers see who it's from. Everyone else only ever sees their own.
  const submitter = useDisplayUserById(canReview ? userId : undefined)
  const [action, setAction] = useState<'approve' | 'cancel'>()

  // When it's approved without a review, if it will be. One that's long
  // overdue isn't any more: the server gave up on it.
  const now = Date.now()
  const waitsForReview =
    !autoApproveTime || autoApproveTime < now - ANSWER_AUTO_APPROVE_GIVE_UP_MS

  const act = async (
    action: 'approve' | 'cancel',
    done: string,
    failed: string
  ) => {
    setAction(action)
    try {
      await api(
        action === 'approve'
          ? 'approve-pending-answer'
          : 'cancel-pending-answer',
        { pendingAnswerId: id }
      )
      toast.success(done)
    } catch (e: any) {
      console.error(e)
      toast.error(e?.message || failed)
    } finally {
      setAction(undefined)
      // Whatever happened, show where it stands now: a failure is often
      // someone else having reviewed it first.
      onAction()
    }
  }

  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-800 dark:bg-amber-900/20">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <Col className="min-w-0 gap-1">
          <div className="text-ink-900 break-words">{text}</div>
          <Row className="text-ink-500 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            {submitter && (
              <Row className="items-center gap-1">
                <Avatar
                  size="2xs"
                  username={submitter.username}
                  avatarUrl={submitter.avatarUrl}
                />
                <UserLink user={submitter} short />
              </Row>
            )}
            <RelativeTimestamp
              time={createdTime}
              className="text-ink-500"
              shortened
            />
            <Row className="items-center gap-0.5">
              <ClockIcon className="h-3.5 w-3.5" />
              {waitsForReview
                ? canReview
                  ? 'Waits for a review'
                  : 'Waiting for the creator'
                : autoApproveTime > now
                ? `Auto-approves ${fromNow(autoApproveTime)}`
                : 'Auto-approving shortly'}
            </Row>
            {!canReview && (
              <span>
                <MoneyDisplay
                  amount={maxCost}
                  isCashContract={isCashContract}
                />{' '}
                if approved
              </span>
            )}
          </Row>
        </Col>
        <Row className="shrink-0 gap-2 self-end sm:self-auto">
          {canReview ? (
            <>
              <Button
                color="gray-outline"
                size="xs"
                onClick={() =>
                  act('cancel', 'Answer declined', 'Failed to decline answer')
                }
                loading={action === 'cancel'}
                disabled={!!action}
              >
                <XIcon className="mr-1 h-4 w-4" />
                Decline
              </Button>
              <Button
                color="green"
                size="xs"
                onClick={() =>
                  act('approve', 'Answer added', 'Failed to approve answer')
                }
                loading={action === 'approve'}
                disabled={!!action}
              >
                <CheckIcon className="mr-1 h-4 w-4" />
                Approve
              </Button>
            </>
          ) : (
            <Button
              color="gray-outline"
              size="xs"
              onClick={() =>
                act('cancel', 'Answer withdrawn', 'Failed to withdraw answer')
              }
              loading={action === 'cancel'}
              disabled={!!action}
            >
              Withdraw
            </Button>
          )}
        </Row>
      </div>
    </div>
  )
}
