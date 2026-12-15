import { getMaximumAnswers } from 'common/answer'
import { APIError } from 'common/api/utils'
import { isMultiCpmm } from 'common/contract'
import {
  AnswerCancellationReason,
  answerNeedsApproval,
  MAX_DAILY_ANSWER_SUBMISSIONS,
  MAX_PENDING_ANSWERS_PER_USER,
  PendingAnswer,
  PendingAnswerStatus,
} from 'common/pending-answer'
import { Row, tsToMillis } from 'common/supabase/utils'
import { getAnswerCostFromLiquidity } from 'common/tier'
import { userIsBlocked } from 'common/user-notification-preferences'
import { SupabaseDirectClient, SupabaseTransaction } from 'shared/supabase/init'
import { incrementBalance } from 'shared/supabase/users'
import { insertTxn } from 'shared/txn/run-txn'
import { getContract, getPrivateUser, getUser } from 'shared/utils'

type PendingAnswerRow = Row<'pending_answers'>

const convertPendingAnswer = (row: PendingAnswerRow): PendingAnswer => ({
  id: row.id,
  contractId: row.contract_id,
  userId: row.user_id,
  text: row.text,
  amount: row.amount,
  createdTime: tsToMillis(row.created_time),
  expiresTime: tsToMillis(row.expires_time),
  status: row.status as PendingAnswerStatus,
})

export const getPendingAnswerRoute = (
  pg: SupabaseDirectClient,
  pendingAnswerId: number
) =>
  pg.oneOrNone<{
    contractId: string
    userId: string
    creatorId: string
    pendingAnswerId: number
  }>(
    `select p.contract_id as "contractId", p.user_id as "userId",
            c.creator_id as "creatorId", p.id as "pendingAnswerId"
     from pending_answers p join contracts c on c.id = p.contract_id
     where p.id = $1`,
    [pendingAnswerId]
  )

export const getPendingAnswers = async (
  pg: SupabaseDirectClient,
  contractId: string,
  userId: string,
  canReview: boolean
) =>
  await pg.map(
    `select * from pending_answers
     where contract_id = $1 and status = 'pending'
       and ($3 or user_id = $2)
     order by created_time, id`,
    [contractId, userId, canReview],
    convertPendingAnswer
  )

// All writers take this lock first, including the scheduler. Read the market
// again after any wait, so the settings and answers are from the same market.
export const lockAnswerContract = async (
  tx: SupabaseTransaction,
  contractId: string
) => {
  const row = await tx.oneOrNone<{
    creator_id: string
    deleted: boolean
    resolved: boolean
  }>(
    `select creator_id, deleted, resolution is not null or resolution_time is not null as resolved
     from contracts where id = $1 for update`,
    [contractId]
  )
  if (!row) throw new APIError(404, 'Contract not found')
  return row
}

export const lockPendingAnswer = async (
  tx: SupabaseTransaction,
  contractId: string,
  pendingAnswerId: number
) => {
  const row = await tx.oneOrNone<
    PendingAnswerRow & { expired: boolean; closed: boolean }
  >(
    `select p.*, p.expires_time <= clock_timestamp() as expired,
       coalesce(c.close_time <= clock_timestamp(), false) as closed
     from pending_answers p join contracts c on c.id = p.contract_id
     where p.id = $1 and p.contract_id = $2 and p.status = 'pending'
     for update of p`,
    [pendingAnswerId, contractId]
  )
  if (!row) return null
  return {
    answer: convertPendingAnswer(row),
    expired: row.expired,
    closed: row.closed,
  }
}

export const checkAnswerTrading = async (
  tx: SupabaseTransaction,
  token: string
) => {
  const trading = await tx.oneOrNone<{ status: boolean }>(
    `select status from system_trading_status where token = $1`,
    [token]
  )
  if (!trading?.status)
    throw new APIError(403, `Trading with ${token} is currently disabled.`)
}

export const checkAnswerMarketOpen = async (
  tx: SupabaseTransaction,
  contractId: string
) => {
  const { closed } = await tx.one<{ closed: boolean | null }>(
    `select close_time <= clock_timestamp() as closed from contracts where id = $1`,
    [contractId]
  )
  if (closed) throw new APIError(403, 'Trading is closed')
}

