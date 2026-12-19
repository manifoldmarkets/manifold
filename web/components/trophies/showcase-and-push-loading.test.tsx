import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EMPTY_STARTER_STATS,
  getHeldTrophyTitles,
  getNetWorthStatus,
  getTrophyDisplayStats,
  PUSH_BONUS_MILESTONE,
  TrophyClaim,
} from 'common/trophies'
import type { UserTrophies } from 'web/hooks/use-user-trophies'

// The app shell imports the site logo through Next's asset loader.
const svgLoader = require.extensions['.svg']
require.extensions['.svg'] = () => undefined
const { getTrophyBadges } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./profile-showcase') as typeof import('./profile-showcase')
const { alreadyPaidForPush } =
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

test('a ranked Net Worth pin shows its title while the stats load', () => {
  const loaded = netWorthPin({ netWorth: 2_000_000 })
  const loading = netWorthPin(undefined)
  assert.doesNotMatch(loaded.label, /^Best:/)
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

test('the push prompt offers mana only when Stay in the Loop would pay it', () => {
  assert.equal(alreadyPaidForPush(trophies()), false)
  // Still loading, or no Getting Started stats: promise nothing.
  assert.equal(alreadyPaidForPush(undefined), true)
  assert.equal(alreadyPaidForPush(trophies({ starter: null })), true)
  // Got the old push bonus: push reads as on with no token.
  assert.equal(
    alreadyPaidForPush(
      trophies({ starter: { ...EMPTY_STARTER_STATS, pushEnabled: 1 } })
    ),
    true
  )
  // Stay in the Loop already paid.
  assert.equal(
    alreadyPaidForPush(trophies({ rewarded: [PUSH_BONUS_MILESTONE] })),
    true
  )
})
