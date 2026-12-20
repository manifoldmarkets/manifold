import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate, setTimeout } from 'node:timers/promises'
import type { ComponentProps, ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  EMPTY_STARTER_STATS,
  getHeldTrophyTitles,
  getNetWorthStatus,
  getTrophyDisplayStats,
  PUSH_BONUS_MILESTONE,
  TrophyClaim,
} from 'common/trophies'
import type { PrivateUser, User } from 'common/user'
import { getLocalOnlyUserId, setLocalOnlyUserId } from 'common/util/api'
import { formatMoney } from 'common/util/format'
import * as layout from 'web/components/layout/modal'
import { type UserTrophies, useUserTrophies } from 'web/hooks/use-user-trophies'
import * as api from 'web/lib/api/api'

// The app shell imports the site logo through Next's asset loader.
const svgLoader = require.extensions['.svg']
require.extensions['.svg'] = () => undefined
const { getProfileShowcase, getTrophyBadges } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./profile-showcase') as typeof import('./profile-showcase')
const { PushNotificationsModal, shouldHidePushReward } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('web/components/push-notifications-modal') as typeof import('web/components/push-notifications-modal')
if (svgLoader) require.extensions['.svg'] = svgLoader
else delete require.extensions['.svg']

const whaleClaim: TrophyClaim = {
  trophyId: 'net-worth',
  milestoneId: 'whale',
  claimedTime: 1,
}

const trophies = (patch: Partial<UserTrophies> = {}): UserTrophies => ({
  ranks: [{ trophyId: 'net-worth', rank: 5, value: 2_000_000 }],
  ranksComputedTime: 1,
  storedPeakNetWorth: 2_000_000,
  claims: [whaleClaim],
  pins: null,
  league: null,
  season: 1,
  starter: { ...EMPTY_STARTER_STATS },
  rewarded: [],
  paidPrizes: [],
  ...patch,
})

const netWorthPin = (
  achievements: { netWorth: number } | undefined,
  data = trophies()
) => {
  const stats = getTrophyDisplayStats(achievements, data)
  const netWorth = getNetWorthStatus(stats, data.claims)
  const held = getHeldTrophyTitles(data.ranks)
  return getTrophyBadges(stats, data.claims, held, netWorth).find((b) =>
    b.id.includes('net-worth')
  )!
}

test('only a tracked owner sees a trade count on a pin or its tooltip', () => {
  const data = trophies({
    claims: [
      { trophyId: 'starter-trades', milestoneId: 'hat-trick', claimedTime: 1 },
    ],
    starter: { ...EMPTY_STARTER_STATS, starterTrades: 25 },
  })
  const badge = (patch: Partial<UserTrophies>) =>
    getProfileShowcase({ ...data, ...patch }).pinnedBadges[0]
  assert.equal(badge({}).stat, '25')
  assert.equal(badge({}).detail, 'First Trades: 25 trades')
  const untracked = badge({ starterTradeStatsUntracked: true })
  assert.equal(untracked.stat, '')
  assert.equal(untracked.detail, 'First Trades')
  assert.deepEqual(badge({ starter: null }), untracked)
})

