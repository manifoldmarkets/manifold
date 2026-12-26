// The loan chest and the streak flame after a night away. From web/:
//   node -r ./test-register.cjs --test components/home/overnight.test.tsx
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { User } from 'common/user'
import { HOUR_MS } from 'common/util/time'
import {
  mountComponent,
  openPage,
  reload,
  restoreModules,
  settled,
  standIn,
  unmountAll,
} from 'web/lib/native/test-page'

type Element = React.ReactElement<Record<string, any>>

// The installed Node types predate this.
const { timers } = mock as any
const EVENING = Date.parse('2026-12-25T20:00:00-08:00')
const JUST_BEFORE_MIDNIGHT = Date.parse('2026-12-25T23:59:00-08:00')
const JUST_AFTER_MIDNIGHT = Date.parse('2026-12-26T00:01:00-08:00')
const MORNING = Date.parse('2026-12-26T09:00:00-08:00')

const user = {
  id: 'me',
  createdTime: 0,
  currentBettingStreak: 24,
  lastBetTime: EVENING - HOUR_MS,
} as User

let page: ReturnType<typeof openPage>
// What the server knows.
let canClaim: boolean
// The requests under way. Answering a read gives what was true when it was sent.
let reads: (() => Promise<void>)[]
let claims: { succeed: () => Promise<void>; fail: () => Promise<void> }[]
let Chest: (props: { user: User }) => Element
let Streak: (props: { user: User }) => Element
let chest: Element
let flame: Element

beforeEach(async () => {
  timers.enable({ apis: ['Date'], now: EVENING })
  canClaim = false
  reads = []
  claims = []
  const api = (path: string) => {
    if (path === 'claim-free-loan')
      return new Promise((resolve, reject) =>
        claims.push({
          succeed: () => settled(() => resolve({ success: true, amount: 80 })),
          fail: () => settled(() => reject(new Error('failed'))),
        })
      )
    if (path !== 'get-free-loan-available') return Promise.resolve({})
    const loan = {
      canClaim,
      available: canClaim ? 80 : 0,
      todaysFreeLoan: canClaim ? 0 : 75,
    }
    return new Promise((resolve) =>
      reads.push(() => settled(() => resolve(loan)))
    )
  }
  const toast = { success: () => undefined, error: () => undefined }
  standIn({
    'web/lib/api/api': { api },
    'web/hooks/use-is-mobile': { useIsMobile: () => true },
    'react-hot-toast': { __esModule: true, default: toast },
    'next/router': { useRouter: () => ({ query: {} }) },
  })
  reload(
    'client-common/hooks/use-persistent-in-memory-state',
    'client-common/hooks/use-api-getter',
    'web/hooks/use-api-getter',
    'web/hooks/use-daily-free-loan',
    'web/components/home/daily-loan',
    'web/components/home/quests-or-streak'
  )
  Chest = (await import('./daily-loan')).DailyLoan as typeof Chest
  // What memo() wraps. Nothing here renders it again with the same user.
  const { QuestsOrStreak } = await import('./quests-or-streak')
  Streak = (QuestsOrStreak as any).type
  page = openPage()
  Object.assign(page.document, { hidden: false })
})

afterEach(async () => {
  await unmountAll()
  page.close()
  timers.reset()
  restoreModules()
})

// Runs the two for real, but keeps what they return instead of drawing it.
const openHome = async () => {
  await unmountAll()
  await mountComponent(() => {
    chest = Chest({ user })
    return null
  })
  await mountComponent(() => {
    flame = Streak({ user })
    return null
  })
}
const setHidden = (hidden: boolean) =>
  settled(() => {
    Object.assign(page.document, { hidden })
    page.document.dispatchEvent(new Event('visibilitychange'))
  })
// The one read there should be since the last look.
const read = () => {
  assert.equal(reads.length, 1, `${reads.length} reads instead of 1`)
  return reads.pop()!
}
const answer = () => read()()
const shows = () => ({
  chest: renderToStaticMarkup(chest).includes('text-amber-500')
    ? 'gold'
    : 'brown',
  flame: renderToStaticMarkup(flame).includes('grayscale') ? 'gray' : 'lit',
})
const click = () =>
  settled(() => chest.props.children[0].props.children.props.onClick())

test('left open overnight, home shows the new day when you return', async () => {
  await openHome()
  await answer()
  assert.deepEqual(shows(), { chest: 'brown', flame: 'lit' })

  await setHidden(true)
  timers.setTime(MORNING)
  canClaim = true
  assert.equal(reads.length, 0)
  await setHidden(false)
  assert.deepEqual(shows(), { chest: 'brown', flame: 'gray' })
  await answer()
  assert.deepEqual(shows(), { chest: 'gold', flame: 'gray' })
})

test('the loan is read once a day, however often home is opened', async () => {
  await openHome()
  await answer()
  await setHidden(true)
  await setHidden(false)
  await openHome()
  assert.equal(reads.length, 0)
})

test('home opened again the next day reads the loan again', async () => {
  await openHome()
  await answer()
  timers.setTime(MORNING)
  canClaim = true
  await openHome()
  await answer()
  assert.deepEqual(shows(), { chest: 'gold', flame: 'gray' })
})

test('a claim holds until midnight Pacific', async () => {
  canClaim = true
  await openHome()
  await answer()
  timers.setTime(JUST_BEFORE_MIDNIGHT)
  await click()
  assert.equal(shows().chest, 'brown')

  // Off to another page and back before the claim has gone through. A click
  // does not claim again.
  await openHome()
  assert.equal(shows().chest, 'brown')
  await click()
  assert.equal(claims.length, 1)
  canClaim = false
  await claims[0].succeed()
  await answer()
  assert.equal(shows().chest, 'brown')

  await setHidden(true)
  timers.setTime(JUST_AFTER_MIDNIGHT)
  canClaim = true
  await setHidden(false)
  await answer()
  assert.equal(shows().chest, 'gold')
})

test('a claim that fails gives the chest back, also from another page', async () => {
  canClaim = true
  await openHome()
  await answer()
  await click()
  await claims[0].fail()
  assert.equal(shows().chest, 'gold')

  await click()
  await unmountAll()
  await claims[1].fail()
  await openHome()
  assert.equal(shows().chest, 'gold')
})
