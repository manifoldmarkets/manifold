import { Answer } from 'common/answer'
import { Bet, LimitBet } from 'common/bet'
import { ContractComment, PostComment } from 'common/comment'
import { Contract, Visibility } from 'common/contract'
import { ContractMetric } from 'common/contract-metric'
import { PendingClarification } from 'common/pending-clarification'
import { PerpQuote } from 'common/perps/quote'
import { ChartAnnotation } from 'common/supabase/chart-annotations'
import { User } from 'common/user'
import { SportsLiveScore } from 'common/sports-schedule'
import { websocketTopic, WebsocketTopic } from 'common/api/websocket-topics'
import { groupBy } from 'lodash'
import { broadcast, broadcastMulti } from './server'

export function broadcastUpdatedPrivateUser(userId: string) {
  // Only that user's own connections receive this. It carries no data: the
  // client refetches its private user over the API.
  broadcast(websocketTopic('private-user/:userId', userId), {})
}

export function broadcastUpdatedUser(user: Partial<User> & { id: string }) {
  // Never broadcast admin-only verification fields: the user's own browser
  // subscribes to user/{id}. Strip them before they go over the wire (they're
  // also stripped from the public REST response).
  const {
    verificationFlagReason: _adminOnlyReason,
    previousBonusEligibility: _adminOnlyPreviousEligibility,
    ...safe
  } = user
  broadcast(websocketTopic('user/:userId', user.id), { user: safe })
}

export function broadcastNewBets(
  contractId: string,
  visibility: Visibility,
  bets: Bet[]
) {
  const payload = { bets }
  broadcast(websocketTopic('contract/:contractId/new-bet', contractId), payload)

  if (visibility === 'public') {
    broadcastMulti(
      [websocketTopic('global'), websocketTopic('global/new-bet')],
      payload
    )
  }

  const newOrders = bets.filter((b) => b.limitProb && !b.isFilled) as LimitBet[]
  broadcastOrders(newOrders)
}

export function broadcastOrders(bets: LimitBet[]) {
  if (bets.length === 0) return
  const { contractId } = bets[0]
  broadcast(websocketTopic('contract/:contractId/orders', contractId), { bets })
  const betsByUser = groupBy(bets, (b) => b.userId)
  for (const userBets of Object.values(betsByUser)) {
    broadcast(websocketTopic('user/:userId/orders', userBets[0].userId), {
      bets: userBets,
    })
  }
}

export function broadcastUpdatedMetrics(metrics: Omit<ContractMetric, 'id'>[]) {
  if (metrics.length === 0) return
  const { contractId } = metrics[0]
  const metricsByUser = groupBy(metrics, (m) => m.userId)
  for (const userMetrics of Object.values(metricsByUser)) {
    broadcast(
      websocketTopic(
        'contract/:contractId/user-metrics/:userId',
        contractId,
        userMetrics[0].userId
      ),
      { metrics: userMetrics }
    )
  }
}

export function broadcastNewComment(
  contractId: string,
  visibility: Visibility,
  creator: User,
  comment: ContractComment
) {
  const payload = { creator, comment }
  const topics: WebsocketTopic[] = [
    websocketTopic('contract/:contractId/new-comment', contractId),
  ]
  if (visibility === 'public') {
    topics.push(websocketTopic('global'), websocketTopic('global/new-comment'))
  }
  broadcastMulti(topics, payload)
}
export function broadcastNewPostComment(
  postId: string,
  visibility: Visibility,
  creator: User,
  comment: PostComment
) {
  const payload = { creator, comment }
  const topics: WebsocketTopic[] = [
    websocketTopic('post/:postId/new-comment', postId),
  ]
  if (visibility === 'public') {
    topics.push(
      websocketTopic('global'),
      websocketTopic('global/new-post-comment')
    )
  }
  broadcastMulti(topics, payload)
}

export function broadcastNewContract(contract: Contract, creator: User) {
  const payload = { contract, creator }
  if (contract.visibility === 'public') {
    broadcastMulti(
      [websocketTopic('global'), websocketTopic('global/new-contract')],
      payload
    )
  }
}