test('a ranked Net Worth pin shows its title while the stats load', () => {
  const loaded = netWorthPin({ netWorth: 2_000_000 })
  const loading = netWorthPin(undefined)
  assert.doesNotMatch(loaded.label, /^Best:/)
  assert.equal(loading.label, 'Mega Whale')
  assert.equal(loading.rankTier, 'mega')
  assert.equal(loading.label, loaded.label)
  assert.equal(loading.rankTier, loaded.rankTier)
  assert.match(loading.stat ?? '', /^#5/)
})

test('a Net Worth that fell still shows "Best:" once the stats load', () => {
  assert.match(netWorthPin({ netWorth: 0 }).label, /^Best:/)
})

test('an unranked Net Worth pin shows the claimed tier while the stats load', () => {
  const unranked = trophies({ ranks: [], storedPeakNetWorth: null })
  assert.equal(netWorthPin(undefined, unranked).label, 'Whale')
})

const freshRead = { trophies: trophies(), loading: false, error: undefined }

test('the push prompt offers mana only when Stay in the Loop would pay it', () => {
  assert.equal(shouldHidePushReward(freshRead), false)
  assert.equal(
    shouldHidePushReward({ ...freshRead, trophies: undefined }),
    true
  )
  const noStats = trophies({ starter: null })
  assert.equal(shouldHidePushReward({ ...freshRead, trophies: noStats }), true)
  // Got the old push bonus: push reads as on with no token.
  const oldBonus = trophies({
    starter: { ...EMPTY_STARTER_STATS, pushEnabled: 1 },
  })
  assert.equal(shouldHidePushReward({ ...freshRead, trophies: oldBonus }), true)
  // Stay in the Loop already paid.
  const rewarded = trophies({ rewarded: [PUSH_BONUS_MILESTONE] })
  assert.equal(shouldHidePushReward({ ...freshRead, trophies: rewarded }), true)
})

test('the push prompt hides mana while trophies refresh', () => {
  assert.equal(shouldHidePushReward({ ...freshRead, loading: true }), true)
})

test('the push prompt hides mana after a trophy refresh fails', () => {
  assert.equal(
    shouldHidePushReward({ ...freshRead, error: new Error('x') }),
    true
  )
})

// React DOM only needs event targets here. The portal is stubbed below.
function mountPrompt(element: JSX.Element) {
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }),
    document: new EventTarget(),
  })
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: 'DIV',
    ownerDocument: document,
  })
  const root = createRoot(container as HTMLElement)
  flushSync(() => root.render(element))
  return () => {
    root.unmount()
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  }
}

for (const paid of [true, false]) {
  const outcome = paid ? 'already paid' : 'still eligible'
  test(`a read started before the push prompt opens cannot decide the offer (${outcome})`, async (t) => {
    const user = {
      id: `push-owner-${paid}`,
      bonusEligibility: 'verified',
    } as User
    const previousUser = getLocalOnlyUserId()
    setLocalOnlyUserId(user.id)
    t.after(() => setLocalOnlyUserId(previousUser))
    t.mock.method(Date, 'now', () => Date.UTC(2027, 0, 1))

    const reads: ((data: UserTrophies) => void)[] = []
    t.mock.method(api, 'api', (path: string) => {
      if (path !== 'get-user-trophies') return Promise.resolve()
      return new Promise<UserTrophies>((resolve) => reads.push(resolve))
    })
    function Navigation() {
      useUserTrophies(user.id)
      return (
        <PushNotificationsModal
          user={user}
          privateUser={{ id: user.id } as PrivateUser}
          totalNotifications={10}
        />
      )
    }

    // Capture every open render, including the gap between the two reads.
    const frames: ReactNode[] = []
    let setOpen!: (open: boolean) => void
    t.mock.method(
      layout,
      'Modal',
      (props: ComponentProps<typeof layout.Modal>) => {
        setOpen = props.setOpen!
        if (props.open) frames.push(props.children)
        return null
      }
    )
    t.after(mountPrompt(<Navigation />))
    await setImmediate()
    assert.equal(reads.length, 1)
    flushSync(() => setOpen(true))
    assert.equal(reads.length, 1)

    // Navigation's snapshot predates any claim made in another session.
    reads[0](trophies())
    await setImmediate()
    const markup = () => renderToStaticMarkup(<>{frames}</>)
    assert.match(markup(), /Enable push notifications/)
    assert.ok(!markup().includes(formatMoney(500)), 'offered the stale prize')
    assert.equal(reads.length, 2)
    reads[1](trophies({ rewarded: paid ? [PUSH_BONUS_MILESTONE] : [] }))
    // React commits on its own schedule: wait for the expected state rather
    // than a fixed number of ticks (up to about a second).
    const offered = () => markup().includes(formatMoney(500))
    await setImmediate()
    await setImmediate()
    for (let i = 0; i < 200 && offered() === paid; i++) await setTimeout(5)
    assert.equal(offered(), !paid)
  })
}
