import { add_answers_mode } from './contract'
import { DAY_MS } from './util/time'

export const PENDING_ANSWER_HOLD_MS = 7 * DAY_MS
export const MAX_PENDING_ANSWERS_PER_USER = 5
export const MAX_DAILY_ANSWER_SUBMISSIONS = 10

export type PendingAnswer = {
  id: number
  contractId: string
  userId: string
  text: string
  amount: number
  createdTime: number
  expiresTime: number
  status: PendingAnswerStatus
}

export type PendingAnswerStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'withdrawn'
  | 'expired'
  | 'cancelled'

export type AnswerCancellationReason =
  | 'market_closed'
  | 'market_resolved'
  | 'market_deleted'

export type PendingAnswerNotificationData = {
  status: Exclude<PendingAnswerStatus, 'withdrawn'>
  amount: number
  refundReason?: AnswerCancellationReason | 'expired'
}

export const answerNeedsApproval = (
  contract: {
    creatorId: string
    addAnswersMode?: add_answers_mode
    answersNeedApproval?: boolean
  },
  userId: string | undefined
) =>
  contract.addAnswersMode === 'ANYONE' &&
  !!contract.answersNeedApproval &&
  userId !== contract.creatorId
