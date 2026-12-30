import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Notification } from 'common/notification'
import * as storeReview from 'web/hooks/use-store-review-nudge'
import { NotificationItem } from './notification-types'

mock.method(storeReview, 'useStoreReviewNudge', () => () => {})

const textOf = (notification: Partial<Notification>) =>
  renderToStaticMarkup(
    <NotificationItem
      notification={
        {
          id: 'n',
          userId: 'reader',
          createdTime: 0,
          isSeen: true,
          sourceId: 's',
          ...notification,
        } as Notification
      }
    />
  )
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')

const streakBonus = (bonusAmount: number, streak: number) =>
  textOf({
    reason: 'betting_streaks',
    sourceType: 'betting_streak_bonus',
    sourceText: bonusAmount.toString(),
    data: { bonusAmount, streak, cashAmount: 0, effectiveTier: 'basic' },
  })

const questReward = (amount: number) =>
  textOf({
    reason: 'quest_payout',
    sourceType: 'quest_reward',
    sourceText: amount.toString(),
    data: { questType: 'SHARES', questCount: 1, effectiveTier: 'basic' },
  })

const filledOrder = (amount: number, remaining: number) =>
  textOf({
    reason: 'bet_fill',
    sourceType: 'bet',
    sourceUpdateType: 'updated',
    sourceText: amount.toString(),
    data: {
      creatorOutcome: 'YES',
      probability: 0.19,
      limitAt: '19%',
      limitOrderTotal: 25,
      limitOrderRemaining: remaining,
      outcomeType: 'BINARY',
    },
  })

test('bonuses of half a mana are not rounded down', () => {
  assert.match(streakBonus(7.5, 1), / 7\.5 Bonus for your/)
  assert.match(streakBonus(37.5, 9), / 37\.5 \(max\) Bonus for your/)
  assert.match(streakBonus(15, 2), / 15 Bonus for your/)
  assert.match(questReward(7.5), / 7\.5 Bonus for completing/)
  assert.match(questReward(150), / 150 Bonus for completing/)
})

test('an order filled to the end shows its whole amount and is complete', () => {
  // What a trade that takes all of a Ṁ25 order at 19% adds up to.
  const filled = filledOrder(24.999999999999996, 25 - 24.999999999999996)
  assert.match(filled, /Ṁ25 of your/)
  assert.match(filled, /limit order for Ṁ25 is complete/)
  assert.doesNotMatch(filled, /remaining/)
})

test('a partly filled order shows whole mana, as trades do elsewhere', () => {
  const partly = filledOrder(12.7345, 12.2655)
  assert.match(partly, /Ṁ12 of your/)
  assert.match(partly, /You have Ṁ12 ?\/Ṁ25 remaining/)
  assert.doesNotMatch(partly, /complete/)
})