export function broadcastNewSubsidy(
  contractId: string,
  visibility: Visibility,
  amount: number
) {
  const payload = { amount }
  const topics: WebsocketTopic[] = [
    websocketTopic('contract/:contractId/new-subsidy', contractId),
  ]
  if (visibility === 'public') {
    topics.push(websocketTopic('global'), websocketTopic('global/new-subsidy'))
  }
  broadcastMulti(topics, payload)
}

export function broadcastUpdatedContract(
  visibility: Visibility,
  contract: Partial<Contract> & { id: string }
) {
  const payload = { contract, broadcastTime: Date.now() }
  const topics: WebsocketTopic[] = [
    websocketTopic('contract/:contractId', contract.id),
  ]
  if (visibility === 'public') {
    topics.push(
      websocketTopic('global'),
      websocketTopic('global/updated-contract')
    )
  }
  broadcastMulti(topics, payload)
}

// Live sports score for a market, pushed by the sports-live poller. Its own
// topic (the score fields live in contract.data, not on Contract) so only the
// sports dashboard subscribes and the generic contract/global topics stay quiet.
export function broadcastSportsLiveScore(
  contractId: string,
  score: SportsLiveScore
) {
  broadcast(websocketTopic('contract/:contractId/sports-live', contractId), {
    ...score,
  })
}

// Live oracle price/pool state for a perp market, pushed on every tick. Its
// own topic so only open perp pages pay for it — a 5s tick on the generic
// contract/global topics would spam every feed and watchlist subscriber.
//
// Only the process that owns the websocket server can deliver this (see the
// note in perps/publish-perp-quote.ts): the scheduler applies the tick, then
// hands the quote to the API over `internal-perp-broadcast`, which calls this.
export function broadcastPerpQuote(quote: PerpQuote) {
  broadcast(
    websocketTopic('contract/:contractId/perp-quote', quote.contractId),
    { quote }
  )
}

export function broadcastNewAnswer(answer: Answer) {
  const payload = { answer }
  // TODO: broadcast to global. we don't do this rn cuz too lazy get contract visibility to filter out unlisted
  broadcast(
    websocketTopic('contract/:contractId/new-answer', answer.contractId),
    payload
  )
}

export function broadcastUpdatedAnswers(
  contractId: string,
  answers: (Partial<Answer> & { id: string })[]
) {
  if (answers.length === 0) return

  broadcast(
    websocketTopic('contract/:contractId/updated-answers', contractId),
    { answers, broadcastTime: Date.now() }
  )
  for (const a of answers) {
    broadcast(websocketTopic('answer/:answerId/update', a.id), { answer: a })
  }
}

export function broadcastTVScheduleUpdate() {
  broadcast(websocketTopic('tv_schedule'), {})
}

export function broadcastNewChartAnnotation(
  contractId: string,
  annotation: ChartAnnotation
) {
  broadcast(
    websocketTopic('contract/:contractId/chart-annotation', contractId),
    { annotation }
  )
}

// Older clients append every message on chart-annotation as a new note.
// Keep edits and removals off that topic while those tabs are still open.
export function broadcastChartAnnotationChange(
  contract: Pick<Contract, 'id' | 'visibility'>,
  change: { annotation: ChartAnnotation } | { deletedId: number }
) {
  // Unlisted markets are accessible by link. As with new notes, only
  // subscribers to this market's own topic should receive the change.
  if (contract.visibility !== 'public' && contract.visibility !== 'unlisted')
    return
  broadcast(
    websocketTopic('contract/:contractId/chart-annotation-change', contract.id),
    change
  )
}

export function broadcastNotificationsRead(
  userId: string,
  notificationIds: string[]
) {
  broadcast(websocketTopic('user-notification-status/:userId', userId), {
    type: 'marked_as_read',
    notificationIds,
  })
}
export function broadcastAllNotificationsRead(userId: string, since: number) {
  broadcast(websocketTopic('user-notification-status/:userId', userId), {
    type: 'marked_as_seen',
    since,
  })
}

export function broadcastNewPendingClarification(
  contractId: string,
  clarification: PendingClarification
) {
  broadcast(
    websocketTopic('contract/:contractId/pending-clarification', contractId),
    { clarification }
  )
}
