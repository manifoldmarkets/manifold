import {
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  XIcon,
} from '@heroicons/react/solid'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'

import { fromNow } from 'client-common/lib/time'
import { MultiContract } from 'common/contract'
import { PendingAnswer } from 'common/pending-answer'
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
import { UserLink } from '../widgets/user-link'

// How many are listed before the rest fold away.
const PENDING_ANSWERS_SHOWN = 5

// The answers held for the creator's approval on a market that reviews new
// answers (common/pending-answer.ts). The creator, and mods, get all of them
// to approve or decline; anyone else gets their own, to withdraw.
export function PendingAnswers(props: {
  contract: MultiContract
  canReview: boolean
  atCapacity: boolean
  pendingAnswers: PendingAnswer[]
  refresh: () => void
}) {
  const { contract, pendingAnswers, refresh, canReview } = props
  const user = useUser()
  const [showAll, setShowAll] = useState(false)
  if (!user || pendingAnswers.length === 0) return null

  const isCreator = user.id === contract.creatorId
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
      </Row>
      {shown.map((pendingAnswer) => (
        <PendingAnswerCard
          key={pendingAnswer.id}
          pendingAnswer={pendingAnswer}
          canReview={canReview && pendingAnswer.userId !== user.id}
          atCapacity={props.atCapacity}
          closeTime={contract.deleted ? 0 : contract.closeTime}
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
  atCapacity: boolean
  closeTime?: number
  onAction: () => void
}) {
  const { pendingAnswer, canReview, closeTime, onAction } = props
  const { id, userId, text, createdTime, amount, expiresTime } = pendingAnswer
  const submitter = useDisplayUserById(userId)
  const [action, setAction] = useState<'approve' | 'cancel'>()
  const deadline = Math.min(expiresTime, closeTime ?? Infinity)
  const [now, setNow] = useState(Date.now)
  const refunding = Math.max(Date.now(), now) >= deadline
  useEffect(() => {
    if (refunding) return
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, deadline - Date.now())
    )
    return () => clearTimeout(timer)
  }, [deadline, refunding])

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
    } catch (e) {
      toast.error(e instanceof Error ? e.message : failed)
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
              {refunding
                ? 'Being refunded'
                : `Refunded ${fromNow(deadline)} if not reviewed`}
            </Row>
            <span>
              <MoneyDisplay amount={amount} isCashContract={false} /> held
            </span>
          </Row>
        </Col>
        {!refunding && (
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
                  disabled={!!action || props.atCapacity}
                  title={
                    props.atCapacity
                      ? 'This market has the most answers it can take'
                      : undefined
                  }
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
        )}
      </div>
    </div>
  )
}
