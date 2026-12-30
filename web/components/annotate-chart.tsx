import { latestChartEdit } from 'web/hooks/chart-annotation-updates'
import { Modal, MODAL_CLASS } from 'web/components/layout/modal'
import { Col } from 'web/components/layout/col'
import clsx from 'clsx'
import { Input } from 'web/components/widgets/input'
import { useState } from 'react'
import { Button } from 'web/components/buttons/button'
import {
  createChartAnnotation,
  deleteChartAnnotation,
  editChartAnnotation,
} from 'web/lib/api/api'
import { notifyChartChange } from 'web/hooks/use-chart-annotations'
import { MAX_ANSWER_LENGTH } from 'common/answer'
import { Row } from './layout/row'
import { UserLink } from 'web/components/widgets/user-link'
import { Avatar } from 'web/components/widgets/avatar'
import { useUser } from 'web/hooks/use-user'
import { useCommentOnContract } from 'web/hooks/use-comments'
import { Content } from 'web/components/widgets/editor'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { ChartAnnotation } from 'common/supabase/chart-annotations'
import { ContractComment } from 'common/comment'
import { richTextToString } from 'common/util/parse'
import { FaArrowTrendDown, FaArrowTrendUp } from 'react-icons/fa6'
import { formatPercent } from 'common/util/format'
import { AmountInput } from 'web/components/widgets/amount-input'
import { UserHovercard } from './user/user-hovercard'
import { useDisplayUserById } from 'web/hooks/use-user-supabase'
import { useContract } from 'web/hooks/use-contract'
import { useAnswer } from 'web/hooks/use-answers'

// The public graph uses the viewer's local clock. Show a Pacific preview
// alongside it so creators can compare marker times against the replay.
const localInput = (time: number) =>
  new Date(time - new Date(time).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 19)
const noteTime = (time: number, timeZone?: string) =>
  new Date(time).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
    timeZone,
  })

