import { add_answers_mode } from './contract'
import { DAY_MS, HOUR_MS, WEEK_MS } from './util/time'

// An answer someone submitted to a multiple choice market whose creator
// reviews new answers (answersNeedApproval on the contract). It becomes an
// answer, and its submitter pays for it, only once it's approved: by the
// creator or a mod, or automatically once autoApproveTime passes.
export type PendingAnswer = {
  id: number
  contractId: string
  // Who submitted it, and who pays for the answer if it's approved.
  userId: string
  text: string
  createdTime: number
  // What adding an answer cost when this one was submitted, which is what its
  // submitter agreed to pay. Liquidity added since can raise the cost tenfold;
  // approving it then is refused rather than charging them the difference.
  maxCost: number
  // When it's approved automatically if nobody has reviewed it by then.
  // Unset: it waits for a review however long that takes.
  autoApproveTime?: number
  status: PendingAnswerStatus
}

export type PendingAnswerStatus =
  | 'pending'
  // It became an answer.
  | 'approved'
  // Turned down by the creator or a mod.
  | 'denied'
  // Taken back by its submitter.
  | 'withdrawn'
  // Its automatic approval came due and it couldn't be added, e.g. the market
  // had closed or its submitter could no longer pay for it.
  | 'failed'

// Whether an answer this user adds waits for approval instead of going
// straight in. Only where anyone may add answers, and never the creator's own.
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

// How long a creator can have submitted answers wait before they're approved
// automatically.
export const MIN_ANSWER_AUTO_APPROVE_MS = HOUR_MS
export const MAX_ANSWER_AUTO_APPROVE_MS = 30 * DAY_MS

// How long past its autoApproveTime a pending answer is still approved
// automatically. One left this long is one the server kept failing on; it
// then waits for a review like any other.
export const ANSWER_AUTO_APPROVE_GIVE_UP_MS = DAY_MS

// The waits offered when a creator turns approval on.
export const ANSWER_AUTO_APPROVE_OPTIONS = [
  { label: '1 hour', ms: HOUR_MS },
  { label: '6 hours', ms: 6 * HOUR_MS },
  { label: '1 day', ms: DAY_MS },
  { label: '3 days', ms: 3 * DAY_MS },
  { label: '1 week', ms: WEEK_MS },
] as const

// Submitting is free until it's approved, so each user's queue on a market is
// capped to keep one person from flooding its creator.
export const MAX_PENDING_ANSWERS_PER_USER = 5

// What a notification about a pending answer carries, as its
// `data.pendingAnswer` (the notification's sourceType is 'answer'): to the
// market's creator when one is submitted, and to its submitter when it's
// approved, declined or couldn't be added.
export type PendingAnswerNotificationData = {
  status: Exclude<PendingAnswerStatus, 'withdrawn'>
  // pending: when it will be approved automatically, if it will.
  autoApproveTime?: number
  // approved: true when the wait ran out, rather than someone approving it.
  automatic?: boolean
  // approved: what its submitter paid for the answer.
  cost?: number
  // failed: why it couldn't be added.
  failureReason?: string
}

// A wait as its option names it, or to the nearest hour or day where the API
// set one the options don't offer.
export const formatAnswerAutoApproveWait = (ms: number) => {
  const option = ANSWER_AUTO_APPROVE_OPTIONS.find((o) => o.ms === ms)
  if (option) return option.label
  const hours = Math.round(ms / HOUR_MS)
  if (hours < 48) return `${hours} hours`
  return `${Math.round(ms / DAY_MS)} days`
}
