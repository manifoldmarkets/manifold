import { uniq } from 'lodash'

import { pacificStartOfDayMs } from 'common/streak-snapshot'
import { DAY_MS, HOUR_MS } from 'common/util/time'

// Opt in after the daily topic tables exist. The same flag gates web and API.
export const DAILY_TOPIC_QUEST_ENABLED =
  process.env.NEXT_PUBLIC_DAILY_TOPIC_QUEST === 'true'
export const TOPIC_MIN_BUY = 10

// Only these quests use scores and scheduled resets. Topic progress is the
// committed daily claim itself, so it never needs resetting.
export const SCORED_QUEST_TYPES = [
  'BETTING_STREAK',
  'SHARES',
  'MARKETS_CREATED',
  'MARKETS_CREATED_3',
] as const
export const QUEST_TYPES = [...SCORED_QUEST_TYPES, 'DAILY_TOPIC'] as const
export type QuestType = (typeof QUEST_TYPES)[number]

export const QUEST_DETAILS: Record<
  QuestType,
  {
    requiredCount: number
    rewardAmount: number
    scoreId: string
    title: string
  }
> = {
  DAILY_TOPIC: {
    requiredCount: TOPIC_MIN_BUY,
    rewardAmount: 10,
    scoreId: 'topicTradeToday',
    title: "Trade in today's topic",
  },
  BETTING_STREAK: {
    requiredCount: 1,
    rewardAmount: 25,
    scoreId: 'currentBettingStreak',
    title: 'Prediction Streak',
  },
  SHARES: {
    requiredCount: 1,
    rewardAmount: 5,
    scoreId: 'sharesToday',
    title: 'Sharing',
  },
  MARKETS_CREATED: {
    requiredCount: 1,
    rewardAmount: 100,
    scoreId: 'marketsCreatedThisWeek',
    title: 'Question Creation',
  },
  MARKETS_CREATED_3: {
    requiredCount: 3,
    rewardAmount: 100,
    scoreId: 'marketsCreatedThisWeek',
    title: 'Three Questions',
  },
}
export const QUEST_SCORE_IDS = uniq(
  SCORED_QUEST_TYPES.map((t) => QUEST_DETAILS[t].scoreId)
)

// Weekly quests counted from the questions a user created this week, not
// counting polls. Each pays at most once per week, as soon as the count
// reaches its requiredCount.
export const MARKET_CREATION_QUESTS: QuestType[] = [
  'MARKETS_CREATED',
  'MARKETS_CREATED_3',
]

// Quest payout notifications name the 3-question quest MARKETS_CREATED with
// questCount 3. Web clients loaded before that quest existed look the
// notification's questType up in their QUEST_DETAILS, which has no
// MARKETS_CREATED_3, and would throw. The reward txn keeps MARKETS_CREATED_3.
export const toNotificationQuestType = (questType: QuestType): QuestType =>
  // Older clients understand the daily prediction label. Streak rewards
  // use their own notification, so this pair is unambiguous.
  questType === 'DAILY_TOPIC'
    ? 'BETTING_STREAK'
    : questType === 'MARKETS_CREATED_3'
    ? 'MARKETS_CREATED'
    : questType

// The quest a payout notification is for (see toNotificationQuestType).
// Creation rewards before the 3-question quest all had questCount 1.
export const fromNotificationQuestType = (
  questType: QuestType,
  questCount: number | undefined
): QuestType =>
  questType === 'BETTING_STREAK' && questCount === TOPIC_MIN_BUY
    ? 'DAILY_TOPIC'
    : questType === 'MARKETS_CREATED' &&
      (questCount ?? 0) >= QUEST_DETAILS.MARKETS_CREATED_3.requiredCount
    ? 'MARKETS_CREATED_3'
    : questType

const PACIFIC_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/**
 * Monday 00:00 America/Los_Angeles of the week containing `now`, in epoch ms:
 * the period of the weekly quests, matching the scheduler's Monday-midnight
 * reset-weekly-quests-stats job. A Pacific day is 23 or 25 hours long on the
 * DST transitions, so stepping back whole days only gets near Monday's
 * midnight; step to Monday midday instead and snap to that day's start.
 */
export function getQuestWeekStart(now: Date = new Date()): number {
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'short',
  }).format(now)
  const dayIndex = PACIFIC_WEEKDAYS.indexOf(weekday)
  if (dayIndex === -1) throw new Error(`Unexpected weekday: ${weekday}`)
  const daysSinceMonday = (dayIndex + 6) % 7
  const todayStart = pacificStartOfDayMs(now)
  return pacificStartOfDayMs(
    new Date(todayStart - daysSinceMonday * DAY_MS + 12 * HOUR_MS)
  )
}

/** The Monday 00:00 Pacific that ends the quest week starting at `weekStart`. */
export function getNextQuestWeekStart(weekStart: number): number {
  return getQuestWeekStart(new Date(weekStart + 8 * DAY_MS))
}

// The Pacific calendar day containing `now`: 23 or 25 hours long on the DST
// changes. 36 hours past its start is always inside the next day.
export const getPacificDayPeriod = (now: Date = new Date()) => {
  const periodStart = pacificStartOfDayMs(now)
  return {
    periodStart,
    periodEnd: pacificStartOfDayMs(new Date(periodStart + 36 * HOUR_MS)),
  }
}
