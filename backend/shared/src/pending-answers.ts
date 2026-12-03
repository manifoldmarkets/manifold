import { getMaximumAnswers } from 'common/answer'
import { APIError } from 'common/api/utils'
import { CPMMMultiContract } from 'common/contract'
import {
  MAX_PENDING_ANSWERS_PER_USER,
  PendingAnswer,
  PendingAnswerStatus,
} from 'common/pending-answer'
import { tsToMillis } from 'common/supabase/utils'
import { getAnswerCostFromLiquidity } from 'common/tier'
import { removeUndefinedProps } from 'common/util/object'
import { SupabaseDirectClient } from 'shared/supabase/init'
import { getUser } from 'shared/utils'

export type PendingAnswerRow = {
  id: number
  contract_id: string
  user_id: string
  text: string
  created_time: string
  max_cost: number
  auto_approve_time: string | null
  status: PendingAnswerStatus
}

export const convertPendingAnswer = (row: PendingAnswerRow): PendingAnswer =>
  removeUndefinedProps({
    id: row.id,
    contractId: row.contract_id,
    userId: row.user_id,
    text: row.text,
    createdTime: tsToMillis(row.created_time),
    maxCost: row.max_cost,
    autoApproveTime: row.auto_approve_time
      ? tsToMillis(row.auto_approve_time)
      : undefined,
    status: row.status,
  })

export const getPendingAnswer = async (
  pg: SupabaseDirectClient,
  pendingAnswerId: number
) => {
  const row = await pg.oneOrNone<PendingAnswerRow>(
    `select * from pending_answers where id = $1`,
    [pendingAnswerId]
  )
  return row ? convertPendingAnswer(row) : null
}

// The answers still awaiting approval on a market, oldest first: all of them
// for someone who can review them, otherwise only the user's own.
export const getPendingAnswers = async (
  pg: SupabaseDirectClient,
  contractId: string,
  userId: string,
  canReview: boolean
) =>
  await pg.map(
    `select * from pending_answers
     where contract_id = $1
       and status = 'pending'
       and ($3 or user_id = $2)
     order by created_time, id`,
    [contractId, userId, canReview],
    convertPendingAnswer
  )

// Holds an answer for the market creator's approval instead of adding it.
// Nothing is charged here: the submitter pays when it's approved, and then no
// more than an answer costs now.
export const submitPendingAnswer = async (
  pg: SupabaseDirectClient,
  contract: CPMMMultiContract,
  text: string,
  userId: string
) => {
  if (contract.isResolved)
    throw new APIError(403, 'This market has already resolved')

  const user = await getUser(userId, pg)
  if (!user) throw new APIError(401, 'Your account was not found')

  // What adding the answer would cost them right now.
  const cost = getAnswerCostFromLiquidity(
    contract.totalLiquidity,
    contract.answers.length
  )
  if (user.balance < cost)
    throw new APIError(403, 'Insufficient balance, need M' + cost)

  const maxAnswers = getMaximumAnswers(contract.shouldAnswersSumToOne)
  if (contract.answers.filter((a) => !a.resolution).length >= maxAnswers)
    throw new APIError(
      403,
      `Cannot add an answer: Maximum number (${maxAnswers}) of open answers reached.`
    )

  // One user's submissions to one market arrive one at a time (the bets
  // queue), so this count can't be raced past.
  const mine = await pg.map(
    `select text from pending_answers
     where contract_id = $1 and user_id = $2 and status = 'pending'`,
    [contract.id, userId],
    (r: { text: string }) => r.text
  )
  if (mine.length >= MAX_PENDING_ANSWERS_PER_USER)
    throw new APIError(
      403,
      `You already have ${MAX_PENDING_ANSWERS_PER_USER} answers awaiting approval on this question. Wait for one to be reviewed, or withdraw one.`
    )
  const normalized = text.trim().toLowerCase()
  if (mine.some((t) => t.trim().toLowerCase() === normalized))
    throw new APIError(
      400,
      'You have already submitted this answer for approval.'
    )

  const row = await pg.one<PendingAnswerRow>(
    `insert into pending_answers
       (contract_id, user_id, text, max_cost, auto_approve_time)
     values ($1, $2, $3, $4, now() + $5 * interval '1 millisecond')
     returning *`,
    [contract.id, userId, text, cost, contract.answerAutoApproveMs ?? null]
  )
  return { pendingAnswer: convertPendingAnswer(row), submitter: user }
}

// Closes a pending answer without adding it. (Approval is recorded by
// createAnswerCpmmMain, in the transaction that adds the answer.) Returns
// whether it was still pending: false means someone else reviewed it first.
export const closePendingAnswer = async (
  pg: SupabaseDirectClient,
  pendingAnswerId: number,
  status: 'denied' | 'withdrawn' | 'failed',
  // The creator or mod who denied it, or the submitter who withdrew it.
  reviewerId: string | null,
  failureReason?: string
) => {
  const closed = await pg.oneOrNone(
    `update pending_answers
     set status = $2,
       reviewed_time = now(),
       reviewer_id = $3,
       failure_reason = $4
     where id = $1 and status = 'pending'
     returning id`,
    [pendingAnswerId, status, reviewerId, failureReason ?? null]
  )
  return !!closed
}