export const AnnotateChartModal = (props: {
  open: boolean
  setOpen: (open: boolean) => void
  atTime: number
  contractId: string
  answerId?: string
  comment?: ContractComment
  editing?: ChartAnnotation
  cancelEdit?: () => void
}) => {
  const {
    atTime,
    answerId,
    comment,
    contractId,
    open,
    setOpen,
    editing,
    cancelEdit,
  } = props
  const [note, setNote] = useState(editing?.text ?? '')
  const [error, setError] = useState('')
  const [probChange, setProbChange] = useState<number | undefined>(
    editing?.prob_change == null
      ? undefined
      : Number((editing.prob_change * 100).toFixed(8))
  )
  const [loading, setLoading] = useState(false)
  const contract = useContract(contractId)
  const target = editing ? editing.answer_id ?? undefined : answerId
  const { answer } = useAnswer(target)
  const start =
    contract?.id !== contractId
      ? undefined
      : !target
      ? contract.createdTime
      : answer?.id === target && answer.contractId === contractId
      ? Math.max(contract.createdTime, answer.createdTime)
      : undefined
  const [when, setWhen] = useState(() => localInput(atTime))
  const normalized = when.length === 16 ? when + ':00' : when
  const eventTime =
    normalized === localInput(atTime)
      ? atTime
      : start != null && normalized === localInput(start)
      ? start
      : new Date(when).getTime()
  const timeError =
    !Number.isFinite(eventTime) || localInput(eventTime) !== normalized
      ? 'Choose a valid local time.'
      : start == null
      ? 'Waiting for the chart start time…'
      : eventTime < start
      ? target
        ? 'Choose a time on or after the answer was added.'
        : 'Choose a time on or after the market opened.'
      : eventTime > Date.now()
      ? 'Choose a time in the past.'
      : ''
  const linked = !!(comment || editing?.comment_id)
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const submit = async () => {
    setError('')
    setLoading(true)
    try {
      const params = { eventTime, text: linked ? undefined : note.trim() }
      const change = probChange ? probChange / 100 : undefined
      if (editing) {
        const result = await latestChartEdit(editing.id, () =>
          editChartAnnotation({
            ...params,
            id: editing.id,
            probChange: change ?? null,
          })
        )
        if (result)
          notifyChartChange({
            id: result.annotation.id,
            contract_id: result.annotation.contract_id,
            annotation: result.annotation,
          })
      } else {
        await createChartAnnotation({
          ...params,
          contractId,
          answerId,
          commentId: comment?.id,
          probChange: change,
        })
      }
      setOpen(false)
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Could not save this note. Please try again.'
      )
    } finally {
      setLoading(false)
    }
  }
  return (
    <Modal open={open} setOpen={setOpen}>
      <Col className={clsx(MODAL_CLASS)}>
        <div>
          <h2 className="text-ink-1000 text-lg font-semibold">
            {editing ? 'Edit chart note' : 'Add a chart note'}
          </h2>
          <p className="text-ink-600 text-sm">
            This note is visible on the market graph.
          </p>
        </div>
        <Col className="w-full gap-1">
          <label htmlFor="chart-event-time" className="font-medium">
            Date and time · {localZone.replaceAll('_', ' ')}
          </label>
          <Input
            id="chart-event-time"
            type="datetime-local"
            step="1"
            value={when}
            min={start == null ? undefined : localInput(start)}
            max={localInput(Date.now())}
            onChange={(e) => setWhen(e.target.value)}
            className="w-full min-w-0"
          />
          {timeError ? (
            <p role="alert" className="text-scarlet-600 text-sm">
              {timeError}
            </p>
          ) : (
            localZone !== 'America/Los_Angeles' && (
              <p className="text-ink-600 text-sm">
                Replay time · {noteTime(eventTime, 'America/Los_Angeles')}
              </p>
            )
          )}
        </Col>
        <Col className={'w-full'}>
          <span>What happened? </span>
          {linked ? (
            <span className={'line-clamp-2'}>
              {comment ? richTextToString(comment.content) : editing?.text}
            </span>
          ) : (
            <Input
              type={'text'}
              className={'w-full'}
              aria-label="What happened?"
              maxLength={MAX_ANSWER_LENGTH}
              placeholder={'Information about the event'}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
        </Col>
        <Col className={'w-full'}>
          <span>Estimated probability change (optional)</span>
          <AmountInput
            ariaLabel="Estimated probability change"
            inputClassName={'w-28'}
            placeholder={'15'}
            allowNegative={true}
            label={'%'}
            onChangeAmount={(amount) =>
              setProbChange(
                amount == null
                  ? undefined
                  : Math.max(Math.min(amount, 100), -100)
              )
            }
            amount={probChange}
          />
        </Col>
        {error && (
          <p role="alert" className="text-scarlet-600 text-sm">
            {error}
          </p>
        )}
        <Row className={'w-full justify-between'}>
          <Button
            color="gray-outline"
            disabled={loading}
            onClick={() => (cancelEdit ? cancelEdit() : setOpen(false))}
          >
            Cancel
          </Button>
          <Button
            color="indigo"
            onClick={submit}
            loading={loading}
            disabled={loading || !!timeError || (!note.trim() && !linked)}
          >
            {editing ? 'Save changes' : 'Submit'}
          </Button>
        </Row>
      </Col>
    </Modal>
  )
}

export const ReadChartAnnotationModal = (props: {
  open: boolean
  setOpen: (open: boolean) => void
  chartAnnotation: ChartAnnotation
}) => {
  const user = useUser()
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const { chartAnnotation, open, setOpen } = props
  const { event_time, creator_id, comment_id, user_id, prob_change } =
    chartAnnotation
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const comment = comment_id ? useCommentOnContract(comment_id) : undefined
  const author = useDisplayUserById(user_id || creator_id || undefined)
  const owner = user?.id === creator_id
  if (editing && owner)
    return (
      <AnnotateChartModal
        atTime={event_time}
        contractId={chartAnnotation.contract_id}
        editing={chartAnnotation}
        open={open}
        setOpen={setOpen}
        cancelEdit={() => setEditing(false)}
      />
    )

  return (
    <Modal open={open} setOpen={setOpen}>
      <Col className={clsx(MODAL_CLASS)}>
        <Col className={'w-full'}>
          <Row className={' justify-between'}>
            <Row className={'items-center gap-2'}>
              <UserHovercard userId={user_id ?? creator_id}>
                <Avatar
                  username={author?.username}
                  avatarUrl={author?.avatarUrl}
                  size={'md'}
                />
              </UserHovercard>
              <Col>
                <UserHovercard userId={user_id ?? creator_id}>
                  <UserLink user={author} />
                </UserHovercard>
                <span className={'text-ink-500 text-xs'}>
                  {noteTime(event_time)}
                </span>
              </Col>
            </Row>
            {prob_change !== null && (
              <Row
                className={clsx(
                  'items-center gap-1',
                  prob_change > 0 ? 'text-green-500' : 'text-red-500'
                )}
              >
                {prob_change > 0 ? (
                  <FaArrowTrendUp className={'h-3.5 w-3.5'} />
                ) : (
                  <FaArrowTrendDown className={'h-3.5 w-3.5'} />
                )}
                {prob_change > 0 ? '+' : ''}
                {formatPercent(prob_change)}
              </Row>
            )}
          </Row>
        </Col>
        <Row className={'w-full'}>
          {comment_id ? (
            comment ? (
              <Content size="sm" content={comment.content} />
            ) : (
              <LoadingIndicator />
            )
          ) : (
            <span className="break-anywhere">{chartAnnotation.text}</span>
          )}
        </Row>
        {error && (
          <p role="alert" className="text-scarlet-600 text-sm">
            {error}
          </p>
        )}
        {owner && (
          <Row className="justify-end gap-2">
            <Button
              color="red-outline"
              size="sm"
              loading={loading}
              disabled={loading}
              onClick={async () => {
                setError('')
                setLoading(true)
                try {
                  await deleteChartAnnotation({ id: chartAnnotation.id })
                  notifyChartChange({
                    id: chartAnnotation.id,
                    contract_id: chartAnnotation.contract_id,
                  })
                  setOpen(false)
                } catch (e) {
                  setError(
                    e instanceof Error
                      ? e.message
                      : 'Could not delete this note.'
                  )
                } finally {
                  setLoading(false)
                }
              }}
            >
              Delete
            </Button>
            <Button
              color="indigo"
              size="sm"
              disabled={loading}
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
          </Row>
        )}
      </Col>
    </Modal>
  )
}