export const submitPendingAnswer = async (
  tx: SupabaseTransaction,
  {
    contractId,
    text,
    expectedCost,
  }: { contractId: string; text: string; expectedCost: number },
  userId: string
) => {
  const locked = await lockAnswerContract(tx, contractId)
  const contract = await getContract(tx, contractId)
  if (!contract) throw new APIError(404, 'Contract not found')
  if (
    contract.token !== 'MANA' ||
    !isMultiCpmm(contract) ||
    contract.outcomeType !== 'MULTIPLE_CHOICE'
  )
    throw new APIError(
      403,
      'Only multiple choice mana questions can accept suggestions'
    )
  if (locked.deleted || locked.resolved || contract.isResolved)
    throw new APIError(403, 'This question has been deleted or resolved')
  if (!answerNeedsApproval(contract, userId))
    throw new APIError(
      409,
      'This question does not require approval. Add your answer directly.'
    )
  if (
    contract.shouldAnswersSumToOne &&
    !contract.answers.some((a) => a.isOther)
  )
    throw new APIError(403, 'This question has no Other answer to split')
  const max = getMaximumAnswers(contract.shouldAnswersSumToOne)
  if (contract.answers.filter((a) => !a.resolution).length >= max)
    throw new APIError(
      403,
      `This question already has the maximum of ${max} open answers.`
    )
  await checkAnswerTrading(tx, contract.token)
  const creator = await getPrivateUser(contract.creatorId, tx)
  if (creator && userIsBlocked(creator, userId))
    throw new APIError(403, 'You cannot submit answers to this creator')

  await tx.oneOrNone('select id from users where id = $1 for update', [userId])
  const submitter = await getUser(userId, tx)
  if (!submitter || submitter.userDeleted)
    throw new APIError(403, 'Your account is unavailable')

  // Match the partial unique index, including the database's lowercasing.
  // Check duplicates before affordability so retries after the last M25
  // was held still explain what happened.
  const mine = await tx.one<{
    pendingCount: number
    dailyCount: number
    duplicate: boolean | null
  }>(
    `select count(*) filter (where status = 'pending') as "pendingCount",
            count(*) filter (where created_time > statement_timestamp() - interval '24 hours') as "dailyCount",
            bool_or(lower(btrim(text)) = lower(btrim($3))) filter (where status = 'pending') as duplicate
     from pending_answers
     where contract_id = $1 and user_id = $2`,
    [contractId, userId, text]
  )
  if (mine.dailyCount >= MAX_DAILY_ANSWER_SUBMISSIONS)
    throw new APIError(
      429,
      'You have submitted too many answers to this market today. Try again tomorrow.'
    )
  if (mine.duplicate)
    throw new APIError(
      409,
      'You have already submitted this answer for approval.'
    )
  if (mine.pendingCount >= MAX_PENDING_ANSWERS_PER_USER)
    throw new APIError(
      403,
      `You already have ${MAX_PENDING_ANSWERS_PER_USER} answers awaiting approval on this question.`
    )

  const amount = getAnswerCostFromLiquidity(
    contract.totalLiquidity,
    contract.answers.length
  )
  if (!Number.isFinite(amount) || amount <= 0)
    throw new APIError(500, 'Invalid answer cost')
  if (amount !== expectedCost)
    throw new APIError(
      409,
      `An answer now costs M${amount}. Review the new price and try again.`,
      { answerCost: amount }
    )
  if (!Number.isFinite(submitter.balance) || submitter.balance < amount)
    throw new APIError(403, 'Insufficient balance, need M' + amount)
  await checkAnswerMarketOpen(tx, contractId)

  const update = await incrementBalance(
    tx,
    userId,
    { balance: -amount, totalDeposits: -amount },
    { broadcast: false }
  )
  const hold = await insertTxn(tx, {
    category: 'ANSWER_HOLD',
    fromType: 'USER',
    fromId: userId,
    toType: 'CONTRACT',
    toId: contractId,
    token: 'M$',
    amount,
    data: {},
  })
  // The close check and the insert share one timestamp, so a hold can't
  // land after the market closes.
  const row = await tx.oneOrNone<PendingAnswerRow>(
    `with creation as (select clock_timestamp() as t)
     insert into pending_answers
       (contract_id, user_id, text, amount, hold_txn_id, created_time, expires_time)
     select $1, $2, $3, $4, $5, creation.t, creation.t + interval '168 hours'
     from creation join contracts c on c.id = $1
     where c.close_time is null or c.close_time > creation.t
     on conflict (contract_id, user_id, lower(btrim(text))) where status = 'pending'
     do nothing returning *`,
    [contractId, userId, text, amount, hold.id]
  )
  if (!row) {
    // Throws if the market closed; otherwise it was a duplicate.
    await checkAnswerMarketOpen(tx, contractId)
    throw new APIError(
      409,
      'You have already submitted this answer for approval.'
    )
  }
  return {
    contract,
    submitter,
    pendingAnswer: convertPendingAnswer(row),
    update,
  }
}

type Refund =
  | { status: 'denied' | 'withdrawn'; actorId: string }
  | { status: 'expired'; reason: 'expired' }
  | { status: 'cancelled'; reason: AnswerCancellationReason }

// Decide under both locks. A stale sweep candidate (e.g. a reopened
// question) can be skipped without touching the user's account.
export const refundPendingAnswer = async (
  tx: SupabaseTransaction,
  {
    contractId,
    pendingAnswerId,
  }: { contractId: string; pendingAnswerId: number },
  decide: (state: {
    creatorId: string
    userId: string
    deleted: boolean
    resolved: boolean
    closed: boolean
    expired: boolean
  }) => Refund | undefined
) => {
  const market = await lockAnswerContract(tx, contractId)
  const pending = await lockPendingAnswer(tx, contractId, pendingAnswerId)
  if (!pending) return null
  const { answer, expired, closed } = pending
  const { amount, userId } = answer
  const decision = decide({
    creatorId: market.creator_id,
    userId,
    deleted: market.deleted,
    resolved: market.resolved,
    expired,
    closed,
  })
  if (!decision) return null
  if (!Number.isFinite(amount) || amount <= 0)
    throw new APIError(500, 'Invalid answer hold')
  const update = await incrementBalance(
    tx,
    userId,
    { balance: amount, totalDeposits: amount },
    { broadcast: false }
  )
  const refund = await insertTxn(tx, {
    category: 'ANSWER_REFUND',
    fromType: 'CONTRACT',
    fromId: contractId,
    toType: 'USER',
    toId: userId,
    token: 'M$',
    amount,
    data: {},
  })
  // The status and refund ID must satisfy the table check in one write.
  const changed = await tx.oneOrNone(
    `update pending_answers
     set status = $2, reviewed_time = clock_timestamp(), reviewer_id = $3,
         refund_reason = $4, refund_txn_id = $5
     where id = $1 and status = 'pending' returning id`,
    [
      pendingAnswerId,
      decision.status,
      'actorId' in decision ? decision.actorId : null,
      'reason' in decision ? decision.reason : null,
      refund.id,
    ]
  )
  if (!changed) throw new APIError(409, 'Answer is no longer pending')
  return { answer, decision, update }
}
