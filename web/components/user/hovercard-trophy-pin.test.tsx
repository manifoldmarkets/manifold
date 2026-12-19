import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  EXCLUSIVE_SLOTS,
  getActiveAvatarAccessory,
  getActiveAvatarOverlay,
  getActiveHovercardBackground,
  getShopItem,
  hasActiveEntitlement,
  userHasGoldenFollowButton,
  userHasHovercardRoyalBorder,
} from 'common/shop/items'
import { getTrophyPinId, LEAGUE_SHOWCASE_PIN } from 'common/trophies'
import { getProfileShowcase } from 'web/components/trophies/profile-showcase'
import type { UserTrophies } from 'web/hooks/use-user-trophies'
import { TrophyPin } from './hovercard-trophy-pin'

const streak = getTrophyPinId('prediction-streak')
const trades = getTrophyPinId('total-trades')
const trophies: UserTrophies = {
  claims: [
    { trophyId: 'prediction-streak', milestoneId: 'phoenix', claimedTime: 1 },
    { trophyId: 'total-trades', milestoneId: 'rookie', claimedTime: 2 },
  ],
  pins: null,
  season: 1,
  league: null,
  starter: null,
  rewarded: [],
  paidPrizes: [],
  ranks: [],
  ranksComputedTime: null,
  storedPeakNetWorth: null,
}

test('Trophy Pin is a one-time toggle that leaves other cosmetics equipped', () => {
  const id = 'hovercard-trophy-pin'
  const item = getShopItem(id)!
  assert.equal(item.price, 2500)
  assert.equal(item.category, 'hovercard')
  assert.equal(item.limit, 'one-time')
  assert.equal(item.type, 'permanent-toggleable')
  assert.equal(EXCLUSIVE_SLOTS.includes(item.slot), false)
  const entitlements = [
    id,
    'avatar-cat-ears',
    'avatar-crystal-ball',
    'hovercard-royalty',
    'hovercard-royal-border',
    'hovercard-golden-follow',
  ].map((entitlementId) => ({
    entitlementId,
    userId: 'owner',
    grantedTime: 1,
    autoRenew: false,
    enabled: true,
  }))
  for (const enabled of [true, false]) {
    entitlements[0].enabled = enabled
    assert.equal(hasActiveEntitlement(entitlements, id), enabled)
    assert.equal(getActiveAvatarOverlay(entitlements), 'avatar-cat-ears')
    assert.equal(getActiveAvatarAccessory(entitlements), 'avatar-crystal-ball')
    assert.equal(getActiveHovercardBackground(entitlements), 'royalty')
    assert.ok(userHasHovercardRoyalBorder(entitlements))
    assert.ok(userHasGoldenFollowButton(entitlements))
  }
})

test('first visible pin follows profile order, including automatic and empty showcases', () => {
  const first = (pins: string[] | null) =>
    getProfileShowcase({ ...trophies, pins }).pinnedBadges[0]?.id
  assert.equal(first(null), streak)
  assert.equal(first([]), undefined)
  assert.equal(first([trades, streak]), trades)
  assert.equal(first([LEAGUE_SHOWCASE_PIN, streak]), streak)
  assert.equal(first([getTrophyPinId('net-worth'), trades]), trades)
  assert.equal(getProfileShowcase(undefined).pinnedBadges.length, 0)
})

test('ranked trophy uses rank artwork and an accessible title', () => {
  const [badge] = getProfileShowcase({
    ...trophies,
    pins: [streak],
    ranks: [{ trophyId: 'prediction-streak', rank: 1, value: 1200 }],
  }).pinnedBadges
  const html = renderToStaticMarkup(<TrophyPin badge={badge} username="mira" />)
  assert.match(html, /href="\/mira\?tab=trophies"/)
  assert.match(html, /prediction-streak\/crown\.webp/)
  assert.match(html, /aria-label="[^"]*Phoenix[^"]*Prediction Streak/)
  assert.match(html, /object-contain/)
})

test('current league can occupy the first pin without a milestone image', () => {
  const [badge] = getProfileShowcase({
    ...trophies,
    pins: [LEAGUE_SHOWCASE_PIN],
    league: { season: 1, division: 5 },
  }).pinnedBadges
  const html = renderToStaticMarkup(<TrophyPin badge={badge} />)
  assert.match(html, /💎/)
  assert.doesNotMatch(html, /<img/)
})

test('a claimed Net Worth pin displays its current tier or its historical best', () => {
  const data = {
    ...trophies,
    pins: [getTrophyPinId('net-worth')],
    claims: [{ trophyId: 'net-worth', milestoneId: 'whale', claimedTime: 1 }],
  }
  const render = (netWorth: number) => {
    const [badge] = getProfileShowcase(data, { netWorth }).pinnedBadges
    return renderToStaticMarkup(<TrophyPin badge={badge} />)
  }
  assert.match(render(55000), /net-worth\/barracuda\.webp/)
  assert.match(render(0), /Best: Whale/)
  assert.match(render(0), /grayscale/)
})
