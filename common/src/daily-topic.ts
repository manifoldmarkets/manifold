import { groupBy, sumBy } from 'lodash'

import type { Bet } from './bet'
import { getPacificDayPeriod, TOPIC_MIN_BUY } from './quest'
import { DAY_MS } from './util/time'

export const TOPIC_MIN_MARKETS = 10
export const DAILY_TOPICS = [
  { slug: 'finance', name: 'Finance' },
  { slug: 'commodities', name: 'Commodities' },
  { slug: 'ai', name: 'AI', page: '/ai' },
  { slug: 'ai-safety', name: 'AI safety' },
  { slug: 'politics-default', name: 'Politics', page: '/election2026' },
  { slug: 'sports-default', name: 'Sports', page: '/sports' },
  { slug: 'crypto-speculation', name: 'Crypto' },
  { slug: 'science-default', name: 'Science' },
  { slug: 'technology-default', name: 'Technology' },
]

export type DailyTopicStatus = {
  name: string
  href: string
  complete: boolean
  periodEnd: number
}

// Pacific midnight always falls on the same UTC calendar date, including DST.
export function topicRotation(periodStart: number) {
  const start = Math.floor(periodStart / DAY_MS) % DAILY_TOPICS.length
  return DAILY_TOPICS.slice(start).concat(DAILY_TOPICS.slice(0, start))
}

type Execution = Pick<
  Bet,
  | 'userId'
  | 'amount'
  | 'shares'
  | 'createdTime'
  | 'isApi'
  | 'isRedemption'
  | 'isAutoRedemption'
  | 'isRebalance'
  | 'betGroupId'
  | 'id'
>

// One purchase may span several answers. Never combine separate orders,
// separate days or redemption legs to reach the minimum.
export function qualifyingBuys(executions: Execution[]) {
  const buys = executions
    .filter(
      (b) =>
        !b.isApi &&
        !b.isRedemption &&
        !b.isAutoRedemption &&
        !b.isRebalance &&
        Number.isFinite(b.amount) &&
        b.amount > 0 &&
        Number.isFinite(b.shares) &&
        b.shares > 0 &&
        Number.isFinite(b.createdTime) &&
        Number.isFinite(new Date(b.createdTime).getTime())
    )
    .map((b) => ({
      ...b,
      period: getPacificDayPeriod(new Date(b.createdTime)),
    }))
  return Object.values(
    groupBy(buys, (b) =>
      JSON.stringify([b.userId, b.betGroupId ?? b.id, b.period.periodStart])
    )
  )
    .filter((rows) => {
      const spent = sumBy(rows, 'amount')
      // Only tolerate floating-point addition error on a split purchase.
      const tolerance = (rows.length - 1) * Number.EPSILON * TOPIC_MIN_BUY
      return Number.isFinite(spent) && spent >= TOPIC_MIN_BUY - tolerance
    })
    .map((rows) => rows[0])
}
