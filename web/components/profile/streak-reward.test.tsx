import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { User } from 'common/user'
import { getTodaysStreakDay } from './betting-streak-modal'
import { StreakProgressBar } from './streak-progress-bar'

const user = (props: Partial<User>) => ({ id: 'reader', ...props } as User)

test("today's prediction is the next streak day until it is made", (t) => {
  // 9 AM Pacific, so the streak day began at 07:00 UTC.
  // The installed Node types are older than its mock timers.
  const timers = (t.mock as any).timers
  timers.enable({ apis: ['Date'], now: Date.parse('2026-07-04T16:00Z') })
  const yesterday = Date.parse('2026-07-04T06:59Z')
  const today = Date.parse('2026-07-04T07:01Z')

  const day = (currentBettingStreak: number, lastBetTime?: number) =>
    getTodaysStreakDay(user({ currentBettingStreak, lastBetTime }))

  assert.equal(day(2, yesterday), 3)
  assert.equal(day(3, today), 3)
  // No streak: a new account, and one whose streak was reset.
  assert.equal(day(0), 1)
  assert.equal(day(0, yesterday), 1)
  // A freeze saved the streak, so it goes on from there.
  assert.equal(day(4, yesterday - 24 * 60 * 60 * 1000), 5)
})

test('the progress bar shows half mana that members are paid', () => {
  const amounts = (questMultiplier: number) => {
    const html = renderToStaticMarkup(
      <StreakProgressBar currentStreak={2} questMultiplier={questMultiplier} />
    )
    const text = html.replace(/<[^>]*>/g, ' ')
    return [...text.matchAll(/Day \d\+?\s+([\d.]+)/g)].map((m) => m[1])
  }
  assert.deepEqual(amounts(1.5), ['7.5', '15', '22.5', '30', '37.5'])
  assert.deepEqual(amounts(1), ['5', '10', '15', '20', '25'])
  assert.deepEqual(amounts(0.2), ['1', '2', '3', '4', '5'])
})
